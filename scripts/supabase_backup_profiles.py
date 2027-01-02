#!/usr/bin/env python3
"""Secure, read-only local backup & integrity verifier for public.profiles.

Exports schema columns, primary key, constraints (with pg_get_constraintdef),
indexes (with pg_get_indexdef), RLS enabled flag, RLS policies, table grants,
current Alembic revision, and table rows for `public.profiles` into a gitignored
`backups/` directory with a canonical payload SHA-256 and sidecar checksum file.

Also supports `--verify <backup-json-path>` to verify integrity offline without
connecting to the database.

Never executes migrations, never modifies remote data, never prints row PII,
and never writes or logs DATABASE_URL/credentials.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sys
from typing import Any

from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
DEFAULT_BACKUP_DIR = REPO_ROOT / "backups"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from supabase_migration_preflight import (  # noqa: E402
    _obtain_database_url,
    redact_database_secrets,
    validate_database_url,
)

BACKUP_FORMAT_VERSION = "profiles_backup.v1"
_SECRET_LEAK_RE = re.compile(
    r"(?:postgres(?:ql)?(?:\+[a-z0-9_]+)?://|sslpassword=|password\s*[:=]|"
    r"SUPABASE_SERVICE_ROLE_KEY|SUPABASE_JWT_SECRET|GEMINI_API_KEY)",
    re.IGNORECASE,
)


def _canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True, default=str).encode("utf-8")


def _compute_payload_sha256(payload: dict[str, Any]) -> str:
    return hashlib.sha256(_canonical_json_bytes(payload)).hexdigest()


def _sql_literal(value: Any) -> str:
    if value is None:
        return "NULL"
    escaped = str(value).replace("'", "''")
    return f"'{escaped}'"


def _sql_ident(name: str) -> str:
    escaped = name.replace('"', '""')
    return f'"{escaped}"'


def render_sql_backup(payload: dict[str, Any]) -> str:
    """Render a readable, non-destructive SQL snapshot of public.profiles."""
    lines = [
        "-- AI Career Advisor — Local Read-Only Backup of public.profiles",
        f"-- Format: {BACKUP_FORMAT_VERSION}",
        f"-- Captured UTC: {payload['captured_at_utc']}",
        f"-- Alembic Revision: {', '.join(payload['alembic_revisions']) or '(none)'}",
        f"-- PostgreSQL server_version_num: {payload['pg_version_num']}",
        f"-- Row Count: {payload['row_count']}",
        "-- Contains NO DATABASE_URL or credentials. Keep outside Git (backups/ is gitignored).",
        "-- Review carefully before running any statement manually.",
        "",
        "-- === Constraints (reference definitions) ===",
    ]
    for con in payload.get("constraints", []):
        lines.append(f"-- CONSTRAINT {_sql_ident(con['name'])} ({con['contype']}): {con['definition']}")

    lines.append("")
    lines.append("-- === Indexes (reference definitions) ===")
    for idx in payload.get("indexes", []):
        lines.append(f"-- INDEX {_sql_ident(idx['name'])}: {idx['definition']}")

    lines.append("")
    lines.append(f"-- === Row Level Security (enabled={payload.get('rls_enabled')}) ===")
    if payload.get("rls_enabled"):
        lines.append("ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;")
    for pol in payload.get("policies", []):
        roles = ", ".join(_sql_ident(r) for r in (pol.get("roles") or [])) or "PUBLIC"
        permissive = "PERMISSIVE" if str(pol.get("permissive", "PERMISSIVE")).upper() == "PERMISSIVE" else "RESTRICTIVE"
        cmd = str(pol.get("cmd", "ALL")).upper()
        clause = f"CREATE POLICY {_sql_ident(pol['policyname'])} ON public.profiles AS {permissive} FOR {cmd} TO {roles}"
        if pol.get("qual"):
            clause += f" USING ({pol['qual']})"
        if pol.get("with_check"):
            clause += f" WITH CHECK ({pol['with_check']})"
        lines.append(f"-- {clause};")

    lines.append("")
    lines.append("-- === Table Grants (reference) ===")
    for grant in payload.get("grants", []):
        lines.append(
            f"-- GRANT {grant['privilege_type']} ON TABLE public.profiles TO {_sql_ident(grant['grantee'])}"
            + (" WITH GRANT OPTION;" if grant.get("is_grantable") else ";")
        )

    lines.append("")
    lines.append("-- === Data Rows (idempotent ON CONFLICT DO NOTHING) ===")
    for row in payload.get("rows", []):
        lines.append(
            "INSERT INTO public.profiles (user_id, display_name, created_at, updated_at) "
            f"VALUES ({_sql_literal(row.get('user_id'))}::uuid, {_sql_literal(row.get('display_name'))}, "
            f"{_sql_literal(row.get('created_at'))}::timestamptz, {_sql_literal(row.get('updated_at'))}::timestamptz) "
            "ON CONFLICT (user_id) DO NOTHING;"
        )
    lines.append("")
    return "\n".join(lines)


def build_backup_envelope(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "format_version": BACKUP_FORMAT_VERSION,
        "payload_sha256": _compute_payload_sha256(payload),
        "payload": payload,
    }


def verify_backup_files(json_path: Path) -> tuple[bool, list[str]]:
    """Verify backup JSON integrity, sidecar SHA-256, schema sections, and secret absence."""
    issues: list[str] = []
    if not json_path.is_file():
        return False, [f"Backup file not found: {json_path.name}"]

    raw_text = json_path.read_text(encoding="utf-8")
    if _SECRET_LEAK_RE.search(raw_text):
        issues.append("Potential credential or connection URL pattern detected in backup JSON.")

    sha_path = json_path.with_suffix(json_path.suffix + ".sha256")
    if not sha_path.is_file():
        issues.append(f"Missing checksum sidecar: {sha_path.name}")
    else:
        expected_line = sha_path.read_text(encoding="utf-8").strip().split()
        expected_file_hash = expected_line[0] if expected_line else ""
        actual_file_hash = hashlib.sha256(json_path.read_bytes()).hexdigest()
        if expected_file_hash != actual_file_hash:
            issues.append("File SHA-256 checksum mismatch against sidecar.")

    try:
        envelope = json.loads(raw_text)
    except json.JSONDecodeError:
        return False, issues + ["Backup JSON could not be parsed."]

    if envelope.get("format_version") != BACKUP_FORMAT_VERSION:
        issues.append(f"Unexpected format_version: {envelope.get('format_version')!r}")

    payload = envelope.get("payload")
    if not isinstance(payload, dict):
        return False, issues + ["Missing payload object."]

    expected_payload_hash = envelope.get("payload_sha256")
    actual_payload_hash = _compute_payload_sha256(payload)
    if expected_payload_hash != actual_payload_hash:
        issues.append("Canonical payload SHA-256 mismatch (data or metadata altered).")

    for key in ("columns", "constraints", "indexes", "policies", "grants", "rows", "alembic_revisions"):
        if key not in payload or not isinstance(payload[key], list):
            issues.append(f"Missing or invalid section: {key}")

    raw_rows = payload.get("rows")
    rows: list[Any] = raw_rows if isinstance(raw_rows, list) else []
    if payload.get("row_count") != len(rows):
        issues.append(f"row_count={payload.get('row_count')} does not match len(rows)={len(rows)}")

    sql_path = json_path.with_suffix(".sql")
    if sql_path.is_file():
        sql_text = sql_path.read_text(encoding="utf-8")
        if _SECRET_LEAK_RE.search(sql_text):
            issues.append("Potential credential or connection URL pattern detected in backup SQL.")
    else:
        issues.append(f"Missing SQL snapshot: {sql_path.name}")

    return len(issues) == 0, issues


def create_profiles_backup(normalized_url: str, raw_url: str = "", output_dir: Path = DEFAULT_BACKUP_DIR) -> int:
    engine = None
    try:
        engine = create_engine(
            normalized_url,
            poolclass=NullPool,
            connect_args={"connect_timeout": 10},
        )
        with engine.connect() as conn:
            conn.execute(text("SELECT 1")).scalar_one()
            pg_version_num = int(conn.execute(text("SHOW server_version_num")).scalar_one())

            alembic_revs = [
                row[0]
                for row in conn.execute(
                    text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
                ).fetchall()
            ]

            rls_row = conn.execute(
                text(
                    """
                    SELECT c.relrowsecurity
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public'
                      AND c.relname = 'profiles'
                      AND c.relkind = 'r'
                    """
                )
            ).fetchone()
            if rls_row is None:
                print("Backup FAILED: public.profiles table not found.")
                return 1
            rls_enabled = bool(rls_row[0])

            columns = [
                {
                    "column_name": row[0],
                    "ordinal_position": int(row[1]),
                    "data_type": row[2],
                    "udt_name": row[3],
                    "is_nullable": str(row[4]).upper() == "YES",
                    "character_maximum_length": int(row[5]) if row[5] is not None else None,
                    "column_default": row[6],
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT column_name, ordinal_position, data_type, udt_name,
                               is_nullable, character_maximum_length, column_default
                        FROM information_schema.columns
                        WHERE table_schema = 'public'
                          AND table_name = 'profiles'
                        ORDER BY ordinal_position
                        """
                    )
                ).fetchall()
            ]

            constraints = [
                {
                    "name": row[0],
                    "contype": row[1],
                    "definition": row[2],
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT con.conname, con.contype::text, pg_get_constraintdef(con.oid, true)
                        FROM pg_constraint con
                        JOIN pg_class c ON c.oid = con.conrelid
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = 'public'
                          AND c.relname = 'profiles'
                        ORDER BY con.conname
                        """
                    )
                ).fetchall()
            ]

            indexes = [
                {
                    "name": row[0],
                    "definition": row[1],
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT indexname, indexdef
                        FROM pg_indexes
                        WHERE schemaname = 'public'
                          AND tablename = 'profiles'
                        ORDER BY indexname
                        """
                    )
                ).fetchall()
            ]

            policies = [
                {
                    "policyname": row[0],
                    "permissive": row[1],
                    "roles": list(row[2]) if row[2] else [],
                    "cmd": row[3],
                    "qual": row[4],
                    "with_check": row[5],
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT policyname, permissive, roles, cmd, qual, with_check
                        FROM pg_policies
                        WHERE schemaname = 'public'
                          AND tablename = 'profiles'
                        ORDER BY policyname
                        """
                    )
                ).fetchall()
            ]

            grants = [
                {
                    "grantee": row[0],
                    "privilege_type": str(row[1]).upper(),
                    "is_grantable": str(row[2]).upper() == "YES",
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT grantee, privilege_type, is_grantable
                        FROM information_schema.role_table_grants
                        WHERE table_schema = 'public'
                          AND table_name = 'profiles'
                        ORDER BY grantee, privilege_type
                        """
                    )
                ).fetchall()
            ]

            rows = [
                {
                    "user_id": str(row[0]),
                    "display_name": row[1],
                    "created_at": row[2].isoformat() if hasattr(row[2], "isoformat") else str(row[2]),
                    "updated_at": row[3].isoformat() if hasattr(row[3], "isoformat") else str(row[3]),
                }
                for row in conn.execute(
                    text(
                        """
                        SELECT user_id, display_name, created_at, updated_at
                        FROM public.profiles
                        ORDER BY user_id
                        """
                    )
                ).fetchall()
            ]
    except Exception as exc:
        print(
            redact_database_secrets(
                f"Backup FAILED ({type(exc).__name__}).",
                raw_url=raw_url,
                normalized_url=normalized_url,
            )
        )
        return 1
    finally:
        if engine is not None:
            engine.dispose()

    timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    payload = {
        "captured_at_utc": datetime.now(timezone.utc).isoformat(),
        "pg_version_num": pg_version_num,
        "alembic_revisions": alembic_revs,
        "table": "public.profiles",
        "rls_enabled": rls_enabled,
        "columns": columns,
        "constraints": constraints,
        "indexes": indexes,
        "policies": policies,
        "grants": grants,
        "row_count": len(rows),
        "rows": rows,
    }
    envelope = build_backup_envelope(payload)
    json_content = json.dumps(envelope, indent=2, sort_keys=True, ensure_ascii=True) + "\n"
    sql_content = render_sql_backup(payload)

    output_dir.mkdir(parents=True, exist_ok=True)
    stem = f"profiles_{timestamp}.backup"
    json_path = output_dir / f"{stem}.json"
    sql_path = output_dir / f"{stem}.sql"
    sha_path = output_dir / f"{stem}.json.sha256"

    json_path.write_text(json_content, encoding="utf-8")
    sql_path.write_text(sql_content, encoding="utf-8")
    file_hash = hashlib.sha256(json_path.read_bytes()).hexdigest()
    sha_path.write_text(f"{file_hash}  {json_path.name}\n", encoding="utf-8")

    ok, issues = verify_backup_files(json_path)
    print(f"Backup written: {json_path}")
    print(f"SQL snapshot:   {sql_path}")
    print(f"SHA-256 file:   {sha_path}")
    print(
        f"Summary: alembic={alembic_revs}, rows={len(rows)}, columns={len(columns)}, "
        f"constraints={len(constraints)}, indexes={len(indexes)}, policies={len(policies)}, "
        f"grants={len(grants)}, rls_enabled={rls_enabled}"
    )
    print(f"Payload SHA-256: {envelope['payload_sha256']}")
    if not ok:
        print(f"Integrity check FAILED: {'; '.join(issues)}")
        return 1
    print("Integrity check: PASS (zero secret patterns detected, checksums verified).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only local backup & integrity verifier for public.profiles."
    )
    parser.add_argument(
        "--verify",
        type=Path,
        default=None,
        help="Verify an existing backup JSON file offline without connecting to Supabase.",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_BACKUP_DIR,
        help="Destination directory for backup files (defaults to gitignored ./backups).",
    )
    parser.add_argument(
        "--check-env-only",
        action="store_true",
        help="Validate DATABASE_URL from env/.env without prompting interactively.",
    )
    args = parser.parse_args()

    if args.verify is not None:
        ok, issues = verify_backup_files(args.verify)
        if not ok:
            print(f"Integrity check FAILED: {'; '.join(issues)}")
            return 1
        data = json.loads(args.verify.read_text(encoding="utf-8"))
        payload = data["payload"]
        print(
            f"Integrity check: PASS (rows={payload['row_count']}, "
            f"columns={len(payload['columns'])}, constraints={len(payload['constraints'])}, "
            f"policies={len(payload['policies'])}, grants={len(payload['grants'])}, "
            f"alembic={payload['alembic_revisions']})"
        )
        return 0

    try:
        raw_url = _obtain_database_url(non_interactive=args.check_env_only)
        normalized_url, summary = validate_database_url(raw_url)
    except ValueError as exc:
        print(f"VALIDATION BLOCKED: {exc}")
        return 2
    except KeyboardInterrupt:
        print("Backup cancelled.")
        return 130
    except Exception as exc:
        print(f"BACKUP FAILED ({type(exc).__name__}).")
        return 1

    print(
        f"URL validation: PASS (driver={summary['driver']}, port={summary['port']}, "
        f"sslmode={summary['sslmode']}, database={summary['database']})"
    )
    try:
        return create_profiles_backup(normalized_url, raw_url=raw_url, output_dir=args.output_dir)
    except KeyboardInterrupt:
        print("Backup cancelled.")
        return 130
    except Exception as exc:
        print(f"BACKUP FAILED ({type(exc).__name__}).")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
