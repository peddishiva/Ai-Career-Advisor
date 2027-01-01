#!/usr/bin/env python3
"""Read-only Supabase verifier for existing migrations 0001-0003.

Validates that the live database matches the expected state at revision
`0003_auth_grants` BEFORE applying pending migrations `0004`-`0008`:
- `SELECT 1` connectivity and PostgreSQL server version.
- `public.alembic_version` has only `0003_auth_grants` and `version_num` >= 32 chars.
- `public.profiles` column types, nullability, defaults, PK, auth.users FK,
  RLS enabled, 4 RLS policies, and `authenticated` DML grants.
- No unexpected schema collisions with objects created by `0004`-`0008`.
- Connecting role has privileges needed to run `0004`-`0008`.

Never runs migrations, never stamps revisions, never modifies data, never
prints row PII (only integer counts), and never exposes credentials.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import sys
from typing import Any

from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from supabase_migration_preflight import (  # noqa: E402
    _obtain_database_url,
    redact_database_secrets,
    validate_database_url,
)

EXPECTED_CURRENT_REVISION = "0003_auth_grants"
MIN_VERSION_NUM_LENGTH = 32  # 0004_create_resumes_and_analyses is 32 chars

EXPECTED_PROFILES_COLUMNS: dict[str, dict[str, Any]] = {
    "user_id": {"data_type": "uuid", "is_nullable": False, "max_length": None, "has_default": False},
    "display_name": {"data_type": "character varying", "is_nullable": True, "max_length": 200, "has_default": False},
    "created_at": {"data_type": "timestamp with time zone", "is_nullable": False, "max_length": None, "has_default": True},
    "updated_at": {"data_type": "timestamp with time zone", "is_nullable": False, "max_length": None, "has_default": True},
}

EXPECTED_PROFILES_POLICIES: dict[str, str] = {
    "profiles_select_own": "SELECT",
    "profiles_insert_own": "INSERT",
    "profiles_update_own": "UPDATE",
    "profiles_delete_own": "DELETE",
}

FULL_DML_PRIVILEGES = {"SELECT", "INSERT", "UPDATE", "DELETE"}

PENDING_TABLES = (
    "resumes",
    "resume_analyses",
    "storage_cleanup_jobs",
    "job_applications",
)
PENDING_INDEXES = (
    "ix_resumes_user_id",
    "ix_resumes_content_hash",
    "uq_resumes_user_active",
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
PENDING_CONSTRAINTS = (
    "uq_resumes_id_user_id",
    "uq_resume_analyses_resume_id",
    "fk_resume_analyses_resume_user",
    "fk_resumes_user_id_auth_users",
    "fk_resume_analyses_user_id_auth_users",
    "fk_storage_cleanup_jobs_user_id_auth_users",
    "fk_job_applications_resume_id",
    "fk_job_applications_user_id_auth_users",
    "fk_job_applications_resume_user",
    "ck_job_applications_status",
    "ck_job_applications_match_score_range",
)
PENDING_POLICIES = {
    "resumes_select_own",
    "resumes_insert_own",
    "resumes_update_own",
    "resumes_delete_own",
    "resume_analyses_select_own",
    "resume_analyses_insert_own",
    "resume_analyses_update_own",
    "resume_analyses_delete_own",
    "storage_cleanup_jobs_select_own",
    "storage_cleanup_jobs_insert_own",
    "storage_cleanup_jobs_update_own",
    "storage_cleanup_jobs_delete_own",
    "job_applications_select_own",
    "job_applications_insert_own",
    "job_applications_update_own",
    "job_applications_delete_own",
}
PENDING_TRIGGERS = ("trg_job_applications_resume_owner",)
PENDING_FUNCTIONS = ("enforce_job_application_resume_owner",)


def evaluate_baseline_state(
    *,
    pg_version_num: int,
    alembic_revs: list[str],
    alembic_version_col_length: int | None,
    public_tables_rls: dict[str, bool],
    profiles_columns: dict[str, dict[str, Any]],
    profiles_pk_columns: list[str],
    profiles_auth_fk: dict[str, Any] | None,
    profiles_policies: dict[str, dict[str, Any]],
    profiles_auth_grants: set[str],
    profiles_anon_grants: set[str],
    profiles_row_count: int,
    auth_users_id_type: str | None,
    public_indexes: set[str],
    public_constraints: set[str],
    public_policy_names: set[str],
    public_triggers: set[str],
    public_functions: set[str],
    can_create_public: bool,
    can_usage_auth: bool,
    can_reference_auth_users: bool,
) -> list[dict[str, Any]]:
    """Evaluate collected metadata strictly in memory and return check dicts."""
    checks: list[dict[str, Any]] = []

    def add(name: str, status: str, detail: str) -> None:
        checks.append({"name": name, "status": status, "detail": detail})

    if pg_version_num >= 150000:
        add(
            "postgres_version",
            "PASS",
            f"server_version_num={pg_version_num} (PG 15+ supports composite ON DELETE SET NULL (resume_id) in 0007)",
        )
    else:
        add(
            "postgres_version",
            "WARN",
            f"server_version_num={pg_version_num} (PG < 15; migration 0007 will install ownership trigger fallback)",
        )

    add(
        "alembic_revision",
        "PASS" if alembic_revs == [EXPECTED_CURRENT_REVISION] else "FAIL",
        f"expected=[{EXPECTED_CURRENT_REVISION}] actual={alembic_revs}",
    )

    if alembic_version_col_length == -1:
        add(
            "alembic_version_width",
            "PASS",
            "version_num is unlimited text/varchar (fits 32-char 0004 revision ID)",
        )
    elif alembic_version_col_length is None:
        add("alembic_version_width", "FAIL", "alembic_version.version_num column not found")
    elif alembic_version_col_length >= MIN_VERSION_NUM_LENGTH:
        add(
            "alembic_version_width",
            "PASS",
            f"version_num length={alembic_version_col_length} (>= {MIN_VERSION_NUM_LENGTH} required for 0004)",
        )
    else:
        add(
            "alembic_version_width",
            "FAIL",
            f"version_num length={alembic_version_col_length} (< {MIN_VERSION_NUM_LENGTH}; 0004 revision ID would fail)",
        )

    unexpected_tables = sorted(set(public_tables_rls) - {"alembic_version", "profiles"})
    if "profiles" not in public_tables_rls:
        add("profiles_table_exists", "FAIL", "public.profiles is missing")
    else:
        add(
            "profiles_table_exists",
            "PASS",
            f"public.profiles present (row_count={profiles_row_count})",
        )

    if auth_users_id_type == "uuid":
        add("auth_users_schema", "PASS", "auth.users.id exists with type uuid")
    else:
        add("auth_users_schema", "FAIL", f"expected auth.users.id type=uuid, got {auth_users_id_type!r}")

    col_issues: list[str] = []
    for col_name, spec in EXPECTED_PROFILES_COLUMNS.items():
        actual = profiles_columns.get(col_name)
        if actual is None:
            col_issues.append(f"missing column {col_name}")
            continue
        if actual.get("data_type") != spec["data_type"]:
            col_issues.append(
                f"{col_name}.data_type={actual.get('data_type')!r} (expected {spec['data_type']!r})"
            )
        if bool(actual.get("is_nullable")) != spec["is_nullable"]:
            col_issues.append(
                f"{col_name}.is_nullable={actual.get('is_nullable')!r} (expected {spec['is_nullable']!r})"
            )
        if spec["max_length"] is not None and actual.get("max_length") != spec["max_length"]:
            col_issues.append(
                f"{col_name}.max_length={actual.get('max_length')!r} (expected {spec['max_length']!r})"
            )
        if spec["has_default"] and not actual.get("has_default"):
            col_issues.append(f"{col_name} missing default")
    extra_cols = sorted(set(profiles_columns) - set(EXPECTED_PROFILES_COLUMNS))
    if extra_cols:
        col_issues.append(f"unexpected extra columns={extra_cols}")
    add(
        "profiles_columns",
        "PASS" if not col_issues else "FAIL",
        "all 4 columns match 0001+0002" if not col_issues else "; ".join(col_issues),
    )

    add(
        "profiles_primary_key",
        "PASS" if profiles_pk_columns == ["user_id"] else "FAIL",
        f"pk_columns={profiles_pk_columns}",
    )

    if profiles_auth_fk is None:
        add("profiles_auth_fk", "FAIL", "fk_profiles_user_id_auth_users is missing")
    else:
        fk_ok = (
            profiles_auth_fk.get("ref_schema") == "auth"
            and profiles_auth_fk.get("ref_table") == "users"
            and profiles_auth_fk.get("ref_columns") == ["id"]
            and profiles_auth_fk.get("columns") == ["user_id"]
            and profiles_auth_fk.get("on_delete") == "c"
        )
        add(
            "profiles_auth_fk",
            "PASS" if fk_ok else "FAIL",
            f"fk={profiles_auth_fk}",
        )

    add(
        "profiles_rls_enabled",
        "PASS" if public_tables_rls.get("profiles") is True else "FAIL",
        f"relrowsecurity={public_tables_rls.get('profiles')}",
    )

    policy_issues: list[str] = []
    for pol_name, expected_cmd in EXPECTED_PROFILES_POLICIES.items():
        actual = profiles_policies.get(pol_name)
        if actual is None:
            policy_issues.append(f"missing {pol_name}")
            continue
        if str(actual.get("cmd", "")).upper() != expected_cmd:
            policy_issues.append(f"{pol_name}.cmd={actual.get('cmd')} (expected {expected_cmd})")
        roles = set(actual.get("roles") or ())
        if roles != {"authenticated"}:
            policy_issues.append(f"{pol_name}.roles={sorted(roles)} (expected ['authenticated'])")
        qual = str(actual.get("qual") or "").lower()
        with_check = str(actual.get("with_check") or "").lower()
        if expected_cmd in {"SELECT", "UPDATE", "DELETE"} and (
            "auth.uid()" not in qual or "user_id" not in qual
        ):
            policy_issues.append(f"{pol_name} USING clause missing auth.uid()=user_id")
        if expected_cmd in {"INSERT", "UPDATE"} and (
            "auth.uid()" not in with_check or "user_id" not in with_check
        ):
            policy_issues.append(f"{pol_name} WITH CHECK clause missing auth.uid()=user_id")
    add(
        "profiles_rls_policies",
        "PASS" if not policy_issues else "FAIL",
        "all 4 profiles ownership policies match 0002"
        if not policy_issues
        else "; ".join(policy_issues),
    )

    missing_grants = sorted(FULL_DML_PRIVILEGES - profiles_auth_grants)
    add(
        "profiles_authenticated_grants",
        "PASS" if not missing_grants else "FAIL",
        "SELECT/INSERT/UPDATE/DELETE granted to authenticated (0003)"
        if not missing_grants
        else f"missing={missing_grants}",
    )

    if profiles_anon_grants:
        add(
            "profiles_anon_grants",
            "WARN",
            f"anon holds table-level grants={sorted(profiles_anon_grants)} (RLS policies target authenticated, so rows stay blocked, but revoking anon grants is recommended defense-in-depth)",
        )
    else:
        add("profiles_anon_grants", "PASS", "anon holds no DML grants on public.profiles")

    conflicts: list[str] = []
    conflicts.extend(f"table:{t}" for t in PENDING_TABLES if t in public_tables_rls)
    conflicts.extend(f"index:{i}" for i in PENDING_INDEXES if i in public_indexes)
    conflicts.extend(f"constraint:{c}" for c in PENDING_CONSTRAINTS if c in public_constraints)
    conflicts.extend(f"policy:{p}" for p in sorted(PENDING_POLICIES & public_policy_names))
    conflicts.extend(f"trigger:{t}" for t in PENDING_TRIGGERS if t in public_triggers)
    conflicts.extend(f"function:{f}" for f in PENDING_FUNCTIONS if f in public_functions)
    add(
        "pending_migration_conflicts",
        "PASS" if not conflicts else "FAIL",
        "no name conflicts with migrations 0004-0008"
        if not conflicts
        else f"conflicts={conflicts}",
    )

    if unexpected_tables:
        add(
            "extra_public_tables",
            "WARN",
            f"additional public tables present={unexpected_tables} (review if unmanaged)",
        )

    priv_issues: list[str] = []
    if not can_create_public:
        priv_issues.append("missing CREATE on schema public")
    if not can_usage_auth:
        priv_issues.append("missing USAGE on schema auth")
    if not can_reference_auth_users:
        priv_issues.append("missing REFERENCES on auth.users")
    add(
        "migration_role_privileges",
        "PASS" if not priv_issues else "FAIL",
        "connecting role has CREATE(public), USAGE(auth), REFERENCES(auth.users)"
        if not priv_issues
        else "; ".join(priv_issues),
    )

    return checks


def run_baseline_verification(normalized_url: str, raw_url: str = "") -> int:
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

            pg_version_num = int(conn.execute(text("SHOW server_version_num")).scalar_one())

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
            public_tables_rls = {row[0]: bool(row[1]) for row in tables_rows}

            alembic_revs: list[str] = []
            alembic_version_col_length: int | None = None
            if "alembic_version" in public_tables_rls:
                alembic_revs = [
                    row[0]
                    for row in conn.execute(
                        text("SELECT version_num FROM public.alembic_version ORDER BY version_num")
                    ).fetchall()
                ]
                len_row = conn.execute(
                    text(
                        """
                        SELECT data_type, character_maximum_length
                        FROM information_schema.columns
                        WHERE table_schema = 'public'
                          AND table_name = 'alembic_version'
                          AND column_name = 'version_num'
                        """
                    )
                ).fetchone()
                if len_row is None:
                    alembic_version_col_length = None
                elif len_row[1] is not None:
                    alembic_version_col_length = int(len_row[1])
                elif str(len_row[0]).lower() in {"text", "character varying"}:
                    alembic_version_col_length = -1
                else:
                    alembic_version_col_length = None

            profiles_columns: dict[str, dict[str, Any]] = {}
            profiles_pk_columns: list[str] = []
            profiles_auth_fk: dict[str, Any] | None = None
            profiles_policies: dict[str, dict[str, Any]] = {}
            profiles_auth_grants: set[str] = set()
            profiles_anon_grants: set[str] = set()
            profiles_row_count = 0

            if "profiles" in public_tables_rls:
                profiles_row_count = int(
                    conn.execute(text("SELECT COUNT(*) FROM public.profiles")).scalar_one()
                )
                for col_name, data_type, is_nullable, max_len, col_default in conn.execute(
                    text(
                        """
                        SELECT column_name, data_type, is_nullable,
                               character_maximum_length, column_default
                        FROM information_schema.columns
                        WHERE table_schema = 'public'
                          AND table_name = 'profiles'
                        """
                    )
                ).fetchall():
                    profiles_columns[col_name] = {
                        "data_type": data_type,
                        "is_nullable": str(is_nullable).upper() == "YES",
                        "max_length": int(max_len) if max_len is not None else None,
                        "has_default": col_default is not None,
                    }

                profiles_pk_columns = [
                    row[0]
                    for row in conn.execute(
                        text(
                            """
                            SELECT a.attname
                            FROM pg_constraint con
                            JOIN pg_class c ON c.oid = con.conrelid
                            JOIN pg_namespace n ON n.oid = c.relnamespace
                            JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
                            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                            WHERE n.nspname = 'public'
                              AND c.relname = 'profiles'
                              AND con.contype = 'p'
                            ORDER BY k.ord
                            """
                        )
                    ).fetchall()
                ]

                fk_row = conn.execute(
                    text(
                        """
                        SELECT
                            con.conname,
                            rn.nspname AS ref_schema,
                            rc.relname AS ref_table,
                            con.confdeltype::text AS on_delete,
                            ARRAY(
                                SELECT a.attname
                                FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
                                ORDER BY k.ord
                            ) AS cols,
                            ARRAY(
                                SELECT ra.attname
                                FROM unnest(con.confkey) WITH ORDINALITY AS rk(attnum, ord)
                                JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = rk.attnum
                                ORDER BY rk.ord
                            ) AS ref_cols
                        FROM pg_constraint con
                        JOIN pg_class c ON c.oid = con.conrelid
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        JOIN pg_class rc ON rc.oid = con.confrelid
                        JOIN pg_namespace rn ON rn.oid = rc.relnamespace
                        WHERE n.nspname = 'public'
                          AND c.relname = 'profiles'
                          AND con.contype = 'f'
                          AND con.conname = 'fk_profiles_user_id_auth_users'
                        """
                    )
                ).fetchone()
                if fk_row is not None:
                    profiles_auth_fk = {
                        "name": fk_row[0],
                        "ref_schema": fk_row[1],
                        "ref_table": fk_row[2],
                        "on_delete": fk_row[3],
                        "columns": list(fk_row[4]),
                        "ref_columns": list(fk_row[5]),
                    }

                for pol_name, cmd, roles, qual, with_check in conn.execute(
                    text(
                        """
                        SELECT policyname, cmd, roles, qual, with_check
                        FROM pg_policies
                        WHERE schemaname = 'public'
                          AND tablename = 'profiles'
                        """
                    )
                ).fetchall():
                    profiles_policies[pol_name] = {
                        "cmd": cmd,
                        "roles": list(roles) if roles else [],
                        "qual": qual,
                        "with_check": with_check,
                    }

                for grantee, priv in conn.execute(
                    text(
                        """
                        SELECT grantee, privilege_type
                        FROM information_schema.role_table_grants
                        WHERE table_schema = 'public'
                          AND table_name = 'profiles'
                          AND grantee IN ('authenticated', 'anon')
                        """
                    )
                ).fetchall():
                    if grantee == "authenticated":
                        profiles_auth_grants.add(str(priv).upper())
                    elif grantee == "anon":
                        profiles_anon_grants.add(str(priv).upper())

            auth_id_row = conn.execute(
                text(
                    """
                    SELECT data_type
                    FROM information_schema.columns
                    WHERE table_schema = 'auth'
                      AND table_name = 'users'
                      AND column_name = 'id'
                    """
                )
            ).fetchone()
            auth_users_id_type = auth_id_row[0] if auth_id_row else None

            public_indexes = {
                row[0]
                for row in conn.execute(
                    text("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'")
                ).fetchall()
            }
            public_constraints = {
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
            public_policy_names = {
                row[0]
                for row in conn.execute(
                    text("SELECT policyname FROM pg_policies WHERE schemaname = 'public'")
                ).fetchall()
            }
            public_triggers = {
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
            public_functions = {
                row[0]
                for row in conn.execute(
                    text(
                        """
                        SELECT p.proname
                        FROM pg_proc p
                        JOIN pg_namespace n ON n.oid = p.pronamespace
                        WHERE n.nspname = 'public'
                        """
                    )
                ).fetchall()
            }

            can_create_public = bool(
                conn.execute(text("SELECT has_schema_privilege(current_user, 'public', 'CREATE')")).scalar_one()
            )
            can_usage_auth = bool(
                conn.execute(text("SELECT has_schema_privilege(current_user, 'auth', 'USAGE')")).scalar_one()
            )
            can_reference_auth_users = (
                bool(conn.execute(text("SELECT has_table_privilege(current_user, 'auth.users', 'REFERENCES')")).scalar_one())
                if can_usage_auth
                else False
            )
    except Exception as exc:
        print(
            redact_database_secrets(
                f"Baseline verification FAILED ({type(exc).__name__}).",
                raw_url=raw_url,
                normalized_url=normalized_url,
            )
        )
        return 1
    finally:
        if engine is not None:
            engine.dispose()

    checks = evaluate_baseline_state(
        pg_version_num=pg_version_num,
        alembic_revs=alembic_revs,
        alembic_version_col_length=alembic_version_col_length,
        public_tables_rls=public_tables_rls,
        profiles_columns=profiles_columns,
        profiles_pk_columns=profiles_pk_columns,
        profiles_auth_fk=profiles_auth_fk,
        profiles_policies=profiles_policies,
        profiles_auth_grants=profiles_auth_grants,
        profiles_anon_grants=profiles_anon_grants,
        profiles_row_count=profiles_row_count,
        auth_users_id_type=auth_users_id_type,
        public_indexes=public_indexes,
        public_constraints=public_constraints,
        public_policy_names=public_policy_names,
        public_triggers=public_triggers,
        public_functions=public_functions,
        can_create_public=can_create_public,
        can_usage_auth=can_usage_auth,
        can_reference_auth_users=can_reference_auth_users,
    )

    failures = 0
    warnings = 0
    for item in checks:
        status = item["status"]
        if status == "FAIL":
            failures += 1
        elif status == "WARN":
            warnings += 1
        print(f"[{status}] {item['name']}: {item['detail']}")

    if failures:
        print(
            f"Baseline verification (0001-0003) FAILED "
            f"({failures} failed, {warnings} warnings, {len(checks)} checks)."
        )
        return 1
    print(
        f"Baseline verification (0001-0003) PASSED "
        f"({len(checks)} checks, {warnings} warnings). Ready for approved upgrade 0004-0008."
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Read-only Supabase verifier for migrations 0001-0003."
    )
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
        return run_baseline_verification(normalized_url, raw_url=raw_url)
    except KeyboardInterrupt:
        print("Verification cancelled.")
        return 130
    except Exception as exc:
        print(f"VERIFICATION FAILED ({type(exc).__name__}).")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
