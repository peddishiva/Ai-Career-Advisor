"""Service layer for Phase 4D job application tracking and grounded intelligence."""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
import re
from typing import Any, Mapping
from urllib.parse import urlsplit

from sqlalchemy.orm import Session

from ai.contracts import AIOrchestrationResult, AIResponseStatus, AITaskType, JDXR_TASKS
from config.job_description_config import MAX_JOB_DESCRIPTION_FILE_SIZE_BYTES, UNCERTAIN
from db.models import JOB_APPLICATION_STATUSES, JobApplication
from db.repositories import JobApplicationRepository, ResumeRepository
from services.ai_enrichment_service import AIEnrichmentError, AIEnrichmentService
from services.file_upload_service import UploadTooLargeError, ensure_text_size
from services.job_description_parser import JobDescriptionParser
from services.job_description_validator import JobDescriptionValidator
from services.job_match_service import JobMatchService


_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
MAX_JOB_URL_LENGTH = 1_000
MAX_JOB_DESCRIPTION_CHARS = 20_000

ALLOWED_APPLICATION_STATUSES = frozenset(JOB_APPLICATION_STATUSES)

ALLOWED_STATUS_TRANSITIONS: dict[str, frozenset[str]] = {
    "saved": frozenset({"saved", "applied", "withdrawn"}),
    "applied": frozenset({"applied", "saved", "screening", "interview", "rejected", "withdrawn"}),
    "screening": frozenset({"screening", "applied", "interview", "offer", "rejected", "withdrawn"}),
    "interview": frozenset({"interview", "screening", "offer", "rejected", "withdrawn"}),
    "offer": frozenset({"offer", "interview", "accepted", "rejected", "withdrawn"}),
    "accepted": frozenset({"accepted", "withdrawn"}),
    "rejected": frozenset({"rejected", "saved", "applied"}),
    "withdrawn": frozenset({"withdrawn", "saved", "applied"}),
}


class ApplicationServiceError(Exception):
    """User-safe domain error raised by ApplicationService."""

    def __init__(self, status_code: int, error: str, message: str, **extra: Any):
        super().__init__(message)
        self.status_code = status_code
        self.error = error
        self.message = message
        self.extra = extra


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def validate_external_job_url(raw_url: str | None) -> str | None:
    """Accept only absolute http/https URLs without credentials or control characters."""
    if raw_url is None:
        return None
    cleaned = raw_url.strip()
    if not cleaned:
        return None
    if len(cleaned) > MAX_JOB_URL_LENGTH:
        raise ValueError(f"Job URL must be at most {MAX_JOB_URL_LENGTH} characters.")
    if _CONTROL_CHAR_RE.search(cleaned):
        raise ValueError("Job URL contains invalid control characters.")
    if cleaned.startswith("//") or cleaned.startswith("/"):
        raise ValueError("Job URL must be an absolute http:// or https:// URL.")
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ValueError("Job URL must use http:// or https://.")
    if not parsed.hostname:
        raise ValueError("Job URL must include a valid hostname.")
    if parsed.username or parsed.password:
        raise ValueError("Job URL must not include embedded credentials.")
    return cleaned


def validate_status_transition(current_status: str, next_status: str) -> None:
    """Enforce allowed pipeline status transitions."""
    if next_status not in ALLOWED_APPLICATION_STATUSES:
        raise ApplicationServiceError(
            422,
            "invalid_status",
            f"Unsupported application status '{next_status}'.",
        )
    allowed = ALLOWED_STATUS_TRANSITIONS.get(current_status, frozenset())
    if next_status not in allowed:
        raise ApplicationServiceError(
            422,
            "invalid_status_transition",
            f"Cannot transition application from '{current_status}' to '{next_status}'.",
        )


def _extract_skill_labels(items: Any) -> list[str]:
    if not isinstance(items, list):
        return []
    labels: list[str] = []
    seen: set[str] = set()
    for entry in items:
        label: str | None = None
        if isinstance(entry, str):
            label = entry.strip()
        elif isinstance(entry, Mapping):
            candidate = entry.get("skill") or entry.get("name") or entry.get("requirement") or entry.get("text")
            if isinstance(candidate, str):
                label = candidate.strip()
        if label and label.casefold() not in seen:
            seen.add(label.casefold())
            labels.append(label)
    return labels


def extract_match_summary(match_result: Mapping[str, Any]) -> tuple[int | None, str | None, list[str], list[str]]:
    """Derive summary columns from the deterministic JobMatchService output without mutating it."""
    raw_score = match_result.get("score")
    score: int | None = None
    if isinstance(raw_score, (int, float)) and not isinstance(raw_score, bool):
        score = max(0, min(100, int(round(raw_score))))

    raw_readiness = match_result.get("readiness")
    readiness = str(raw_readiness)[:40] if isinstance(raw_readiness, str) and raw_readiness.strip() else None

    raw_required = match_result.get("required_skills")
    raw_preferred = match_result.get("preferred_skills")
    required: Mapping[str, Any] = raw_required if isinstance(raw_required, Mapping) else {}
    preferred: Mapping[str, Any] = raw_preferred if isinstance(raw_preferred, Mapping) else {}

    matched = _extract_skill_labels(
        [*(required.get("matched") or []), *(preferred.get("matched") or []), *(match_result.get("matched_skills") or [])]
    )
    missing = _extract_skill_labels(
        [
            *(required.get("missing") or []),
            *(required.get("partial") or []),
            *(preferred.get("missing") or []),
            *(match_result.get("missing_skills") or []),
        ]
    )
    return score, readiness, matched, missing


class ApplicationService:
    """Orchestrate owned application records, deterministic matching, and grounded AI."""

    def __init__(
        self,
        application_repository: JobApplicationRepository | None = None,
        resume_repository: ResumeRepository | None = None,
        jd_validator: JobDescriptionValidator | None = None,
        jd_parser: JobDescriptionParser | None = None,
        matcher: JobMatchService | None = None,
        ai_enrichment_service: AIEnrichmentService | None = None,
    ):
        self.application_repository = application_repository or JobApplicationRepository()
        self.resume_repository = resume_repository or ResumeRepository()
        self.jd_validator = jd_validator or JobDescriptionValidator()
        self.jd_parser = jd_parser or JobDescriptionParser()
        self.matcher = matcher or JobMatchService()
        self.ai_enrichment_service = ai_enrichment_service or AIEnrichmentService()

    def resolve_owned_resume_id(
        self,
        db: Session,
        *,
        user_id: str,
        resume_id: str | None,
    ) -> str | None:
        if resume_id is None:
            return None
        resume = self.resume_repository.get_by_id(db, resume_id=resume_id, user_id=user_id)
        if resume is None:
            raise ApplicationServiceError(
                404,
                "resume_not_found",
                "Selected resume was not found for this account.",
            )
        return resume.id

    def resolve_resume_and_analysis(
        self,
        db: Session,
        *,
        user_id: str,
        application: JobApplication,
        override_resume_id: str | None = None,
    ):
        target_resume_id = override_resume_id or application.resume_id
        if target_resume_id:
            resume = self.resume_repository.get_by_id(db, resume_id=target_resume_id, user_id=user_id)
        else:
            resume = self.resume_repository.get_active(db, user_id=user_id)
            if resume is None:
                resumes = self.resume_repository.list_by_user(db, user_id=user_id)
                resume = resumes[0] if resumes else None

        if resume is None:
            raise ApplicationServiceError(
                422,
                "missing_resume",
                "Upload and analyze a resume before running job matching.",
            )

        analysis = self.resume_repository.get_analysis_by_resume_id(
            db,
            resume_id=resume.id,
            user_id=user_id,
        )
        if analysis is None or not isinstance(analysis.analysis_data, Mapping):
            raise ApplicationServiceError(
                422,
                "resume_analysis_incomplete",
                "Selected resume does not have a stored analysis yet.",
            )
        parsed_resume = analysis.analysis_data.get("parsed_resume")
        if not isinstance(parsed_resume, Mapping):
            raise ApplicationServiceError(
                422,
                "resume_analysis_incomplete",
                "Selected resume analysis is missing structured evidence.",
            )
        return resume, analysis

    def _validated_job_description_text(self, application: JobApplication) -> str:
        jd_text = (application.job_description or "").strip()
        if not jd_text:
            raise ApplicationServiceError(
                422,
                "missing_job_description",
                "Add a job description to this application before running matching or AI insights.",
            )
        try:
            ensure_text_size(jd_text, MAX_JOB_DESCRIPTION_FILE_SIZE_BYTES)
        except UploadTooLargeError as exc:
            raise ApplicationServiceError(
                413,
                "job_description_too_large",
                "Job description text is too large.",
            ) from exc
        if len(jd_text) > MAX_JOB_DESCRIPTION_CHARS:
            raise ApplicationServiceError(
                422,
                "job_description_too_large",
                f"Job description text must be at most {MAX_JOB_DESCRIPTION_CHARS} characters.",
            )
        return jd_text

    def run_deterministic_match(
        self,
        db: Session,
        *,
        user_id: str,
        application: JobApplication,
        override_resume_id: str | None = None,
    ) -> tuple[JobApplication, dict[str, Any]]:
        jd_text = self._validated_job_description_text(application)
        resume, analysis = self.resolve_resume_and_analysis(
            db,
            user_id=user_id,
            application=application,
            override_resume_id=override_resume_id,
        )

        validation = self.jd_validator.validate_text(jd_text)
        if not validation.get("valid"):
            classification = validation.get("classification")
            error_code = "uncertain_job_description" if classification == UNCERTAIN else "not_a_job_description"
            raise ApplicationServiceError(
                422,
                error_code,
                validation.get("message", "Saved job description text does not appear to be a valid job description."),
                validation=validation,
            )

        parsed_resume = deepcopy(dict(analysis.analysis_data["parsed_resume"]))
        try:
            parsed_jd = self.jd_parser.parse_text(jd_text)
            match_result = deepcopy(self.matcher.match(parsed_resume, parsed_jd))
        except Exception as exc:
            raise ApplicationServiceError(
                500,
                "matching_failed",
                "Unable to analyze this job match. Please try again.",
            ) from exc

        score, readiness, matched_skills, missing_skills = extract_match_summary(match_result)
        now = _utc_now()
        self.application_repository.update(
            db,
            application=application,
            updates={
                "resume_id": resume.id,
                "match_score": score,
                "readiness": readiness,
                "matched_skills": matched_skills,
                "missing_skills": missing_skills,
                "match_data": match_result,
                "last_matched_at": now,
            },
        )
        return application, validation

    def run_grounded_ai(
        self,
        db: Session,
        *,
        user_id: str,
        application: JobApplication,
        task: AITaskType,
        override_resume_id: str | None = None,
    ) -> AIOrchestrationResult:
        if task not in JDXR_TASKS:
            raise ApplicationServiceError(
                422,
                "unsupported_ai_task",
                "This AI task is not supported for job application insights.",
            )

        jd_text = self._validated_job_description_text(application)
        resume, analysis = self.resolve_resume_and_analysis(
            db,
            user_id=user_id,
            application=application,
            override_resume_id=override_resume_id,
        )

        # Validate the saved JD text before calling AI enrichment
        validation = self.jd_validator.validate_text(jd_text)
        if not validation.get("valid"):
            classification = validation.get("classification")
            error_code = "uncertain_job_description" if classification == UNCERTAIN else "not_a_job_description"
            raise ApplicationServiceError(
                422,
                error_code,
                validation.get("message", "Saved job description text does not appear to be a valid job description."),
                validation=validation,
            )

        try:
            result = self.ai_enrichment_service.enrich_stored_resume_with_target_jd(
                resume.id,
                analysis.analysis_data,
                jd_text,
                task,
                jd_parser=self.jd_parser,
                matcher=self.matcher,
            )
        except AIEnrichmentError as exc:
            raise ApplicationServiceError(exc.status_code, exc.error, exc.message) from exc

        # Persist deterministic match snapshot if missing, and persist only COMPLETE AI outputs.
        updates: dict[str, Any] = {}
        if application.match_data is None and isinstance(result.deterministic_result, Mapping):
            score, readiness, matched_skills, missing_skills = extract_match_summary(result.deterministic_result)
            updates.update(
                {
                    "resume_id": resume.id,
                    "match_score": score,
                    "readiness": readiness,
                    "matched_skills": matched_skills,
                    "missing_skills": missing_skills,
                    "match_data": deepcopy(dict(result.deterministic_result)),
                    "last_matched_at": _utc_now(),
                }
            )

        if result.ai_status == AIResponseStatus.COMPLETE and result.ai is not None:
            insights = dict(application.ai_insights) if isinstance(application.ai_insights, Mapping) else {}
            insights[task.value] = {
                "status": result.ai_status.value,
                "task": task.value,
                "resume_id": resume.id,
                "context_hash": result.context_hash,
                "updated_at": _utc_now().isoformat(),
                "ai": result.ai.model_dump(mode="json"),
            }
            updates["ai_insights"] = insights

        if updates:
            self.application_repository.update(db, application=application, updates=updates)

        return result
