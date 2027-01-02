"""Deployment-safe security settings with conservative local defaults."""

import os
from urllib.parse import urlparse


from config.database_config import is_deployed_environment


DEFAULT_CORS_ORIGINS = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)
MAX_FILENAME_LENGTH = 180
JDXR_SESSION_RETENTION_SECONDS = 7 * 24 * 60 * 60
JDXR_TEMP_FILE_RETENTION_SECONDS = 24 * 60 * 60
JDXR_TEMP_FILE_SUFFIXES = frozenset({".part", ".partial", ".tmp", ".upload"})


def load_allow_private_network_cors() -> bool:
    """Disable Private Network Access CORS headers by default in staging/production."""
    raw_value = os.getenv("ALLOW_PRIVATE_NETWORK_CORS")
    if raw_value is not None and raw_value.strip():
        return raw_value.strip().lower() in {"1", "true", "yes", "on"}
    return not is_deployed_environment()


def load_hsts_header_value() -> str | None:
    """Return conservative HSTS header only for deployed HTTPS environments.

    Never applies in local development, and intentionally omits includeSubDomains
    and preload until domain ownership across all subdomains is explicitly verified.
    """
    if not is_deployed_environment():
        return None
    raw_max_age = os.getenv("HSTS_MAX_AGE_SECONDS", "31536000").strip()
    try:
        max_age = int(raw_max_age)
    except ValueError:
        max_age = 31536000
    if max_age <= 0:
        return None
    return f"max-age={max_age}"


def load_api_docs_enabled() -> bool:
    """Disable /docs, /redoc, and /openapi.json in production by default."""
    raw_value = os.getenv("ENABLE_API_DOCS")
    if raw_value is not None and raw_value.strip():
        return raw_value.strip().lower() in {"1", "true", "yes", "on"}
    app_env = (
        os.getenv("APP_ENV")
        or os.getenv("ENVIRONMENT")
        or os.getenv("ENV")
        or "development"
    ).strip().lower()
    return app_env not in {"production", "prod"}


def load_cors_origins() -> list[str]:
    """Load an explicit allowlist; never combine credentials with wildcard CORS."""
    raw_value = os.getenv("CORS_ALLOWED_ORIGINS", ",".join(DEFAULT_CORS_ORIGINS))
    origins = []
    for raw_origin in raw_value.split(","):
        origin = raw_origin.strip().rstrip("/")
        if not origin:
            continue
        parsed = urlparse(origin)
        if parsed.scheme in {"http", "https"} and parsed.netloc and origin not in origins:
            origins.append(origin)
    return origins or list(DEFAULT_CORS_ORIGINS)
