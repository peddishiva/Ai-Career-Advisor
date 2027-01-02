"""P1.2/P3 regression tests for resume UUID guards, active_task cooldown keys, and cleanup logging."""

from datetime import datetime, timedelta, timezone
import logging
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

backend_path = Path(__file__).resolve().parent.parent.parent / "backend"
sys.path.insert(0, str(backend_path))

from ai.contracts import AIResponseStatus  # noqa: E402
from api.v1 import resumes as resumes_api  # noqa: E402
from auth.dependencies import get_auth_verifier  # noqa: E402
from auth.jwt_verifier import JWTVerifier  # noqa: E402
from config.auth_config import AuthConfig  # noqa: E402
from db.base import Base  # noqa: E402
from db.models import Resume, ResumeAnalysis  # noqa: E402
from db.session import get_db  # noqa: E402
from main import app  # noqa: E402
from services.ai_request_guard import AIRequestGuard  # noqa: E402


class TestP12ResumeUUIDAndAuthGuards(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.priv = ec.generate_private_key(ec.SECP256R1())
        cls.cfg = AuthConfig(
            issuer="https://p12-test.supabase.co/auth/v1",
            audience="authenticated",
            jwks_url="https://p12-test.supabase.co/auth/v1/.well-known/jwks.json",
            algorithms=("ES256",),
        )
        cls.verifier = JWTVerifier(config=cls.cfg, signing_key_resolver=lambda _t: cls.priv.public_key())

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.engine = create_engine(
            f"sqlite:///{Path(self.tmp.name) / 'p12.db'}",
            connect_args={"check_same_thread": False},
        )
        Base.metadata.create_all(self.engine)
        self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False)

        def override_db():
            db = self.SessionLocal()
            try:
                yield db
            finally:
                db.close()

        app.dependency_overrides[get_auth_verifier] = lambda: self.verifier
        app.dependency_overrides[get_db] = override_db
        self.client = TestClient(app)

        now = datetime.now(timezone.utc)
        token = jwt.encode(
            {
                "sub": "11111111-1111-4111-8111-111111111111",
                "iss": self.cfg.issuer,
                "aud": self.cfg.audience,
                "iat": int(now.timestamp()),
                "exp": int((now + timedelta(minutes=10)).timestamp()),
            },
            self.priv,
            algorithm="ES256",
        )
        self.headers = {"Authorization": f"Bearer {token}"}

    def tearDown(self):
        app.dependency_overrides.clear()
        self.client.close()
        self.engine.dispose()
        self.tmp.cleanup()

    def test_malformed_and_hyphen_resume_ids_return_404_instead_of_500(self):
        bad_ids = ["not-a-uuid", "------------------------------------"]
        for bad_id in bad_ids:
            self.assertEqual(404, self.client.get(f"/api/v1/resumes/{bad_id}", headers=self.headers).status_code)
            self.assertEqual(404, self.client.get(f"/api/v1/resumes/{bad_id}/download", headers=self.headers).status_code)
            self.assertEqual(404, self.client.delete(f"/api/v1/resumes/{bad_id}", headers=self.headers).status_code)
            self.assertEqual(404, self.client.post(f"/api/v1/resumes/{bad_id}/activate", headers=self.headers).status_code)
            self.assertEqual(404, self.client.post(f"/api/v1/resumes/{bad_id}/ai", headers=self.headers).status_code)
            self.assertEqual(404, self.client.post(f"/api/v1/resumes/{bad_id}/ai/improvements", headers=self.headers).status_code)
            self.assertEqual(404, self.client.get(f"/api/v1/resumes/{bad_id}/ai", headers=self.headers).status_code)

    def _seed_resume_and_analysis(self) -> str:
        user_id = "11111111-1111-4111-8111-111111111111"
        resume_id = str(uuid.uuid4())
        with self.SessionLocal() as db:
            resume = Resume(
                id=resume_id,
                user_id=user_id,
                filename="cv.pdf",
                file_type="pdf",
                file_size_bytes=128,
                content_hash="abc123",
                storage_path=f"users/{user_id}/resumes/{resume_id}.pdf",
                is_active=True,
            )
            analysis = ResumeAnalysis(
                resume_id=resume_id,
                user_id=user_id,
                analysis_data={"overall_insights": {"fit_score": 70}},
            )
            db.add(resume)
            db.add(analysis)
            db.commit()
        return resume_id

    def test_delete_resume_logs_sanitized_warning_when_cleanup_failure_write_fails(self):
        resume_id = self._seed_resume_and_analysis()
        failing_storage = Mock()
        failing_storage.delete.side_effect = RuntimeError("sensitive-storage-detail")
        app.dependency_overrides[resumes_api.get_storage_service] = lambda: failing_storage

        resumes_logger = logging.getLogger("api.v1.resumes")
        records: list[str] = []

        class _Capture(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record.getMessage())

        handler = _Capture(level=logging.WARNING)
        resumes_logger.addHandler(handler)
        try:
            with patch.object(
                resumes_api.resume_repository,
                "record_cleanup_failure",
                side_effect=RuntimeError("sensitive-db-detail"),
            ):
                res = self.client.delete(f"/api/v1/resumes/{resume_id}", headers=self.headers)
        finally:
            resumes_logger.removeHandler(handler)

        self.assertEqual(200, res.status_code)
        self.assertTrue(res.json()["success"])
        joined = "\n".join(records)
        self.assertIn("Failed to persist storage cleanup failure", joined)
        self.assertIn(resume_id, joined)
        self.assertIn("RuntimeError", joined)
        self.assertNotIn("sensitive-storage-detail", joined)
        self.assertNotIn("sensitive-db-detail", joined)

    def test_target_jd_ai_cooldown_keys_on_active_task(self):
        resume_id = self._seed_resume_and_analysis()
        fake_result = Mock()
        fake_result.ai_status = AIResponseStatus.UNAVAILABLE
        fake_result.ai = None
        fake_result.model_dump.return_value = {"ai_status": "unavailable"}

        guard = AIRequestGuard(cooldown_seconds=10.0)
        with patch.object(resumes_api, "ai_request_guard", guard), patch.object(
            resumes_api.ai_enrichment_service.orchestrator, "enabled", True
        ), patch.object(
            resumes_api.ai_enrichment_service,
            "enrich_stored_resume_with_target_jd",
            return_value=fake_result,
        ) as enrich:
            first = self.client.post(
                f"/api/v1/resumes/{resume_id}/ai",
                headers=self.headers,
                json={
                    "task": "resume_career_guidance",
                    "target_job_description": "Backend engineer with Python and PostgreSQL.",
                },
            )
            second = self.client.post(
                f"/api/v1/resumes/{resume_id}/ai",
                headers=self.headers,
                json={
                    "task": "jdxr_gap_explanation",
                    "target_job_description": "Backend engineer with Python and PostgreSQL.",
                },
            )

        self.assertEqual(200, first.status_code)
        self.assertEqual(429, second.status_code)
        self.assertIn("retry-after", {k.lower() for k in second.headers})
        self.assertEqual(1, enrich.call_count)


if __name__ == "__main__":
    unittest.main()
