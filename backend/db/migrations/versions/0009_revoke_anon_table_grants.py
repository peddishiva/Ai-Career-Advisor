"""Revoke unnecessary table-level privileges from anon and PUBLIC roles.

Revision ID: 0009_revoke_anon_table_grants
Revises: 0008_lock_cleanup_job_grants
Create Date: 2027-01-02

DO NOT EXECUTE until separately approved after migrations 0004-0008 are verified.

Live post-migration verification at revision 0008_lock_cleanup_job_grants flagged:
  anon holds ['REFERENCES', 'TRIGGER', 'TRUNCATE'] on all five application tables:
  profiles, resumes, resume_analyses, storage_cleanup_jobs, job_applications.

Even though PostgREST only exposes SELECT/INSERT/UPDATE/DELETE (and RLS blocks
unauthenticated row access), TRUNCATE bypasses RLS in PostgreSQL and neither
`anon` nor `PUBLIC` needs table-level privileges on authenticated app tables.
"""

from typing import Sequence, Union

from alembic import op


revision: str = "0009_revoke_anon_table_grants"
down_revision: Union[str, Sequence[str], None] = "0008_lock_cleanup_job_grants"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_APP_TABLES = (
    "profiles",
    "resumes",
    "resume_analyses",
    "storage_cleanup_jobs",
    "job_applications",
)


def _is_postgresql() -> bool:
    return op.get_bind().dialect.name == "postgresql"


def upgrade() -> None:
    if not _is_postgresql():
        return

    for table in _APP_TABLES:
        op.execute(
            f"""
            DO $$
            BEGIN
                IF to_regclass('public.{table}') IS NOT NULL THEN
                    REVOKE ALL PRIVILEGES ON TABLE public.{table} FROM PUBLIC;
                    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                        REVOKE ALL PRIVILEGES ON TABLE public.{table} FROM anon;
                    END IF;
                END IF;
            END $$;
            """
        )


def downgrade() -> None:
    # Intentionally preserve revoked anon/PUBLIC privileges on downgrade.
    # Re-granting TRUNCATE/TRIGGER/REFERENCES/DML to anon or PUBLIC would weaken
    # an established security boundary (consistent with migration 0002 keeping RLS).
    return
