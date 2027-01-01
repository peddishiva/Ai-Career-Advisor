"""Phase 4A and Phase 4B database models."""

from datetime import datetime, timezone
import uuid

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    JSON,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from .base import Base


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _generate_uuid() -> str:
    return str(uuid.uuid4())


class Profile(Base):
    __tablename__ = "profiles"

    # Supabase auth.users.id is UUID; keep string values at the Python/API boundary.
    # SQLite remains string-compatible for the repository's local test fixtures.
    user_id: Mapped[str] = mapped_column(
        String(255).with_variant(UUID(as_uuid=False), "postgresql"),
        primary_key=True,
    )
    display_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utc_now, onupdate=_utc_now, nullable=False
    )


class Resume(Base):
    """User-owned resume document metadata."""

    __tablename__ = "resumes"

    id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        primary_key=True,
        default=_generate_uuid,
    )
    user_id: Mapped[str] = mapped_column(
        String(255).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        index=True,
    )
    filename: Mapped[str] = mapped_column(String(255), nullable=False)
    file_type: Mapped[str] = mapped_column(String(20), nullable=False)
    file_size_bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    storage_path: Mapped[str] = mapped_column(String(500), nullable=False)
    content_hash: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utc_now, onupdate=_utc_now, nullable=False
    )

    __table_args__ = (
        UniqueConstraint("id", "user_id", name="uq_resumes_id_user_id"),
        Index(
            "uq_resumes_user_active",
            "user_id",
            unique=True,
            postgresql_where=text("is_active IS TRUE"),
            sqlite_where=text("is_active = 1"),
        ),
    )

    analysis: Mapped["ResumeAnalysis | None"] = relationship(
        "ResumeAnalysis",
        back_populates="resume",
        uselist=False,
        cascade="all, delete-orphan",
        foreign_keys="[ResumeAnalysis.resume_id, ResumeAnalysis.user_id]",
    )


class ResumeAnalysis(Base):
    """Deterministic career analysis results for an uploaded resume."""

    __tablename__ = "resume_analyses"

    id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        primary_key=True,
        default=_generate_uuid,
    )
    resume_id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        unique=True,
        index=True,
    )
    user_id: Mapped[str] = mapped_column(
        String(255).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        index=True,
    )
    fit_score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    target_role: Mapped[str | None] = mapped_column(String(200), nullable=True)
    analysis_data: Mapped[dict] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        nullable=False,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utc_now, onupdate=_utc_now, nullable=False
    )

    __table_args__ = (
        ForeignKeyConstraint(
            ["resume_id", "user_id"],
            ["resumes.id", "resumes.user_id"],
            ondelete="CASCADE",
            name="fk_resume_analyses_resume_user",
        ),
    )

    resume: Mapped["Resume"] = relationship(
        "Resume",
        back_populates="analysis",
        foreign_keys=[resume_id, user_id],
    )


class StorageCleanupJob(Base):
    """Durable cleanup intent for deleted or orphaned storage objects."""

    __tablename__ = "storage_cleanup_jobs"

    id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        primary_key=True,
        default=_generate_uuid,
    )
    user_id: Mapped[str] = mapped_column(
        String(255).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        index=True,
    )
    resume_id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        index=True,
    )
    storage_path: Mapped[str] = mapped_column(String(500), nullable=False)
    object_name: Mapped[str] = mapped_column(String(500), nullable=False)
    status: Mapped[str] = mapped_column(String(20), default="pending", nullable=False, index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utc_now, onupdate=_utc_now, nullable=False
    )


JOB_APPLICATION_STATUSES = (
    "saved",
    "applied",
    "screening",
    "interview",
    "offer",
    "accepted",
    "rejected",
    "withdrawn",
)


class JobApplication(Base):
    """User-owned saved job opportunity and application tracking record."""

    __tablename__ = "job_applications"

    id: Mapped[str] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        primary_key=True,
        default=_generate_uuid,
    )
    user_id: Mapped[str] = mapped_column(
        String(255).with_variant(UUID(as_uuid=False), "postgresql"),
        nullable=False,
        index=True,
    )
    # Nullable FK with ON DELETE SET NULL keeps user_id NOT NULL on both SQLite and PostgreSQL.
    # Cross-user resume ownership is strictly enforced at the repository/service layer.
    resume_id: Mapped[str | None] = mapped_column(
        String(36).with_variant(UUID(as_uuid=False), "postgresql"),
        ForeignKey("resumes.id", ondelete="SET NULL", name="fk_job_applications_resume_id"),
        nullable=True,
        index=True,
    )
    company: Mapped[str] = mapped_column(String(200), nullable=False)
    job_title: Mapped[str] = mapped_column(String(200), nullable=False)
    location: Mapped[str | None] = mapped_column(String(200), nullable=True)
    salary_range: Mapped[str | None] = mapped_column(String(120), nullable=True)
    employment_type: Mapped[str | None] = mapped_column(String(80), nullable=True)
    job_url: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    job_description: Mapped[str | None] = mapped_column(Text, nullable=True)
    source: Mapped[str] = mapped_column(String(80), default="manual", nullable=False)

    status: Mapped[str] = mapped_column(String(30), default="saved", nullable=False)
    applied_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    interview_details: Mapped[list] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        default=list,
        nullable=False,
    )

    # Deterministic match results (kept strictly separate from AI enrichment)
    match_score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    readiness: Mapped[str | None] = mapped_column(String(40), nullable=True)
    matched_skills: Mapped[list | None] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        nullable=True,
    )
    missing_skills: Mapped[list | None] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        nullable=True,
    )
    match_data: Mapped[dict | None] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        nullable=True,
    )
    last_matched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    # Grounded optional AI insights keyed by JDXR task name
    ai_insights: Mapped[dict | None] = mapped_column(
        JSON().with_variant(JSONB, "postgresql"),
        nullable=True,
    )

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utc_now, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utc_now, onupdate=_utc_now, nullable=False
    )

    __table_args__ = (
        CheckConstraint(
            "status IN ('saved', 'applied', 'screening', 'interview', 'offer', 'accepted', 'rejected', 'withdrawn')",
            name="ck_job_applications_status",
        ),
        CheckConstraint(
            "match_score IS NULL OR (match_score >= 0 AND match_score <= 100)",
            name="ck_job_applications_match_score_range",
        ),
        Index("ix_job_applications_user_status", "user_id", "status"),
        Index("ix_job_applications_user_deadline", "user_id", "deadline_at"),
        Index("ix_job_applications_user_updated", "user_id", "updated_at"),
    )
