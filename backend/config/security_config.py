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
