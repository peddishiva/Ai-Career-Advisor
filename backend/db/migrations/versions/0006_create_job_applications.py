"""Create job_applications table with constraints, ownership, and RLS.

Revision ID: 0006_create_job_applications
Revises: 0005_storage_cleanup_queue
Create Date: 2026-12-24
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


revision: str = "0006_create_job_applications"
down_revision: Union[str, Sequence[str], None] = "0005_storage_cleanup_queue"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_APPLICATIONS_USER_FK_NAME = "fk_job_applications_user_id_auth_users"

_APPLICATIONS_POLICY_NAMES = (
    "job_applications_select_own",
    "job_applications_insert_own",
    "job_applications_update_own",
    "job_applications_delete_own",
)


def _is_postgresql() -> bool:
    return op.get_bind().dialect.name == "postgresql"


def upgrade() -> None:
    json_type = sa.JSON().with_variant(postgresql.JSONB, "postgresql")
    empty_json_array_default = sa.text("'[]'::jsonb") if _is_postgresql() else sa.text("'[]'")

    op.create_table(
        "job_applications",
        sa.Column(
            "id",
            sa.String(length=36).with_variant(postgresql.UUID(as_uuid=False), "postgresql"),
            nullable=False,
        ),
        sa.Column(
            "user_id",
            sa.String(length=255).with_variant(postgresql.UUID(as_uuid=False), "postgresql"),
            nullable=False,
        ),
        sa.Column(
            "resume_id",
            sa.String(length=36).with_variant(postgresql.UUID(as_uuid=False), "postgresql"),
            nullable=True,
        ),
        sa.Column("company", sa.String(length=200), nullable=False),
        sa.Column("job_title", sa.String(length=200), nullable=False),
        sa.Column("location", sa.String(length=200), nullable=True),
        sa.Column("salary_range", sa.String(length=120), nullable=True),
        sa.Column("employment_type", sa.String(length=80), nullable=True),
        sa.Column("job_url", sa.String(length=1000), nullable=True),
        sa.Column("job_description", sa.Text(), nullable=True),
        sa.Column("source", sa.String(length=80), server_default="manual", nullable=False),
        sa.Column("status", sa.String(length=30), server_default="saved", nullable=False),
        sa.Column("applied_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("deadline_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.Column(
            "interview_details",
            json_type,
            server_default=empty_json_array_default,
            nullable=False,
        ),
        sa.Column("match_score", sa.Integer(), nullable=True),
        sa.Column("readiness", sa.String(length=40), nullable=True),
        sa.Column("matched_skills", json_type, nullable=True),
        sa.Column("missing_skills", json_type, nullable=True),
        sa.Column("match_data", json_type, nullable=True),
        sa.Column("last_matched_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("ai_insights", json_type, nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("id"),
        sa.ForeignKeyConstraint(
            ["resume_id"],
            ["resumes.id"],
            ondelete="SET NULL",
            name="fk_job_applications_resume_id",
        ),
        sa.CheckConstraint(
            "status IN ('saved', 'applied', 'screening', 'interview', 'offer', 'accepted', 'rejected', 'withdrawn')",
            name="ck_job_applications_status",
        ),
        sa.CheckConstraint(
            "match_score IS NULL OR (match_score >= 0 AND match_score <= 100)",
            name="ck_job_applications_match_score_range",
        ),
    )
    op.create_index("ix_job_applications_user_id", "job_applications", ["user_id"])
    op.create_index("ix_job_applications_resume_id", "job_applications", ["resume_id"])
    op.create_index("ix_job_applications_user_status", "job_applications", ["user_id", "status"])
    op.create_index("ix_job_applications_user_deadline", "job_applications", ["user_id", "deadline_at"])
    op.create_index("ix_job_applications_user_updated", "job_applications", ["user_id", "updated_at"])

    if not _is_postgresql():
        return

    op.create_foreign_key(
        _APPLICATIONS_USER_FK_NAME,
        "job_applications",
        "users",
        ["user_id"],
        ["id"],
        source_schema="public",
        referent_schema="auth",
        ondelete="CASCADE",
    )

    op.execute("ALTER TABLE public.job_applications ENABLE ROW LEVEL SECURITY")

    op.execute(
        """
        CREATE POLICY job_applications_select_own
        ON public.job_applications
        FOR SELECT TO authenticated
        USING ((select auth.uid()) = user_id)
        """
    )
    op.execute(
        """
        CREATE POLICY job_applications_insert_own
        ON public.job_applications
        FOR INSERT TO authenticated
        WITH CHECK ((select auth.uid()) = user_id)
        """
    )
    op.execute(
        """
        CREATE POLICY job_applications_update_own
        ON public.job_applications
        FOR UPDATE TO authenticated
        USING ((select auth.uid()) = user_id)
        WITH CHECK ((select auth.uid()) = user_id)
        """
    )
    op.execute(
        """
        CREATE POLICY job_applications_delete_own
        ON public.job_applications
        FOR DELETE TO authenticated
        USING ((select auth.uid()) = user_id)
        """
    )

    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.job_applications TO authenticated")


def downgrade() -> None:
    if _is_postgresql():
        op.execute("REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLE public.job_applications FROM authenticated")
        for policy_name in _APPLICATIONS_POLICY_NAMES:
            op.execute(f"DROP POLICY IF EXISTS {policy_name} ON public.job_applications")
        op.drop_constraint(_APPLICATIONS_USER_FK_NAME, "job_applications", schema="public", type_="foreignkey")

    op.drop_index("ix_job_applications_user_updated", table_name="job_applications")
    op.drop_index("ix_job_applications_user_deadline", table_name="job_applications")
    op.drop_index("ix_job_applications_user_status", table_name="job_applications")
    op.drop_index("ix_job_applications_resume_id", table_name="job_applications")
    op.drop_index("ix_job_applications_user_id", table_name="job_applications")
    op.drop_table("job_applications")
