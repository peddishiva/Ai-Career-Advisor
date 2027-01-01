'use client';

import * as React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DialogModal } from '@/components/ui/dialog-modal';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { StatusBanner } from '@/components/ui/status-banner';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  APPLICATION_STATUS_META,
  APPLICATION_STATUS_ORDER,
  getAllowedNextStatuses,
  toDateInputValue,
  toDatetimeLocalValue,
  type ApplicationStatus,
  type InterviewDetailRecord,
  type JobApplicationCreatePayload,
  type JobApplicationDetail,
  type JobApplicationUpdatePayload,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';
import { getSafeExternalUrl } from '@/lib/url-safety';

interface ApplicationFormModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: (application: JobApplicationDetail, mode: 'create' | 'edit') => void;
  resumes: ResumeSummaryRecord[];
  initialApplication?: JobApplicationDetail | null;
}

const SELECT_CLASS_NAME =
  'flex h-10 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

const TEXTAREA_CLASS_NAME =
  'flex w-full rounded-lg border border-input bg-background px-3.5 py-2.5 text-sm leading-relaxed text-foreground transition-colors placeholder:text-muted-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

const MAX_INTERVIEW_ENTRIES = 20;
const MAX_JOB_DESCRIPTION_CHARS = 20000;

interface EditableInterviewRow {
  round: string;
  scheduled_at: string;
  interviewer: string;
  format: string;
  outcome: string;
  notes: string;
}

function validateJobUrlInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 1000) {
    return 'Job URL must be at most 1,000 characters.';
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return 'Job URL contains invalid characters.';
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return 'Job URL must start with http:// or https://.';
  }
  const safe = getSafeExternalUrl(trimmed);
  if (!safe) {
    return 'Please enter a valid http:// or https:// URL without embedded credentials.';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return 'Job URL must not include embedded credentials.';
    }
  } catch {
    return 'Please enter a valid absolute URL.';
  }
  return null;
}

function dateInputToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(`${trimmed}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function datetimeLocalToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function toEditableInterviews(
  items?: InterviewDetailRecord[] | null
): EditableInterviewRow[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    round: item.round || '',
    scheduled_at: toDatetimeLocalValue(item.scheduled_at),
    interviewer: item.interviewer || '',
    format: item.format || '',
    outcome: item.outcome || '',
    notes: item.notes || '',
  }));
}

export function ApplicationFormModal(props: ApplicationFormModalProps) {
  if (!props.open) return null;
  const modalKey = props.initialApplication?.id ?? 'new';
  return <ApplicationFormModalInner key={modalKey} {...props} />;
}

function ApplicationFormModalInner({
  open,
  onClose,
  onSaved,
  resumes,
  initialApplication,
}: ApplicationFormModalProps) {
  const isEdit = Boolean(initialApplication);
  const formId = React.useId();

  const defaultResume = resumes.find((item) => item.is_active === true)?.id ?? '';
  const [company, setCompany] = React.useState(initialApplication?.company || '');
  const [jobTitle, setJobTitle] = React.useState(initialApplication?.job_title || '');
  const [location, setLocation] = React.useState(initialApplication?.location || '');
  const [salaryRange, setSalaryRange] = React.useState(initialApplication?.salary_range || '');
  const [employmentType, setEmploymentType] = React.useState(
    initialApplication?.employment_type || ''
  );
  const [jobUrl, setJobUrl] = React.useState(initialApplication?.job_url || '');
  const [status, setStatus] = React.useState<ApplicationStatus>(
    initialApplication?.status || 'saved'
  );
  const [resumeId, setResumeId] = React.useState(
    initialApplication ? initialApplication.resume_id || '' : defaultResume
  );
  const [appliedDate, setAppliedDate] = React.useState(
    toDateInputValue(initialApplication?.applied_at)
  );
  const [deadlineDate, setDeadlineDate] = React.useState(
    toDateInputValue(initialApplication?.deadline_at)
  );
  const [jobDescription, setJobDescription] = React.useState(
    initialApplication?.job_description || ''
  );
  const [notes, setNotes] = React.useState(initialApplication?.notes || '');
  const [interviews, setInterviews] = React.useState<EditableInterviewRow[]>(() =>
    toEditableInterviews(initialApplication?.interview_details)
  );

  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [urlError, setUrlError] = React.useState<string | null>(null);

  const statusOptions = React.useMemo(() => {
    if (isEdit && initialApplication) {
      return getAllowedNextStatuses(initialApplication.status);
    }
    return APPLICATION_STATUS_ORDER;
  }, [isEdit, initialApplication]);

  function handleAddInterview() {
    if (interviews.length >= MAX_INTERVIEW_ENTRIES) return;
    setInterviews((prev) => [
      ...prev,
      {
        round: `Round ${prev.length + 1}`,
        scheduled_at: '',
        interviewer: '',
        format: '',
        outcome: '',
        notes: '',
      },
    ]);
  }

  function handleUpdateInterview(
    index: number,
    field: keyof EditableInterviewRow,
    value: string
  ) {
    setInterviews((prev) =>
      prev.map((row, idx) => (idx === index ? { ...row, [field]: value } : row))
    );
  }

  function handleRemoveInterview(index: number) {
    setInterviews((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    setFormError(null);
    setUrlError(null);

    const trimmedCompany = company.trim();
    const trimmedTitle = jobTitle.trim();

    if (!trimmedCompany) {
      setFormError('Company name is required.');
      return;
    }
    if (!trimmedTitle) {
      setFormError('Job title is required.');
      return;
    }

    const jobUrlValidation = validateJobUrlInput(jobUrl);
    if (jobUrlValidation) {
      setUrlError(jobUrlValidation);
      return;
    }

    if (jobDescription.length > MAX_JOB_DESCRIPTION_CHARS) {
      setFormError(
        `Job description must be at most ${MAX_JOB_DESCRIPTION_CHARS.toLocaleString()} characters.`
      );
      return;
    }

    const cleanedInterviews: InterviewDetailRecord[] = [];
    for (let i = 0; i < interviews.length; i += 1) {
      const row = interviews[i];
      const round = row.round.trim();
      if (!round) {
        setFormError(`Interview entry #${i + 1} requires a round name.`);
        return;
      }
      cleanedInterviews.push({
        round,
        scheduled_at: datetimeLocalToIso(row.scheduled_at),
        interviewer: row.interviewer.trim() || null,
        format: row.format.trim() || null,
        outcome: row.outcome.trim() || null,
        notes: row.notes.trim() || null,
      });
    }

    setSubmitting(true);
    try {
      if (isEdit && initialApplication) {
        const initialAppliedDate = toDateInputValue(initialApplication.applied_at);
        const payload: JobApplicationUpdatePayload = {
          company: trimmedCompany,
          job_title: trimmedTitle,
          location: location.trim() || null,
          salary_range: salaryRange.trim() || null,
          employment_type: employmentType.trim() || null,
          job_url: jobUrl.trim() || null,
          job_description: jobDescription.trim() || null,
          status,
          resume_id: resumeId || null,
          ...(appliedDate !== initialAppliedDate
            ? { applied_at: dateInputToIso(appliedDate) }
            : {}),
          deadline_at: dateInputToIso(deadlineDate),
          notes: notes.trim() || null,
          interview_details: cleanedInterviews,
        };

        const updated = await authenticatedApiRequest<JobApplicationDetail>(
          `/api/v1/applications/${encodeURIComponent(initialApplication.id)}`,
          {
            method: 'PATCH',
            body: JSON.stringify(payload),
          }
        );
        onSaved(updated, 'edit');
        onClose();
      } else {
        const payload: JobApplicationCreatePayload = {
          company: trimmedCompany,
          job_title: trimmedTitle,
          location: location.trim() || null,
          salary_range: salaryRange.trim() || null,
          employment_type: employmentType.trim() || null,
          job_url: jobUrl.trim() || null,
          job_description: jobDescription.trim() || null,
          source: 'manual',
          status,
          resume_id: resumeId || null,
          applied_at: dateInputToIso(appliedDate),
          deadline_at: dateInputToIso(deadlineDate),
          notes: notes.trim() || null,
          interview_details: cleanedInterviews,
        };

        const created = await authenticatedApiRequest<JobApplicationDetail>(
          '/api/v1/applications',
          {
            method: 'POST',
            body: JSON.stringify(payload),
          }
        );
        onSaved(created, 'create');
        onClose();
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setFormError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setFormError(err.message);
      } else {
        setFormError('Could not save this application. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogModal
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={isEdit ? 'Edit Application' : 'Add Application'}
      description={
        isEdit
          ? 'Changing the linked resume or job description will clear cached match scores and AI insights so results stay accurate.'
          : 'Track a saved opportunity or active application. Add a job description to enable deterministic matching.'
      }
      maxWidthClassName="max-w-2xl"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            isLoading={submitting}
            disabled={submitting}
          >
            {isEdit ? 'Save changes' : 'Add application'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-5" noValidate>
        {formError && <StatusBanner tone="error">{formError}</StatusBanner>}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-company`}>
              Company <span className="text-destructive">*</span>
            </Label>
            <Input
              id={`${formId}-company`}
              value={company}
              onChange={(event) => setCompany(event.target.value)}
              placeholder="e.g., Acme Systems"
              maxLength={200}
              required
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-title`}>
              Job title <span className="text-destructive">*</span>
            </Label>
            <Input
              id={`${formId}-title`}
              value={jobTitle}
              onChange={(event) => setJobTitle(event.target.value)}
              placeholder="e.g., Senior Backend Engineer"
              maxLength={200}
              required
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-location`}>Location</Label>
            <Input
              id={`${formId}-location`}
              value={location}
              onChange={(event) => setLocation(event.target.value)}
              placeholder="Remote / City"
              maxLength={200}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-salary`}>Salary range</Label>
            <Input
              id={`${formId}-salary`}
              value={salaryRange}
              onChange={(event) => setSalaryRange(event.target.value)}
              placeholder="e.g., $140k – $170k"
              maxLength={120}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-type`}>Employment type</Label>
            <Input
              id={`${formId}-type`}
              value={employmentType}
              onChange={(event) => setEmploymentType(event.target.value)}
              placeholder="Full-time / Contract"
              maxLength={80}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-status`}>Status</Label>
            <select
              id={`${formId}-status`}
              value={status}
              onChange={(event) => setStatus(event.target.value as ApplicationStatus)}
              className={SELECT_CLASS_NAME}
            >
              {statusOptions.map((option) => (
                <option key={option} value={option}>
                  {APPLICATION_STATUS_META[option].label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-resume`}>Linked resume</Label>
            <select
              id={`${formId}-resume`}
              value={resumeId}
              onChange={(event) => setResumeId(event.target.value)}
              className={SELECT_CLASS_NAME}
            >
              <option value="">No resume linked</option>
              {resumes.map((resume) => (
                <option key={resume.id} value={resume.id}>
                  {resume.filename}
                  {resume.is_active ? ' (active)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-applied`}>Applied date</Label>
            <Input
              id={`${formId}-applied`}
              type="date"
              value={appliedDate}
              onChange={(event) => setAppliedDate(event.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${formId}-deadline`}>Application deadline</Label>
            <Input
              id={`${formId}-deadline`}
              type="date"
              value={deadlineDate}
              onChange={(event) => setDeadlineDate(event.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-url`}>Application URL</Label>
          <Input
            id={`${formId}-url`}
            type="url"
            value={jobUrl}
            onChange={(event) => {
              setJobUrl(event.target.value);
              if (urlError) setUrlError(null);
            }}
            placeholder="https://company.example.com/careers/role"
            maxLength={1000}
            aria-invalid={Boolean(urlError)}
          />
          {urlError && (
            <p className="text-xs text-destructive" role="alert">
              {urlError}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={`${formId}-jd`}>Job description</Label>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {jobDescription.length.toLocaleString()} / {MAX_JOB_DESCRIPTION_CHARS.toLocaleString()}
            </span>
          </div>
          <textarea
            id={`${formId}-jd`}
            rows={5}
            value={jobDescription}
            onChange={(event) => setJobDescription(event.target.value)}
            placeholder="Paste the role description to run deterministic resume matching and grounded AI analysis..."
            maxLength={MAX_JOB_DESCRIPTION_CHARS}
            className={TEXTAREA_CLASS_NAME}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-notes`}>Notes</Label>
          <textarea
            id={`${formId}-notes`}
            rows={3}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            placeholder="Recruiter contacts, compensation notes, follow-up reminders..."
            maxLength={10000}
            className={TEXTAREA_CLASS_NAME}
          />
        </div>

        <div className="space-y-3 border-t border-border pt-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-foreground">
                Interview rounds ({interviews.length})
              </p>
              <p className="text-xs text-muted-foreground">
                Optional structured tracking for each interview stage.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleAddInterview}
              disabled={interviews.length >= MAX_INTERVIEW_ENTRIES}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Add round
            </Button>
          </div>

          {interviews.length > 0 && (
            <div className="divide-y divide-border rounded-xl border border-border bg-surface-subtle/50">
              {interviews.map((row, idx) => (
                <div key={idx} className="space-y-3 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Entry {idx + 1}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveInterview(idx)}
                      aria-label={`Remove interview entry ${idx + 1}`}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-int-round-${idx}`}>Round</Label>
                      <Input
                        id={`${formId}-int-round-${idx}`}
                        value={row.round}
                        onChange={(e) => handleUpdateInterview(idx, 'round', e.target.value)}
                        placeholder="e.g., Technical Screen"
                        maxLength={120}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-int-when-${idx}`}>Date &amp; time</Label>
                      <Input
                        id={`${formId}-int-when-${idx}`}
                        type="datetime-local"
                        value={row.scheduled_at}
                        onChange={(e) => handleUpdateInterview(idx, 'scheduled_at', e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-int-interviewer-${idx}`}>Interviewer</Label>
                      <Input
                        id={`${formId}-int-interviewer-${idx}`}
                        value={row.interviewer}
                        onChange={(e) => handleUpdateInterview(idx, 'interviewer', e.target.value)}
                        placeholder="Name or panel"
                        maxLength={200}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-int-format-${idx}`}>Format</Label>
                      <Input
                        id={`${formId}-int-format-${idx}`}
                        value={row.format}
                        onChange={(e) => handleUpdateInterview(idx, 'format', e.target.value)}
                        placeholder="Video / Phone / Onsite"
                        maxLength={80}
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${formId}-int-outcome-${idx}`}>Outcome</Label>
                      <Input
                        id={`${formId}-int-outcome-${idx}`}
                        value={row.outcome}
                        onChange={(e) => handleUpdateInterview(idx, 'outcome', e.target.value)}
                        placeholder="Pending / Advanced / Feedback received"
                        maxLength={80}
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${formId}-int-notes-${idx}`}>Interview notes</Label>
                      <textarea
                        id={`${formId}-int-notes-${idx}`}
                        rows={2}
                        value={row.notes}
                        onChange={(e) => handleUpdateInterview(idx, 'notes', e.target.value)}
                        placeholder="Topics covered, follow-ups, questions asked..."
                        maxLength={2000}
                        className={TEXTAREA_CLASS_NAME}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </form>
    </DialogModal>
  );
}
