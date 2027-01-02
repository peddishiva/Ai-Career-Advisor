"""Authenticated Phase 4D Job Application Intelligence & Tracking API."""

from __future__ import annotations

from datetime import datetime, timezone
import logging
import re
from typing import Any, Literal

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from ai.contracts import AITaskType
from auth.dependencies import require_authenticated_user
from auth.models import AuthenticatedUser
from config.ai_config import AI_REQUEST_COOLDOWN_SECONDS
from db.models import JobApplication
from db.repositories import JobApplicationRepository
from db.session import get_db
from services.ai_request_guard import AIRequestGuard
from services.application_service import (
    ALLOWED_APPLICATION_STATUSES,
    MAX_JOB_DESCRIPTION_CHARS,
    ApplicationService,
    ApplicationServiceError,
    validate_external_job_url,
    validate_status_transition,
)
from services.ownership_service import OwnershipError, ensure_user_scope


logger = logging.getLogger(__name__)
router = APIRouter()

application_repository = JobApplicationRepository()
application_service = ApplicationService(application_repository=application_repository)
ai_request_guard = AIRequestGuard(AI_REQUEST_COOLDOWN_SECONDS)

_UUID_PATTERN = re.compile(
    r"^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$"
)

ApplicationStatusLiteral = Literal[
    "saved",
    "applied",
    "screening",
    "interview",
    "offer",
    "accepted",
    "rejected",
    "withdrawn",
]

ApplicationSortLiteral = Literal[
    "updated_desc",
    "created_desc",
    "deadline_asc",
    "match_desc",
    "company_asc",
]


def _normalize_optional_text(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    return cleaned or None


class InterviewDetailItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    round: str = Field(min_length=1, max_length=120)
    scheduled_at: datetime | None = None
    interviewer: str | None = Field(default=None, max_length=200)
    format: str | None = Field(default=None, max_length=80)
    notes: str | None = Field(default=None, max_length=2_000)
    outcome: str | None = Field(default=None, max_length=80)

    @field_validator("round", mode="before")
    @classmethod
    def _strip_round(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value

    @field_validator("interviewer", "format", "notes", "outcome", mode="before")
    @classmethod
    def _strip_optional(cls, value: Any) -> Any:
        return _normalize_optional_text(value) if isinstance(value, str) else value


class JobApplicationCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    company: str = Field(min_length=1, max_length=200)
    job_title: str = Field(min_length=1, max_length=200)
    location: str | None = Field(default=None, max_length=200)
    salary_range: str | None = Field(default=None, max_length=120)
    employment_type: str | None = Field(default=None, max_length=80)
    job_url: str | None = Field(default=None, max_length=1_000)
    job_description: str | None = Field(default=None, max_length=MAX_JOB_DESCRIPTION_CHARS)
    source: str = Field(default="manual", min_length=1, max_length=80)
    status: ApplicationStatusLiteral = "saved"
    resume_id: str | None = Field(default=None, max_length=36)
    applied_at: datetime | None = None
    deadline_at: datetime | None = None
    notes: str | None = Field(default=None, max_length=10_000)
    interview_details: list[InterviewDetailItem] = Field(default_factory=list, max_length=20)

    @field_validator("company", "job_title", "source", mode="before")
    @classmethod
    def _strip_required(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value

    @field_validator("location", "salary_range", "employment_type", "job_description", "notes", "resume_id", mode="before")
    @classmethod
    def _strip_optional(cls, value: Any) -> Any:
        return _normalize_optional_text(value) if isinstance(value, str) else value

    @field_validator("job_url")
    @classmethod
    def _validate_url(cls, value: str | None) -> str | None:
        return validate_external_job_url(value)

    @field_validator("resume_id")
    @classmethod
    def _validate_resume_id(cls, value: str | None) -> str | None:
        if value is not None and not _UUID_PATTERN.fullmatch(value):
            raise ValueError("Invalid resume ID format.")
        return value


class JobApplicationUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    company: str | None = Field(default=None, min_length=1, max_length=200)
    job_title: str | None = Field(default=None, min_length=1, max_length=200)
    location: str | None = Field(default=None, max_length=200)
    salary_range: str | None = Field(default=None, max_length=120)
    employment_type: str | None = Field(default=None, max_length=80)
    job_url: str | None = Field(default=None, max_length=1_000)
    job_description: str | None = Field(default=None, max_length=MAX_JOB_DESCRIPTION_CHARS)
    source: str | None = Field(default=None, min_length=1, max_length=80)
    status: ApplicationStatusLiteral | None = None
    resume_id: str | None = Field(default=None, max_length=36)
    applied_at: datetime | None = None
    deadline_at: datetime | None = None
    notes: str | None = Field(default=None, max_length=10_000)
    interview_details: list[InterviewDetailItem] | None = Field(default=None, max_length=20)

    @field_validator("company", "job_title", "source", mode="before")
    @classmethod
    def _strip_non_empty(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value

    @field_validator("location", "salary_range", "employment_type", "job_description", "notes", "resume_id", mode="before")
    @classmethod
    def _strip_optional(cls, value: Any) -> Any:
        return _normalize_optional_text(value) if isinstance(value, str) else value

    @field_validator("job_url")
    @classmethod
    def _validate_url(cls, value: str | None) -> str | None:
        return validate_external_job_url(value)

    @field_validator("resume_id")
    @classmethod
    def _validate_resume_id(cls, value: str | None) -> str | None:
        if value is not None and not _UUID_PATTERN.fullmatch(value):
            raise ValueError("Invalid resume ID format.")
        return value


class ApplicationMatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    resume_id: str | None = Field(default=None, max_length=36)

    @field_validator("resume_id", mode="before")
    @classmethod
    def _strip_resume_id(cls, value: Any) -> Any:
        return _normalize_optional_text(value) if isinstance(value, str) else value

    @field_validator("resume_id")
    @classmethod
    def _validate_resume_id(cls, value: str | None) -> str | None:
        if value is not None and not _UUID_PATTERN.fullmatch(value):
            raise ValueError("Invalid resume ID format.")
        return value


class ApplicationAIRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task: AITaskType = AITaskType.JDXR_MATCH_EXPLANATION
    resume_id: str | None = Field(default=None, max_length=36)

    @field_validator("resume_id", mode="before")
    @classmethod
    def _strip_resume_id(cls, value: Any) -> Any:
        return _normalize_optional_text(value) if isinstance(value, str) else value

    @field_validator("resume_id")
    @classmethod
    def _validate_resume_id(cls, value: str | None) -> str | None:
        if value is not None and not _UUID_PATTERN.fullmatch(value):
            raise ValueError("Invalid resume ID format.")
        return value


class JobApplicationSummaryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    resume_id: str | None
    company: str
    job_title: str
    location: str | None
    salary_range: str | None
    employment_type: str | None
    job_url: str | None
    source: str
    status: str
    applied_at: datetime | None
    deadline_at: datetime | None
    match_score: int | None
    readiness: str | None
    matched_skills: list[str] | None
    missing_skills: list[str] | None
    last_matched_at: datetime | None
    has_job_description: bool
    interviews_count: int
    created_at: datetime
    updated_at: datetime


class JobApplicationDetailResponse(JobApplicationSummaryResponse):
    job_description: str | None
    notes: str | None
    interview_details: list[dict[str, Any]]
    match_data: dict[str, Any] | None
    ai_insights: dict[str, Any] | None


class JobApplicationListResponse(BaseModel):
    items: list[JobApplicationSummaryResponse]
    total: int
    limit: int
    offset: int


class JobApplicationStatsResponse(BaseModel):
    total: int
    active_pipeline: int
    by_status: dict[str, int]
    average_match_score: float | None
    upcoming_deadlines: int
    interviews: int
    offers: int


def _serialize_summary(record: JobApplication) -> JobApplicationSummaryResponse:
    interviews = record.interview_details if isinstance(record.interview_details, list) else []
    return JobApplicationSummaryResponse(
        id=record.id,
        resume_id=record.resume_id,
        company=record.company,
        job_title=record.job_title,
        location=record.location,
        salary_range=record.salary_range,
        employment_type=record.employment_type,
        job_url=record.job_url,
        source=record.source,
        status=record.status,
        applied_at=record.applied_at,
        deadline_at=record.deadline_at,
        match_score=record.match_score,
        readiness=record.readiness,
        matched_skills=record.matched_skills,
        missing_skills=record.missing_skills,
        last_matched_at=record.last_matched_at,
        has_job_description=bool(record.job_description and record.job_description.strip()),
        interviews_count=len(interviews),
        created_at=record.created_at,
        updated_at=record.updated_at,
    )


def _serialize_detail(record: JobApplication) -> JobApplicationDetailResponse:
    summary = _serialize_summary(record)
    return JobApplicationDetailResponse(
        **summary.model_dump(),
        job_description=record.job_description,
        notes=record.notes,
        interview_details=record.interview_details if isinstance(record.interview_details, list) else [],
        match_data=record.match_data,
        ai_insights=record.ai_insights,
    )


def _load_owned_application(
    db: Session,
    *,
    application_id: str,
    current_user: AuthenticatedUser,
) -> JobApplication:
    if not _UUID_PATTERN.fullmatch(application_id or ""):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found.")
    record = application_repository.get_by_id(
        db,
        application_id=application_id,
        user_id=current_user.user_id,
    )
    if record is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found.")
    ensure_user_scope(current_user, record.user_id)
    return record


def _service_error_response(exc: ApplicationServiceError) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "error": exc.error, "message": exc.message, **exc.extra},
    )


def _db_unavailable_error() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="Application tracking service is temporarily unavailable.",
    )


@router.get("", response_model=JobApplicationListResponse)
def list_applications(
    status_filter: str | None = Query(default=None, alias="status", max_length=30),
    search: str | None = Query(default=None, max_length=200),
    sort: ApplicationSortLiteral = Query(default="updated_desc"),
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> JobApplicationListResponse:
    """List applications belonging strictly to the authenticated user."""
    normalized_status = _normalize_optional_text(status_filter)
    if normalized_status and normalized_status not in ALLOWED_APPLICATION_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=f"Unsupported application status '{normalized_status}'.",
        )
    try:
        items, total = application_repository.list_by_user(
            db,
            user_id=current_user.user_id,
            status=normalized_status,
            search=search,
            sort=sort,
            limit=limit,
            offset=offset,
        )
        return JobApplicationListResponse(
            items=[_serialize_summary(item) for item in items],
            total=total,
            limit=limit,
            offset=offset,
        )
    except SQLAlchemyError as exc:
        logger.error("Failed to list job applications (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.get("/stats", response_model=JobApplicationStatsResponse)
def get_application_stats(
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> JobApplicationStatsResponse:
    """Return pipeline summary statistics for the authenticated user."""
    try:
        stats = application_repository.get_stats(db, user_id=current_user.user_id)
        return JobApplicationStatsResponse(**stats)
    except SQLAlchemyError as exc:
        logger.error("Failed to compute job application statistics (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.post("", response_model=JobApplicationDetailResponse, status_code=status.HTTP_201_CREATED)
def create_application(
    payload: JobApplicationCreateRequest,
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
):
    """Create a new saved job opportunity or tracked application for the authenticated user."""
    try:
        verified_resume_id = application_service.resolve_owned_resume_id(
            db,
            user_id=current_user.user_id,
            resume_id=payload.resume_id,
        )
        applied_at = payload.applied_at
        if payload.status == "applied" and applied_at is None:
            applied_at = datetime.now(timezone.utc)

        record = application_repository.create(
            db,
            user_id=current_user.user_id,
            company=payload.company,
            job_title=payload.job_title,
            resume_id=verified_resume_id,
            location=payload.location,
            salary_range=payload.salary_range,
            employment_type=payload.employment_type,
            job_url=payload.job_url,
            job_description=payload.job_description,
            source=payload.source,
            status=payload.status,
            applied_at=applied_at,
            deadline_at=payload.deadline_at,
            notes=payload.notes,
            interview_details=[item.model_dump(mode="json") for item in payload.interview_details],
        )
        ensure_user_scope(current_user, record.user_id)
        db.commit()
        db.refresh(record)
        return _serialize_detail(record)
    except ApplicationServiceError as exc:
        db.rollback()
        return _service_error_response(exc)
    except OwnershipError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        db.rollback()
        logger.error("Failed to create job application (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.get("/{application_id}", response_model=JobApplicationDetailResponse)
def get_application(
    application_id: str,
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> JobApplicationDetailResponse:
    """Retrieve a single job application owned by the authenticated user."""
    try:
        record = _load_owned_application(db, application_id=application_id, current_user=current_user)
        return _serialize_detail(record)
    except OwnershipError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        logger.error("Failed to retrieve job application (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.patch("/{application_id}", response_model=JobApplicationDetailResponse)
def update_application(
    application_id: str,
    payload: JobApplicationUpdateRequest,
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
):
    """Partially update an owned job application, validating status transitions and linked resume."""
    try:
        record = _load_owned_application(db, application_id=application_id, current_user=current_user)
        updates = payload.model_dump(exclude_unset=True)

        if "company" in updates and updates["company"] is None:
            raise ApplicationServiceError(422, "invalid_company", "Company name cannot be empty.")
        if "job_title" in updates and updates["job_title"] is None:
            raise ApplicationServiceError(422, "invalid_job_title", "Job title cannot be empty.")
        if "source" in updates and updates["source"] is None:
            raise ApplicationServiceError(422, "invalid_source", "Source cannot be empty.")

        if "resume_id" in updates:
            updates["resume_id"] = application_service.resolve_owned_resume_id(
                db,
                user_id=current_user.user_id,
                resume_id=updates["resume_id"],
            )

        if "status" in updates:
            next_status = updates["status"]
            if next_status is None:
                raise ApplicationServiceError(422, "invalid_status", "Application status cannot be null.")
            validate_status_transition(record.status, next_status)
            if next_status == "applied" and record.applied_at is None and "applied_at" not in updates:
                updates["applied_at"] = datetime.now(timezone.utc)

        if "interview_details" in updates:
            raw_interviews = payload.interview_details or []
            updates["interview_details"] = [item.model_dump(mode="json") for item in raw_interviews]

        jd_changed = (
            "job_description" in updates and updates["job_description"] != record.job_description
        )
        resume_changed = (
            "resume_id" in updates and updates["resume_id"] != record.resume_id
        )
        if jd_changed or resume_changed:
            # Clear stale cached match and AI insights when the underlying JD or resume changes.
            updates.update(
                {
                    "match_score": None,
                    "readiness": None,
                    "matched_skills": None,
                    "missing_skills": None,
                    "match_data": None,
                    "last_matched_at": None,
                    "ai_insights": None,
                }
            )

        if updates:
            application_repository.update(db, application=record, updates=updates)
            db.commit()
            db.refresh(record)
        return _serialize_detail(record)
    except ApplicationServiceError as exc:
        db.rollback()
        return _service_error_response(exc)
    except OwnershipError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        db.rollback()
        logger.error("Failed to update job application (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.delete("/{application_id}")
def delete_application(
    application_id: str,
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
):
    """Delete a job application owned by the authenticated user."""
    try:
        record = _load_owned_application(db, application_id=application_id, current_user=current_user)
        deleted = application_repository.delete(db, application_id=record.id, user_id=current_user.user_id)
        if not deleted:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Application not found.")
        db.commit()
        return {"success": True, "message": "Application deleted successfully."}
    except OwnershipError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        db.rollback()
        logger.error("Failed to delete job application (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.post("/{application_id}/match")
def match_application(
    application_id: str,
    payload: ApplicationMatchRequest | None = Body(default=None),
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
):
    """Run deterministic resume-to-JD matching for an owned job application."""
    try:
        record = _load_owned_application(db, application_id=application_id, current_user=current_user)
        override_resume_id = payload.resume_id if payload else None
        updated, validation = application_service.run_deterministic_match(
            db,
            user_id=current_user.user_id,
            application=record,
            override_resume_id=override_resume_id,
        )
        db.commit()
        db.refresh(updated)
        return {
            "success": True,
            "message": "Application match analysis completed successfully.",
            "validation": validation,
            "application": _serialize_detail(updated).model_dump(mode="json"),
        }
    except ApplicationServiceError as exc:
        db.rollback()
        return _service_error_response(exc)
    except OwnershipError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        db.rollback()
        logger.error("Failed to persist application match result (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc


@router.post("/{application_id}/ai")
def generate_application_ai(
    application_id: str,
    payload: ApplicationAIRequest | None = Body(default=None),
    current_user: AuthenticatedUser = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
):
    """Generate grounded, optional JDxR AI insights for an owned job application."""
    try:
        record = _load_owned_application(db, application_id=application_id, current_user=current_user)
        task = payload.task if payload else AITaskType.JDXR_MATCH_EXPLANATION
        override_resume_id = payload.resume_id if payload else None

        from contextlib import nullcontext
        guard_ctx = (
            ai_request_guard.guard(
                "authenticated_application",
                f"{current_user.user_id}:{record.id}",
                task.value,
                "",
            )
            if application_service.ai_enrichment_service.orchestrator.enabled
            else nullcontext((True, 0))
        )
        with guard_ctx as (allowed, retry_after):
            if not allowed:
                return JSONResponse(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    headers={"Retry-After": str(retry_after)},
                    content={
                        "success": False,
                        "error": "ai_request_cooldown",
                        "message": "Please wait before requesting AI insights again.",
                    },
                )

            result = application_service.run_grounded_ai(
                db,
                user_id=current_user.user_id,
                application=record,
                task=task,
                override_resume_id=override_resume_id,
            )
        db.commit()
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content={"success": True, **result.model_dump(mode="json")},
        )
    except ApplicationServiceError as exc:
        db.rollback()
        return _service_error_response(exc)
    except OwnershipError as exc:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Application access is not permitted.") from exc
    except SQLAlchemyError as exc:
        db.rollback()
        logger.error("Failed to persist application AI insights (%s)", type(exc).__name__)
        raise _db_unavailable_error() from exc
