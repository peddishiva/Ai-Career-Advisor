"""P0 regression tests for Gemini 3+ compatibility, diagnostics, retries, and privacy."""

import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import requests

backend_path = Path(__file__).resolve().parent.parent.parent / "backend"
sys.path.insert(0, str(backend_path))

from ai.contracts import AIRequest, AITaskType, DeterministicAIInput, FlowType
from ai.context_builder import AIContextBuilder
from ai.orchestrator import AIOrchestrator
from ai.prompt_builder import PromptBuilder
from ai.provider import (
    AIProviderInvalidResponse,
    AIProviderQuotaExhausted,
    AIProviderRateLimited,
    AIProviderTimeout,
    AIProviderUnavailable,
    GeminiProvider,
    _retry_delay_from_response,
    post_gemini_generate_content,
)
from config.ai_config import AIProviderConfig, build_gemini_generation_config, load_ai_config
from routes import jobs as jobs_route


class _ListLogHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.records.append(self.format(record))


def _make_request() -> AIRequest:
    source = DeterministicAIInput(
        flow_type=FlowType.RESUME_ANALYSIS,
        session_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        deterministic_result_hash="hash-p0",
        deterministic_facts={
            "parsed_resume": {
                "name": "Sensitive Candidate Name",
                "email": "private-user@example.org",
                "skills": ["Python"],
                "experience": [],
            },
            "analysis": {"overall_insights": {"fit_score": 72}},
        },
        task=AITaskType.RESUME_EXPLANATION,
    )
    context = AIContextBuilder().build(
        source,
        retrieved_knowledge=[
            {
                "knowledge_id": "SKILL-PYTHON-001",
                "title": "Python",
                "category": "skill",
                "content": "Python guidance.",
                "source_id": "PYTHON-OFFICIAL",
                "source_title": "Python Documentation",
                "publisher": "Python Software Foundation",
                "url": "https://docs.python.org/3/",
                "source_version": "1.0.0",
                "knowledge_version": "1.0.0",
                "trust_level": "high",
            }
        ],
    )
    return AIRequest(
        request_id="req-corr-p0-001",
        flow_type=source.flow_type,
        session_id=source.session_id,
        resume_id=source.resume_id,
        task=source.task,
        context=context,
        prompt=PromptBuilder().build(context, source.task),
    )


def _mock_http(status_code: int, payload: dict | None = None, headers: dict | None = None) -> Mock:
    resp = Mock(status_code=status_code, headers=headers or {})
    resp.json.return_value = payload if payload is not None else {}
    return resp


class TestP0GeminiRemediation(unittest.TestCase):
    def setUp(self):
        self.request = _make_request()
        self.secret_key = "AIzaSYNTHETIC_SECRET_KEY_MUST_NEVER_LOG_12345"
        self.config = AIProviderConfig(
            enabled=True,
            provider_name="gemini",
            model_name="gemini-3.8-flash",
            timeout_seconds=25.0,
            connect_timeout_seconds=5.0,
            max_output_tokens=4096,
            retry_limit=1,
            temperature=0.2,
            api_key_env_var="P0_TEST_GEMINI_KEY",
            provider_url="https://example.invalid/v1beta/models/{model}:generateContent",
            thinking_level="low",
        )
        self.logger = logging.getLogger("ai_career_advisor.ai")
        self.handler = _ListLogHandler()
        self.old_level = self.logger.level
        self.logger.setLevel(logging.INFO)
        self.logger.addHandler(self.handler)

    def tearDown(self):
        self.logger.removeHandler(self.handler)
        self.logger.setLevel(self.old_level)

    def _assert_no_secrets_or_pii_logged(self):
        joined = "\n".join(self.handler.records)
        for forbidden in (
            self.secret_key,
            "Sensitive Candidate Name",
            "private-user@example.org",
            "x-goog-api-key",
            "raw_body_secret",
        ):
            self.assertNotIn(forbidden, joined)

    def test_defaults_and_thinking_level_scoping(self):
        with patch.dict(os.environ, {}, clear=True):
            cfg = load_ai_config()
        self.assertEqual("gemini-3.8-flash", cfg.model_name)
        self.assertEqual(25.0, cfg.timeout_seconds)
        self.assertEqual(5.0, cfg.connect_timeout_seconds)
        self.assertEqual(50.0, cfg.total_timeout_seconds)
        self.assertEqual(4096, cfg.max_output_tokens)
        self.assertEqual(1, cfg.retry_limit)
        self.assertEqual("low", cfg.thinking_level)
        gen = build_gemini_generation_config(cfg)
        self.assertEqual({"thinkingLevel": "low"}, gen["thinkingConfig"])

        # Older models (e.g. 2.5) must not receive Gemini 3 thinkingLevel by default.
        with patch.dict(os.environ, {"AI_MODEL": "gemini-2.5-flash"}, clear=True):
            old_cfg = load_ai_config()
        self.assertIsNone(old_cfg.thinking_level)
        self.assertNotIn("thinkingConfig", build_gemini_generation_config(old_cfg))

        # Invalid 'minimal' value on gemini-3.8-flash falls back to safe 'low'.
        with patch.dict(os.environ, {"AI_MODEL": "gemini-3.8-flash", "AI_THINKING_LEVEL": "minimal"}, clear=True):
            safe_cfg = load_ai_config()
        self.assertEqual("low", safe_cfg.thinking_level)

    def test_successful_generation_filters_thought_parts_and_joins_multipart_json(self):
        json_text = json.dumps({
            "status": "complete",
            "summary": "General Python guidance.",
            "knowledge_references": ["SKILL-PYTHON-001"],
            "confidence_notes": ["Mocked Gemini 3 response."],
        })
        split_at = len(json_text) // 2
        body = {
            "candidates": [
                {
                    "finishReason": "STOP",
                    "content": {
                        "parts": [
                            {"thought": True, "text": "Internal non-JSON reasoning..."},
                            {"thought": False, "text": json_text[:split_at]},
                            {"text": json_text[split_at:]},
                        ]
                    },
                }
            ],
            "usageMetadata": {"thoughtsTokenCount": 42, "candidatesTokenCount": 60},
        }
        provider = GeminiProvider(self.config)
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post", return_value=_mock_http(200, body)
        ) as post:
            result = provider.generate(self.request)
        self.assertEqual("complete", result.status.value)
        self.assertEqual((5.0, 25.0), post.call_args.kwargs["timeout"])
        self.assertEqual({"thinkingLevel": "low"}, post.call_args.kwargs["json"]["generationConfig"]["thinkingConfig"])
        self._assert_no_secrets_or_pii_logged()
        self.assertTrue(any('"http_status":200' in r and '"correlation_id":"req-corr-p0-001"' in r for r in self.handler.records))

    def test_jobs_endpoint_filters_thought_parts(self):
        jobs_json = json.dumps([
            {"title": "Python Engineer", "company": "Acme", "location": "Remote", "salary": "N/A", "description": "APIs"}
        ])
        body = {
            "candidates": [
                {
                    "finishReason": "STOP",
                    "content": {
                        "parts": [
                            {"thought": True, "text": "Thinking about roles..."},
                            {"text": jobs_json},
                        ]
                    },
                }
            ]
        }
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "routes.jobs.requests.post", return_value=_mock_http(200, body)
        ):
            jobs = asyncio.run(jobs_route.call_gemini_for_jobs("safe criteria", config=self.config))
        self.assertEqual(1, len(jobs))
        self.assertEqual("Python Engineer", jobs[0]["title"])
        self._assert_no_secrets_or_pii_logged()

    def test_permanent_http_errors_are_not_retried_and_classified(self):
        cases = [
            (400, {"error": {"status": "INVALID_ARGUMENT", "message": f"API key not valid raw_body_secret {self.secret_key}"}}, "invalid_api_key"),
            (403, {"error": {"status": "PERMISSION_DENIED", "message": "raw_body_secret"}}, "permission_denied"),
            (404, {"error": {"status": "NOT_FOUND", "message": "Model not found raw_body_secret"}}, "unsupported_model"),
            (400, {"error": {"status": "INVALID_ARGUMENT", "message": "Bad JSON field raw_body_secret"}}, "invalid_request"),
        ]
        provider = GeminiProvider(self.config)
        for status_code, payload, expected_category in cases:
            self.handler.records.clear()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
                "ai.provider.requests.post", return_value=_mock_http(status_code, payload)
            ) as post, patch("ai.provider.time.sleep"):
                with self.assertRaises(AIProviderUnavailable):
                    provider.generate(self.request)
            self.assertEqual(1, post.call_count, f"Permanent {expected_category} must not retry")
            self.assertTrue(any(f'"error_category":"{expected_category}"' in r for r in self.handler.records))
            self._assert_no_secrets_or_pii_logged()

    def test_transient_429_retries_while_quota_exhausted_fails_fast(self):
        provider = GeminiProvider(self.config)
        # Transient rate limit retries once
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post",
            return_value=_mock_http(429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": "Too many requests per minute"}}, {"Retry-After": "1"}),
        ) as post, patch("ai.provider.time.sleep") as sleeper:
            with self.assertRaises(AIProviderRateLimited):
                provider.generate(self.request)
        self.assertEqual(2, post.call_count)
        sleeper.assert_called_once()
        self.assertTrue(any('"rate_limit_category":"rate_limit"' in r for r in self.handler.records))

        # Exhausted daily quota must NOT retry
        self.handler.records.clear()
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post",
            return_value=_mock_http(429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": "You exceeded your current quota, limit: 0"}}),
        ) as post, patch("ai.provider.time.sleep") as sleeper:
            with self.assertRaises(AIProviderQuotaExhausted):
                provider.generate(self.request)
        self.assertEqual(1, post.call_count)
        sleeper.assert_not_called()
        self.assertTrue(any('"rate_limit_category":"quota_exhausted"' in r for r in self.handler.records))

        # Generic transient RESOURCE_EXHAUSTED wording (no daily/limit:0/billing) must retry once
        for transient_msg in (
            "Resource has been exhausted (e.g. check quota).",
            "Quota exceeded for quota metric 'Requests' per minute",
        ):
            self.handler.records.clear()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
                "ai.provider.requests.post",
                return_value=_mock_http(429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": transient_msg}}),
            ) as post, patch("ai.provider.time.sleep") as sleeper:
                with self.assertRaises(AIProviderRateLimited):
                    provider.generate(self.request)
            self.assertEqual(2, post.call_count, transient_msg)
            sleeper.assert_called_once()
            self.assertTrue(any('"rate_limit_category":"rate_limit"' in r for r in self.handler.records))

        # Hard daily quota must fail fast without retrying
        for exhausted_msg in (
            "Quota exceeded for quota metric 'Requests' per day",
            "Quota exceeded.",
        ):
            self.handler.records.clear()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
                "ai.provider.requests.post",
                return_value=_mock_http(429, {"error": {"status": "RESOURCE_EXHAUSTED", "message": exhausted_msg}}),
            ) as post, patch("ai.provider.time.sleep") as sleeper:
                with self.assertRaises(AIProviderQuotaExhausted):
                    provider.generate(self.request)
            self.assertEqual(1, post.call_count, exhausted_msg)
            sleeper.assert_not_called()
            self.assertTrue(any('"rate_limit_category":"quota_exhausted"' in r for r in self.handler.records))
        self._assert_no_secrets_or_pii_logged()

    def test_connect_timeout_read_timeout_and_5xx_retry_bounded(self):
        provider = GeminiProvider(self.config)
        for exc, expected_timeout in (
            (requests.ConnectTimeout("conn"), "connect"),
            (requests.ReadTimeout("read"), "read"),
        ):
            self.handler.records.clear()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
                "ai.provider.requests.post", side_effect=exc
            ) as post, patch("ai.provider.time.sleep"):
                with self.assertRaises(AIProviderTimeout):
                    provider.generate(self.request)
            self.assertEqual(2, post.call_count)
            self.assertTrue(any(f'"timeout_type":"{expected_timeout}"' in r for r in self.handler.records))

        self.handler.records.clear()
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post", return_value=_mock_http(503, {"error": {"message": "overloaded"}})
        ) as post, patch("ai.provider.time.sleep"):
            with self.assertRaises(AIProviderUnavailable):
                provider.generate(self.request)
        self.assertEqual(2, post.call_count)
        self.assertTrue(any('"error_category":"server_error"' in r for r in self.handler.records))
        self._assert_no_secrets_or_pii_logged()

    def test_empty_malformed_and_truncated_responses_log_diagnostics(self):
        provider = GeminiProvider(self.config)
        cases = [
            ({"promptFeedback": {"blockReason": "SAFETY"}, "candidates": []}, "empty_response"),
            ({"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "{bad-json"}]}}]}, "response_parse_failed"),
            (
                {
                    "candidates": [{"finishReason": "MAX_TOKENS", "content": {"parts": [{"text": '{"status":"complete","sum'}]}}],
                    "usageMetadata": {"thoughtsTokenCount": 900, "candidatesTokenCount": 100},
                },
                "truncated_response",
            ),
        ]
        for body, expected_category in cases:
            self.handler.records.clear()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
                "ai.provider.requests.post", return_value=_mock_http(200, body)
            ):
                with self.assertRaises(AIProviderInvalidResponse):
                    provider.generate(self.request)
            self.assertTrue(any(f'"error_category":"{expected_category}"' in r for r in self.handler.records), expected_category)
            self._assert_no_secrets_or_pii_logged()

    def test_grounding_failure_and_deterministic_fallback(self):
        bad_grounding_resp = _mock_http(
            200,
            {
                "candidates": [
                    {
                        "finishReason": "STOP",
                        "content": {
                            "parts": [
                                {
                                    "text": json.dumps({
                                        "status": "complete",
                                        "summary": "You are proficient in Kubernetes and Rust.",
                                        "evidence_references": ["EV-MISSING"],
                                    })
                                }
                            ]
                        },
                    }
                ]
            },
        )
        orchestrator = AIOrchestrator(provider=GeminiProvider(self.config), enabled=True, config=self.config)
        source = DeterministicAIInput(
            flow_type=FlowType.RESUME_ANALYSIS,
            session_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            resume_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            deterministic_result_hash="det-hash",
            deterministic_facts={"parsed_resume": {"skills": ["Python"], "experience": []}, "analysis": {"overall_insights": {"fit_score": 72}}},
            task=AITaskType.RESUME_EXPLANATION,
        )
        det = {"overall_insights": {"fit_score": 72}}
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post", return_value=bad_grounding_resp
        ):
            res = orchestrator.enrich(source, det)
        self.assertEqual("grounding_failed", res.ai_status.value)
        self.assertEqual(det, res.deterministic_result)
        self.assertTrue(any('"error_category":"grounding_failed"' in r for r in self.handler.records))

        # Provider timeout preserves deterministic result cleanly.
        self.handler.records.clear()
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.requests.post", side_effect=requests.ReadTimeout("slow")
        ), patch("ai.provider.time.sleep"):
            fallback = orchestrator.enrich(source, det)
        self.assertEqual("unavailable", fallback.ai_status.value)
        self.assertEqual("provider_timeout", fallback.error_code)
        self.assertEqual(det, fallback.deterministic_result)
        self._assert_no_secrets_or_pii_logged()

    def test_total_timeout_deadline_skips_retry_when_budget_exhausted_and_clamps_retry(self):
        cfg = AIProviderConfig(
            enabled=True,
            provider_name="gemini",
            model_name="gemini-3.8-flash",
            timeout_seconds=25.0,
            connect_timeout_seconds=5.0,
            total_timeout_seconds=50.0,
            retry_limit=2,
            api_key_env_var="P0_TEST_GEMINI_KEY",
            provider_url="https://example.invalid/v1beta/models/{model}:generateContent",
            thinking_level="low",
        )
        provider = GeminiProvider(cfg)

        # Case 1: Attempt 1 burns 46s of 50s deadline -> remaining after 0.5s backoff is 3.5s (< 5.0s) -> skip retry.
        clock = [100.0]

        def slow_timeout(*_args, **_kwargs):
            clock[0] += 46.0
            raise requests.ReadTimeout("slow")

        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.time.monotonic", side_effect=lambda: clock[0]
        ), patch("ai.provider.requests.post", side_effect=slow_timeout) as post, patch(
            "ai.provider.time.sleep"
        ) as sleeper:
            with self.assertRaises(AIProviderTimeout):
                provider.generate(self.request)
        self.assertEqual(1, post.call_count)
        sleeper.assert_not_called()

        # Case 2: Attempt 1 burns 35s with transient 503 -> Attempt 2 gets clamped read timeout <= 14.5s and succeeds.
        clock[0] = 200.0
        seen_timeouts: list[tuple[float, float]] = []
        ok_body = {
            "candidates": [
                {
                    "finishReason": "STOP",
                    "content": {
                        "parts": [
                            {
                                "text": json.dumps({
                                    "status": "complete",
                                    "summary": "Recovered on bounded retry.",
                                    "knowledge_references": ["SKILL-PYTHON-001"],
                                })
                            }
                        ]
                    },
                }
            ]
        }

        def flake_then_ok(*_args, **kwargs):
            seen_timeouts.append(kwargs["timeout"])
            if len(seen_timeouts) == 1:
                clock[0] += 35.0
                return _mock_http(503, {"error": {"message": "overloaded"}})
            clock[0] += 4.0
            return _mock_http(200, ok_body)

        def advance_sleep(delay: float):
            clock[0] += delay

        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.time.monotonic", side_effect=lambda: clock[0]
        ), patch("ai.provider.requests.post", side_effect=flake_then_ok), patch(
            "ai.provider.time.sleep", side_effect=advance_sleep
        ):
            recovered = provider.generate(self.request)
        self.assertEqual("complete", recovered.status.value)
        self.assertEqual((5.0, 25.0), seen_timeouts[0])
        self.assertLessEqual(seen_timeouts[1][1], 14.6)
        self.assertLessEqual(clock[0] - 200.0, 50.0)

    def test_200_response_after_deadline_is_rejected(self):
        cfg = AIProviderConfig(
            enabled=True,
            provider_name="gemini",
            model_name="gemini-3.8-flash",
            timeout_seconds=25.0,
            connect_timeout_seconds=5.0,
            total_timeout_seconds=10.0,
            retry_limit=1,
            api_key_env_var="P0_TEST_GEMINI_KEY",
            provider_url="https://example.invalid/v1beta/models/{model}:generateContent",
            thinking_level="low",
        )
        clock = [100.0]
        closed = [False]

        def slow_200(*_args, **_kwargs):
            clock[0] += 15.0  # Exceeds total_timeout_seconds=10.0
            resp = _mock_http(200, {"candidates": []})
            resp.close.side_effect = lambda: closed.__setitem__(0, True)
            return resp

        self.handler.records.clear()
        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False), patch(
            "ai.provider.time.monotonic", side_effect=lambda: clock[0]
        ):
            with self.assertRaises(AIProviderTimeout):
                post_gemini_generate_content({}, cfg, post_fn=slow_200)
        self.assertTrue(closed[0])
        self.assertTrue(any('"timeout_type":"total_deadline"' in r for r in self.handler.records))

    def test_slow_streaming_body_is_aborted_at_total_deadline(self):
        class _SlowStreamHandler(BaseHTTPRequestHandler):
            def do_POST(self):
                _ = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                try:
                    for _ in range(12):
                        self.wfile.write(b" ")
                        self.wfile.flush()
                        time.sleep(0.15)
                    self.wfile.write(b'{"candidates":[]}')
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass

            def log_message(self, format, *args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), _SlowStreamHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            cfg = AIProviderConfig(
                enabled=True,
                provider_name="gemini",
                model_name="gemini-3.8-flash",
                timeout_seconds=5.0,
                connect_timeout_seconds=2.0,
                total_timeout_seconds=0.55,
                retry_limit=0,
                api_key_env_var="P0_TEST_GEMINI_KEY",
                provider_url=f"http://127.0.0.1:{port}/{{model}}",
                thinking_level="low",
            )
            t0 = time.monotonic()
            with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False):
                with self.assertRaises(AIProviderTimeout):
                    post_gemini_generate_content({"contents": []}, cfg)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.35, f"Slow stream should abort near 0.55s, took {elapsed:.2f}s")
        finally:
            server.shutdown()
            server.server_close()

    def test_retry_after_is_respected_and_skips_when_exceeding_budget(self):
        # Valid delay-seconds (case-insensitive) must NOT be shortened to 2.0s
        self.assertEqual(15.0, _retry_delay_from_response(_mock_http(429, headers={"Retry-After": "15"}), 0))
        self.assertEqual(12.5, _retry_delay_from_response(_mock_http(429, headers={"retry-after": "12.5"}), 0))

        # Invalid/NaN Retry-After falls back safely to capped exponential backoff
        self.assertEqual(0.5, _retry_delay_from_response(_mock_http(429, headers={"Retry-After": "not-a-number"}), 0))
        self.assertEqual(0.5, _retry_delay_from_response(_mock_http(429, headers={"Retry-After": "NaN"}), 0))

        # HTTP-date Retry-After is parsed accurately (never shortened to 2.0s)
        future_date = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=18), usegmt=True)
        parsed_date_delay = _retry_delay_from_response(_mock_http(429, headers={"Retry-After": future_date}), 0)
        self.assertGreater(parsed_date_delay, 10.0)
        self.assertLessEqual(parsed_date_delay, 20.0)

        # Retry-After: 15 within 50s budget sleeps the FULL 15.0s and succeeds on retry
        ok_body = {
            "candidates": [
                {
                    "finishReason": "STOP",
                    "content": {"parts": [{"text": json.dumps({"status": "complete", "summary": "OK"})}]},
                }
            ]
        }
        sleeps: list[float] = []
        calls = [0]
        r429_15 = _mock_http(
            429,
            {"error": {"status": "RESOURCE_EXHAUSTED", "message": "Too many requests per minute"}},
            {"Retry-After": "15"},
        )

        def flaky_15(*_args, **_kwargs):
            calls[0] += 1
            return r429_15 if calls[0] == 1 else _mock_http(200, ok_body)

        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False):
            res = post_gemini_generate_content({}, self.config, post_fn=flaky_15, sleep_fn=sleeps.append)
        self.assertEqual(200, res.status_code)
        self.assertEqual([15.0], sleeps)

        # Retry-After: 60 (> 50s total budget) must NOT be shortened and must skip retry
        sleeps.clear()
        calls[0] = 0
        r429_60 = _mock_http(
            429,
            {"error": {"status": "RESOURCE_EXHAUSTED", "message": "Too many requests per minute"}},
            {"Retry-After": "60"},
        )

        def always_60(*_args, **_kwargs):
            calls[0] += 1
            return r429_60

        with patch.dict(os.environ, {"P0_TEST_GEMINI_KEY": self.secret_key}, clear=False):
            with self.assertRaises(AIProviderRateLimited):
                post_gemini_generate_content({}, self.config, post_fn=always_60, sleep_fn=sleeps.append)
        self.assertEqual(1, calls[0])
        self.assertEqual([], sleeps)


if __name__ == "__main__":
    unittest.main()
