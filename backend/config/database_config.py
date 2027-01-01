"""Database configuration with local-only SQLite fallback.

In staging/production environments (APP_ENV/ENVIRONMENT/ENV in staging|production|prod
or RENDER=true), DATABASE_URL must be explicitly set to a PostgreSQL URL and SQLite
fallback is refused.
"""

from dataclasses import dataclass, field
import os


DEFAULT_LOCAL_DATABASE_URL = "sqlite:///./uploads/phase4a.db"
DEPLOYED_ENVIRONMENTS = frozenset({"staging", "production", "prod"})


def is_deployed_environment() -> bool:
    """Return True when running in staging or production."""
    for var in ("APP_ENV", "ENVIRONMENT", "ENV"):
        value = os.getenv(var, "").strip().lower()
        if value in DEPLOYED_ENVIRONMENTS:
            return True
    return os.getenv("RENDER", "").strip().lower() == "true"


@dataclass(frozen=True)
class DatabaseConfig:
    url: str = field(default=DEFAULT_LOCAL_DATABASE_URL, repr=False)
    echo: bool = False


def load_database_config() -> DatabaseConfig:
    deployed = is_deployed_environment()
    raw_url = os.getenv("DATABASE_URL", "").strip()
    if not raw_url:
        if deployed:
            raise RuntimeError(
                "DATABASE_URL must be configured in staging/production environments; "
                "SQLite fallback is disabled."
            )
        url = DEFAULT_LOCAL_DATABASE_URL
    else:
        url = raw_url

    if url.startswith("postgres://"):
        url = "postgresql+psycopg://" + url[len("postgres://") :]
    elif url.startswith("postgresql://") and "+psycopg" not in url:
        url = "postgresql+psycopg://" + url[len("postgresql://") :]

    if deployed and url.lower().startswith("sqlite"):
        raise RuntimeError(
            "SQLite DATABASE_URL is rejected in staging/production environments. "
            "Configure a PostgreSQL connection string."
        )

    return DatabaseConfig(
        url=url,
        echo=os.getenv("DATABASE_ECHO", "false").strip().lower() in {"1", "true", "yes"},
    )
