#!/usr/bin/env python3
"""Read-only Supabase PostgreSQL migration preflight check.

Validates DATABASE_URL privately (without printing credentials or falling back
to SQLite), tests connectivity with SELECT 1, inspects existing public tables
for migration conflicts, and runs `alembic current`. Does NOT run migrations.
"""

from __future__ import annotations

import argparse
import getpass
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import parse_qsl, quote, quote_plus, unquote, unquote_plus, urlsplit

from dotenv import load_dotenv
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

REPO_ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = REPO_ROOT / "backend"
EXPECTED_TABLES = (
    "profiles",
    "resumes",
    "resume_analyses",
    "storage_cleanup_jobs",
    "job_applications",
)
_SENSITIVE_QUERY_KEY_PARTS = ("pass", "secret", "token", "key", "cred", "auth", "user")
_PERCENT_SEQ_RE = re.compile(r"%[0-9A-Fa-f]{2}")
_DATABASE_URI_RE = re.compile(
    r"\b(?:postgres(?:ql)?(?:\+[a-z0-9_]+)?://[^\s'\"<>]+"
    r"|[a-z][a-z0-9+.-]*://[^/\s'\"<>]*@[^\s'\"<>]+)",
    re.IGNORECASE,
)
_DSN_SECRET_RE = re.compile(
    r"(?i)\b(password|passwd|pwd|sslpassword|passfile|user|username)\s*=\s*"
    r"(?:'[^']*'|\"[^\"]*\"|[^\s,;)]+)"
)


def _normalize_url(raw_url: str) -> str:
    url = raw_url.strip()
    if url.startswith("postgres://"):
        return "postgresql+psycopg://" + url[len("postgres://") :]
    if url.startswith("postgresql://") and "+psycopg" not in url:
        return "postgresql+psycopg://" + url[len("postgresql://") :]
    return url


def _expand_secret_variants(value: str) -> set[str]:
    if not value:
        return set()
    bases = {value, unquote(value), unquote_plus(value)}
    variants = set(bases)
    for item in bases:
        if not item:
            continue
        variants.add(quote(item, safe=""))
        variants.add(quote_plus(item))
    expanded: set[str] = set()
    for item in variants:
        if not item:
            continue
        for candidate in (
            item,
            _PERCENT_SEQ_RE.sub(lambda m: m.group(0).lower(), item),
            _PERCENT_SEQ_RE.sub(lambda m: m.group(0).upper(), item),
        ):
            expanded.add(candidate)
            if "%" in candidate:
                expanded.add(candidate.replace("%", "%%"))
            if "\\" in candidate:
                expanded.add(candidate.replace("\\", "\\\\"))
    return {s for s in expanded if s}


def _collect_url_secrets(url: str) -> tuple[set[str], set[str], set[str]]:
    urls: set[str] = set()
    exact_secrets: set[str] = set()
    hosts: set[str] = set()
    stripped = (url or "").strip()
    if not stripped:
        return urls, exact_secrets, hosts

    urls.add(stripped)
    if "%" in stripped:
        urls.add(stripped.replace("%", "%%"))

    # Raw fallback extraction handles unencoded '@', '#', or '/' inside passwords
    # where standard URL parsers stop at the first delimiter.
    if "://" in stripped:
        after_scheme = stripped.split("://", 1)[1]
        if "@" in after_scheme:
            raw_userinfo, host_and_rest = after_scheme.rsplit("@", 1)
            exact_secrets.update(_expand_secret_variants(raw_userinfo))
            if ":" in raw_userinfo:
                raw_user, raw_pw = raw_userinfo.split(":", 1)
                exact_secrets.update(_expand_secret_variants(raw_user))
                exact_secrets.update(_expand_secret_variants(raw_pw))
            authority = re.split(r"[/?#]", host_and_rest, maxsplit=1)[0]
            if authority.startswith("[") and "]" in authority:
                raw_host = authority[1 : authority.index("]")]
            else:
                raw_host = authority.split(":", 1)[0]
            if raw_host:
                hosts.add(raw_host)
            if "?" in host_and_rest:
                raw_query = host_and_rest.split("?", 1)[1].split("#", 1)[0]
                for key, value in parse_qsl(raw_query, keep_blank_values=False):
                    if value and any(part in key.lower() for part in _SENSITIVE_QUERY_KEY_PARTS):
                        exact_secrets.update(_expand_secret_variants(value))

    try:
        split = urlsplit(stripped)
    except Exception:
        split = None
    if split is not None:
        if split.hostname:
            hosts.add(split.hostname)
        if "@" in split.netloc:
            userinfo = split.netloc.rsplit("@", 1)[0]
            exact_secrets.update(_expand_secret_variants(userinfo))
        if split.username:
            exact_secrets.update(_expand_secret_variants(split.username))
        if split.password:
            exact_secrets.update(_expand_secret_variants(split.password))
        if split.query:
            for key, value in parse_qsl(split.query, keep_blank_values=False):
                if value and any(part in key.lower() for part in _SENSITIVE_QUERY_KEY_PARTS):
                    exact_secrets.update(_expand_secret_variants(value))

    try:
        parsed = make_url(stripped)
    except Exception:
        parsed = None
    if parsed is not None:
        try:
            rendered = parsed.render_as_string(hide_password=False)
            if rendered:
                urls.add(rendered)
                if "%" in rendered:
                    urls.add(rendered.replace("%", "%%"))
        except Exception:
            pass
        if parsed.host:
            hosts.add(parsed.host)
        if parsed.username:
            exact_secrets.update(_expand_secret_variants(parsed.username))
        if parsed.password:
            exact_secrets.update(_expand_secret_variants(parsed.password))
        for key, value in parsed.query.items():
            values = value if isinstance(value, (list, tuple)) else (value,)
            if any(part in key.lower() for part in _SENSITIVE_QUERY_KEY_PARTS):
                for entry in values:
                    if entry:
                        exact_secrets.update(_expand_secret_variants(str(entry)))

    return urls, exact_secrets, hosts


def redact_database_secrets(text: str, raw_url: str = "", normalized_url: str = "") -> str:
    """Scrub raw URLs, encoded/decoded passwords, usernames, hosts, and DSN tokens."""
    if not text:
        return ""

    urls: set[str] = set()
    exact_secrets: set[str] = set()
    hosts: set[str] = set()
    for url in (raw_url, normalized_url):
        if not url:
            continue
        found_urls, found_secrets, found_hosts = _collect_url_secrets(url)
        urls.update(found_urls)
        exact_secrets.update(found_secrets)
        hosts.update(found_hosts)

    result = text
    for url in sorted(urls, key=len, reverse=True):
        result = result.replace(url, "[REDACTED_DATABASE_URL]")
    result = _DATABASE_URI_RE.sub("[REDACTED_DATABASE_URL]", result)
    for secret in sorted(exact_secrets, key=len, reverse=True):
        result = result.replace(secret, "***")
    for host in sorted(hosts, key=len, reverse=True):
        pattern = re.escape(host)
        if len(host) >= 4 or "." in host or ":" in host:
            result = re.sub(pattern, "***", result, flags=re.IGNORECASE)
        else:
            result = re.sub(rf"\b{pattern}\b", "***", result)
    result = _DSN_SECRET_RE.sub(r"\1=***", result)
    return result


def validate_database_url(raw_url: str) -> tuple[str, dict[str, object]]:
    """Reject missing, SQLite, non-5432, or non-SSL URLs without exposing secrets."""
    if not raw_url or not raw_url.strip():
        raise ValueError("DATABASE_URL is empty. Refusing to fall back to SQLite.")

    normalized = _normalize_url(raw_url)
    try:
        parsed = make_url(normalized)
    except Exception:
        raise ValueError("DATABASE_URL could not be parsed as a valid database URL.") from None

    if parsed.drivername.startswith("sqlite"):
        raise ValueError("SQLite URL rejected. Staging preflight requires PostgreSQL.")
    if parsed.drivername != "postgresql+psycopg":
        raise ValueError(
            "Unsupported driver. Expected PostgreSQL (postgresql+psycopg)."
        )
    if not parsed.host:
        raise ValueError("DATABASE_URL is missing a host.")
    if parsed.port == 6543:
        raise ValueError(
            "Port 6543 (Transaction pooler) is rejected for Alembic migrations. Use port 5432."
        )
    if parsed.port != 5432:
        raise ValueError(
            f"Port {parsed.port!r} rejected. Supabase Direct/Session pooler migrations require port 5432."
        )
    sslmode = str(parsed.query.get("sslmode", "")).strip().lower()
    if sslmode != "require":
        raise ValueError(
            "Missing or invalid sslmode parameter. Append '?sslmode=require' to DATABASE_URL."
        )
    if not parsed.database:
        raise ValueError("DATABASE_URL is missing a database name.")
    if not parsed.username or not parsed.password:
        raise ValueError("DATABASE_URL must include both username and password.")

    summary = {
        "driver": parsed.drivername,
        "port": parsed.port,
        "sslmode": sslmode,
        "database": parsed.database,
    }
    return normalized, summary


def _obtain_database_url(non_interactive: bool) -> str:
    load_dotenv(BACKEND_DIR / ".env")
    load_dotenv(REPO_ROOT / ".env")
    existing = os.getenv("DATABASE_URL", "").strip()
    if existing:
        return existing
    if non_interactive or not sys.stdin.isatty():
        raise ValueError(
            "DATABASE_URL is not set and no interactive terminal is available. "
            "Run this script directly in your terminal or set DATABASE_URL privately."
        )
    entered = getpass.getpass(
        "Enter Supabase Session Pooler DATABASE_URL (port 5432, ?sslmode=require; input hidden): "
    )
    return entered.strip()


def _run_read_only_checks(normalized_url: str, raw_url: str = "") -> int:
    engine = None
    try:
        engine = create_engine(
            normalized_url,
            poolclass=NullPool,
            connect_args={"connect_timeout": 10},
        )
        with engine.connect() as conn:
            result = conn.execute(text("SELECT 1")).scalar_one()
            print(f"Connection test (SELECT 1): PASS (result={result})")

            tables = [
                row[0]
                for row in conn.execute(
                    text(
                        """
                        SELECT tablename
                        FROM pg_tables
                        WHERE schemaname = 'public'
                        ORDER BY tablename
                        """
                    )
                ).fetchall()
            ]
            print(f"Existing public tables ({len(tables)}): {', '.join(tables) if tables else '(none)'}")

            conflicts = [t for t in EXPECTED_TABLES if t in tables]
            if conflicts:
                print(f"Potential migration conflicts: {', '.join(conflicts)}")
            else:
                print("Potential migration conflicts: NONE (fresh public schema for app tables)")

            if "alembic_version" in tables:
                revs = [
                    row[0]
                    for row in conn.execute(
                        text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
                    ).fetchall()
                ]
                print(f"alembic_version rows: {', '.join(revs) if revs else '(empty)'}")
            else:
                print("alembic_version table: NOT PRESENT (database has not been migrated yet)")
    except Exception as exc:
        # Never print raw SQLAlchemy exceptions or tracebacks that might echo URL parameters.
        print(f"Connection check FAILED ({type(exc).__name__}). Verify host, port 5432, SSL, and URL-encoded password.")
        return 1
    finally:
        if engine is not None:
            engine.dispose()

    print("Running `alembic current` (read-only)...")
    env = os.environ.copy()
    env["DATABASE_URL"] = normalized_url
    env["DATABASE_ECHO"] = "false"
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "alembic", "current"],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
    except Exception as exc:
        print(f"`alembic current` FAILED ({type(exc).__name__}).")
        return 1
    output = redact_database_secrets(
        (proc.stdout or "") + (proc.stderr or ""),
        raw_url=raw_url,
        normalized_url=normalized_url,
    ).strip()
    if output:
        print(output)
    if proc.returncode != 0:
        print(f"`alembic current` exited with code {proc.returncode}.")
        return proc.returncode
    print("Preflight complete. No migrations were executed.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only Supabase migration preflight.")
    parser.add_argument(
        "--check-env-only",
        action="store_true",
        help="Validate DATABASE_URL from env/.env without prompting interactively.",
    )
    args = parser.parse_args()

    try:
        raw_url = _obtain_database_url(non_interactive=args.check_env_only)
        normalized_url, summary = validate_database_url(raw_url)
    except ValueError as exc:
        print(f"VALIDATION BLOCKED: {exc}")
        return 2
    except KeyboardInterrupt:
        print("Preflight cancelled.")
        return 130
    except Exception as exc:
        print(f"PREFLIGHT FAILED ({type(exc).__name__}).")
        return 1

    print(
        f"URL validation: PASS (driver={summary['driver']}, port={summary['port']}, "
        f"sslmode={summary['sslmode']}, database={summary['database']})"
    )
    try:
        return _run_read_only_checks(normalized_url, raw_url=raw_url)
    except KeyboardInterrupt:
        print("Preflight cancelled.")
        return 130
    except Exception as exc:
        print(f"PREFLIGHT FAILED ({type(exc).__name__}).")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
