"""Comprehensive staging-readiness, ES256 JWKS, AI resilience, migration & security tests."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch
import uuid

from cryptography.hazmat.primitives.asymmetric import ec
from docx import Document
from fastapi.testclient import TestClient
import jwt
import requests
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
SCRIPTS_DIR = REPO_ROOT / "scripts"
for entry in (str(BACKEND_DIR), str(SCRIPTS_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

from ai.contracts import (  # noqa: E402
    AIAction,
    AIInsight,
    AIOrchestrationResult,
    AIResponse,
    AIResponseStatus,
    AITaskType,
    DeterministicAIInput,
    FlowType,
)
from ai.orchestrator import AIOrchestrator  # noqa: E402
from ai.provider import (  # noqa: E402
    AIProviderInvalidResponse,
    AIProviderRateLimited,
    AIProviderTimeout,
    AIProviderUnavailable,
    GeminiProvider,
    MockAIProvider,
)
from api.v1 import applications as applications_route  # noqa: E402
from api.v1.resumes import get_storage_service  # noqa: E402
from auth.dependencies import get_auth_verifier  # noqa: E402
from auth.jwt_verifier import AuthenticationError, JWTVerifier  # noqa: E402
from config.ai_config import AIProviderConfig, MAX_OUTPUT_CHARS  # noqa: E402
from config.auth_config import AuthConfig  # noqa: E402
from config.database_config import DatabaseConfig, load_database_config  # noqa: E402
from config.security_config import load_allow_private_network_cors  # noqa: E402
from config.storage_config import (  # noqa: E402
    DEFAULT_MAX_OBJECT_BYTES,
    StorageConfig,
    load_storage_config,
)
from db.base import Base  # noqa: E402
from db.repositories import _sanitize_cleanup_error  # noqa: E402
from db.session import get_db  # noqa: E402
import db.session as session_module  # noqa: E402
from main import app  # noqa: E402
from routes import analysis as analysis_route  # noqa: E402
from routes import jobs as jobs_route  # noqa: E402
from routes import job_match as job_match_route  # noqa: E402
from routes import upload as upload_route  # noqa: E402
from services.ai_enrichment_service import AIEnrichmentService  # noqa: E402
from services.ai_request_guard import AIRequestGuard  # noqa: E402
from services.jdxr_session_service import JdxrSessionError, JdxrSessionService  # noqa: E402
from services.storage_service import LocalStorageAdapter  # noqa: E402
import supabase_post_migration_verify as post_verify  # noqa: E402
from utils.normalization import extract_matched_skills  # noqa: E402


SYNTHETIC_RESUME_TEXT = """
Alex Rivera
alex.rivera@example.invalid | +1 555-010-2048

SUMMARY
Backend Software Engineer with 4 years building Python, FastAPI, PostgreSQL, and Docker APIs.

TECHNICAL SKILLS
Python, FastAPI, SQL, PostgreSQL, Docker, Git, REST APIs, C++, C#, Go, JavaScript, React

PROFESSIONAL EXPERIENCE
Backend Engineer at Synthetic Labs | 2022 - Present
- Built FastAPI microservices and PostgreSQL schemas with automated testing.
- Containerized staging services with Docker and CI/CD pipelines.

EDUCATION
Bachelor of Science in Computer Science | State University | 2018 - 2022

PROJECTS
Career Readiness API
- Designed deterministic resume parsing and matching workflows using Python and FastAPI.
"""

SYNTHETIC_JD_TEXT = """Backend Software Engineer
Company: Example Cloud Corp
Location: Remote

Responsibilities:
- Build and maintain RESTful APIs in Python and FastAPI.
- Optimize PostgreSQL schemas and queries.

Requirements:
- Experience with Python, FastAPI, SQL, and PostgreSQL.
- Familiarity with Docker and automated testing.

Preferred:
- Experience with Kubernetes and AWS.
"""


def _make_docx(text: str = SYNTHETIC_RESUME_TEXT) -> bytes:
    doc = Document()
    for line in text.strip().splitlines():
        doc.add_paragraph(line.strip())
    buf = BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _load_migration_module(filename: str):
    path = BACKEND_DIR / "db" / "migrations" / "versions" / filename
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def _create_sqlite_engine(db_path: Path):
    engine = create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})

    @event.listens_for(engine, "connect")
    def _enable_fk(dbapi_connection, _record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    return engine


class TestES256JWKSAndConfigs(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ec_key_1 = ec.generate_private_key(ec.SECP256R1())
        cls.ec_key_2 = ec.generate_private_key(ec.SECP256R1())
        cls.issuer = "https://syn-proj.supabase.co/auth/v1"
        cls.config = AuthConfig(
            supabase_url="https://syn-proj.supabase.co",
            issuer=cls.issuer,
            audience="authenticated",
            jwks_url=f"{cls.issuer}/.well-known/jwks.json",
            algorithms=("ES256",),
        )

    def _sign_es256(self, sub: str, key=None, kid: str = "kid-1", **overrides) -> str:
        now = datetime.now(timezone.utc)
        claims = {
            "sub": sub,
            "iss": self.issuer,
            "aud": "authenticated",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(minutes=10)).timestamp()),
            "role": "authenticated",
        }
        claims.update(overrides)
        return jwt.encode(claims, key or self.ec_key_1, algorithm="ES256", headers={"kid": kid})

    def test_es256_jwks_verification_and_key_rotation(self):
        keys = {
            "kid-1": self.ec_key_1.public_key(),
            "kid-2": self.ec_key_2.public_key(),
        }

        class _FakeJWKClient:
            def get_signing_key_from_jwt(self, token: str):
                header = jwt.get_unverified_header(token)
                kid = header.get("kid")
                if kid not in keys:
                    raise jwt.PyJWKClientError("unknown kid")
                return keys[kid]

        verifier = JWTVerifier(config=self.config, jwks_client=_FakeJWKClient())
        u1 = verifier.verify_token(self._sign_es256("user-a", key=self.ec_key_1, kid="kid-1"))
        u2 = verifier.verify_token(self._sign_es256("user-b", key=self.ec_key_2, kid="kid-2"))
        self.assertEqual("user-a", u1.user_id)
        self.assertEqual("user-b", u2.user_id)

        # Wrong key for kid rejected
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(self._sign_es256("user-a", key=self.ec_key_2, kid="kid-1"))
        # Unknown kid rejected without leaking internals
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(self._sign_es256("user-a", kid="kid-missing"))
        # Wrong issuer/aud/expired rejected
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(self._sign_es256("user-a", iss="https://evil.example/auth/v1"))
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(self._sign_es256("user-a", aud="service_role"))
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(
                self._sign_es256("user-a", exp=int((datetime.now(timezone.utc) - timedelta(seconds=30)).timestamp()))
            )
        # HS256 algorithm confusion rejected when only ES256 is allowed
        hs_token = jwt.encode(
            {
                "sub": "attacker",
                "iss": self.issuer,
                "aud": "authenticated",
                "exp": int((datetime.now(timezone.utc) + timedelta(minutes=5)).timestamp()),
            },
            "0123456789abcdef0123456789abcdef",
            algorithm="HS256",
        )
        with self.assertRaises(AuthenticationError):
            verifier.verify_token(hs_token)

    def test_config_secrets_hidden_from_repr_and_sqlite_blocked_in_staging(self):
        secret_url = "postgresql+psycopg://u:TopSecretDbPw@db.invalid:5432/postgres?sslmode=require"
        self.assertNotIn("TopSecretDbPw", repr(DatabaseConfig(url=secret_url)))
        self.assertNotIn(
            "TopSecretRoleKey",
            repr(StorageConfig(supabase_service_role_key="TopSecretRoleKey")),
        )

        for env in ({"APP_ENV": "staging"}, {"APP_ENV": "production"}, {"RENDER": "true"}):
            with patch.dict(os.environ, env, clear=True):
                with self.assertRaises(RuntimeError):
                    load_database_config()
                self.assertFalse(load_allow_private_network_cors())
            with patch.dict(os.environ, {**env, "DATABASE_URL": "sqlite:///./local.db"}, clear=True):
                with self.assertRaises(RuntimeError):
                    load_database_config()

        with patch.dict(os.environ, {}, clear=True):
            local_cfg = load_database_config()
            self.assertTrue(local_cfg.url.startswith("sqlite:"))
            self.assertTrue(load_allow_private_network_cors())

        with patch.dict(os.environ, {"STORAGE_MAX_OBJECT_BYTES": "999999999"}, clear=True):
            self.assertEqual(DEFAULT_MAX_OBJECT_BYTES, load_storage_config().max_object_bytes)
        with patch.dict(os.environ, {"STORAGE_MAX_OBJECT_BYTES": "not-an-int"}, clear=True):
            self.assertEqual(DEFAULT_MAX_OBJECT_BYTES, load_storage_config().max_object_bytes)

    def test_sanitize_cleanup_error_redacts_psycopg_urls(self):
        msg = "failed postgresql+psycopg://postgres.ref:SuperPw@aws-0.invalid:5432/postgres?sslmode=require"
        cleaned = _sanitize_cleanup_error(msg)
        self.assertNotIn("SuperPw", cleaned)
        self.assertNotIn("aws-0.invalid", cleaned)
        self.assertIn("[REDACTED_DATABASE_URL]", cleaned)


class TestAIResilienceAndGuards(unittest.TestCase):
    def test_ai_request_guard_does_not_reset_cooldown_on_rejected_call(self):
        guard = AIRequestGuard(cooldown_seconds=10.0, max_entries=2)
        with patch("services.ai_request_guard.time.monotonic", side_effect=[100.0, 105.0, 111.0]):
            self.assertTrue(guard.allow("f", "u1", "t", "h"))
            self.assertFalse(guard.allow("f", "u1", "t", "h"))
            self.assertTrue(guard.allow("f", "u1", "t", "h"))
        with patch("services.ai_request_guard.time.monotonic", side_effect=[200.0, 201.0, 202.0]):
            self.assertTrue(guard.allow("f", "a", "t", "h"))
            self.assertTrue(guard.allow("f", "b", "t", "h"))
            self.assertTrue(guard.allow("f", "c", "t", "h"))
            self.assertLessEqual(len(guard._last_requests), 2)

    def test_gemini_provider_retry_backoff_and_output_size_cap(self):
        config = AIProviderConfig(
            enabled=True,
            provider_name="gemini",
            model_name="gemini-3.8-flash",
            retry_limit=2,
            timeout_seconds=5.0,
            api_key_env_var="SYN_GEMINI_KEY",
        )
        provider = GeminiProvider(config)
        orchestrator = AIOrchestrator(provider=MockAIProvider(), enabled=True)
        source = DeterministicAIInput(
            flow_type=FlowType.RESUME_ANALYSIS,
            session_id=str(uuid.uuid4()),
            resume_id=str(uuid.uuid4()),
            deterministic_result_hash="a" * 64,
            deterministic_facts={"parsed_resume": {"skills": ["Python"]}, "analysis": {}},
            task=AITaskType.RESUME_CAREER_GUIDANCE,
        )
        context = orchestrator.context_builder.build(source)
        prompt = orchestrator.prompt_builder.build(context, source.task)
        from ai.contracts import AIRequest

        req = AIRequest(
            request_id=str(uuid.uuid4()),
            flow_type=source.flow_type,
            session_id=source.session_id,
            resume_id=source.resume_id,
            task=source.task,
            context=context,
            prompt=prompt,
        )

        # Retry 429 then succeed
        r_429 = Mock(status_code=429, headers={"Retry-After": "0"})
        r_ok = Mock(status_code=200, headers={})
        r_ok.json.return_value = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps(
                                    {
                                        "status": "complete",
                                        "summary": "Python strength verified.",
                                        "evidence_references": ["RESUME-SKILL-001"],
                                    }
                                )
                            }
                        ]
                    }
                }
            ]
        }
        with (
            patch.dict(os.environ, {"SYN_GEMINI_KEY": "syn-never-leak-key"}, clear=False),
            patch("ai.provider.requests.post", side_effect=[r_429, r_ok]) as post,
            patch("ai.provider.time.sleep") as mock_sleep,
        ):
            res = provider.generate(req)
        self.assertEqual(AIResponseStatus.COMPLETE, res.status)
        self.assertEqual(2, post.call_count)
        mock_sleep.assert_called_once()

        # ConnectionError retries then raises AIProviderUnavailable cleanly
        with (
            patch.dict(os.environ, {"SYN_GEMINI_KEY": "syn-never-leak-key"}, clear=False),
            patch("ai.provider.requests.post", side_effect=requests.ConnectionError("secret reset")),
            patch("ai.provider.time.sleep"),
        ):
            with self.assertRaises(AIProviderUnavailable) as ctx:
                provider.generate(req)
        self.assertNotIn("syn-never-leak-key", str(ctx.exception))
        self.assertNotIn("secret reset", str(ctx.exception))

        # Oversized JSON payload rejected before json.loads
        r_huge = Mock(status_code=200, headers={})
        r_huge.json.return_value = {
            "candidates": [{"content": {"parts": [{"text": "x" * (MAX_OUTPUT_CHARS + 10)}]}}]
        }
        with (
            patch.dict(os.environ, {"SYN_GEMINI_KEY": "syn-never-leak-key"}, clear=False),
            patch("ai.provider.requests.post", return_value=r_huge),
        ):
            with self.assertRaises(AIProviderInvalidResponse):
                provider.generate(req)

        # Persistent 429 raises AIProviderRateLimited; Timeout raises AIProviderTimeout
        with (
            patch.dict(os.environ, {"SYN_GEMINI_KEY": "syn-never-leak-key"}, clear=False),
            patch("ai.provider.requests.post", return_value=Mock(status_code=429, headers={})),
            patch("ai.provider.time.sleep"),
        ):
            with self.assertRaises(AIProviderRateLimited):
                provider.generate(req)
        with (
            patch.dict(os.environ, {"SYN_GEMINI_KEY": "syn-never-leak-key"}, clear=False),
            patch("ai.provider.requests.post", side_effect=requests.Timeout("slow")),
            patch("ai.provider.time.sleep"),
        ):
            with self.assertRaises(AIProviderTimeout):
                provider.generate(req)

    def test_jobs_recommendations_rate_limit_and_output_cap(self):
        jobs_route.ai_request_guard._last_requests.clear()
        r_ok = Mock(status_code=200, headers={})
        r_ok.json.return_value = {
            "candidates": [
                {
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps(
                                    [
                                        {
                                            "title": "API Engineer",
                                            "company": "SynthCo",
                                            "location": "Remote",
                                            "salary": "N/A",
                                            "description": "Build APIs",
                                        }
                                    ]
                                )
                            }
                        ]
                    }
                }
            ]
        }
        with (
            patch.dict(
                os.environ,
                {"AI_ENABLED": "true", "AI_PROVIDER": "gemini", "GEMINI_API_KEY": "syn-key"},
                clear=False,
            ),
            patch("routes.jobs.requests.post", return_value=r_ok),
        ):
            first = asyncio.run(jobs_route.get_job_recommendations(query="Backend", location="Remote"))
            second = asyncio.run(jobs_route.get_job_recommendations(query="Backend", location="Remote"))
        self.assertEqual(200, first.status_code)
        self.assertEqual(429, second.status_code)

        with self.assertRaises(jobs_route.JobRecommendationError):
            jobs_route.parse_gemini_response("[" + ("a" * (MAX_OUTPUT_CHARS + 5)) + "]")


class TestMigrationsAndPostVerifyOffline(unittest.TestCase):
    def test_single_alembic_head_is_0009(self):
        self.assertEqual("0009_revoke_anon_table_grants", post_verify.expected_alembic_head())

    def test_migration_0007_pg15_and_pg14_and_0008_sql(self):
        m7 = _load_migration_module("0007_job_app_resume_owner_fk.py")
        m8 = _load_migration_module("0008_lock_cleanup_job_grants.py")

        for version_num, expected_fragment in (
            (160000, "ON DELETE SET NULL (resume_id)"),
            (140000, "CREATE TRIGGER trg_job_applications_resume_owner"),
        ):
            statements: list[str] = []
            bind = MagicMock()
            bind.dialect.name = "postgresql"
            bind.execute.return_value.scalar_one.return_value = str(version_num)
            with (
                patch.object(m7.op, "get_bind", return_value=bind),
                patch.object(m7.op, "execute", side_effect=lambda sql: statements.append(str(sql))),
            ):
                m7.upgrade()
            joined = "\n".join(statements)
            self.assertIn("job_applications contains resume_id references missing", joined)
            self.assertIn(expected_fragment, joined)

        revoked: list[str] = []
        bind_pg = MagicMock()
        bind_pg.dialect.name = "postgresql"
        with (
            patch.object(m8.op, "get_bind", return_value=bind_pg),
            patch.object(m8.op, "execute", side_effect=lambda sql: revoked.append(str(sql))),
        ):
            m8.upgrade()
        self.assertTrue(
            any("REVOKE INSERT, UPDATE, DELETE ON TABLE public.storage_cleanup_jobs FROM authenticated" in s for s in revoked)
        )

    def test_post_migration_evaluator_detects_pass_and_security_gaps(self):
        all_tables = {t: True for t in ("profiles", "resumes", "resume_analyses", "storage_cleanup_jobs", "job_applications")}
        all_grants = {
            t: {"SELECT", "INSERT", "UPDATE", "DELETE"}
            for t in ("profiles", "resumes", "resume_analyses", "job_applications")
        }
        all_grants["storage_cleanup_jobs"] = {"SELECT"}
        all_constraints = (
            set(post_verify.EXPECTED_AUTH_FKS.values())
            | set(post_verify.EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS)
            | {
                "fk_resume_analyses_resume_user",
                "fk_job_applications_resume_user",
            }
        )
        passing = post_verify.evaluate_post_migration_state(
            expected_head="0008_lock_cleanup_job_grants",
            alembic_revs=["0008_lock_cleanup_job_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
        )
        self.assertTrue(all(item["passed"] for item in passing), passing)

        # Fail when RLS disabled, cleanup write grant present, and ownership FK missing
        bad_tables = dict(all_tables, resumes=False)
        bad_grants = dict(all_grants, storage_cleanup_jobs={"SELECT", "DELETE"})
        bad_constraints = all_constraints - {"fk_job_applications_resume_user"}
        failing = post_verify.evaluate_post_migration_state(
            expected_head="0008_lock_cleanup_job_grants",
            alembic_revs=["0006_create_job_applications"],
            rls_by_table=bad_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=bad_grants,
            constraints=bad_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
        )
        failed_names = {item["name"] for item in failing if not item["passed"]}
        self.assertEqual(
            {"alembic_head", "rls_enabled", "cleanup_queue_write_revoked", "job_applications_ownership_guard"},
            failed_names,
        )


class TestSecurityHeadersUploadsAndE2EJourney(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ec_key = ec.generate_private_key(ec.SECP256R1())
        cls.issuer = "https://e2e-syn.supabase.co/auth/v1"
        cls.config = AuthConfig(
            issuer=cls.issuer,
            audience="authenticated",
            jwks_url=f"{cls.issuer}/.well-known/jwks.json",
            algorithms=("ES256",),
        )
        cls.verifier = JWTVerifier(
            config=cls.config,
            signing_key_resolver=lambda _token: cls.ec_key.public_key(),
        )
        cls.docx_bytes = _make_docx()

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        temp_path = Path(self.temp_dir.name)
        self.engine = _create_sqlite_engine(temp_path / "e2e.db")
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        self.storage = LocalStorageAdapter(
            StorageConfig(local_root=temp_path / "private_storage"),
            signing_key=b"e2e-synthetic-signing-key-01234567",
        )
        self.anon_dir = temp_path / "anon_uploads"
        (self.anon_dir / "analysis").mkdir(parents=True, exist_ok=True)
        self.patches = [
            patch.object(upload_route, "UPLOAD_DIR", self.anon_dir),
            patch.object(upload_route, "ANALYSIS_DIR", self.anon_dir / "analysis"),
            patch.object(analysis_route, "ANALYSIS_DIR", self.anon_dir / "analysis"),
            patch.object(session_module, "SessionLocal", self.Session),
        ]
        for p in self.patches:
            p.start()

        def override_db():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        app.dependency_overrides[get_auth_verifier] = lambda: self.verifier
        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[get_storage_service] = lambda: self.storage
        applications_route.ai_request_guard._last_requests.clear()
        self.client = TestClient(app)
        self.user_a = str(uuid.uuid4())
        self.user_b = str(uuid.uuid4())
        self.headers_a = {"Authorization": f"Bearer {self._token(self.user_a)}"}
        self.headers_b = {"Authorization": f"Bearer {self._token(self.user_b)}"}

    def tearDown(self):
        app.dependency_overrides.clear()
        self.client.close()
        for p in reversed(self.patches):
            p.stop()
        self.engine.dispose()
        self.temp_dir.cleanup()

    def _token(self, sub: str) -> str:
        now = datetime.now(timezone.utc)
        return jwt.encode(
            {
                "sub": sub,
                "iss": self.issuer,
                "aud": "authenticated",
                "iat": int(now.timestamp()),
                "exp": int((now + timedelta(minutes=15)).timestamp()),
                "role": "authenticated",
            },
            self.ec_key,
            algorithm="ES256",
            headers={"kid": "e2e-kid"},
        )

    def test_security_headers_and_doc_rejected_and_canonical_mime_enforced(self):
        health = self.client.get("/health")
        self.assertEqual(200, health.status_code)
        self.assertEqual("nosniff", health.headers.get("x-content-type-options"))
        self.assertEqual("DENY", health.headers.get("x-frame-options"))
        self.assertEqual("no-referrer", health.headers.get("referrer-policy"))

        # .doc rejected cleanly across all upload entrypoints
        ole_bytes = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\x00" * 32
        r_v1 = self.client.post(
            "/api/v1/resumes",
            files={"file": ("legacy.doc", BytesIO(ole_bytes), "application/msword")},
            headers=self.headers_a,
        )
        self.assertEqual(400, r_v1.status_code)
        r_legacy = self.client.post(
            "/api/upload",
            files={"file": ("legacy.doc", BytesIO(ole_bytes), "application/msword")},
        )
        self.assertEqual(400, r_legacy.status_code)
        r_jm = self.client.post(
            "/api/job-match",
            data={"resume_id": str(uuid.uuid4())},
            files={"file": ("jd.doc", BytesIO(ole_bytes), "application/msword")},
        )
        self.assertEqual(400, r_jm.status_code)
        jdxr = JdxrSessionService(root_dir=Path(self.temp_dir.name) / "jdxr")
        sid = jdxr.create_session()["session_id"]
        fake_upload = MagicMock(filename="jd.doc")
        with self.assertRaises(JdxrSessionError) as ctx:
            jdxr.submit_jd_upload(sid, fake_upload)
        self.assertEqual(400, ctx.exception.status_code)

        # Spoofed MIME type is replaced with canonical DOCX MIME type
        res = self.client.post(
            "/api/v1/resumes",
            files={"file": ("cv.docx", BytesIO(self.docx_bytes), "text/html")},
            headers=self.headers_a,
        )
        self.assertEqual(201, res.status_code)
        resume_id = res.json()["file_id"]
        meta = self.storage.metadata(self.user_a, f"resumes/{resume_id}.docx")
        self.assertEqual(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            meta.content_type,
        )

    def test_canonical_uuid_rejects_36_hyphens(self):
        hyphens = "-" * 36
        self.assertEqual(404, self.client.get(f"/api/v1/applications/{hyphens}", headers=self.headers_a).status_code)
        self.assertEqual(404, self.client.get(f"/api/analysis?file_id={hyphens}").status_code)
        self.assertIsNone(AIEnrichmentService.FILE_ID_PATTERN.fullmatch(hyphens))
        self.assertIsNone(JdxrSessionService.SESSION_ID_PATTERN.fullmatch(hyphens))

    def test_all_eight_application_endpoints_cross_user_isolation_and_e2e_journey(self):
        # 1. Profile
        prof_a = self.client.patch("/api/v1/profile", json={"display_name": "Alex"}, headers=self.headers_a)
        self.assertEqual(200, prof_a.status_code)
        self.assertEqual("Alex", prof_a.json()["display_name"])

        # 2. Upload resumes for User A and User B
        res_a = self.client.post(
            "/api/v1/resumes",
            files={"file": ("alex.docx", BytesIO(self.docx_bytes), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            headers=self.headers_a,
        )
        res_b = self.client.post(
            "/api/v1/resumes",
            files={"file": ("bob.docx", BytesIO(self.docx_bytes), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            headers=self.headers_b,
        )
        self.assertEqual(201, res_a.status_code)
        self.assertEqual(201, res_b.status_code)
        resume_a = res_a.json()["file_id"]
        resume_b = res_b.json()["file_id"]

        # 3. Signed download URL works for owner
        dl_a = self.client.get(f"/api/v1/resumes/{resume_a}/download", headers=self.headers_a)
        self.assertEqual(200, dl_a.status_code)
        self.assertIn("signature=", dl_a.json()["download_url"])

        # 4. User A creates application (also verify cross-user resume_id rejected)
        cross_create = self.client.post(
            "/api/v1/applications",
            json={"company": "EvilCo", "job_title": "Eng", "resume_id": resume_b},
            headers=self.headers_a,
        )
        self.assertEqual(404, cross_create.status_code)

        created_a = self.client.post(
            "/api/v1/applications",
            json={
                "company": "Example Cloud",
                "job_title": "Backend Software Engineer",
                "job_description": SYNTHETIC_JD_TEXT,
                "resume_id": resume_a,
                "status": "saved",
            },
            headers=self.headers_a,
        )
        self.assertEqual(201, created_a.status_code)
        app_a = created_a.json()["id"]

        # 5. All 8 application endpoints deny User B access to User A's application / resume
        self.assertEqual(0, self.client.get("/api/v1/applications", headers=self.headers_b).json()["total"])
        self.assertEqual(0, self.client.get("/api/v1/applications/stats", headers=self.headers_b).json()["total"])
        self.assertEqual(404, self.client.get(f"/api/v1/applications/{app_a}", headers=self.headers_b).status_code)
        self.assertEqual(404, self.client.patch(f"/api/v1/applications/{app_a}", json={"notes": "hijack"}, headers=self.headers_b).status_code)
        self.assertEqual(404, self.client.delete(f"/api/v1/applications/{app_a}", headers=self.headers_b).status_code)
        self.assertEqual(404, self.client.post(f"/api/v1/applications/{app_a}/match", json={"resume_id": resume_b}, headers=self.headers_b).status_code)
        self.assertEqual(404, self.client.post(f"/api/v1/applications/{app_a}/ai", json={"task": "jdxr_match_explanation", "resume_id": resume_b}, headers=self.headers_b).status_code)
        # User A also cannot override match/ai with User B's resume_id
        self.assertEqual(422, self.client.post(f"/api/v1/applications/{app_a}/match", json={"resume_id": resume_b}, headers=self.headers_a).status_code)
        self.assertEqual(422, self.client.post(f"/api/v1/applications/{app_a}/ai", json={"task": "jdxr_match_explanation", "resume_id": resume_b}, headers=self.headers_a).status_code)

        # 6. User A runs deterministic match + mocked grounded AI + status transition + cleanup
        matched = self.client.post(f"/api/v1/applications/{app_a}/match", headers=self.headers_a)
        self.assertEqual(200, matched.status_code, matched.text)
        match_score = matched.json()["application"]["match_score"]
        self.assertIsInstance(match_score, int)

        mocked_ai = AIOrchestrationResult(
            request_id=str(uuid.uuid4()),
            flow_type=FlowType.JDXR,
            session_id=resume_a,
            context_hash="d" * 64,
            ai_status=AIResponseStatus.COMPLETE,
            deterministic_result={"score": 1},
            ai=AIResponse(
                status=AIResponseStatus.COMPLETE,
                summary="Mocked grounded summary.",
                strengths=[AIInsight(text="Strong FastAPI alignment.", evidence_reference_ids=["RESUME-SKILL-001"])],
                interview_actions=[AIAction(text="Review PostgreSQL indexing.", evidence_reference_ids=["JD-SKILL-001"])],
            ),
        )
        with patch.object(
            applications_route.application_service.ai_enrichment_service,
            "enrich_stored_resume_with_target_jd",
            return_value=mocked_ai,
        ):
            ai_res = self.client.post(
                f"/api/v1/applications/{app_a}/ai",
                json={"task": "jdxr_match_explanation"},
                headers=self.headers_a,
            )
        self.assertEqual(200, ai_res.status_code)
        self.assertEqual("complete", ai_res.json()["ai_status"])

        patched = self.client.patch(
            f"/api/v1/applications/{app_a}",
            json={"status": "applied"},
            headers=self.headers_a,
        )
        self.assertEqual(200, patched.status_code)
        self.assertEqual("applied", patched.json()["status"])
        self.assertEqual(match_score, patched.json()["match_score"])
        self.assertIsNotNone(patched.json()["applied_at"])

        self.assertEqual(200, self.client.delete(f"/api/v1/applications/{app_a}", headers=self.headers_a).status_code)
        self.assertEqual(200, self.client.delete(f"/api/v1/resumes/{resume_a}", headers=self.headers_a).status_code)

    def test_skill_extraction_accuracy_regression(self):
        skills = extract_matched_skills(
            "Experienced with Python, FastAPI, PostgreSQL, C++, C#, Go, JavaScript, React, Docker, Kubernetes."
        )
        for expected in ("Python", "FastAPI", "PostgreSQL", "C++", "C#", "Go", "JavaScript", "React", "Docker", "Kubernetes"):
            self.assertIn(expected, skills)
        self.assertNotIn("Java", skills)


class TestDependencyAndDocumentSecurityMitigations(unittest.TestCase):
    def test_cryptography_meets_patched_version_and_es256_works(self):
        import cryptography
        from cryptography.hazmat.primitives.asymmetric import ec
        import jwt
        from datetime import datetime, timedelta, timezone

        parts = tuple(int(p) for p in cryptography.__version__.split(".")[:3])
        self.assertGreaterEqual(parts, (51, 0, 1))

        priv = ec.generate_private_key(ec.SECP256R1())
        cfg = AuthConfig(
            issuer="https://dep-check.supabase.co/auth/v1",
            audience="authenticated",
            jwks_url="https://dep-check.supabase.co/auth/v1/.well-known/jwks.json",
            algorithms=("ES256",),
        )
        verifier = JWTVerifier(config=cfg, signing_key_resolver=lambda _t: priv.public_key())
        now = datetime.now(timezone.utc)
        tok = jwt.encode(
            {
                "sub": "user-crypto-check",
                "iss": cfg.issuer,
                "aud": cfg.audience,
                "iat": int(now.timestamp()),
                "exp": int((now + timedelta(minutes=5)).timestamp()),
            },
            priv,
            algorithm="ES256",
        )
        self.assertEqual("user-crypto-check", verifier.verify_token(tok).user_id)

    def test_pillow_imagemath_disabled_and_pixel_limit_enforced(self):
        from PIL import Image, ImageMath
        from services.parser_service import MAX_PILLOW_IMAGE_PIXELS, apply_pillow_security_mitigations

        apply_pillow_security_mitigations()
        self.assertIsNotNone(Image.MAX_IMAGE_PIXELS)
        self.assertLessEqual(Image.MAX_IMAGE_PIXELS, MAX_PILLOW_IMAGE_PIXELS)

        crafted = Image.new("I", (1, 1))
        crafted.putpixel((0, 0), -2147483648)
        neg_one = Image.new("I", (1, 1))
        neg_one.putpixel((0, 0), -1)

        with self.assertRaises(RuntimeError):
            ImageMath.lambda_eval(lambda args: args["a"] % args["b"], a=crafted, b=neg_one)
        with self.assertRaises(RuntimeError):
            ImageMath.unsafe_eval("a % b", a=crafted, b=neg_one)

    def test_pdf_embedded_image_text_only_and_page_limit(self):
        from PIL import Image
        import pdfplumber
        from services.file_upload_service import InvalidUploadContentError
        from services.parser_service import MAX_PDF_PAGES, ResumeParser

        with tempfile.TemporaryDirectory() as td:
            img_pdf = Path(td) / "embedded.pdf"
            img = Image.new("RGB", (64, 64), color=(120, 140, 160))
            img.save(img_pdf, "PDF")

            parser = ResumeParser()
            with patch("PIL.ImageMath.lambda_eval", side_effect=AssertionError("ImageMath called")):
                text = parser.extract_text(str(img_pdf))
            self.assertIsInstance(text, str)

            # Confirm >MAX_PDF_PAGES PDFs are rejected as InvalidUploadContentError (HTTP 400).
            fake_pdf = Mock()
            fake_pdf.pages = [Mock() for _ in range(MAX_PDF_PAGES + 1)]
            fake_ctx = Mock()
            fake_ctx.__enter__ = Mock(return_value=fake_pdf)
            fake_ctx.__exit__ = Mock(return_value=False)
            with patch.object(pdfplumber, "open", return_value=fake_ctx):
                with self.assertRaises(InvalidUploadContentError):
                    parser.extract_text(str(img_pdf))

    def test_docx_embedded_tiff_safe_and_zip_bomb_symlink_rejected(self):
        import io
        import stat
        import zipfile
        from docx import Document
        from PIL import Image
        from services.file_upload_service import (
            InvalidUploadContentError,
            MAX_DOCUMENT_SINGLE_MEMBER_BYTES,
            validate_document_content,
        )
        from services.parser_service import ResumeParser

        with tempfile.TemporaryDirectory() as td:
            # 1. Valid DOCX carrying an embedded INT32_MIN mode-I TIFF parses safely without decoding media.
            base_docx = Path(td) / "base.docx"
            doc = Document()
            doc.add_paragraph("Candidate Name\nPython FastAPI Engineer")
            doc.save(base_docx)

            tiff_buf = io.BytesIO()
            crafted_tiff = Image.new("I", (2, 2))
            crafted_tiff.putpixel((0, 0), -2147483648)
            crafted_tiff.save(tiff_buf, format="TIFF")

            with_tiff = Path(td) / "with_tiff.docx"
            with zipfile.ZipFile(base_docx, "r") as zin, zipfile.ZipFile(with_tiff, "w") as zout:
                for item in zin.infolist():
                    zout.writestr(item, zin.read(item.filename))
                zout.writestr("word/media/crafted.tiff", tiff_buf.getvalue())

            validate_document_content(with_tiff, ".docx")
            extracted = ResumeParser().extract_text(str(with_tiff))
            self.assertIn("Python FastAPI Engineer", extracted)

            # 2. Single member exceeding MAX_DOCUMENT_SINGLE_MEMBER_BYTES is rejected.
            oversized_member = Path(td) / "oversized_member.docx"
            with zipfile.ZipFile(oversized_member, "w", compression=zipfile.ZIP_DEFLATED) as zout:
                zout.writestr("[Content_Types].xml", "<Types/>")
                zout.writestr("word/document.xml", "<w:document/>")
                zout.writestr("word/media/huge.bin", b"\x00" * (MAX_DOCUMENT_SINGLE_MEMBER_BYTES + 1024))
            with self.assertRaises(InvalidUploadContentError):
                validate_document_content(oversized_member, ".docx")

            # 3. Symlink entry inside DOCX archive is rejected.
            symlink_docx = Path(td) / "symlink.docx"
            with zipfile.ZipFile(symlink_docx, "w") as zout:
                zout.writestr("[Content_Types].xml", "<Types/>")
                zout.writestr("word/document.xml", "<w:document/>")
                info = zipfile.ZipInfo("word/media/link.tiff")
                info.external_attr = (stat.S_IFLNK | 0o777) << 16
                zout.writestr(info, "/etc/passwd")
            with self.assertRaises(InvalidUploadContentError):
                validate_document_content(symlink_docx, ".docx")


if __name__ == "__main__":
    unittest.main()
