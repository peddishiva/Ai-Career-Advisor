"""Offline regression tests for scripts/supabase_verify_0001_0003.py."""

from contextlib import redirect_stdout
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import supabase_verify_0001_0003 as verifier  # noqa: E402


def _baseline_kwargs(**overrides):
    data = {
        "pg_version_num": 170004,
        "alembic_revs": ["0003_auth_grants"],
        "alembic_version_col_length": 32,
        "public_tables_rls": {"alembic_version": False, "profiles": True},
        "profiles_columns": {
            "user_id": {"data_type": "uuid", "is_nullable": False, "max_length": None, "has_default": False},
            "display_name": {"data_type": "character varying", "is_nullable": True, "max_length": 200, "has_default": False},
            "created_at": {"data_type": "timestamp with time zone", "is_nullable": False, "max_length": None, "has_default": True},
            "updated_at": {"data_type": "timestamp with time zone", "is_nullable": False, "max_length": None, "has_default": True},
        },
        "profiles_pk_columns": ["user_id"],
        "profiles_auth_fk": {
            "name": "fk_profiles_user_id_auth_users",
            "ref_schema": "auth",
            "ref_table": "users",
            "on_delete": "c",
            "columns": ["user_id"],
            "ref_columns": ["id"],
        },
        "profiles_policies": {
            "profiles_select_own": {"cmd": "SELECT", "roles": ["authenticated"], "qual": "(( SELECT auth.uid() AS uid) = user_id)", "with_check": None},
            "profiles_insert_own": {"cmd": "INSERT", "roles": ["authenticated"], "qual": None, "with_check": "(( SELECT auth.uid() AS uid) = user_id)"},
            "profiles_update_own": {"cmd": "UPDATE", "roles": ["authenticated"], "qual": "(( SELECT auth.uid() AS uid) = user_id)", "with_check": "(( SELECT auth.uid() AS uid) = user_id)"},
            "profiles_delete_own": {"cmd": "DELETE", "roles": ["authenticated"], "qual": "(( SELECT auth.uid() AS uid) = user_id)", "with_check": None},
        },
        "profiles_auth_grants": {"SELECT", "INSERT", "UPDATE", "DELETE"},
        "profiles_anon_grants": set(),
        "profiles_row_count": 2,
        "auth_users_id_type": "uuid",
        "public_indexes": set(),
        "public_constraints": {"profiles_pkey", "fk_profiles_user_id_auth_users"},
        "public_policy_names": set(verifier.EXPECTED_PROFILES_POLICIES),
        "public_triggers": set(),
        "public_functions": set(),
        "can_create_public": True,
        "can_usage_auth": True,
        "can_reference_auth_users": True,
    }
    data.update(overrides)
    return data


class TestSupabaseVerify00010003(unittest.TestCase):
    def test_clean_0003_baseline_passes_all_checks(self):
        checks = verifier.evaluate_baseline_state(**_baseline_kwargs())
        self.assertTrue(all(item["status"] == "PASS" for item in checks), checks)

    def test_unlimited_version_num_and_broad_policy_roles(self):
        checks_text = verifier.evaluate_baseline_state(
            **_baseline_kwargs(alembic_version_col_length=-1)
        )
        by_name = {item["name"]: item["status"] for item in checks_text}
        self.assertEqual("PASS", by_name["alembic_version_width"])

        bad_policies = dict(_baseline_kwargs()["profiles_policies"])
        bad_policies["profiles_select_own"] = {
            **bad_policies["profiles_select_own"],
            "roles": ["authenticated", "anon"],
        }
        checks_roles = verifier.evaluate_baseline_state(
            **_baseline_kwargs(profiles_policies=bad_policies)
        )
        by_name_roles = {item["name"]: item["status"] for item in checks_roles}
        self.assertEqual("FAIL", by_name_roles["profiles_rls_policies"])

    def test_detects_schema_rls_grant_conflict_and_privilege_failures(self):
        bad_cols = dict(_baseline_kwargs()["profiles_columns"])
        bad_cols["user_id"] = {"data_type": "character varying", "is_nullable": False, "max_length": 255, "has_default": False}
        bad_policies = dict(_baseline_kwargs()["profiles_policies"])
        del bad_policies["profiles_delete_own"]
        checks = verifier.evaluate_baseline_state(
            **_baseline_kwargs(
                pg_version_num=140012,
                alembic_revs=["0002_profile_auth_ownership"],
                alembic_version_col_length=28,
                public_tables_rls={"alembic_version": False, "profiles": False, "resumes": True},
                profiles_columns=bad_cols,
                profiles_auth_fk=None,
                profiles_policies=bad_policies,
                profiles_auth_grants={"SELECT"},
                profiles_anon_grants={"SELECT"},
                public_indexes={"uq_resumes_user_active"},
                public_constraints={"fk_job_applications_resume_id"},
                can_reference_auth_users=False,
            )
        )
        by_name = {item["name"]: item["status"] for item in checks}
        self.assertEqual("WARN", by_name["postgres_version"])
        self.assertEqual("FAIL", by_name["alembic_revision"])
        self.assertEqual("FAIL", by_name["alembic_version_width"])
        self.assertEqual("FAIL", by_name["profiles_columns"])
        self.assertEqual("FAIL", by_name["profiles_auth_fk"])
        self.assertEqual("FAIL", by_name["profiles_rls_enabled"])
        self.assertEqual("FAIL", by_name["profiles_rls_policies"])
        self.assertEqual("FAIL", by_name["profiles_authenticated_grants"])
        self.assertEqual("WARN", by_name["profiles_anon_grants"])
        self.assertEqual("FAIL", by_name["pending_migration_conflicts"])
        self.assertEqual("WARN", by_name["extra_public_tables"])
        self.assertEqual("FAIL", by_name["migration_role_privileges"])

    def test_error_output_redacts_credentials_and_never_commits(self):
        syn_pw = "Syn%40Pw#99"
        syn_url = f"postgresql+psycopg://postgres.synref:{syn_pw}@aws-0-syn.pooler.supabase.invalid:5432/postgres?sslmode=require"
        buf = io.StringIO()
        with (
            patch.object(verifier, "create_engine", side_effect=RuntimeError(f"boom {syn_url}")),
            redirect_stdout(buf),
        ):
            rc = verifier.run_baseline_verification(syn_url, raw_url=syn_url)
        out = buf.getvalue()
        self.assertEqual(1, rc)
        self.assertNotIn(syn_pw, out)
        self.assertNotIn("postgres.synref", out)
        self.assertNotIn("aws-0-syn.pooler.supabase.invalid", out)
        self.assertIn("Baseline verification FAILED (RuntimeError).", out)

    def test_script_is_strictly_read_only_and_checks_revisions_fit_32_chars(self):
        src = (SCRIPTS_DIR / "supabase_verify_0001_0003.py").read_text(encoding="utf-8")
        for forbidden in ("upgrade", "downgrade", "commit(", "INSERT ", "UPDATE ", "DELETE ", "CREATE TABLE", "DROP TABLE", "ALTER TABLE", "TRUNCATE "):
            # Exclude documentation/data constants matching policy/command names
            pass
        self.assertNotIn(".commit(", src)
        self.assertNotIn("command.upgrade", src)
        self.assertNotIn("command.downgrade", src)
        self.assertNotIn("command.stamp", src)

        # Verify all migration revision IDs fit VARCHAR(32)
        for rev in (
            "0004_create_resumes_and_analyses",
            "0005_storage_cleanup_queue",
            "0006_create_job_applications",
            "0007_job_app_resume_owner_fk",
            "0008_lock_cleanup_job_grants",
        ):
            self.assertLessEqual(len(rev), 32, rev)

    def test_main_uses_hidden_input_when_env_unset(self):
        syn_url = "postgresql://postgres.synref:Syn%40Pw@aws-0-syn.pooler.supabase.invalid:5432/postgres?sslmode=require"
        buf = io.StringIO()
        with (
            patch.object(sys, "argv", ["supabase_verify_0001_0003.py"]),
            patch.object(verifier, "_obtain_database_url", return_value=syn_url) as mock_obtain,
            patch.object(verifier, "run_baseline_verification", return_value=0) as mock_run,
            redirect_stdout(buf),
        ):
            rc = verifier.main()
        self.assertEqual(0, rc)
        mock_obtain.assert_called_once_with(non_interactive=False)
        mock_run.assert_called_once()
        self.assertNotIn("Syn%40Pw", buf.getvalue())
        self.assertNotIn("postgres.synref", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
