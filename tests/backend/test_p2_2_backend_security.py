"""P2.2 regression tests for scoped HSTS and configurable OpenAPI/docs exposure."""

import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

backend_path = Path(__file__).resolve().parent.parent.parent / "backend"
sys.path.insert(0, str(backend_path))

from config.security_config import load_api_docs_enabled, load_hsts_header_value  # noqa: E402
from main import app  # noqa: E402


class TestP22BackendSecurity(unittest.TestCase):
    def test_hsts_disabled_locally_and_conservative_in_deployed_envs(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(load_hsts_header_value())

        for env in ({"APP_ENV": "staging"}, {"APP_ENV": "production"}, {"RENDER": "true"}):
            with patch.dict(os.environ, env, clear=True):
                value = load_hsts_header_value()
                self.assertEqual("max-age=31536000", value)
                assert value is not None
                self.assertNotIn("preload", value)
                self.assertNotIn("includeSubDomains", value)

        with patch.dict(os.environ, {"APP_ENV": "staging", "HSTS_MAX_AGE_SECONDS": "0"}, clear=True):
            self.assertIsNone(load_hsts_header_value())

        with patch.dict(os.environ, {"APP_ENV": "staging", "HSTS_MAX_AGE_SECONDS": "bad"}, clear=True):
            self.assertEqual("max-age=31536000", load_hsts_header_value())

    def test_hsts_middleware_only_emits_on_deployed_https(self):
        client = TestClient(app)
        try:
            with patch.dict(os.environ, {}, clear=True):
                local_res = client.get("/health", headers={"X-Forwarded-Proto": "https"})
                self.assertNotIn("strict-transport-security", {k.lower() for k in local_res.headers})

            with patch.dict(os.environ, {"APP_ENV": "staging"}, clear=True):
                plain_res = client.get("/health")
                self.assertNotIn("strict-transport-security", {k.lower() for k in plain_res.headers})

                https_res = client.get("/health", headers={"X-Forwarded-Proto": "https"})
                self.assertEqual("max-age=31536000", https_res.headers.get("strict-transport-security"))
                self.assertEqual("nosniff", https_res.headers.get("x-content-type-options"))
                self.assertEqual("DENY", https_res.headers.get("x-frame-options"))
                self.assertEqual("no-referrer", https_res.headers.get("referrer-policy"))
        finally:
            client.close()

    def test_api_docs_exposure_policy_and_route_suppression(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertTrue(load_api_docs_enabled())
        with patch.dict(os.environ, {"APP_ENV": "staging"}, clear=True):
            self.assertTrue(load_api_docs_enabled())
        with patch.dict(os.environ, {"APP_ENV": "production"}, clear=True):
            self.assertFalse(load_api_docs_enabled())
        with patch.dict(os.environ, {"APP_ENV": "production", "ENABLE_API_DOCS": "true"}, clear=True):
            self.assertTrue(load_api_docs_enabled())
        with patch.dict(os.environ, {"APP_ENV": "staging", "ENABLE_API_DOCS": "false"}, clear=True):
            self.assertFalse(load_api_docs_enabled())

        # Confirm FastAPI suppresses all doc routes when disabled.
        with patch.dict(os.environ, {"APP_ENV": "production"}, clear=True):
            docs_on = load_api_docs_enabled()
        prod_app = FastAPI(
            docs_url="/docs" if docs_on else None,
            redoc_url="/redoc" if docs_on else None,
            openapi_url="/openapi.json" if docs_on else None,
        )
        prod_client = TestClient(prod_app)
        try:
            for path in ("/docs", "/redoc", "/openapi.json"):
                self.assertEqual(404, prod_client.get(path).status_code)
        finally:
            prod_client.close()


if __name__ == "__main__":
    unittest.main()
