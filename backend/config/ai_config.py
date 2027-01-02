"""Centralized configuration for the optional AI enrichment boundary."""

import os
from dataclasses import dataclass
from typing import Dict, Tuple
from urllib.parse import quote


AI_ENABLED = False
SUPPORTED_FLOW_TYPES: Tuple[str, ...] = ("resume_analysis", "jdxr")

PROMPT_VERSION = "phase3d.prompt.v1"
AI_SCHEMA_VERSION = "phase3d.v1"

REDACT_PII_BY_DEFAULT = True
REDACT_CANDIDATE_NAME_BY_DEFAULT = True
REDACTED_CANDIDATE_LABEL = "Candidate"

MAX_CONTEXT_CHARS = 20_000
MAX_OUTPUT_CHARS = 12_000
# Default backend AI wall-clock ceiling (total_timeout_seconds) is 50s across attempts
# so warm retries finish fast and combined cold start (~35-40s) + retry fit inside
# frontend AI_API_TIMEOUT_MS (90s).
AI_CONNECT_TIMEOUT_SECONDS = 5.0
PROVIDER_TIMEOUT_SECONDS = 25.0
MAX_PROVIDER_TIMEOUT_SECONDS = 60.0
AI_TOTAL_TIMEOUT_SECONDS = 50.0
MAX_PROVIDER_RETRIES = 1
AI_PROVIDER_NAME = "gemini"
AI_MODEL_NAME = "gemini-3.8-flash"
AI_API_KEY_ENV_VAR = "GEMINI_API_KEY"
AI_MAX_OUTPUT_TOKENS = 4_096
AI_MAX_OUTPUT_TOKENS_LIMIT = 8_192
AI_TEMPERATURE = 0.2
AI_PROVIDER_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
AI_MAX_RETRIEVAL_RESULTS = 5
AI_REQUEST_COOLDOWN_SECONDS = 10.0
ALLOWED_GEMINI_THINKING_LEVELS: Tuple[str, ...] = ("low", "medium", "high")

# Cache behavior is intentionally declarative only. No cache is implemented
# until a later phase defines ownership, TTL, and invalidation rules.
CACHE_POLICY: Dict[str, object] = {
    "enabled": False,
    "scope_required": True,
    "ttl_seconds": None,
}


def _env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().casefold() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, minimum: int = 0) -> int:
    try:
        return max(int(os.getenv(name, str(default))), minimum)
    except (TypeError, ValueError):
        return default


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    try:
        return max(float(os.getenv(name, str(default))), minimum)
    except (TypeError, ValueError):
        return default


def _resolve_thinking_level(model_name: str) -> str | None:
    """Resolve safe thinkingLevel for Gemini 3+ models only.

    Note: gemini-3.8-flash enables thinking by default and rejects 'minimal'.
    Older Gemini models (e.g. 2.5) do not accept thinkingLevel, so leave None.
    """
    raw = os.getenv("AI_THINKING_LEVEL")
    if raw is not None:
        candidate = raw.strip().casefold()
        if candidate in {"none", "off", ""}:
            return None
        if candidate in ALLOWED_GEMINI_THINKING_LEVELS:
            return candidate
        return "low" if (model_name or "").strip().casefold().startswith("gemini-3") else None
    if (model_name or "").strip().casefold().startswith("gemini-3"):
        return "low"
    return None


@dataclass(frozen=True)
class AIProviderConfig:
    """Runtime provider settings loaded without ever exposing secret values."""

    enabled: bool = AI_ENABLED
    provider_name: str = AI_PROVIDER_NAME
    model_name: str = AI_MODEL_NAME
    timeout_seconds: float = PROVIDER_TIMEOUT_SECONDS
    connect_timeout_seconds: float = AI_CONNECT_TIMEOUT_SECONDS
    total_timeout_seconds: float = AI_TOTAL_TIMEOUT_SECONDS
    max_output_tokens: int = AI_MAX_OUTPUT_TOKENS
    retry_limit: int = MAX_PROVIDER_RETRIES
    temperature: float = AI_TEMPERATURE
    api_key_env_var: str = AI_API_KEY_ENV_VAR
    provider_url: str = AI_PROVIDER_URL
    thinking_level: str | None = None


def load_ai_config() -> AIProviderConfig:
    """Load optional AI settings from environment variables at runtime."""

    provider_name = os.getenv("AI_PROVIDER", AI_PROVIDER_NAME).strip().casefold() or AI_PROVIDER_NAME
    model_name = os.getenv("AI_MODEL", AI_MODEL_NAME).strip() or AI_MODEL_NAME
    api_key_env_var = os.getenv("AI_API_KEY_ENV_VAR", AI_API_KEY_ENV_VAR).strip() or AI_API_KEY_ENV_VAR
    provider_url = os.getenv("AI_PROVIDER_URL", AI_PROVIDER_URL).strip() or AI_PROVIDER_URL
    return AIProviderConfig(
        enabled=_env_bool("AI_ENABLED", AI_ENABLED),
        provider_name=provider_name,
        model_name=model_name,
        timeout_seconds=min(
            _env_float("AI_PROVIDER_TIMEOUT_SECONDS", PROVIDER_TIMEOUT_SECONDS, 0.1),
            MAX_PROVIDER_TIMEOUT_SECONDS,
        ),
        connect_timeout_seconds=min(
            _env_float("AI_CONNECT_TIMEOUT_SECONDS", AI_CONNECT_TIMEOUT_SECONDS, 0.1),
            15.0,
        ),
        total_timeout_seconds=min(
            _env_float("AI_TOTAL_TIMEOUT_SECONDS", AI_TOTAL_TIMEOUT_SECONDS, 5.0),
            60.0,
        ),
        max_output_tokens=min(
            _env_int("AI_MAX_OUTPUT_TOKENS", AI_MAX_OUTPUT_TOKENS, 1),
            AI_MAX_OUTPUT_TOKENS_LIMIT,
        ),
        retry_limit=min(_env_int("AI_MAX_RETRIES", MAX_PROVIDER_RETRIES, 0), 3),
        temperature=_env_float("AI_TEMPERATURE", AI_TEMPERATURE, 0.0),
        api_key_env_var=api_key_env_var,
        provider_url=provider_url,
        thinking_level=_resolve_thinking_level(model_name),
    )


def build_gemini_generation_config(
    config: AIProviderConfig,
    *,
    max_output_tokens: int | None = None,
    temperature: float | None = None,
) -> Dict[str, object]:
    """Build Gemini generationConfig consistently across all AI callers."""
    tokens = config.max_output_tokens if max_output_tokens is None else max_output_tokens
    gen_config: Dict[str, object] = {
        "temperature": config.temperature if temperature is None else temperature,
        "maxOutputTokens": max(1, min(int(tokens), AI_MAX_OUTPUT_TOKENS_LIMIT)),
        "responseMimeType": "application/json",
    }
    if config.thinking_level in ALLOWED_GEMINI_THINKING_LEVELS:
        gen_config["thinkingConfig"] = {"thinkingLevel": config.thinking_level}
    return gen_config


def build_provider_endpoint_url(config: AIProviderConfig) -> str:
    """Resolve the provider endpoint URL from centralized AI configuration."""

    model_name = (config.model_name or "").strip()
    if not model_name:
        raise ValueError("AI model name must be a non-empty string.")
    template = (config.provider_url or "").strip()
    if not template:
        raise ValueError("AI provider URL must be a non-empty string.")
    encoded_model = quote(model_name, safe="-_.")
    if "{model}" in template:
        return template.format(model=encoded_model)
    return template

