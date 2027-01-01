"""Restrict authenticated DML grants on storage_cleanup_jobs.

Revision ID: 0008_lock_cleanup_job_grants
Revises: 0007_job_app_resume_owner_fk
Create Date: 2027-01-01

storage_cleanup_jobs is an internal durable deletion queue managed exclusively
by the FastAPI backend and cleanup worker via DATABASE_URL. Revoking
INSERT/UPDATE/DELETE from the PostgREST `authenticated` role prevents clients
from tampering with or deleting pending cleanup records directly.
"""

from typing import Sequence, Union

from alembic import op


revision: str = "0008_lock_cleanup_job_grants"
down_revision: Union[str, Sequence[str], None] = "0007_job_app_resume_owner_fk"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _is_postgresql() -> bool:
    return op.get_bind().dialect.name == "postgresql"


def upgrade() -> None:
    if not _is_postgresql():
        return
    op.execute(
        "REVOKE INSERT, UPDATE, DELETE ON TABLE public.storage_cleanup_jobs FROM authenticated"
    )


def downgrade() -> None:
    if not _is_postgresql():
        return
    op.execute(
        "GRANT INSERT, UPDATE, DELETE ON TABLE public.storage_cleanup_jobs TO authenticated"
    )
