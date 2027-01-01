"""Offline regression tests for migration 0009 and --expected-revision support."""

from contextlib import redirect_stdout
import importlib.util
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_DIR = REPO_ROOT / "backend"
SCRIPTS_DIR = REPO_ROOT / "scripts"
for entry in (str(BACKEND_DIR), str(SCRIPTS_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import supabase_post_migration_verify as post_verify  # noqa: E402


def _load_0009():
    path = BACKEND_DIR / "db" / "migrations" / "versions" / "0009_revoke_anon_table_grants.py"
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


class TestMigration0009AnonGrants(unittest.TestCase):
    def test_revision_metadata_and_length(self):
        m9 = _load_0009()
        self.assertEqual("0009_revoke_anon_table_grants", m9.revision)
        self.assertLessEqual(len(m9.revision), 32)
        self.assertEqual("0008_lock_cleanup_job_grants", m9.down_revision)
        self.assertEqual("0009_revoke_anon_table_grants", post_verify.expected_alembic_head())

    def test_upgrade_revokes_all_anon_privileges_on_all_five_tables_on_postgres(self):
        m9 = _load_0009()
        statements: list[str] = []
        bind = MagicMock()
        bind.dialect.name = "postgresql"
        with (
            patch.object(m9.op, "get_bind", return_value=bind),
            patch.object(m9.op, "execute", side_effect=lambda sql: statements.append(str(sql))),
        ):
            m9.upgrade()

        self.assertEqual(5, len(statements))
        for table in (
            "profiles",
            "resumes",
            "resume_analyses",
            "storage_cleanup_jobs",
            "job_applications",
        ):
            matching = [s for s in statements if f"public.{table}" in s]
            self.assertEqual(1, len(matching), f"Expected revoke statement for {table}")
            sql = matching[0]
            self.assertIn(f"to_regclass('public.{table}') IS NOT NULL", sql)
            self.assertIn(f"REVOKE ALL PRIVILEGES ON TABLE public.{table} FROM PUBLIC;", sql)
            self.assertIn("pg_roles WHERE rolname = 'anon'", sql)
            self.assertIn(f"REVOKE ALL PRIVILEGES ON TABLE public.{table} FROM anon;", sql)

    def test_upgrade_is_noop_on_sqlite_and_downgrade_does_not_regrant_anon(self):
        m9 = _load_0009()
        sqlite_bind = MagicMock()
        sqlite_bind.dialect.name = "sqlite"
        with (
            patch.object(m9.op, "get_bind", return_value=sqlite_bind),
            patch.object(m9.op, "execute") as mock_exec,
        ):
            m9.upgrade()
            m9.downgrade()
        mock_exec.assert_not_called()

        pg_bind = MagicMock()
        pg_bind.dialect.name = "postgresql"
        with (
            patch.object(m9.op, "get_bind", return_value=pg_bind),
            patch.object(m9.op, "execute") as mock_pg_exec,
        ):
            m9.downgrade()
        mock_pg_exec.assert_not_called()

    def test_post_verify_accepts_explicit_expected_revision_0008(self):
        all_tables = {t: True for t in ("profiles", "resumes", "resume_analyses", "storage_cleanup_jobs", "job_applications")}
        all_grants = {
            t: {"SELECT", "INSERT", "UPDATE", "DELETE"}
            for t in ("profiles", "resumes", "resume_analyses", "job_applications")
        }
        all_grants["storage_cleanup_jobs"] = {"SELECT"}
        all_constraints = (
            set(post_verify.EXPECTED_AUTH_FKS.values())
            | set(post_verify.EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS)
            | {"fk_resume_analyses_resume_user", "fk_job_applications_resume_user"}
        )
        checks = post_verify.evaluate_post_migration_state(
            expected_head="0008_lock_cleanup_job_grants",
            alembic_revs=["0008_lock_cleanup_job_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
            profiles_columns=dict(post_verify.EXPECTED_PROFILES_COLUMNS),
            orphaned_analyses=0,
            mismatched_app_resumes=0,
        )
        self.assertTrue(all(c["passed"] for c in checks), checks)

    def test_post_verify_main_forwards_expected_revision_arg(self):
        syn_url = "postgresql://postgres.synref:Syn%40Pw@aws-0-syn.pooler.supabase.invalid:5432/postgres?sslmode=require"
        buf = io.StringIO()
        with (
            patch.object(
                sys,
                "argv",
                [
                    "supabase_post_migration_verify.py",
                    "--expected-revision",
                    "0008_lock_cleanup_job_grants",
                    "--require-zero-anon",
                ],
            ),
            patch.object(post_verify, "_obtain_database_url", return_value=syn_url),
            patch.object(post_verify, "run_post_migration_verification", return_value=0) as mock_run,
            redirect_stdout(buf),
        ):
            rc = post_verify.main()
        self.assertEqual(0, rc)
        self.assertEqual("0008_lock_cleanup_job_grants", mock_run.call_args.kwargs["expected_revision"])
        self.assertTrue(mock_run.call_args.kwargs["require_zero_anon"])

    def test_effective_anon_public_auth_and_storage_bucket_checks(self):
        all_tables = {t: True for t in ("profiles", "resumes", "resume_analyses", "storage_cleanup_jobs", "job_applications")}
        all_grants = {
            t: {"SELECT", "INSERT", "UPDATE", "DELETE"}
            for t in ("profiles", "resumes", "resume_analyses", "job_applications")
        }
        all_grants["storage_cleanup_jobs"] = {"SELECT"}
        all_constraints = (
            set(post_verify.EXPECTED_AUTH_FKS.values())
            | set(post_verify.EXPECTED_CHECK_AND_UNIQUE_CONSTRAINTS)
            | {"fk_resume_analyses_resume_user", "fk_job_applications_resume_user"}
        )
        zero_anon = {t: set() for t in all_tables}
        ok = post_verify.evaluate_post_migration_state(
            expected_head="0009_revoke_anon_table_grants",
            alembic_revs=["0009_revoke_anon_table_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
            profiles_columns=dict(post_verify.EXPECTED_PROFILES_COLUMNS),
            orphaned_analyses=0,
            mismatched_app_resumes=0,
            anon_grants_by_table=zero_anon,
            effective_anon_privs_by_table=zero_anon,
            public_grants_by_table=zero_anon,
            anon_inherited_roles=[],
            effective_auth_privs_by_table=all_grants,
            storage_bucket_info={
                "exists": True,
                "id": "career-private",
                "public": False,
                "file_size_limit": 5 * 1024 * 1024,
                "allowed_mime_types": [
                    "application/pdf",
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                ],
            },
            storage_objects_policies=[],
            require_zero_anon=True,
        )
        self.assertTrue(all(c["passed"] and not c.get("warning") for c in ok), ok)

        bad_eff = dict(zero_anon, profiles={"TRUNCATE"})
        bad_pub = dict(zero_anon, resumes={"SELECT"})
        bad_auth = dict(all_grants, storage_cleanup_jobs={"SELECT", "DELETE"})
        failing = post_verify.evaluate_post_migration_state(
            expected_head="0009_revoke_anon_table_grants",
            alembic_revs=["0009_revoke_anon_table_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
            anon_grants_by_table=zero_anon,
            effective_anon_privs_by_table=bad_eff,
            public_grants_by_table=bad_pub,
            anon_inherited_roles=["extra_role"],
            effective_auth_privs_by_table=bad_auth,
            storage_bucket_info={"exists": True, "id": "career-private", "public": True, "file_size_limit": None, "allowed_mime_types": []},
            storage_objects_policies=[{"policyname": "bad_anon_read", "roles": ["anon"], "qual": "bucket_id = 'career-private'", "with_check": None}],
            require_zero_anon=True,
        )
        failed_names = {c["name"] for c in failing if not c["passed"]}
        self.assertEqual(
            {
                "effective_anon_privileges",
                "public_role_grants",
                "authenticated_effective_access",
                "storage_bucket_career_private",
                "storage_objects_policies",
            },
            failed_names,
        )


if __name__ == "__main__":
    unittest.main()
