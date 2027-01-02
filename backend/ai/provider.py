"""Provider abstraction, Gemini adapter, and deterministic test provider."""

from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import json
import logging
import math
import os
import time
from typing import Any, Callable, Dict, Optional, Protocol, Tuple, runtime_checkable

import requests

from config.ai_config import (
    AIProviderConfig,
    MAX_OUTPUT_CHARS,
    build_gemini_generation_config,
    build_provider_endpoint_url,
    load_ai_config,
)

MAX_RETRY_BACKOFF_SECONDS = 2.0
MIN_RETRY_REMAINING_SECONDS = 5.0
MAX_PROVIDER_RESPONSE_BYTES = 1_048_576
logger = logging.getLogger("ai_career_advisor.ai")

from .contracts import AIAction, AIInsight, AIRequest, AIResponse, AIResponseStatus, AITaskType


class AIProviderError(RuntimeError):
    code = "provider_error"
    retryable = False


class AIProviderUnavailable(AIProviderError):
    code = "provider_unavailable"


class AIProviderTimeout(AIProviderError):
    code = "provider_timeout"
    retryable = True


class AIProviderRateLimited(AIProviderError):
    code = "provider_rate_limited"
    retryable = True


class AIProviderQuotaExhausted(AIProviderRateLimited):
    code = "provider_quota_exhausted"
    retryable = False


class AIProviderInvalidResponse(AIProviderError):
    code = "provider_invalid_response"


class AIProviderConfigurationError(AIProviderError):
    code = "provider_configuration_error"


def emit_ai_diagnostic(
    event: str,
    *,
    correlation_id: Optional[str] = None,
    provider: Optional[str] = None,
    model: Optional[str] = None,
    http_status: Optional[int] = None,
    duration_ms: Optional[float] = None,
    attempt: Optional[int] = None,
    error_category: Optional[str] = None,
    timeout_type: Optional[str] = None,
    rate_limit_category: Optional[str] = None,
    finish_reason: Optional[str] = None,
    thoughts_tokens: Optional[int] = None,
    output_tokens: Optional[int] = None,
    level: int = logging.WARNING,
) -> None:
    """Emit strictly allowlisted AI diagnostic metadata (never secrets or PII)."""
    record: Dict[str, Any] = {"event": event}
    fields = (
        ("correlation_id", correlation_id),
        ("provider", provider),
        ("model", model),
        ("http_status", http_status),
        ("duration_ms", round(duration_ms, 1) if duration_ms is not None else None),
        ("attempt", attempt),
        ("error_category", error_category),
        ("timeout_type", timeout_type),
        ("rate_limit_category", rate_limit_category),
        ("finish_reason", finish_reason),
        ("thoughts_tokens", thoughts_tokens),
        ("output_tokens", output_tokens),
    )
    for key, value in fields:
        if value is not None:
            record[key] = value
    logger.log(level, "%s", json.dumps(record, sort_keys=True, separators=(",", ":")))


def _get_header_case_insensitive(response: Any, name: str) -> Optional[str]:
    headers = getattr(response, "headers", None)
    if headers is None:
        return None
    target = name.casefold()
    if isinstance(headers, dict):
        for k, v in headers.items():
            if isinstance(k, str) and k.casefold() == target and v is not None:
                return str(v).strip()
        return None
    if hasattr(headers, "get"):
        val = headers.get(name)
        if val is not None:
            return str(val).strip()
    return None


def _parse_retry_after_seconds(raw_value: Optional[str]) -> Optional[float]:
    """Parse RFC 9110 Retry-After (delay-seconds or HTTP-date) without shortening valid delays."""
    if not raw_value:
        return None
    text = raw_value.strip()
    if not text:
        return None
    try:
        seconds = float(text)
    except ValueError:
        seconds = None
    if seconds is not None:
        if not math.isfinite(seconds):
            return None
        return max(seconds, 0.0)
    try:
        retry_dt = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        return None
    if retry_dt.tzinfo is None:
        retry_dt = retry_dt.replace(tzinfo=timezone.utc)
    delta = (retry_dt - datetime.now(timezone.utc)).total_seconds()
    return max(delta, 0.0)


def _retry_delay_from_response(response: Any, attempt: int) -> float:
    """Return provider Retry-After delay unmodified, or capped backoff if absent/invalid."""
    parsed = _parse_retry_after_seconds(_get_header_case_insensitive(response, "Retry-After"))
    if parsed is not None:
        return parsed
    return min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)


def _tighten_response_socket_timeout(response: Any, remaining_seconds: float) -> None:
    """Best-effort tighten underlying socket read timeout for real requests/urllib3 streams."""
    timeout_val = max(0.05, remaining_seconds)
    try:
        raw = getattr(response, "raw", None)
        fp = getattr(raw, "_fp", None)
        inner = getattr(fp, "fp", None)
        sock = getattr(getattr(inner, "raw", None), "_sock", None) or getattr(inner, "_sock", None)
        if sock is not None and hasattr(sock, "settimeout"):
            sock.settimeout(timeout_val)
    except Exception:
        pass


def _consume_response_with_deadline(response: Any, deadline: float, max_bytes: int = MAX_PROVIDER_RESPONSE_BYTES) -> None:
    """Fully read a streaming requests.Response body while strictly honoring deadline."""
    if not isinstance(response, requests.Response):
        if time.monotonic() >= deadline:
            raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
        return

    chunks: list[bytes] = []
    total_bytes = 0
    try:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
        _tighten_response_socket_timeout(response, remaining)
        raw_stream = getattr(response, "raw", None)
        read1 = getattr(raw_stream, "read1", None)
        if callable(read1):
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
                _tighten_response_socket_timeout(response, remaining)
                raw_chunk = read1(8192, decode_content=True)
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
                if not isinstance(raw_chunk, (bytes, bytearray)) or not raw_chunk:
                    break
                chunk_bytes = bytes(raw_chunk)
                total_bytes += len(chunk_bytes)
                if total_bytes > max_bytes:
                    raise AIProviderInvalidResponse("AI provider response exceeded size limit.")
                chunks.append(chunk_bytes)
        else:
            for chunk in response.iter_content(chunk_size=1):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
                if not chunk:
                    continue
                total_bytes += len(chunk)
                if total_bytes > max_bytes:
                    raise AIProviderInvalidResponse("AI provider response exceeded size limit.")
                chunks.append(chunk)
                _tighten_response_socket_timeout(response, remaining)
        if time.monotonic() >= deadline:
            raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
        response._content = b"".join(chunks)
        response._content_consumed = True
    except (requests.Timeout, TimeoutError) as error:
        raise AIProviderTimeout("AI provider exceeded total timeout deadline.") from error
    except Exception as error:
        if type(error).__name__ in {"ReadTimeoutError", "TimeoutError"}:
            raise AIProviderTimeout("AI provider exceeded total timeout deadline.") from error
        raise
    finally:
        response.close()


def classify_gemini_http_error(status_code: int, response: Any) -> Tuple[str, Optional[str], bool]:
    """Classify a Gemini HTTP error into (error_category, rate_limit_category, retryable).

    Inspects response JSON strictly in memory; never returns or logs raw error messages.
    """
    err_status = ""
    err_message = ""
    try:
        payload = response.json()
        err = payload.get("error") if isinstance(payload, dict) else None
        if isinstance(err, dict):
            err_status = str(err.get("status") or "").upper()
            err_message = str(err.get("message") or "").casefold()
    except Exception:
        pass

    if status_code == 429:
        hard_quota_markers = (
            "exceeded your current quota",
            "billing",
            "limit: 0",
            "per day",
            "perday",
            "daily",
        )
        transient_markers = (
            "per minute",
            "perminute",
            "rate limit",
            "too many requests",
            "try again",
            "retry",
        )
        if any(marker in err_message for marker in hard_quota_markers):
            return "quota_exhausted", "quota_exhausted", False
        if any(marker in err_message for marker in transient_markers):
            return "rate_limited", "rate_limit", True
        if "quota exceeded" in err_message:
            return "quota_exhausted", "quota_exhausted", False
        return "rate_limited", "rate_limit", True
    if status_code >= 500:
        return "server_error", None, True
    if status_code == 401:
        return "authentication_failed", None, False
    if status_code == 403:
        return "permission_denied", None, False
    if status_code == 404:
        return "unsupported_model", None, False
    if status_code == 400:
        if "api_key_invalid" in err_status.casefold() or "api key not valid" in err_message:
            return "invalid_api_key", None, False
        return "invalid_request", None, False
    return "http_error", None, False


def _extract_gemini_text_and_meta(response: Any) -> Tuple[str, Dict[str, Any]]:
    """Extract non-thought text parts and safe numeric/enum metadata from Gemini JSON."""
    body = response.json()
    if not isinstance(body, dict):
        raise ValueError("response body must be a JSON object")

    raw_prompt_feedback = body.get("promptFeedback")
    prompt_feedback: Dict[str, Any] = raw_prompt_feedback if isinstance(raw_prompt_feedback, dict) else {}
    block_reason = prompt_feedback.get("blockReason")
    raw_usage = body.get("usageMetadata")
    usage: Dict[str, Any] = raw_usage if isinstance(raw_usage, dict) else {}
    thoughts_tokens = usage.get("thoughtsTokenCount") if isinstance(usage.get("thoughtsTokenCount"), int) else None
    output_tokens = usage.get("candidatesTokenCount") if isinstance(usage.get("candidatesTokenCount"), int) else None

    candidates = body.get("candidates") or []
    if not isinstance(candidates, list) or not candidates or not isinstance(candidates[0], dict):
        return "", {
            "finish_reason": str(block_reason) if block_reason else None,
            "thoughts_tokens": thoughts_tokens,
            "output_tokens": output_tokens,
            "error_category": "empty_response",
        }

    first_candidate = candidates[0]
    finish_reason = first_candidate.get("finishReason")
    finish_reason_str = str(finish_reason) if isinstance(finish_reason, str) and finish_reason else None
    raw_content = first_candidate.get("content")
    content: Dict[str, Any] = raw_content if isinstance(raw_content, dict) else {}
    parts = content.get("parts") or []

    # Gemini 3+ thinking models may emit thought=True parts ahead of JSON text.
    text_chunks: list[str] = []
    for part in parts:
        if isinstance(part, dict) and part.get("thought") is not True:
            part_text = part.get("text")
            if isinstance(part_text, str) and part_text:
                text_chunks.append(part_text)
    text = "".join(text_chunks)
    meta: Dict[str, Any] = {
        "finish_reason": finish_reason_str,
        "thoughts_tokens": thoughts_tokens,
        "output_tokens": output_tokens,
    }
    if finish_reason_str == "MAX_TOKENS":
        meta["error_category"] = "truncated_response"
    elif not text.strip():
        meta["error_category"] = "empty_response"
    return text, meta


def post_gemini_generate_content(
    payload: Dict[str, Any],
    config: AIProviderConfig,
    *,
    correlation_id: Optional[str] = None,
    post_fn: Optional[Callable[..., Any]] = None,
    sleep_fn: Optional[Callable[[float], None]] = None,
) -> Any:
    """Shared bounded Gemini REST POST with safe diagnostics and smart retries."""
    api_key = os.getenv(config.api_key_env_var, "").strip()
    if not api_key:
        emit_ai_diagnostic(
            "ai_provider_error",
            correlation_id=correlation_id,
            provider=config.provider_name,
            model=config.model_name,
            error_category="missing_credentials",
        )
        raise AIProviderConfigurationError("Configured AI provider credentials are unavailable.")

    url = build_provider_endpoint_url(config)
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    connect_timeout = min(max(float(getattr(config, "connect_timeout_seconds", 5.0)), 0.1), 15.0)
    read_timeout = max(float(config.timeout_seconds), 0.1)
    total_timeout = min(max(float(getattr(config, "total_timeout_seconds", 50.0)), 0.1), 60.0)
    retry_limit = max(0, min(int(config.retry_limit), 3))
    do_post = post_fn or requests.post
    do_sleep = sleep_fn or time.sleep
    deadline = time.monotonic() + total_timeout

    def _can_retry(attempt_idx: int, delay_seconds: float) -> bool:
        if attempt_idx >= retry_limit:
            return False
        remaining_after_sleep = deadline - time.monotonic() - delay_seconds
        return remaining_after_sleep >= MIN_RETRY_REMAINING_SECONDS

    for attempt in range(retry_limit + 1):
        started = time.monotonic()
        remaining = deadline - started
        if remaining <= 0:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=0.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="total_deadline",
            )
            raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
        attempt_timeout = (min(connect_timeout, remaining), min(read_timeout, remaining))
        try:
            response = do_post(
                url,
                headers=headers,
                json=payload,
                timeout=attempt_timeout,
                stream=True,
            )
        except requests.ConnectTimeout as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="connect",
            )
            delay = min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)
            if _can_retry(attempt, delay):
                do_sleep(delay)
                continue
            raise AIProviderTimeout("AI provider connection timed out.") from error
        except requests.ReadTimeout as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="read",
            )
            delay = min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)
            if _can_retry(attempt, delay):
                do_sleep(delay)
                continue
            raise AIProviderTimeout("AI provider read timed out.") from error
        except requests.Timeout as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="timeout",
            )
            delay = min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)
            if _can_retry(attempt, delay):
                do_sleep(delay)
                continue
            raise AIProviderTimeout("AI provider request timed out.") from error
        except requests.ConnectionError as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="connection_error",
            )
            delay = min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)
            if _can_retry(attempt, delay):
                do_sleep(delay)
                continue
            raise AIProviderUnavailable("AI provider request failed.") from error
        except requests.RequestException as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category=type(error).__name__,
            )
            raise AIProviderUnavailable("AI provider request failed.") from error

        # Enforce end-to-end deadline across connection, body reading, and retry delays.
        try:
            _consume_response_with_deadline(response, deadline)
        except AIProviderTimeout:
            close_fn = getattr(response, "close", None)
            if callable(close_fn):
                close_fn()
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="total_deadline",
            )
            raise
        except requests.Timeout as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category="timeout",
                timeout_type="read",
            )
            delay = min(0.5 * (2 ** attempt), MAX_RETRY_BACKOFF_SECONDS)
            if _can_retry(attempt, delay):
                do_sleep(delay)
                continue
            raise AIProviderTimeout("AI provider read timed out.") from error
        except requests.RequestException as error:
            emit_ai_diagnostic(
                "ai_provider_error",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                duration_ms=(time.monotonic() - started) * 1000.0,
                attempt=attempt + 1,
                error_category=type(error).__name__,
            )
            raise AIProviderUnavailable("AI provider request failed.") from error

        duration_ms = (time.monotonic() - started) * 1000.0
        status_code = int(getattr(response, "status_code", 0) or 0)
        if 200 <= status_code < 300:
            emit_ai_diagnostic(
                "ai_provider_response",
                correlation_id=correlation_id,
                provider=config.provider_name,
                model=config.model_name,
                http_status=status_code,
                duration_ms=duration_ms,
                attempt=attempt + 1,
                level=logging.INFO,
            )
            return response

        error_category, rate_limit_category, retryable = classify_gemini_http_error(status_code, response)
        emit_ai_diagnostic(
            "ai_provider_error",
            correlation_id=correlation_id,
            provider=config.provider_name,
            model=config.model_name,
            http_status=status_code,
            duration_ms=duration_ms,
            attempt=attempt + 1,
            error_category=error_category,
            rate_limit_category=rate_limit_category,
        )
        delay = _retry_delay_from_response(response, attempt)
        if retryable and _can_retry(attempt, delay):
            do_sleep(delay)
            if time.monotonic() >= deadline:
                raise AIProviderTimeout("AI provider exceeded total timeout deadline.")
            continue
        if error_category == "quota_exhausted":
            raise AIProviderQuotaExhausted("AI provider quota exhausted.")
        if status_code == 429:
            raise AIProviderRateLimited("AI provider rate limit reached.")
        if status_code >= 500:
            raise AIProviderUnavailable("AI provider is temporarily unavailable.")
        raise AIProviderUnavailable("AI provider rejected the request.")

    raise AIProviderUnavailable("AI provider request failed.")


@runtime_checkable
class AIProvider(Protocol):
    """Provider contract used by the orchestrator and service layer."""

    def generate(self, request: AIRequest) -> AIResponse:
        raise NotImplementedError

    def provider_name(self) -> str:
        raise NotImplementedError

    def model_name(self) -> str:
        raise NotImplementedError


class NullAIProvider:
    """Provider used when AI is disabled or no safe provider is configured."""

    def provider_name(self) -> str:
        return "null"

    def model_name(self) -> str:
        return "disabled"

    def generate(self, request: AIRequest) -> AIResponse:
        return AIResponse(
            status=AIResponseStatus.UNAVAILABLE,
            summary="AI enrichment is not enabled.",
            confidence_notes=["No configured provider is available for this request."],
            refusal_or_abstention_reason="No external AI provider is configured.",
        )


class MockAIProvider:
    """Deterministic provider for tests and local UI verification."""

    def __init__(self, model: str = "mock-phase3c"):
        self._model = model

    def provider_name(self) -> str:
        return "mock"

    def model_name(self) -> str:
        return self._model

    def generate(self, request: AIRequest) -> AIResponse:
        if request.task in {AITaskType.RESUME_IMPROVEMENT, AITaskType.JDXR_RESUME_IMPROVEMENT}:
            return self._generate_improvements(request)

        evidence_ids = [item.evidence_id for item in request.context.evidence_registry]
        knowledge_ids = [item.knowledge_id for item in request.context.retrieved_knowledge]
        if not evidence_ids and not knowledge_ids:
            return AIResponse(
                status=AIResponseStatus.ABSTAINED,
                summary="",
                confidence_notes=["The deterministic context contains no explainable evidence."],
                refusal_or_abstention_reason="Insufficient grounded evidence for AI enrichment.",
            )

        first_evidence = evidence_ids[:1]
        first_knowledge = knowledge_ids[:1]
        return AIResponse(
            status=AIResponseStatus.COMPLETE,
            summary="This guidance is grounded in the verified deterministic context.",
            strengths=[
                AIInsight(
                    text="The response is anchored to registered resume or job evidence.",
                    evidence_reference_ids=first_evidence,
                )
            ] if first_evidence else [],
            learning_actions=[
                AIAction(
                    text=f"Review {request.context.retrieved_knowledge[0].title} as general domain guidance.",
                    knowledge_reference_ids=first_knowledge,
                )
            ] if first_knowledge else [],
            evidence_references=first_evidence,
            knowledge_references=first_knowledge,
            confidence_notes=["Generated by the deterministic mock provider."],
        )

    def _generate_improvements(self, request: AIRequest) -> AIResponse:
        facts = request.context.deterministic.get("improvement_facts") or {}
        opportunities = facts.get("opportunities") or []
        knowledge_ids = [item.knowledge_id for item in request.context.retrieved_knowledge]
        items = []
        for opportunity in opportunities[:6]:
            evidence_ids = list(opportunity.get("evidence_reference_ids") or [])
            item_knowledge_ids = knowledge_ids[:1] if opportunity.get("action_type") == "LEARN" else []
            if not evidence_ids and not item_knowledge_ids:
                continue
            items.append({
                "improvement_id": opportunity["improvement_id"],
                "category": opportunity["category"],
                "priority": opportunity["priority"],
                "title": opportunity["title"],
                "problem": opportunity["problem"],
                "recommendation": opportunity["recommendation"],
                "evidence_reference_ids": evidence_ids,
                "knowledge_reference_ids": item_knowledge_ids,
                "action_type": opportunity["action_type"],
                "fact_status": opportunity["fact_status"],
            })
        if not items:
            return AIResponse(
                status=AIResponseStatus.ABSTAINED,
                confidence_notes=["No safely grounded improvement opportunity was available."],
                refusal_or_abstention_reason="Insufficient deterministic evidence for an improvement recommendation.",
            )
        return AIResponse(
            status=AIResponseStatus.COMPLETE,
            summary="These improvement suggestions are limited to deterministic resume and job evidence.",
            improvements=items,
            evidence_references=sorted({ref for item in items for ref in item["evidence_reference_ids"]}),
            knowledge_references=sorted({ref for item in items for ref in item["knowledge_reference_ids"]}),
            confidence_notes=["Generated by the deterministic mock provider."],
        )


class GeminiProvider:
    """Minimal Gemini REST adapter using server-side environment credentials."""

    def __init__(self, config: AIProviderConfig):
        self.config = config

    def provider_name(self) -> str:
        return "gemini"

    def model_name(self) -> str:
        return self.config.model_name

    def generate(self, request: AIRequest) -> AIResponse:
        payload = {
            "system_instruction": {
                "parts": [{"text": request.prompt.system_policy}],
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [{"text": self._render_prompt(request)}],
                }
            ],
            "generationConfig": build_gemini_generation_config(self.config),
        }
        response = post_gemini_generate_content(
            payload,
            self.config,
            correlation_id=request.request_id,
            post_fn=requests.post,
        )
        return self._parse_response(response, correlation_id=request.request_id)

    def _retry_delay(self, response: Any, attempt: int) -> float:
        return _retry_delay_from_response(response, attempt)

    def _render_prompt(self, request: AIRequest) -> str:
        package = {
            "task": request.task.value,
            "structured_context": request.prompt.structured_context,
            "evidence_registry": [item.model_dump(mode="json") for item in request.prompt.evidence_registry],
            "knowledge_references": [item.model_dump(mode="json") for item in request.prompt.knowledge_references],
            "task_instructions": request.prompt.task_instructions,
            "output_schema": request.prompt.output_schema,
            "prompt_version": request.prompt.prompt_version,
        }
        return json.dumps(package, sort_keys=True, ensure_ascii=True, separators=(",", ":"))

    def _parse_response(self, response: Any, *, correlation_id: Optional[str] = None) -> AIResponse:
        meta: Dict[str, Any] = {}
        try:
            text, meta = _extract_gemini_text_and_meta(response)
            if meta.get("error_category") == "truncated_response":
                raise ValueError("response truncated at MAX_TOKENS")
            if not isinstance(text, str) or not text.strip() or text.lstrip().startswith("```"):
                raise ValueError("response did not contain strict JSON text")
            if len(text) > MAX_OUTPUT_CHARS:
                raise ValueError("response exceeded maximum allowed size")
            decoded = json.loads(text)
            if not isinstance(decoded, dict):
                raise ValueError("response JSON must be an object")
            return AIResponse.model_validate(decoded)
        except Exception as error:
            if isinstance(error, AIProviderError):
                raise
            emit_ai_diagnostic(
                "ai_response_parse_error",
                correlation_id=correlation_id,
                provider=self.provider_name(),
                model=self.model_name(),
                error_category=meta.get("error_category") or "response_parse_failed",
                finish_reason=meta.get("finish_reason"),
                thoughts_tokens=meta.get("thoughts_tokens"),
                output_tokens=meta.get("output_tokens"),
            )
            raise AIProviderInvalidResponse("AI provider returned malformed structured JSON.") from error


def build_configured_provider(config: AIProviderConfig | None = None) -> AIProvider:
    """Create a provider from config without importing provider details elsewhere."""

    config = config or load_ai_config()
    if not config.enabled:
        return NullAIProvider()
    if config.provider_name == "mock":
        return MockAIProvider(model=config.model_name)
    if config.provider_name == "gemini":
        if not os.getenv(config.api_key_env_var, "").strip():
            return NullAIProvider()
        return GeminiProvider(config)
    return NullAIProvider()


def normalize_provider_error(error: Exception) -> AIProviderError:
    """Convert an unexpected provider exception into a safe internal error."""
    if isinstance(error, AIProviderError):
        return error
    return AIProviderUnavailable("AI provider failed without a normalized error.")
