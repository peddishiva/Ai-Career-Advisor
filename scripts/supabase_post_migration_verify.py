#!/usr/bin/env python3
"""Read-only Supabase PostgreSQL post-migration security verifier.

Reuses the hardened URL validation, hidden input, and secret redaction helpers
from `supabase_migration_preflight.py`. Never modifies the database, never runs
migrations, and never prints credentials.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
from typing import Any

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from supabase_migration_preflight import (  # noqa: E402
    EXPECTED_TABLES,
    _obtain_database_url,
    redact_database_secrets,
    validate_database_url,
)

EXPECTED_POLICIES: dict[str, set[str]] = {
    "profiles": {
        "profiles_select_own",
        "profiles_insert_own",
        "profiles_update_own",
        "profiles_delete_own",
    },
    "resumes": {
        "resumes_select_own",
        "resumes_insert_own",
        "resumes_update_own",
        "resumes_delete_own",
    },
    "resume_analyses": {
        "resume_analyses_select_own",
        "resume_analyses_insert_own",
        "resume_analyses_update_own",
        "resume_analyses_delete_own",
    },
    "storage_cleanup_jobs": {
        "storage_cleanup_jobs_select_own",
        "storage_cleanup_jobs_insert_own",
        "storage_cleanup_jobs_update_own",
        "storage_cleanup_jobs_delete_own",
    },
    "job_applications": {
        "job_applications_select_own",
        "job_applications_insert_own",
        "job_applications_update_own",
        "job_applications_delete_own",
    },
}

EXPECTED_AUTH_FKS: dict[str, str] = {
    "profiles": "fk_profiles_user_id_auth_users",
    "resumes": "fk_resumes_user_id_auth_users",
    "resume_analyses": "fk_resume_analyses_user_id_auth_users",
    "storage_cleanup_jobs": "fk_storage_cleanup_jobs_user_id_auth_users",
    "job_applications": "fk_job_applications_user_id_auth_users",
}

EXPECTED_FULL_DML_TABLES = ("profiles", "resumes", "resume_analyses", "job_applications")
FULL_DML_PRIVILEGES = {"SELECT", "INSERT", "UPDATE", "DELETE"}
ALL_TABLE_PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
EXPECTED_STORAGE_BUCKET = "career-private"
EXPECTED_MAX_BUCKET_BYTES = 5 * 1024 * 1024
EXPECTED_ALLOWED_MIMES = {
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}
EXPECTED_PROFILES_COLUMNS: dict[str, tuple[str, bool, int | None]] = {
    "user_id": ("uuid", False, None),
    "display_name": ("character varying", True, 200),
    "created_at": ("timestamp with time zone", False, None),
    "updated_at": ("timestamp with time zone", False, None),
}
EXPECTED_INDEXES = (
    "uq_resumes_user_active",
    "ix_resumes_user_id",
    "ix_resumes_content_hash",
    "ix_resume_analyses_user_id",
    "ix_storage_cleanup_jobs_user_id",
    "ix_storage_cleanup_jobs_resume_id",
    "ix_storage_cleanup_jobs_status",
    "ix_job_applications_user_id",
    "ix_job_applications_resume_id",
    "ix_job_applications_user_status",
    "ix_job_applications_user_deadline",
    "ix_job_applications_user_updated",
)
EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS = (
    "uq_resumes_id_user_id",
    "uq_resume_analyses_resume_id",
    "ck_job_applications_status",
    "ck_job_applications_match_score_range",
)


def _hash_profile_rows(rows: list[dict[str, Any]]) -> str:
    normalized = sorted(
        (
            {
                "user_id": str(r.get("user_id")),
                "display_name": r.get("display_name"),
                "created_at": str(r.get("created_at")),
                "updated_at": str(r.get("updated_at")),
            }
            for r in rows
        ),
        key=lambda item: item["user_id"],
    )
    raw = json.dumps(normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def expected_alembic_head() -> str:
    cfg = Config(str(REPO_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(REPO_ROOT / "backend" / "db" / "migrations"))
    heads = ScriptDirectory.from_config(cfg).get_heads()
    if len(heads) != 1:
        raise RuntimeError(f"Expected a single Alembic head, found {len(heads)}.")
    return heads[0]


def evaluate_post_migration_state(
    *,
    expected_head: str,
    alembic_revs: list[str],
    rls_by_table: dict[str, bool],
    policies_by_table: dict[str, set[str]],
    grants_by_table: dict[str, set[str]],
    constraints: set[str],
    triggers: set[str],
    indexes: set[str],
    profiles_columns: dict[str, tuple[str, bool, int | None]] | None = None,
    profiles_row_count: int | None = None,
    profiles_rows_sha256: str | None = None,
    expected_profiles_row_count: int | None = None,
    expected_profiles_rows_sha256: str | None = None,
    orphaned_analyses: int | None = None,
    mismatched_app_resumes: int | None = None,
    anon_grants_by_table: dict[str, set[str]] | None = None,
    effective_anon_privs_by_table: dict[str, set[str]] | None = None,
    public_grants_by_table: dict[str, set[str]] | None = None,
    anon_inherited_roles: list[str] | None = None,
    effective_auth_privs_by_table: dict[str, set[str]] | None = None,
    storage_bucket_info: dict[str, Any] | None = None,
    storage_bucket_error: str | None = None,
    storage_objects_policies: list[dict[str, Any]] | None = None,
    require_zero_anon: bool = False,
) -> list[dict[str, Any]]:
    """Evaluate collected database metadata strictly in memory."""
    checks: list[dict[str, Any]] = []

    def add(name: str, passed: bool, detail: str) -> None:
        checks.append({"name": name, "passed": passed, "detail": detail})

    add(
        "alembic_head",
        alembic_revs == [expected_head],
        f"expected=[{expected_head}] actual={alembic_revs}",
    )

    missing_tables = [t for t in EXPECTED_TABLES if t not in rls_by_table]
    add(
        "required_tables",
        not missing_tables,
        "all 5 tables present" if not missing_tables else f"missing={missing_tables}",
    )

    rls_off = [t for t in EXPECTED_TABLES if not rls_by_table.get(t, False)]
    add(
        "rls_enabled",
        not rls_off,
        "RLS enabled on all 5 tables" if not rls_off else f"disabled_or_missing={rls_off}",
    )

    missing_policies: list[str] = []
    for table, expected_set in EXPECTED_POLICIES.items():
        actual_set = policies_by_table.get(table, set())
        for pol in sorted(expected_set - actual_set):
            missing_policies.append(f"{table}.{pol}")
    add(
        "rls_policies",
        not missing_policies,
        "all 20 ownership policies present" if not missing_policies else f"missing={missing_policies}",
    )

    missing_grants: list[str] = []
    for table in EXPECTED_FULL_DML_TABLES:
        diff = sorted(FULL_DML_PRIVILEGES - grants_by_table.get(table, set()))
        if diff:
            missing_grants.append(f"{table}:{diff}")
    cleanup_write_grants = sorted(
        grants_by_table.get("storage_cleanup_jobs", set()) & {"INSERT", "UPDATE", "DELETE"}
    )
    add(
        "authenticated_app_grants",
        not missing_grants,
        "SELECT/INSERT/UPDATE/DELETE granted on app tables" if not missing_grants else f"missing={missing_grants}",
    )
    add(
        "cleanup_queue_write_revoked",
        not cleanup_write_grants,
        "authenticated cannot INSERT/UPDATE/DELETE storage_cleanup_jobs"
        if not cleanup_write_grants
        else f"unexpected_write_grants={cleanup_write_grants}",
    )

    missing_auth_fks = [
        f"{table}.{fk}" for table, fk in EXPECTED_AUTH_FKS.items() if fk not in constraints
    ]
    add(
        "auth_users_fks",
        not missing_auth_fks,
        "all 5 auth.users FK constraints present" if not missing_auth_fks else f"missing={missing_auth_fks}",
    )

    add(
        "resume_analyses_ownership_fk",
        "fk_resume_analyses_resume_user" in constraints,
        "fk_resume_analyses_resume_user present"
        if "fk_resume_analyses_resume_user" in constraints
        else "missing fk_resume_analyses_resume_user",
    )

    has_job_owner_guard = (
        "fk_job_applications_resume_user" in constraints
        or "trg_job_applications_resume_owner" in triggers
    )
    add(
        "job_applications_ownership_guard",
        has_job_owner_guard,
        "composite FK or ownership trigger present"
        if has_job_owner_guard
        else "missing fk_job_applications_resume_user / trg_job_applications_resume_owner",
    )

    add(
        "active_resume_partial_unique_index",
        "uq_resumes_user_active" in indexes,
        "uq_resumes_user_active present"
        if "uq_resumes_user_active" in indexes
        else "missing uq_resumes_user_active",
    )

    if profiles_columns is not None:
        col_match = profiles_columns == EXPECTED_PROFILES_COLUMNS
        add(
            "profiles_schema_preserved",
            col_match,
            "public.profiles columns unchanged (4/4)"
            if col_match
            else f"columns mismatch: {sorted(profiles_columns.keys())}",
        )

    if expected_profiles_row_count is not None or expected_profiles_rows_sha256 is not None:
        count_ok = (
            expected_profiles_row_count is None
            or profiles_row_count == expected_profiles_row_count
        )
        hash_ok = (
            expected_profiles_rows_sha256 is None
            or profiles_rows_sha256 == expected_profiles_rows_sha256
        )
        add(
            "profiles_data_integrity",
            count_ok and hash_ok,
            f"row_count={profiles_row_count} matches backup"
            if (count_ok and hash_ok)
            else f"mismatch: live_count={profiles_row_count} expected_count={expected_profiles_row_count} hash_match={hash_ok}",
        )

    if orphaned_analyses is not None or mismatched_app_resumes is not None:
        integrity_ok = (orphaned_analyses or 0) == 0 and (mismatched_app_resumes or 0) == 0
        add(
            "relational_ownership_integrity",
            integrity_ok,
            "0 orphaned analyses, 0 cross-user job_applications.resume_id links"
            if integrity_ok
            else f"orphaned_analyses={orphaned_analyses} mismatched_app_resumes={mismatched_app_resumes}",
        )

    missing_indexes = [i for i in EXPECTED_INDEXES if i not in indexes]
    if len(indexes) > 1 or missing_indexes:
        add(
            "expected_indexes",
            not missing_indexes,
            f"all {len(EXPECTED_INDEXES)} expected indexes present"
            if not missing_indexes
            else f"missing={missing_indexes}",
        )

    missing_checks = [c for c in EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS if c not in constraints]
    if any(c in constraints for c in EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS) or missing_checks:
        add(
            "unique_and_check_constraints",
            not missing_checks,
            f"all {len(EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS)} unique/check constraints present"
            if not missing_checks
            else f"missing={missing_checks}",
        )

    if anon_grants_by_table is not None:
        flagged = sorted(f"{t}:{sorted(p)}" for t, p in anon_grants_by_table.items() if p)
        if flagged:
            checks.append(
                {
                    "name": "anon_grants_audit",
                    "passed": not require_zero_anon,
                    "warning": not require_zero_anon,
                    "detail": (
                        f"{'FAIL' if require_zero_anon else 'WARN'}: anon holds direct table-level grants: "
                        f"{', '.join(flagged)}"
                    ),
                }
            )
        elif require_zero_anon:
            add("anon_grants_audit", True, "0 direct grants held by anon on all 5 app tables")

    if effective_anon_privs_by_table is not None:
        eff_flagged = sorted(f"{t}:{sorted(p)}" for t, p in effective_anon_privs_by_table.items() if p)
        if eff_flagged:
            checks.append(
                {
                    "name": "effective_anon_privileges",
                    "passed": not require_zero_anon,
                    "warning": not require_zero_anon,
                    "detail": (
                        f"{'FAIL' if require_zero_anon else 'WARN'}: effective anon privileges "
                        f"(direct + inherited + PUBLIC): {', '.join(eff_flagged)}"
                    ),
                }
            )
        else:
            add(
                "effective_anon_privileges",
                True,
                "anon has 0 effective privileges (direct, inherited, or PUBLIC) on all 5 app tables",
            )

    if public_grants_by_table is not None:
        pub_flagged = sorted(f"{t}:{sorted(p)}" for t, p in public_grants_by_table.items() if p)
        if pub_flagged:
            checks.append(
                {
                    "name": "public_role_grants",
                    "passed": not require_zero_anon,
                    "warning": not require_zero_anon,
                    "detail": (
                        f"{'FAIL' if require_zero_anon else 'WARN'}: PUBLIC holds grants on app tables: "
                        f"{', '.join(pub_flagged)}"
                    ),
                }
            )
        else:
            add("public_role_grants", True, "PUBLIC holds 0 grants on all 5 app tables")

    if anon_inherited_roles is not None:
        if anon_inherited_roles:
            checks.append(
                {
                    "name": "anon_role_memberships",
                    "passed": True,
                    "warning": True,
                    "detail": f"WARN: anon inherits from roles={sorted(anon_inherited_roles)}",
                }
            )
        else:
            add("anon_role_memberships", True, "anon inherits no extra PostgreSQL roles")

    if effective_auth_privs_by_table is not None:
        auth_issues: list[str] = []
        for table in EXPECTED_FULL_DML_TABLES:
            missing = sorted(FULL_DML_PRIVILEGES - effective_auth_privs_by_table.get(table, set()))
            if missing:
                auth_issues.append(f"{table}:missing={missing}")
        cleanup_writes = sorted(
            effective_auth_privs_by_table.get("storage_cleanup_jobs", set())
            & {"INSERT", "UPDATE", "DELETE"}
        )
        if cleanup_writes:
            auth_issues.append(f"storage_cleanup_jobs:unexpected_writes={cleanup_writes}")
        add(
            "authenticated_effective_access",
            not auth_issues,
            "authenticated retains full DML on 4 app tables and no writes on storage_cleanup_jobs"
            if not auth_issues
            else "; ".join(auth_issues),
        )

    if storage_bucket_error:
        checks.append(
            {
                "name": "storage_bucket_career_private",
                "passed": True,
                "warning": True,
                "detail": f"WARN: unable to inspect storage.buckets ({storage_bucket_error}); verify manually in Supabase Dashboard",
            }
        )
    elif storage_bucket_info is not None:
        if not storage_bucket_info.get("exists"):
            checks.append(
                {
                    "name": "storage_bucket_career_private",
                    "passed": True,
                    "warning": True,
                    "detail": f"WARN: bucket '{EXPECTED_STORAGE_BUCKET}' not found in storage.buckets (create private bucket before Render deploy)",
                }
            )
        else:
            bucket_issues: list[str] = []
            if storage_bucket_info.get("public") is not False:
                bucket_issues.append(f"public={storage_bucket_info.get('public')} (MUST be False)")
            limit = storage_bucket_info.get("file_size_limit")
            if limit is None or int(limit) > EXPECTED_MAX_BUCKET_BYTES:
                bucket_issues.append(f"file_size_limit={limit} (recommended <= {EXPECTED_MAX_BUCKET_BYTES})")
            mimes = set(storage_bucket_info.get("allowed_mime_types") or [])
            if not mimes:
                bucket_issues.append("allowed_mime_types unset (recommend PDF & DOCX only)")
            elif not mimes.issubset(EXPECTED_ALLOWED_MIMES):
                bucket_issues.append(f"extra allowed_mime_types={sorted(mimes - EXPECTED_ALLOWED_MIMES)}")
            if bucket_issues:
                checks.append(
                    {
                        "name": "storage_bucket_career_private",
                        "passed": storage_bucket_info.get("public") is False,
                        "warning": storage_bucket_info.get("public") is False,
                        "detail": f"bucket '{EXPECTED_STORAGE_BUCKET}' notes: {'; '.join(bucket_issues)}",
                    }
                )
            else:
                add(
                    "storage_bucket_career_private",
                    True,
                    f"bucket '{EXPECTED_STORAGE_BUCKET}' private (public=False, limit={limit}, mimes=PDF/DOCX)",
                )

    if storage_objects_policies is not None:
        broad_storage_policies = []
        for p in storage_objects_policies:
            roles = {str(r).lower() for r in (p.get("roles") or [])}
            if not (roles & {"anon", "public"}):
                continue
            expr = f"{p.get('qual') or ''} {p.get('with_check') or ''}".lower()
            if EXPECTED_STORAGE_BUCKET in expr or "bucket_id" not in expr:
                broad_storage_policies.append(p.get("policyname"))
        if broad_storage_policies:
            checks.append(
                {
                    "name": "storage_objects_policies",
                    "passed": False,
                    "warning": False,
                    "detail": f"FAIL: overly broad anon/public storage.objects policies reference {EXPECTED_STORAGE_BUCKET}: {broad_storage_policies}",
                }
            )
        else:
            add(
                "storage_objects_policies",
                True,
                f"no anon/public storage.objects policies expose '{EXPECTED_STORAGE_BUCKET}' ({len(storage_objects_policies)} policies checked)",
            )

    return checks


def run_post_migration_verification(
    normalized_url: str,
    raw_url: str = "",
    backup_file: Path | None = None,
    expected_revision: str | None = None,
    require_zero_anon: bool = False,
) -> int:
    expected_profiles_row_count: int | None = None
    expected_profiles_rows_sha256: str | None = None
    if backup_file is not None:
        envelope = json.loads(backup_file.read_text(encoding="utf-8"))
        backup_payload = envelope["payload"]
        expected_profiles_row_count = int(backup_payload["row_count"])
        expected_profiles_rows_sha256 = _hash_profile_rows(backup_payload["rows"])

    engine = None
    try:
        expected_head = expected_revision or expected_alembic_head()
        engine = create_engine(
            normalized_url,
            poolclass=NullPool,
            connect_args={"connect_timeout": 10},
        )
        with engine.connect() as conn:
            conn.execute(text("SELECT 1")).scalar_one()

            tables_rows = conn.execute(
                text(
                    """
                    SELECT c.relname, c.relrowsecurity
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public'
                      AND c.relkind = 'r'
                    """
                )
            ).fetchall()
            rls_by_table = {row[0]: bool(row[1]) for row in tables_rows}

            alembic_revs: list[str] = []
            if "alembic_version" in rls_by_table:
                alembic_revs = [
                    row[0]
                    for row in conn.execute(
                        text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
                    ).fetchall()
                ]

            policies_by_table: dict[str, set[str]] = {}
            for tablename, policyname in conn.execute(
                text(
                    """
                    SELECT tablename, policyname
                    FROM pg_policies
                    WHERE schemaname = 'public'
                    """
                )
            ).fetchall():
                policies_by_table.setdefault(tablename, set()).add(policyname)

            grants_by_table: dict[str, set[str]] = {}
            anon_grants_by_table: dict[str, set[str]] = {}
            public_grants_by_table: dict[str, set[str]] = {t: set() for t in EXPECTED_TABLES}
            for table_name, grantee, privilege_type in conn.execute(
                text(
                    """
                    SELECT table_name, grantee, privilege_type
                    FROM information_schema.role_table_grants
                    WHERE table_schema = 'public'
                      AND grantee IN ('authenticated', 'anon', 'PUBLIC')
                    """
                )
            ).fetchall():
                priv_upper = str(privilege_type).upper()
                if grantee == "authenticated":
                    grants_by_table.setdefault(table_name, set()).add(priv_upper)
                elif grantee == "anon":
                    anon_grants_by_table.setdefault(table_name, set()).add(priv_upper)
                elif grantee == "PUBLIC" and table_name in public_grants_by_table:
                    public_grants_by_table[table_name].add(priv_upper)

            # Inspect pg_class.relacl directly as well, because PUBLIC grants appear with empty grantee (=...).
            for relname, priv_items in conn.execute(
                text(
                    """
                    SELECT c.relname, a.privilege_type
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
                    WHERE n.nspname = 'public'
                      AND c.relkind = 'r'
                      AND a.grantee = 0
                    """
                )
            ).fetchall():
                if relname in public_grants_by_table:
                    public_grants_by_table[relname].add(str(priv_items).upper())

            has_anon_role = bool(
                conn.execute(text("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon')")).scalar_one()
            )
            has_auth_role = bool(
                conn.execute(text("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')")).scalar_one()
            )
            anon_inherited_roles: list[str] = []
            if has_anon_role:
                anon_inherited_roles = [
                    row[0]
                    for row in conn.execute(
                        text(
                            """
                            SELECT r.rolname
                            FROM pg_auth_members m
                            JOIN pg_roles r ON r.oid = m.roleid
                            JOIN pg_roles member ON member.oid = m.member
                            WHERE member.rolname = 'anon'
                            ORDER BY r.rolname
                            """
                        )
                    ).fetchall()
                ]

            effective_anon_privs_by_table: dict[str, set[str]] = {t: set() for t in EXPECTED_TABLES}
            effective_auth_privs_by_table: dict[str, set[str]] = {t: set() for t in EXPECTED_TABLES}
            for table in EXPECTED_TABLES:
                if table not in rls_by_table:
                    continue
                for priv in ALL_TABLE_PRIVILEGES:
                    if has_anon_role and bool(
                        conn.execute(
                            text("SELECT has_table_privilege('anon', :tbl, :priv)"),
                            {"tbl": f"public.{table}", "priv": priv},
                        ).scalar_one()
                    ):
                        effective_anon_privs_by_table[table].add(priv)
                    if has_auth_role and bool(
                        conn.execute(
                            text("SELECT has_table_privilege('authenticated', :tbl, :priv)"),
                            {"tbl": f"public.{table}", "priv": priv},
                        ).scalar_one()
                    ):
                        effective_auth_privs_by_table[table].add(priv)

            storage_bucket_info: dict[str, Any] | None = None
            storage_bucket_error: str | None = None
            storage_objects_policies: list[dict[str, Any]] | None = None
            has_storage_buckets = conn.execute(text("SELECT to_regclass('storage.buckets') IS NOT NULL")).scalar_one()
            if has_storage_buckets:
                can_read_buckets = bool(
                    conn.execute(text("SELECT has_table_privilege(current_user, 'storage.buckets', 'SELECT')")).scalar_one()
                )
                if can_read_buckets:
                    row = conn.execute(
                        text(
                            """
                            SELECT id, public, file_size_limit, allowed_mime_types
                            FROM storage.buckets
                            WHERE id = :bucket
                            """
                        ),
                        {"bucket": EXPECTED_STORAGE_BUCKET},
                    ).fetchone()
                    if row is None:
                        storage_bucket_info = {"exists": False}
                    else:
                        storage_bucket_info = {
                            "exists": True,
                            "id": row[0],
                            "public": bool(row[1]),
                            "file_size_limit": int(row[2]) if row[2] is not None else None,
                            "allowed_mime_types": list(row[3]) if row[3] else [],
                        }
                else:
                    storage_bucket_error = "current_user lacks SELECT on storage.buckets"
            else:
                storage_bucket_error = "storage.buckets table not present"

            if conn.execute(text("SELECT to_regclass('storage.objects') IS NOT NULL")).scalar_one():
                storage_objects_policies = [
                    {
                        "policyname": r[0],
                        "roles": list(r[1]) if r[1] else [],
                        "qual": r[2],
                        "with_check": r[3],
                    }
                    for r in conn.execute(
                        text(
                            """
                            SELECT policyname, roles, qual, with_check
                            FROM pg_policies
                            WHERE schemaname = 'storage'
                              AND tablename = 'objects'
                            """
                        )
                    ).fetchall()
                ]

            constraints = {
                row[0]
                for row in conn.execute(
                    text(
                        """
                        SELECT con.conname
                        FROM pg_constraint con
                        JOIN pg_namespace n ON n.oid = con.connamespace
                        WHERE n.nspname = 'public'
                        """
                    )
                ).fetchall()
            }

            triggers = {
                row[0]
                for row in conn.execute(
                    text(
                        """
                        SELECT t.tgname
                        FROM pg_trigger t
                        JOIN pg_class c ON c.oid = t.tgrelid
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE n.nspname = 'public'
                          AND NOT t.tgisinternal
                        """
                    )
                ).fetchall()
            }

            indexes = {
                row[0]
                for row in conn.execute(
                    text(
                        """
                        SELECT indexname
                        FROM pg_indexes
                        WHERE schemaname = 'public'
                        """
                    )
                ).fetchall()
            }

            profiles_columns: dict[str, tuple[str, bool, int | None]] | None = None
            profiles_row_count: int | None = None
            profiles_rows_sha256: str | None = None
            if "profiles" in rls_by_table:
                profiles_columns = {
                    row[0]: (
                        row[1],
                        str(row[2]).upper() == "YES",
                        int(row[3]) if row[3] is not None else None,
                    )
                    for row in conn.execute(
                        text(
                            """
                            SELECT column_name, data_type, is_nullable, character_maximum_length
                            FROM information_schema.columns
                            WHERE table_schema = 'public'
                              AND table_name = 'profiles'
                            """
                        )
                    ).fetchall()
                }
                profile_rows = [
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
                profiles_row_count = len(profile_rows)
                profiles_rows_sha256 = _hash_profile_rows(profile_rows)

            orphaned_analyses: int | None = None
            if "resume_analyses" in rls_by_table and "resumes" in rls_by_table:
                orphaned_analyses = int(
                    conn.execute(
                        text(
                            """
                            SELECT COUNT(*)
                            FROM public.resume_analyses ra
                            LEFT JOIN public.resumes r
                              ON ra.resume_id = r.id AND ra.user_id = r.user_id
                            WHERE r.id IS NULL
                            """
                        )
                    ).scalar_one()
                )

            mismatched_app_resumes: int | None = None
            if "job_applications" in rls_by_table and "resumes" in rls_by_table:
                mismatched_app_resumes = int(
                    conn.execute(
                        text(
                            """
                            SELECT COUNT(*)
                            FROM public.job_applications ja
                            LEFT JOIN public.resumes r
                              ON ja.resume_id = r.id AND ja.user_id = r.user_id
                            WHERE ja.resume_id IS NOT NULL
                              AND r.id IS NULL
                            """
                        )
                    ).scalar_one()
                )
    except Exception as exc:
        print(
            redact_database_secrets(
                f"Post-migration verification FAILED ({type(exc).__name__}).",
                raw_url=raw_url,
                normalized_url=normalized_url,
            )
        )
        return 1
    finally:
        if engine is not None:
            engine.dispose()

    checks = evaluate_post_migration_state(
        expected_head=expected_head,
        alembic_revs=alembic_revs,
        rls_by_table=rls_by_table,
        policies_by_table=policies_by_table,
        grants_by_table=grants_by_table,
        constraints=constraints,
        triggers=triggers,
        indexes=indexes,
        profiles_columns=profiles_columns,
        profiles_row_count=profiles_row_count,
        profiles_rows_sha256=profiles_rows_sha256,
        expected_profiles_row_count=expected_profiles_row_count,
        expected_profiles_rows_sha256=expected_profiles_rows_sha256,
        orphaned_analyses=orphaned_analyses,
        mismatched_app_resumes=mismatched_app_resumes,
        anon_grants_by_table={
            t: anon_grants_by_table.get(t, set()) for t in EXPECTED_TABLES
        },
        effective_anon_privs_by_table=effective_anon_privs_by_table,
        public_grants_by_table=public_grants_by_table,
        anon_inherited_roles=anon_inherited_roles,
        effective_auth_privs_by_table=effective_auth_privs_by_table,
        storage_bucket_info=storage_bucket_info,
        storage_bucket_error=storage_bucket_error,
        storage_objects_policies=storage_objects_policies,
        require_zero_anon=require_zero_anon,
    )
    failed = 0
    warnings = 0
    for item in checks:
        if item.get("warning"):
            warnings += 1
            status = "WARN"
        elif item["passed"]:
            status = "PASS"
        else:
            failed += 1
            status = "FAIL"
        print(f"[{status}] {item['name']}: {item['detail']}")

    if profiles_row_count is not None:
        print(f"Info: public.profiles row_count={profiles_row_count}")

    if failed:
        print(f"Post-migration verification FAILED ({failed}/{len(checks)} checks failed, {warnings} warnings).")
        return 1
    print(f"Post-migration verification PASSED ({len(checks)}/{len(checks)} checks passed, {warnings} warnings).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only Supabase post-migration security & integrity verifier."
    )
    parser.add_argument(
        "--check-env-only",
        action="store_true",
        help="Validate DATABASE_URL from env/.env without prompting interactively.",
    )
    parser.add_argument(
        "--backup-file",
        type=Path,
        default=None,
        help="Optional profiles backup JSON path to verify zero row/data drift.",
    )
    parser.add_argument(
        "--expected-revision",
        type=str,
        default=None,
        help="Optional explicit expected Alembic revision (defaults to local head).",
    )
    parser.add_argument(
        "--require-zero-anon",
        action="store_true",
        help="Fail if anon or PUBLIC holds any direct, inherited, or effective table privilege.",
    )
    args = parser.parse_args()

    try:
        raw_url = _obtain_database_url(non_interactive=args.check_env_only)
        normalized_url, summary = validate_database_url(raw_url)
    except ValueError as exc:
        print(f"VALIDATION BLOCKED: {exc}")
        return 2
    except KeyboardInterrupt:
        print("Verification cancelled.")
        return 130
    except Exception as exc:
        print(f"VERIFICATION FAILED ({type(exc).__name__}).")
        return 1

    print(
        f"URL validation: PASS (driver={summary['driver']}, port={summary['port']}, "
        f"sslmode={summary['sslmode']}, database={summary['database']})"
    )
    try:
        return run_post_migration_verification(
            normalized_url,
            raw_url=raw_url,
            backup_file=args.backup_file,
            expected_revision=args.expected_revision,
            require_zero_anon=args.require_zero_anon,
        )
    except KeyboardInterrupt:
        print("Verification cancelled.")
        return 130
    except Exception as exc:
        print(f"VERIFICATION FAILED ({type(exc).__name__}).")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
