"""Offline tests for supabase_backup_profiles.py and enhanced post-migration checks."""

from contextlib import redirect_stdout
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import supabase_backup_profiles as backup  # noqa: E402
import supabase_post_migration_verify as post_verify  # noqa: E402


class TestProfilesBackupAndPostVerify(unittest.TestCase):
    def _sample_payload(self) -> dict:
        return {
            "captured_at_utc": "2027-01-02T00:00:00+00:00",
            "pg_version_num": 170004,
            "alembic_revisions": ["0003_auth_grants"],
            "table": "public.profiles",
            "rls_enabled": True,
            "columns": [
                {"column_name": "user_id", "ordinal_position": 1, "data_type": "uuid", "udt_name": "uuid", "is_nullable": False, "character_maximum_length": None, "column_default": None},
            ],
            "constraints": [
                {"name": "profiles_pkey", "contype": "p", "definition": "PRIMARY KEY (user_id)"},
            ],
            "indexes": [
                {"name": "profiles_pkey", "definition": "CREATE UNIQUE INDEX profiles_pkey ON public.profiles USING btree (user_id)"},
            ],
            "policies": [
                {"policyname": "profiles_select_own", "permissive": "PERMISSIVE", "roles": ["authenticated"], "cmd": "SELECT", "qual": "(( SELECT auth.uid() AS uid) = user_id)", "with_check": None},
            ],
            "grants": [
                {"grantee": "authenticated", "privilege_type": "SELECT", "is_grantable": False},
            ],
            "row_count": 1,
            "rows": [
                {
                    "user_id": "11111111-1111-1111-1111-111111111111",
                    "display_name": "O'Brien",
                    "created_at": "2027-01-01T00:00:00+00:00",
                    "updated_at": "2027-01-01T00:00:00+00:00",
                }
            ],
        }

    def test_backup_envelope_sql_rendering_and_integrity_checks(self):
        payload = self._sample_payload()
        envelope = backup.build_backup_envelope(payload)
        sql_text = backup.render_sql_backup(payload)
        self.assertIn("'O''Brien'", sql_text)
        self.assertIn("ON CONFLICT (user_id) DO NOTHING", sql_text)
        self.assertIn("ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;", sql_text)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            json_path = root / "profiles_test.backup.json"
            sql_path = root / "profiles_test.backup.sql"
            sha_path = root / "profiles_test.backup.json.sha256"

            json_path.write_text(json.dumps(envelope, indent=2), encoding="utf-8")
            sql_path.write_text(sql_text, encoding="utf-8")
            sha_path.write_text(
                f"{hashlib.sha256(json_path.read_bytes()).hexdigest()}  {json_path.name}\n",
                encoding="utf-8",
            )

            ok, issues = backup.verify_backup_files(json_path)
            self.assertTrue(ok, issues)

            # Tampering fails checksum + payload digest
            tampered = dict(envelope)
            tampered["payload"] = dict(payload, row_count=99)
            json_path.write_text(json.dumps(tampered, indent=2), encoding="utf-8")
            ok_tampered, issues_tampered = backup.verify_backup_files(json_path)
            self.assertFalse(ok_tampered)
            self.assertTrue(any("mismatch" in msg.lower() for msg in issues_tampered))

            # Credential pattern fails secret scan
            leaked = json.dumps(envelope) + "\npostgresql://u:p@host:5432/postgres"
            json_path.write_text(leaked, encoding="utf-8")
            ok_secret, issues_secret = backup.verify_backup_files(json_path)
            self.assertFalse(ok_secret)
            self.assertTrue(any("credential" in msg.lower() for msg in issues_secret))

    def test_create_profiles_backup_is_read_only_and_redacts_errors(self):
        syn_url = "postgresql+psycopg://postgres.synref:Syn%40Pw@aws-0-syn.pooler.supabase.invalid:5432/postgres?sslmode=require"
        buf = io.StringIO()
        with (
            patch.object(backup, "create_engine", side_effect=RuntimeError(f"boom {syn_url}")),
            redirect_stdout(buf),
        ):
            rc = backup.create_profiles_backup(syn_url, raw_url=syn_url)
        self.assertEqual(1, rc)
        self.assertNotIn("Syn%40Pw", buf.getvalue())
        self.assertNotIn("postgres.synref", buf.getvalue())

        src = (SCRIPTS_DIR / "supabase_backup_profiles.py").read_text(encoding="utf-8")
        self.assertNotIn(".commit(", src)
        self.assertNotIn("command.upgrade", src)

    def test_create_profiles_backup_end_to_end_mocked(self):
        fake_conn = MagicMock()
        ts = datetime(2027, 1, 1, tzinfo=timezone.utc)
        results = [
            MagicMock(scalar_one=MagicMock(return_value=1)),  # SELECT 1
            MagicMock(scalar_one=MagicMock(return_value="170004")),  # version
            MagicMock(fetchall=MagicMock(return_value=[("0003_auth_grants",)])),  # alembic_version
            MagicMock(fetchone=MagicMock(return_value=(True,))),  # rls_enabled
            MagicMock(fetchall=MagicMock(return_value=[("user_id", 1, "uuid", "uuid", "NO", None, None)])),
            MagicMock(fetchall=MagicMock(return_value=[("profiles_pkey", "p", "PRIMARY KEY (user_id)")])),
            MagicMock(fetchall=MagicMock(return_value=[("profiles_pkey", "CREATE UNIQUE INDEX ...")])),
            MagicMock(fetchall=MagicMock(return_value=[("profiles_select_own", "PERMISSIVE", ["authenticated"], "SELECT", "(auth.uid() = user_id)", None)])),
            MagicMock(fetchall=MagicMock(return_value=[("authenticated", "SELECT", "NO")])),
            MagicMock(fetchall=MagicMock(return_value=[("11111111-1111-1111-1111-111111111111", "Alice", ts, ts)])),
        ]
        fake_conn.execute.side_effect = results
        fake_conn.__enter__.return_value = fake_conn
        fake_conn.__exit__.return_value = False
        fake_engine = MagicMock()
        fake_engine.connect.return_value = fake_conn

        syn_url = "postgresql+psycopg://postgres.synref:Syn%40Pw@aws-0-syn.pooler.supabase.invalid:5432/postgres?sslmode=require"
        with tempfile.TemporaryDirectory() as td, patch.object(backup, "create_engine", return_value=fake_engine):
            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = backup.create_profiles_backup(syn_url, raw_url=syn_url, output_dir=Path(td))
            self.assertEqual(0, rc, buf.getvalue())
            self.assertNotIn("Alice", buf.getvalue())
            self.assertNotIn("Syn%40Pw", buf.getvalue())
            fake_conn.commit.assert_not_called()
            self.assertEqual(1, len(list(Path(td).glob("*.backup.json"))))
            self.assertEqual(1, len(list(Path(td).glob("*.backup.sql"))))
            self.assertEqual(1, len(list(Path(td).glob("*.backup.json.sha256"))))

    def test_post_migration_evaluator_checks_data_integrity_and_orphans(self):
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
        rows = [
            {
                "user_id": "11111111-1111-1111-1111-111111111111",
                "display_name": "Alice",
                "created_at": "2027-01-01T00:00:00+00:00",
                "updated_at": "2027-01-01T00:00:00+00:00",
            }
        ]
        digest = post_verify._hash_profile_rows(rows)

        ok_checks = post_verify.evaluate_post_migration_state(
            expected_head="0008_lock_cleanup_job_grants",
            alembic_revs=["0008_lock_cleanup_job_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints,
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES),
            profiles_columns=dict(post_verify.EXPECTED_PROFILES_COLUMNS),
            profiles_row_count=1,
            profiles_rows_sha256=digest,
            expected_profiles_row_count=1,
            expected_profiles_rows_sha256=digest,
            orphaned_analyses=0,
            mismatched_app_resumes=0,
            anon_grants_by_table={"profiles": {"SELECT"}},
        )
        self.assertTrue(all(c["passed"] for c in ok_checks), ok_checks)
        self.assertTrue(any(c.get("warning") and c["name"] == "anon_grants_audit" for c in ok_checks))

        bad_checks = post_verify.evaluate_post_migration_state(
            expected_head="0008_lock_cleanup_job_grants",
            alembic_revs=["0008_lock_cleanup_job_grants"],
            rls_by_table=all_tables,
            policies_by_table=post_verify.EXPECTED_POLICIES,
            grants_by_table=all_grants,
            constraints=all_constraints - {"ck_job_applications_status"},
            triggers=set(),
            indexes=set(post_verify.EXPECTED_INDEXES) - {"ix_job_applications_user_status"},
            profiles_columns=dict(post_verify.EXPECTED_PROFILES_COLUMNS),
            profiles_row_count=0,
            profiles_rows_sha256="0" * 64,
            expected_profiles_row_count=1,
            expected_profiles_rows_sha256=digest,
            orphaned_analyses=1,
            mismatched_app_resumes=2,
        )
        failed = {c["name"] for c in bad_checks if not c["passed"]}
        self.assertEqual(
            {
                "profiles_data_integrity",
                "relational_ownership_integrity",
                "expected_indexes",
                "unique_and_check_constraints",
            },
            failed,
        )

    def test_gitignore_excludes_backups_and_checksums(self):
        gi = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8")
        for line in ("backups/", "*.backup.json", "*.backup.sql", "*.backup.sha256"):
            self.assertIn(line, gi)


if __name__ == "__main__":
    unittest.main()
