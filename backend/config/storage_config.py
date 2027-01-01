"""Provider-neutral private storage configuration."""

from dataclasses import dataclass, field
import os
from pathlib import Path

DEFAULT_MAX_OBJECT_BYTES = 5 * 1024 * 1024


def _parse_max_object_bytes(raw_value: str | None) -> int:
    if raw_value is None or not raw_value.strip():
        return DEFAULT_MAX_OBJECT_BYTES
    try:
        parsed = int(raw_value.strip())
    except ValueError:
        return DEFAULT_MAX_OBJECT_BYTES
    return max(1, min(parsed, DEFAULT_MAX_OBJECT_BYTES))


@dataclass(frozen=True)
class StorageConfig:
    provider: str = "local"
    local_root: Path = Path("uploads/private")
    supabase_url: str = ""
    supabase_service_role_key: str = field(default="", repr=False)
    supabase_bucket: str = "career-private"
    max_object_bytes: int = DEFAULT_MAX_OBJECT_BYTES


def load_storage_config() -> StorageConfig:
    return StorageConfig(
        provider=os.getenv("STORAGE_PROVIDER", "local").strip().lower() or "local",
        local_root=Path(os.getenv("LOCAL_STORAGE_ROOT", "uploads/private").strip() or "uploads/private"),
        supabase_url=os.getenv("SUPABASE_URL", "").strip().rstrip("/"),
        supabase_service_role_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip(),
        supabase_bucket=os.getenv("SUPABASE_STORAGE_BUCKET", "career-private").strip() or "career-private",
        max_object_bytes=_parse_max_object_bytes(os.getenv("STORAGE_MAX_OBJECT_BYTES")),
    )
