"""Phase 4D backend tests: Job Application Intelligence & Tracking.

Verifies:
1. Authenticated CRUD lifecycle and database persistence.
2. Status transition validation (valid and invalid) and auto-populated applied_at.
3. Filtering, wildcard-safe search, sorting, pagination, and stats aggregation.
4. Authentication failures (missing, invalid, expired JWT -> 401).
5. Strict cross-user IDOR isolation across list/stats/get/patch/delete/match/ai
   and cross-user resume_id association prevention.
6. Client-supplied user_id and unknown fields rejected (extra="forbid").
7. Safe external URL validation (blocks javascript:, data:, file:, relative, creds, control chars).
8. Resume deletion keeps application intact with resume_id set to NULL (ON DELETE SET NULL).
9. Deterministic resume-to-JD matching reuse and stale cache invalidation on JD/resume change.
10. AI insights: disabled, provider failure, grounding failure, invalid task, cooldown 429,
    and complete grounded response persistence without overwriting deterministic scores.
11. Private resume evidence (parsed_resume, storage_path, user_id) is never exposed.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import jwt
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

backend_path = Path(__file__).resolve().parent.parent.parent / "backend"
sys.path.insert(0, str(backend_path))

from ai.contracts import (  # noqa: E402
    AIAction,
    AIInsight,
    AIOrchestrationResult,
    AIResponse,
    AIResponseStatus,
    AITaskType,
    FlowType,
)
from api.v1 import applications as applications_route  # noqa: E402
from auth.dependencies import get_auth_verifier  # noqa: E402
from auth.jwt_verifier import JWTVerifier  # noqa: E402
from config.auth_config import AuthConfig  # noqa: E402
from db.base import Base  # noqa: E402
from db.models import JobApplication  # noqa: E402
from db.repositories import ResumeRepository  # noqa: E402
from db.session import get_db  # noqa: E402
from main import app  # noqa: E402
from services.ai_enrichment_service import AIEnrichmentError  # noqa: E402
from services.application_service import validate_external_job_url  # noqa: E402


SAMPLE_JD = """Senior Python Backend Engineer
Company: Acme Cloud Systems
Location: Remote

About the role:
We are looking for a Senior Python Backend Engineer to build scalable APIs and distributed services.

Responsibilities:
- Design, develop, and maintain RESTful backend APIs using Python and FastAPI.
- Collaborate with frontend engineers and product managers to deliver reliable features.
- Optimize PostgreSQL queries, indexing, and database migrations.

Requirements:
- Strong hands-on experience with Python, FastAPI, and SQL.
- Experience with PostgreSQL, Docker, and automated testing.
- Solid understanding of REST APIs and system design.

Preferred:
- Experience with Kubernetes and AWS.
- Familiarity with Redis caching.
"""

SAMPLE_PARSED_RESUME = {
    "skills": ["Python", "FastAPI", "SQL", "PostgreSQL", "Git"],
    "experience": [
        {
            "title": "Software Engineer",
            "company": "Example Corp",
            "date": "2022 - Present",
            "description": "Built FastAPI backend services backed by PostgreSQL.",
            "skills_applied": ["Python", "FastAPI", "PostgreSQL"],
        }
    ],
    "education": [{"degree": "B.S.", "field": "Computer Science"}],
    "projects": [
        {
            "title": "Resume Analyzer",
            "technologies": ["Python", "FastAPI"],
            "description": "Developed deterministic parsing and scoring APIs.",
        }
    ],
    "certifications": [],
    "section_evidence": {
        "skills_section": ["Python", "FastAPI", "SQL"],
        "experience_skills": ["Python", "FastAPI", "PostgreSQL"],
        "project_skills": ["Python", "FastAPI"],
        "sections_detected": ["skills", "experience", "education", "projects"],
    },
}

FAKE_PRIVATE_FIELDS = {
    "raw_text": "SUPER SECRET RESUME RAW TEXT",
    "email": "private-candidate@example.com",
    "phone": "555-0199",
}


def _create_sqlite_test_engine(db_path: Path):
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _set_sqlite_pragma(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    return engine


class TestPhase4DApplicationsAPI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public_key = cls.private_key.public_key()
        cls.issuer = "https://example-project.supabase.co/auth/v1"
        cls.audience = "authenticated"
        cls.auth_config = AuthConfig(
            issuer=cls.issuer,
            jwks_url=f"{cls.issuer}/.well-known/jwks.json",
            audience=cls.audience,
            algorithms=("RS256",),
        )
        cls.verifier = JWTVerifier(
            config=cls.auth_config,
            signing_key_resolver=lambda _token: cls.public_key,
        )

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp_dir.name) / "phase4d_test.db"
        self.engine = _create_sqlite_test_engine(self.db_path)
        Base.metadata.create_all(self.engine)
        self.TestingSessionLocal = sessionmaker(
            bind=self.engine,
            autoflush=False,
            autocommit=False,
            expire_on_commit=False,
        )

        def override_get_db():
            db = self.TestingSessionLocal()
            try:
                yield db
            finally:
                db.close()

        app.dependency_overrides[get_db] = override_get_db
        app.dependency_overrides[get_auth_verifier] = lambda: self.verifier
        applications_route.ai_request_guard._last_requests.clear()

        self.client = TestClient(app)
        self.user_a_id = str(uuid.uuid4())
        self.user_b_id = str(uuid.uuid4())
        self.headers_a = {"Authorization": f"Bearer {self._make_token(self.user_a_id)}"}
        self.headers_b = {"Authorization": f"Bearer {self._make_token(self.user_b_id)}"}
        self.resume_repo = ResumeRepository()

    def tearDown(self):
        app.dependency_overrides.clear()
        self.engine.dispose()
        self.temp_dir.cleanup()

    def _make_token(self, user_id: str, expires_delta: timedelta = timedelta(minutes=30)) -> str:
        now = datetime.now(timezone.utc)
        payload = {
            "sub": user_id,
            "iss": self.issuer,
            "aud": self.audience,
            "iat": int(now.timestamp()),
            "exp": int((now + expires_delta).timestamp()),
            "role": "authenticated",
        }
        return jwt.encode(payload, self.private_key, algorithm="RS256", headers={"kid": "test-key"})

    def _seed_resume(self, user_id: str, with_analysis: bool = True, include_parsed: bool = True) -> str:
        resume_id = str(uuid.uuid4())
        with self.TestingSessionLocal() as db:
            self.resume_repo.create_resume(
                db,
                user_id=user_id,
                filename="resume.pdf",
                file_type=".pdf",
                file_size_bytes=2048,
                storage_path=f"users/{user_id}/resumes/{resume_id}.pdf",
                content_hash="a" * 64,
                resume_id=resume_id,
                is_active=True,
            )
            if with_analysis:
                analysis_data = {
                    "overall_insights": {"fit_score": 78, "highlights": ["Strong Python experience"]},
                    "role_matches": [{"title": "Backend Engineer", "match": 80}],
                }
                if include_parsed:
                    analysis_data["parsed_resume"] = {**SAMPLE_PARSED_RESUME, **FAKE_PRIVATE_FIELDS}
                self.resume_repo.create_analysis(
                    db,
                    resume_id=resume_id,
                    user_id=user_id,
                    analysis_data=analysis_data,
                    fit_score=78,
                    target_role="Backend Engineer",
                )
            db.commit()
        return resume_id

    def _create_application(self, headers=None, **overrides) -> dict:
        payload = {
            "company": "Acme Cloud Systems",
            "job_title": "Senior Python Backend Engineer",
            "location": "Remote",
            "salary_range": "$140k - $165k",
            "employment_type": "Full-time",
            "job_url": "https://careers.example.com/jobs/123",
            "job_description": SAMPLE_JD,
            "source": "manual",
            "status": "saved",
            "notes": "Strong match for distributed backend work.",
        }
        payload.update(overrides)
        response = self.client.post("/api/v1/applications", json=payload, headers=headers or self.headers_a)
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def test_01_authentication_required_on_all_endpoints(self):
        app_id = str(uuid.uuid4())
        expired_headers = {
            "Authorization": f"Bearer {self._make_token(self.user_a_id, expires_delta=timedelta(minutes=-5))}"
        }
        invalid_headers = {"Authorization": "Bearer not-a-valid-jwt"}

        calls = [
            ("GET", "/api/v1/applications", None),
            ("GET", "/api/v1/applications/stats", None),
            ("POST", "/api/v1/applications", {"company": "Co", "job_title": "Dev"}),
            ("GET", f"/api/v1/applications/{app_id}", None),
            ("PATCH", f"/api/v1/applications/{app_id}", {"notes": "hi"}),
            ("DELETE", f"/api/v1/applications/{app_id}", None),
            ("POST", f"/api/v1/applications/{app_id}/match", {}),
            ("POST", f"/api/v1/applications/{app_id}/ai", {"task": "jdxr_match_explanation"}),
        ]

        for method, path, body in calls:
            for hdrs in ({}, invalid_headers, expired_headers):
                res = self.client.request(method, path, json=body, headers=hdrs)
                self.assertEqual(res.status_code, 401, f"{method} {path} returned {res.status_code}")

    def test_02_crud_lifecycle_and_persistence(self):
        resume_id = self._seed_resume(self.user_a_id)
        deadline = (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()
        created = self._create_application(
            resume_id=resume_id,
            deadline_at=deadline,
            interview_details=[
                {
                    "round": "Recruiter Screen",
                    "scheduled_at": (datetime.now(timezone.utc) + timedelta(days=2)).isoformat(),
                    "interviewer": "Jordan",
                    "format": "video",
                    "notes": "Prepare project summary",
                }
            ],
        )
        app_id = created["id"]
        self.assertEqual(created["company"], "Acme Cloud Systems")
        self.assertEqual(created["status"], "saved")
        self.assertEqual(created["resume_id"], resume_id)
        self.assertEqual(created["interviews_count"], 1)
        self.assertTrue(created["has_job_description"])
        self.assertNotIn("user_id", created)

        fetched = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a)
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.json()["id"], app_id)

        updated = self.client.patch(
            f"/api/v1/applications/{app_id}",
            json={"status": "applied", "notes": "Submitted with tailored summary."},
            headers=self.headers_a,
        )
        self.assertEqual(updated.status_code, 200, updated.text)
        body = updated.json()
        self.assertEqual(body["status"], "applied")
        self.assertIsNotNone(body["applied_at"])
        self.assertEqual(body["notes"], "Submitted with tailored summary.")

        deleted = self.client.delete(f"/api/v1/applications/{app_id}", headers=self.headers_a)
        self.assertEqual(deleted.status_code, 200)

        missing = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a)
        self.assertEqual(missing.status_code, 404)

    def test_03_cross_user_idor_isolation_and_resume_scoping(self):
        resume_a = self._seed_resume(self.user_a_id)
        resume_b = self._seed_resume(self.user_b_id)
        app_a = self._create_application(headers=self.headers_a, resume_id=resume_a)
        app_a_id = app_a["id"]

        # User B cannot see User A's application in list or stats
        list_b = self.client.get("/api/v1/applications", headers=self.headers_b)
        self.assertEqual(list_b.status_code, 200)
        self.assertEqual(list_b.json()["total"], 0)
        stats_b = self.client.get("/api/v1/applications/stats", headers=self.headers_b)
        self.assertEqual(stats_b.json()["total"], 0)

        # User B cannot get, patch, delete, match, or run AI on User A's application
        self.assertEqual(self.client.get(f"/api/v1/applications/{app_a_id}", headers=self.headers_b).status_code, 404)
        self.assertEqual(
            self.client.patch(f"/api/v1/applications/{app_a_id}", json={"notes": "hacked"}, headers=self.headers_b).status_code,
            404,
        )
        self.assertEqual(self.client.delete(f"/api/v1/applications/{app_a_id}", headers=self.headers_b).status_code, 404)
        self.assertEqual(self.client.post(f"/api/v1/applications/{app_a_id}/match", json={}, headers=self.headers_b).status_code, 404)
        self.assertEqual(
            self.client.post(f"/api/v1/applications/{app_a_id}/ai", json={"task": "jdxr_match_explanation"}, headers=self.headers_b).status_code,
            404,
        )

        # User A cannot attach User B's resume on create or update or match
        cross_create = self.client.post(
            "/api/v1/applications",
            json={"company": "Co", "job_title": "Dev", "resume_id": resume_b},
            headers=self.headers_a,
        )
        self.assertEqual(cross_create.status_code, 404)

        cross_patch = self.client.patch(
            f"/api/v1/applications/{app_a_id}",
            json={"resume_id": resume_b},
            headers=self.headers_a,
        )
        self.assertEqual(cross_patch.status_code, 404)

        # User B cannot override owner with user_id field (extra="forbid")
        forged = self.client.post(
            "/api/v1/applications",
            json={"company": "Co", "job_title": "Dev", "user_id": self.user_a_id},
            headers=self.headers_b,
        )
        self.assertEqual(forged.status_code, 422)

    def test_04_status_transitions_valid_and_invalid(self):
        app_record = self._create_application(status="saved")
        app_id = app_record["id"]

        # Invalid jump: saved -> offer / accepted / interview
        for invalid_next in ("offer", "accepted", "interview", "screening"):
            res = self.client.patch(
                f"/api/v1/applications/{app_id}",
                json={"status": invalid_next},
                headers=self.headers_a,
            )
            self.assertEqual(res.status_code, 422, f"Expected 422 for saved -> {invalid_next}")
            self.assertEqual(res.json()["error"], "invalid_status_transition")

        # Valid progression: saved -> applied -> screening -> interview -> offer -> accepted
        for next_status in ("applied", "screening", "interview", "offer", "accepted"):
            res = self.client.patch(
                f"/api/v1/applications/{app_id}",
                json={"status": next_status},
                headers=self.headers_a,
            )
            self.assertEqual(res.status_code, 200, f"Expected 200 for -> {next_status}: {res.text}")
            self.assertEqual(res.json()["status"], next_status)

        # Invalid backward move from accepted -> screening
        res = self.client.patch(
            f"/api/v1/applications/{app_id}",
            json={"status": "screening"},
            headers=self.headers_a,
        )
        self.assertEqual(res.status_code, 422)

        # Unknown status rejected
        res = self.client.patch(
            f"/api/v1/applications/{app_id}",
            json={"status": "ghosted"},
            headers=self.headers_a,
        )
        self.assertEqual(res.status_code, 422)

    def test_05_url_validation_rejects_unsafe_urls(self):
        unsafe_urls = [
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "ftp://example.com/job",
            "//evil.example.com/job",
            "/relative/path",
            "https://user:pass@example.com/job",
            "https://example.com/job\nmalicious",
            "not-a-url",
            "https://example.com/" + "a" * 1005,
        ]
        for bad_url in unsafe_urls:
            with self.assertRaises(ValueError, msg=f"Should reject {bad_url!r}"):
                validate_external_job_url(bad_url)
            res = self.client.post(
                "/api/v1/applications",
                json={"company": "Co", "job_title": "Dev", "job_url": bad_url},
                headers=self.headers_a,
            )
            self.assertEqual(res.status_code, 422, f"API should reject {bad_url!r}")

        valid_url = "https://jobs.example.com/openings/42?ref=board"
        self.assertEqual(validate_external_job_url(valid_url), valid_url)
        created = self._create_application(job_url=valid_url)
        self.assertEqual(created["job_url"], valid_url)

    def test_06_filtering_search_wildcard_escaping_sorting_and_stats(self):
        self._create_application(
            company="Alpha Labs",
            job_title="Backend Engineer",
            location="Austin",
            status="saved",
            deadline_at=(datetime.now(timezone.utc) + timedelta(days=3)).isoformat(),
        )
        self._create_application(
            company="Beta 100% Corp",
            job_title="Platform Engineer",
            location="Remote",
            status="applied",
            notes="Uses FastAPI",
            deadline_at=(datetime.now(timezone.utc) + timedelta(days=10)).isoformat(),
        )
        app_c = self._create_application(
            company="Gamma AI",
            job_title="ML Engineer",
            location="Seattle",
            status="applied",
            deadline_at=(datetime.now(timezone.utc) - timedelta(days=2)).isoformat(),
        )
        self.client.patch(f"/api/v1/applications/{app_c['id']}", json={"status": "interview"}, headers=self.headers_a)

        # Status filter
        applied_res = self.client.get("/api/v1/applications?status=applied", headers=self.headers_a)
        self.assertEqual(applied_res.status_code, 200)
        self.assertEqual(applied_res.json()["total"], 1)
        self.assertEqual(applied_res.json()["items"][0]["company"], "Beta 100% Corp")

        # Literal wildcard '%' search must NOT match unrelated rows
        pct_res = self.client.get("/api/v1/applications?search=100%25", headers=self.headers_a)
        self.assertEqual(pct_res.status_code, 200)
        self.assertEqual(pct_res.json()["total"], 1)
        self.assertEqual(pct_res.json()["items"][0]["company"], "Beta 100% Corp")

        # Sorting & pagination
        sorted_res = self.client.get("/api/v1/applications?sort=company_asc&limit=2&offset=0", headers=self.headers_a)
        self.assertEqual(sorted_res.status_code, 200)
        self.assertEqual(sorted_res.json()["total"], 3)
        self.assertEqual([i["company"] for i in sorted_res.json()["items"]], ["Alpha Labs", "Beta 100% Corp"])

        # Invalid status filter rejected
        bad_filter = self.client.get("/api/v1/applications?status=unknown", headers=self.headers_a)
        self.assertEqual(bad_filter.status_code, 422)

        # Stats
        stats = self.client.get("/api/v1/applications/stats", headers=self.headers_a)
        self.assertEqual(stats.status_code, 200)
        s = stats.json()
        self.assertEqual(s["total"], 3)
        self.assertEqual(s["active_pipeline"], 2)
        self.assertEqual(s["interviews"], 1)
        self.assertEqual(s["upcoming_deadlines"], 2)
        self.assertEqual(s["by_status"]["saved"], 1)
        self.assertEqual(s["by_status"]["applied"], 1)
        self.assertEqual(s["by_status"]["interview"], 1)

    def test_07_resume_deletion_sets_resume_id_null(self):
        resume_id = self._seed_resume(self.user_a_id)
        created = self._create_application(resume_id=resume_id)
        app_id = created["id"]

        with self.TestingSessionLocal() as db:
            self.resume_repo.delete_resume(db, resume_id=resume_id, user_id=self.user_a_id)
            db.commit()

        fetched = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a)
        self.assertEqual(fetched.status_code, 200)
        self.assertIsNone(fetched.json()["resume_id"])

    def test_08_deterministic_matching_and_cache_invalidation(self):
        resume_id_1 = self._seed_resume(self.user_a_id)
        resume_id_2 = self._seed_resume(self.user_a_id)
        created = self._create_application(resume_id=resume_id_1)
        app_id = created["id"]

        match_res = self.client.post(f"/api/v1/applications/{app_id}/match", json={}, headers=self.headers_a)
        self.assertEqual(match_res.status_code, 200, match_res.text)
        body = match_res.json()
        self.assertTrue(body["success"])
        app_data = body["application"]
        self.assertIsInstance(app_data["match_score"], int)
        self.assertGreaterEqual(app_data["match_score"], 0)
        self.assertLessEqual(app_data["match_score"], 100)
        self.assertIsNotNone(app_data["readiness"])
        self.assertIsNotNone(app_data["match_data"])
        self.assertIn("Python", app_data["matched_skills"])

        # Ensure private resume fields never leak
        serialized = str(body)
        self.assertNotIn("SUPER SECRET RESUME RAW TEXT", serialized)
        self.assertNotIn("private-candidate@example.com", serialized)
        self.assertNotIn("555-0199", serialized)
        self.assertNotIn("parsed_resume", serialized)

        # Updating resume_id invalidates stale cached match
        patch_resume = self.client.patch(
            f"/api/v1/applications/{app_id}",
            json={"resume_id": resume_id_2},
            headers=self.headers_a,
        )
        self.assertEqual(patch_resume.status_code, 200)
        self.assertIsNone(patch_resume.json()["match_score"])
        self.assertIsNone(patch_resume.json()["match_data"])

        # Re-match and then invalidate by changing JD
        self.assertEqual(
            self.client.post(f"/api/v1/applications/{app_id}/match", json={}, headers=self.headers_a).status_code,
            200,
        )
        patch_jd = self.client.patch(
            f"/api/v1/applications/{app_id}",
            json={"job_description": SAMPLE_JD + "\nAdditional note."},
            headers=self.headers_a,
        )
        self.assertEqual(patch_jd.status_code, 200)
        self.assertIsNone(patch_jd.json()["match_score"])
        self.assertIsNone(patch_jd.json()["ai_insights"])

    def test_09_match_error_states(self):
        # Missing JD
        no_jd = self._create_application(job_description=None)
        res = self.client.post(f"/api/v1/applications/{no_jd['id']}/match", json={}, headers=self.headers_a)
        self.assertEqual(res.status_code, 422)
        self.assertEqual(res.json()["error"], "missing_job_description")

        # Invalid JD text
        bad_jd = self._create_application(job_description="Hello world just a random grocery list of apples and bananas.")
        self._seed_resume(self.user_a_id)
        res = self.client.post(f"/api/v1/applications/{bad_jd['id']}/match", json={}, headers=self.headers_a)
        self.assertEqual(res.status_code, 422)
        self.assertIn(res.json()["error"], {"not_a_job_description", "uncertain_job_description"})

        # Missing resume
        no_resume_headers = {"Authorization": f"Bearer {self._make_token(self.user_b_id)}"}
        app_b = self._create_application(headers=no_resume_headers)
        res = self.client.post(f"/api/v1/applications/{app_b['id']}/match", json={}, headers=no_resume_headers)
        self.assertEqual(res.status_code, 422)
        self.assertEqual(res.json()["error"], "missing_resume")

    def test_10_ai_disabled_failure_grounding_cooldown_and_complete(self):
        resume_id = self._seed_resume(self.user_a_id)
        created = self._create_application(resume_id=resume_id)
        app_id = created["id"]

        # Reject non-JDxR AI tasks
        bad_task = self.client.post(
            f"/api/v1/applications/{app_id}/ai",
            json={"task": "resume_career_guidance"},
            headers=self.headers_a,
        )
        self.assertEqual(bad_task.status_code, 422)
        self.assertEqual(bad_task.json()["error"], "unsupported_ai_task")

        # Default disabled AI returns 200 with ai_status="disabled" and does not persist ai_insights
        disabled_res = self.client.post(
            f"/api/v1/applications/{app_id}/ai",
            json={"task": "jdxr_match_explanation"},
            headers=self.headers_a,
        )
        self.assertEqual(disabled_res.status_code, 200, disabled_res.text)
        self.assertEqual(disabled_res.json()["ai_status"], "disabled")
        detail = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a).json()
        self.assertIsNone(detail["ai_insights"])
        original_score = detail["match_score"]
        self.assertIsInstance(original_score, int)

        # Provider / enrichment error returns safe normalized error payload
        with patch.object(
            applications_route.application_service.ai_enrichment_service,
            "enrich_stored_resume_with_target_jd",
            side_effect=AIEnrichmentError(503, "provider_unavailable", "AI provider is temporarily unavailable."),
        ):
            err_res = self.client.post(
                f"/api/v1/applications/{app_id}/ai",
                json={"task": "jdxr_gap_explanation"},
                headers=self.headers_a,
            )
            self.assertEqual(err_res.status_code, 503)
            self.assertEqual(err_res.json()["error"], "provider_unavailable")

        # Grounding failure returns grounding_failed and does NOT persist ai_insights
        grounding_result = AIOrchestrationResult(
            request_id=str(uuid.uuid4()),
            flow_type=FlowType.JDXR,
            session_id=resume_id,
            context_hash="b" * 64,
            ai_status=AIResponseStatus.GROUNDING_FAILED,
            deterministic_result={"score": 99},
            ai=None,
            error_code="grounding_failed",
        )
        with patch.object(
            applications_route.application_service.ai_enrichment_service,
            "enrich_stored_resume_with_target_jd",
            return_value=grounding_result,
        ):
            gf_res = self.client.post(
                f"/api/v1/applications/{app_id}/ai",
                json={"task": "jdxr_interview_guidance"},
                headers=self.headers_a,
            )
            self.assertEqual(gf_res.status_code, 200)
            self.assertEqual(gf_res.json()["ai_status"], "grounding_failed")
        detail = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a).json()
        self.assertIsNone(detail["ai_insights"])
        self.assertEqual(detail["match_score"], original_score)

        # Complete grounded response persists ai_insights without overwriting match_score
        complete_result = AIOrchestrationResult(
            request_id=str(uuid.uuid4()),
            flow_type=FlowType.JDXR,
            session_id=resume_id,
            context_hash="c" * 64,
            ai_status=AIResponseStatus.COMPLETE,
            deterministic_result={"score": 12},
            ai=AIResponse(
                status=AIResponseStatus.COMPLETE,
                summary="Evidence shows strong FastAPI and PostgreSQL alignment.",
                strengths=[AIInsight(text="Verified FastAPI experience.", evidence_reference_ids=["RESUME-SKILL-001"])],
                interview_actions=[AIAction(text="Review PostgreSQL indexing tradeoffs.", evidence_reference_ids=["JD-SKILL-001"])],
            ),
        )
        with patch.object(
            applications_route.application_service.ai_enrichment_service,
            "enrich_stored_resume_with_target_jd",
            return_value=complete_result,
        ):
            ok_res = self.client.post(
                f"/api/v1/applications/{app_id}/ai",
                json={"task": "jdxr_interview_guidance"},
                headers=self.headers_a,
            )
            self.assertEqual(ok_res.status_code, 200)
            self.assertEqual(ok_res.json()["ai_status"], "complete")

        detail = self.client.get(f"/api/v1/applications/{app_id}", headers=self.headers_a).json()
        self.assertEqual(detail["match_score"], original_score)
        self.assertIn("jdxr_interview_guidance", detail["ai_insights"])
        self.assertEqual(
            detail["ai_insights"]["jdxr_interview_guidance"]["ai"]["summary"],
            "Evidence shows strong FastAPI and PostgreSQL alignment.",
        )

        # Cooldown guard returns 429 when orchestrator is enabled
        with patch.object(applications_route.application_service.ai_enrichment_service.orchestrator, "enabled", True):
            with patch.object(
                applications_route.application_service.ai_enrichment_service,
                "enrich_stored_resume_with_target_jd",
                return_value=complete_result,
            ):
                first = self.client.post(
                    f"/api/v1/applications/{app_id}/ai",
                    json={"task": "jdxr_resume_improvement"},
                    headers=self.headers_a,
                )
                second = self.client.post(
                    f"/api/v1/applications/{app_id}/ai",
                    json={"task": "jdxr_resume_improvement"},
                    headers=self.headers_a,
                )
                self.assertEqual(first.status_code, 200)
                self.assertEqual(second.status_code, 429)
                self.assertEqual(second.json()["error"], "ai_request_cooldown")

    def test_11_invalid_interview_details_and_malformed_id(self):
        res = self.client.post(
            "/api/v1/applications",
            json={
                "company": "Co",
                "job_title": "Dev",
                "interview_details": [{"round": "Screen", "unexpected": "nope"}],
            },
            headers=self.headers_a,
        )
        self.assertEqual(res.status_code, 422)

        bad_id = self.client.get("/api/v1/applications/not-a-uuid", headers=self.headers_a)
        self.assertEqual(bad_id.status_code, 404)

    def test_12_database_row_ownership_field_set_from_token(self):
        created = self._create_application()
        with self.TestingSessionLocal() as db:
            row = db.get(JobApplication, created["id"])
            self.assertIsNotNone(row)
            self.assertEqual(row.user_id, self.user_a_id)


if __name__ == "__main__":
    unittest.main()
