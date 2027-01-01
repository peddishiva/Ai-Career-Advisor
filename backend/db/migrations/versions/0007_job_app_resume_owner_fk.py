"""Enforce cross-user resume_id ownership on job_applications in PostgreSQL.

Revision ID: 0007_job_app_resume_owner_fk
Revises: 0006_create_job_applications
Create Date: 2027-01-01

Why this follow-up migration exists (without modifying 0006):
- In 0006_create_job_applications, fk_job_applications_resume_id references
  public.resumes(id) only. While FastAPI checks resume ownership at the service
  layer, RLS on job_applications only verifies job_applications.user_id = auth.uid().
- On PostgreSQL 15+ (including Supabase Free), column-specific
  ON DELETE SET NULL (resume_id) lets us bind (resume_id, user_id) directly to
  public.resumes(id, user_id) while keeping user_id NOT NULL when a resume is deleted.
- On PostgreSQL < 15, a BEFORE INSERT/UPDATE trigger provides the same ownership check.
- On local SQLite development/tests, this migration is a no-op.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "0007_job_app_resume_owner_fk"
down_revision: Union[str, Sequence[str], None] = "0006_create_job_applications"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


_LEGACY_FK_NAME = "fk_job_applications_resume_id"
_COMPOSITE_FK_NAME = "fk_job_applications_resume_user"
_TRIGGER_NAME = "trg_job_applications_resume_owner"
_TRIGGER_FN_NAME = "public.enforce_job_application_resume_owner"


def _is_postgresql() -> bool:
    return op.get_bind().dialect.name == "postgresql"


def _pg_server_version_num() -> int:
    value = op.get_bind().execute(sa.text("SHOW server_version_num")).scalar_one()
    return int(value)


def upgrade() -> None:
    if not _is_postgresql():
        return

    # Fail loudly before altering constraints if any legacy row violates ownership.
    op.execute(
        """
        DO $$
        BEGIN
            IF EXISTS (
                SELECT 1
                FROM public.job_applications AS ja
                LEFT JOIN public.resumes AS r
                  ON ja.resume_id = r.id AND ja.user_id = r.user_id
                WHERE ja.resume_id IS NOT NULL
                  AND r.id IS NULL
            ) THEN
                RAISE EXCEPTION 'job_applications contains resume_id references missing or owned by another user';
            END IF;
        END $$;
        """
    )

    if _pg_server_version_num() >= 150000:
        op.execute(
            f"ALTER TABLE public.job_applications DROP CONSTRAINT IF EXISTS {_LEGACY_FK_NAME}"
        )
        op.execute(
            f"""
            ALTER TABLE public.job_applications
            ADD CONSTRAINT {_COMPOSITE_FK_NAME}
            FOREIGN KEY (resume_id, user_id)
            REFERENCES public.resumes (id, user_id)
            ON DELETE SET NULL (resume_id)
            """
        )
    else:
        op.execute(
            f"""
            CREATE OR REPLACE FUNCTION {_TRIGGER_FN_NAME}()
            RETURNS trigger
            LANGUAGE plpgsql
            AS $$
            BEGIN
                IF NEW.resume_id IS NOT NULL AND NOT EXISTS (
                    SELECT 1
                    FROM public.resumes AS r
                    WHERE r.id = NEW.resume_id
                      AND r.user_id = NEW.user_id
                ) THEN
                    RAISE EXCEPTION 'resume_id does not belong to job_applications.user_id'
                        USING ERRCODE = 'foreign_key_violation';
                END IF;
                RETURN NEW;
            END;
            $$;
            """
        )
        op.execute(
            f"DROP TRIGGER IF EXISTS {_TRIGGER_NAME} ON public.job_applications"
        )
        op.execute(
            f"""
            CREATE TRIGGER {_TRIGGER_NAME}
            BEFORE INSERT OR UPDATE OF resume_id, user_id
            ON public.job_applications
            FOR EACH ROW
            EXECUTE FUNCTION {_TRIGGER_FN_NAME}()
            """
        )


def downgrade() -> None:
    if not _is_postgresql():
        return

    op.execute(f"DROP TRIGGER IF EXISTS {_TRIGGER_NAME} ON public.job_applications")
    op.execute(f"DROP FUNCTION IF EXISTS {_TRIGGER_FN_NAME}()")
    op.execute(
        f"ALTER TABLE public.job_applications DROP CONSTRAINT IF EXISTS {_COMPOSITE_FK_NAME}"
    )
    op.execute(
        f"""
        DO $$
        BEGIN
            IF NOT EXISTS (
                SELECT 1
                FROM pg_constraint
                WHERE conname = '{_LEGACY_FK_NAME}'
                  AND conrelid = 'public.job_applications'::regclass
            ) THEN
                ALTER TABLE public.job_applications
                ADD CONSTRAINT {_LEGACY_FK_NAME}
                FOREIGN KEY (resume_id)
                REFERENCES public.resumes (id)
                ON DELETE SET NULL;
            END IF;
        END $$;
        """
    )
