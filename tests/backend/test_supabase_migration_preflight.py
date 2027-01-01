"""Regression tests for scripts/supabase_migration_preflight.py (offline only)."""

from contextlib import redirect_stdout
import io
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import supabase_migration_preflight as preflight  # noqa: E402


SYNTHETIC_USER = "postgres.synprojref99"
SYNTHETIC_DECODED_PW = "SyN@p#ss/1%!+word\\end"
SYNTHETIC_ENCODED_PW = "SyN%40p%23ss%2F1%25%21%2Bword%5Cend"
SYNTHETIC_ENCODED_PW_LOWER = "SyN%40p%23ss%2f1%25%21%2bword%5cend"
SYNTHETIC_PERCENT_ESCAPED_PW = SYNTHETIC_ENCODED_PW.replace("%", "%%")
SYNTHETIC_SSL_PASSWORD = "synthetic-ssl-key-secret"
SYNTHETIC_HOST = "aws-0-syn-region.pooler.supabase.invalid"
SYNTHETIC_RAW_URL = (
    f"postgres://{SYNTHETIC_USER}:{SYNTHETIC_ENCODED_PW}@{SYNTHETIC_HOST}:5432"
    f"/postgres?sslmode=require&sslpassword={SYNTHETIC_SSL_PASSWORD}"
)
SYNTHETIC_NORMALIZED_URL = (
    f"postgresql+psycopg://{SYNTHETIC_USER}:{SYNTHETIC_ENCODED_PW}@{SYNTHETIC_HOST}:5432"
    f"/postgres?sslmode=require&sslpassword={SYNTHETIC_SSL_PASSWORD}"
)
SYNTHETIC_ESCAPED_URL = SYNTHETIC_NORMALIZED_URL.replace("%", "%%")
SYNTHETIC_SECRETS = (
    SYNTHETIC_RAW_URL,
    SYNTHETIC_NORMALIZED_URL,
    SYNTHETIC_ESCAPED_URL,
    SYNTHETIC_USER,
    SYNTHETIC_DECODED_PW,
    SYNTHETIC_ENCODED_PW,
    SYNTHETIC_ENCODED_PW_LOWER,
    SYNTHETIC_PERCENT_ESCAPED_PW,
    SYNTHETIC_DECODED_PW.replace("\\", "\\\\"),
    SYNTHETIC_SSL_PASSWORD,
    SYNTHETIC_HOST,
)


class _FakeResult:
    def __init__(self, scalar=None, rows=None):
        self._scalar = scalar
        self._rows = rows or []

    def scalar_one(self):
        return self._scalar

    def fetchall(self):
        return self._rows


class TestSupabaseMigrationPreflight(unittest.TestCase):
    def _assert_no_secrets(self, text: str) -> None:
        for secret in SYNTHETIC_SECRETS:
            self.assertNotIn(secret, text)

    def test_validate_database_url_rejects_unsafe_inputs_without_leaking(self):
        secret_token = "SuperSecretToken_98765"
        cases = (
            "",
            f"sqlite:///./{secret_token}.db",
            f"postgresql+psycopg2://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}:5432/postgres?sslmode=require",
            f"{secret_token}://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}:5432/postgres?sslmode=require",
            f"postgresql://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}:6543/postgres?sslmode=require",
            f"postgresql://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}/postgres?sslmode=require",
            f"postgresql://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}:5432/postgres",
            f"postgresql://{SYNTHETIC_USER}:{secret_token}@{SYNTHETIC_HOST}:5432/postgres?sslmode=disable",
            f"postgresql://{SYNTHETIC_USER}@{SYNTHETIC_HOST}:5432/postgres?sslmode=require",
            f"not-a-valid-url-{secret_token}",
        )
        for candidate in cases:
            with self.subTest(candidate=candidate[:28]):
                with self.assertRaises(ValueError) as ctx:
                    preflight.validate_database_url(candidate)
                self.assertIsNone(ctx.exception.__cause__)
                self.assertNotIn(secret_token, str(ctx.exception))
                self.assertNotIn(SYNTHETIC_USER, str(ctx.exception))
                self.assertNotIn(SYNTHETIC_HOST, str(ctx.exception))

    def test_validate_database_url_accepts_port_5432_sslmode_require(self):
        normalized, summary = preflight.validate_database_url(SYNTHETIC_RAW_URL)
        self.assertEqual(normalized, SYNTHETIC_NORMALIZED_URL)
        self.assertEqual(
            summary,
            {
                "driver": "postgresql+psycopg",
                "port": 5432,
                "sslmode": "require",
                "database": "postgres",
            },
        )
        self._assert_no_secrets(repr(summary))

    def test_redact_database_secrets_scrubs_all_forms_and_keeps_benign_text(self):
        leaked_traceback = "\n".join(
            [
                "Traceback (most recent call last):",
                '  File "backend/db/migrations/env.py", line 28, in <module>',
                f"raw={SYNTHETIC_RAW_URL}",
                f"norm={SYNTHETIC_NORMALIZED_URL}",
                f"cfg={SYNTHETIC_ESCAPED_URL}",
                f"encoded={SYNTHETIC_ENCODED_PW}",
                f"encoded_lower={SYNTHETIC_ENCODED_PW_LOWER}",
                f"cfg_pw={SYNTHETIC_PERCENT_ESCAPED_PW}",
                f"decoded={SYNTHETIC_DECODED_PW}",
                f"repr_pw={SYNTHETIC_DECODED_PW.replace(chr(92), chr(92) * 2)}",
                f"connection to server at \"{SYNTHETIC_HOST}\", port 5432 failed for user \"{SYNTHETIC_USER}\"",
                "dsn: host=other.internal.example user='alt_user' password=\"alt_secret_pw\" sslpassword=alt_ssl_pw",
                "other_uri=postgresql+asyncpg://otheruser:otherpw@otherhost.invalid:5432/app?sslmode=require",
                "INFO  [alembic.runtime.migration] Context impl PostgresqlImpl.",
                "0006_create_job_applications (head)",
            ]
        )
        redacted = preflight.redact_database_secrets(
            leaked_traceback,
            raw_url=SYNTHETIC_RAW_URL,
            normalized_url=SYNTHETIC_NORMALIZED_URL,
        )
        self._assert_no_secrets(redacted)
        self.assertNotIn("alt_user", redacted)
        self.assertNotIn("alt_secret_pw", redacted)
        self.assertNotIn("alt_ssl_pw", redacted)
        self.assertNotIn("otheruser", redacted)
        self.assertNotIn("otherpw", redacted)
        self.assertNotIn("otherhost.invalid", redacted)
        self.assertIn("[REDACTED_DATABASE_URL]", redacted)
        self.assertIn("backend/db/migrations/env.py", redacted)
        self.assertIn("Context impl PostgresqlImpl.", redacted)
        self.assertIn("0006_create_job_applications (head)", redacted)

    def test_redact_database_secrets_handles_unparseable_url_with_at_in_password(self):
        malformed_url = f"postgresql://{SYNTHETIC_USER}:raw@pw#1@{SYNTHETIC_HOST}:5432/postgres?sslmode=require"
        output = f"boom: {malformed_url} and raw@pw#1 and {SYNTHETIC_HOST}"
        redacted = preflight.redact_database_secrets(output, raw_url=malformed_url)
        self.assertNotIn(malformed_url, redacted)
        self.assertNotIn("raw@pw#1", redacted)
        self.assertNotIn(SYNTHETIC_USER, redacted)
        self.assertNotIn(SYNTHETIC_HOST, redacted)

    def test_redact_database_secrets_handles_quote_plus_space_password(self):
        raw_url = f"postgresql://{SYNTHETIC_USER}:word+with+space@{SYNTHETIC_HOST}:5432/postgres?sslmode=require"
        output = "err: word with space / word+with+space / word%20with%20space"
        redacted = preflight.redact_database_secrets(output, raw_url=raw_url)
        self.assertNotIn("word with space", redacted)
        self.assertNotIn("word+with+space", redacted)
        self.assertNotIn("word%20with%20space", redacted)

    def test_run_read_only_checks_executes_only_selects_and_redacts_alembic_failure(self):
        executed_sql: list[str] = []
        fake_conn = MagicMock()

        def fake_execute(statement):
            sql = str(statement)
            executed_sql.append(sql)
            if "SELECT 1" in sql:
                return _FakeResult(scalar=1)
            if "pg_tables" in sql:
                return _FakeResult(rows=[("alembic_version",), ("profiles",)])
            if "alembic_version" in sql:
                return _FakeResult(rows=[("0006_create_job_applications",)])
            raise AssertionError(f"Unexpected SQL executed: {sql}")

        fake_conn.execute.side_effect = fake_execute
        fake_conn.__enter__.return_value = fake_conn
        fake_conn.__exit__.return_value = False

        fake_engine = MagicMock()
        fake_engine.connect.return_value = fake_conn

        fake_proc = subprocess.CompletedProcess(
            args=[sys.executable, "-m", "alembic", "current"],
            returncode=1,
            stdout=f"stdout leak: {SYNTHETIC_NORMALIZED_URL}\n",
            stderr=(
                f"stderr leak: {SYNTHETIC_ENCODED_PW} {SYNTHETIC_DECODED_PW} "
                f"{SYNTHETIC_PERCENT_ESCAPED_PW} {SYNTHETIC_USER} {SYNTHETIC_HOST} "
                f"{SYNTHETIC_SSL_PASSWORD}\n"
            ),
        )

        buf = io.StringIO()
        with (
            patch.object(preflight, "create_engine", return_value=fake_engine),
            patch.object(preflight.subprocess, "run", return_value=fake_proc) as mock_run,
            redirect_stdout(buf),
        ):
            rc = preflight._run_read_only_checks(
                SYNTHETIC_NORMALIZED_URL,
                raw_url=SYNTHETIC_RAW_URL,
            )

        out = buf.getvalue()
        self.assertEqual(rc, 1)
        self._assert_no_secrets(out)
        self.assertIn("Connection test (SELECT 1): PASS (result=1)", out)
        self.assertIn("Potential migration conflicts: profiles", out)
        self.assertIn("alembic_version rows: 0006_create_job_applications", out)
        fake_conn.commit.assert_not_called()
        fake_engine.dispose.assert_called_once()
        self.assertEqual(len(executed_sql), 3)
        for sql in executed_sql:
            self.assertTrue(sql.lstrip().upper().startswith("SELECT"))
        args, kwargs = mock_run.call_args
        self.assertEqual(args[0], [sys.executable, "-m", "alembic", "current"])
        self.assertEqual(kwargs["env"]["DATABASE_URL"], SYNTHETIC_NORMALIZED_URL)
        self.assertEqual(kwargs["env"]["DATABASE_ECHO"], "false")

    def test_run_read_only_checks_suppresses_create_engine_and_connect_errors(self):
        for target_error in (
            RuntimeError(f"create_engine boom {SYNTHETIC_NORMALIZED_URL}"),
            RuntimeError(f"connect boom {SYNTHETIC_DECODED_PW} {SYNTHETIC_ENCODED_PW}"),
        ):
            buf = io.StringIO()
            with self.subTest(err=type(target_error).__name__, msg=str(target_error)[:14]):
                if "create_engine" in str(target_error):
                    cm = patch.object(preflight, "create_engine", side_effect=target_error)
                else:
                    fake_engine = MagicMock()
                    fake_engine.connect.side_effect = target_error
                    cm = patch.object(preflight, "create_engine", return_value=fake_engine)
                with cm, patch.object(preflight.subprocess, "run") as mock_run, redirect_stdout(buf):
                    rc = preflight._run_read_only_checks(
                        SYNTHETIC_NORMALIZED_URL,
                        raw_url=SYNTHETIC_RAW_URL,
                    )
                self.assertEqual(rc, 1)
                self._assert_no_secrets(buf.getvalue())
                self.assertIn("Connection check FAILED (RuntimeError).", buf.getvalue())
                mock_run.assert_not_called()

    def test_run_read_only_checks_suppresses_subprocess_exception(self):
        fake_conn = MagicMock()
        fake_conn.execute.side_effect = [
            _FakeResult(scalar=1),
            _FakeResult(rows=[]),
        ]
        fake_conn.__enter__.return_value = fake_conn
        fake_conn.__exit__.return_value = False
        fake_engine = MagicMock()
        fake_engine.connect.return_value = fake_conn

        buf = io.StringIO()
        with (
            patch.object(preflight, "create_engine", return_value=fake_engine),
            patch.object(
                preflight.subprocess,
                "run",
                side_effect=OSError(f"spawn failed with {SYNTHETIC_RAW_URL}"),
            ),
            redirect_stdout(buf),
        ):
            rc = preflight._run_read_only_checks(
                SYNTHETIC_NORMALIZED_URL,
                raw_url=SYNTHETIC_RAW_URL,
            )

        out = buf.getvalue()
        self.assertEqual(rc, 1)
        self._assert_no_secrets(out)
        self.assertIn("`alembic current` FAILED (OSError).", out)

    def test_main_handles_unexpected_exception_without_traceback_or_secrets(self):
        buf = io.StringIO()
        with (
            patch.object(sys, "argv", ["supabase_migration_preflight.py"]),
            patch.object(preflight, "_obtain_database_url", return_value=SYNTHETIC_RAW_URL),
            patch.object(
                preflight,
                "_run_read_only_checks",
                side_effect=RuntimeError(f"unexpected {SYNTHETIC_RAW_URL} {SYNTHETIC_ENCODED_PW}"),
            ),
            redirect_stdout(buf),
        ):
            rc = preflight.main()

        out = buf.getvalue()
        self.assertEqual(rc, 1)
        self._assert_no_secrets(out)
        self.assertNotIn("Traceback", out)
        self.assertIn("PREFLIGHT FAILED (RuntimeError).", out)

    def test_main_passes_raw_url_and_uses_hidden_input_when_unset(self):
        buf = io.StringIO()
        with (
            patch.object(sys, "argv", ["supabase_migration_preflight.py"]),
            patch.object(preflight, "load_dotenv"),
            patch.dict("os.environ", {}, clear=True),
            patch.object(preflight.sys.stdin, "isatty", return_value=True),
            patch.object(preflight.getpass, "getpass", return_value=SYNTHETIC_RAW_URL) as mock_getpass,
            patch.object(preflight, "_run_read_only_checks", return_value=0) as mock_checks,
            redirect_stdout(buf),
        ):
            rc = preflight.main()

        self.assertEqual(rc, 0)
        mock_getpass.assert_called_once()
        mock_checks.assert_called_once_with(SYNTHETIC_NORMALIZED_URL, raw_url=SYNTHETIC_RAW_URL)
        self._assert_no_secrets(buf.getvalue())


if __name__ == "__main__":
    unittest.main()
