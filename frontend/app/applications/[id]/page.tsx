'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import {
  ArrowLeft,
  Calendar,
  ExternalLink,
  FileText,
  Pencil,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { AppShell } from '@/components/layout/AppShell';
import { ApplicationAIPanel } from '@/components/applications/ApplicationAIPanel';
import { ApplicationFormModal } from '@/components/applications/ApplicationFormModal';
import { ApplicationMatchPanel } from '@/components/applications/ApplicationMatchPanel';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { DialogModal } from '@/components/ui/dialog-modal';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { StatusBanner } from '@/components/ui/status-banner';
import { useToast } from '@/components/ui/use-toast';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  APPLICATION_PIPELINE_STEPS,
  APPLICATION_STATUS_META,
  formatApplicationDate,
  getAllowedNextStatuses,
  resolveResumeLabel,
  toDatetimeLocalValue,
  type ApplicationStatus,
  type InterviewDetailRecord,
  type JobApplicationDetail,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';
import { useAuth } from '@/lib/auth/auth-context';
import { getSafeExternalUrl } from '@/lib/url-safety';
import { cn } from '@/lib/utils';

const TEXTAREA_CLASS_NAME =
  'flex w-full rounded-lg border border-input bg-background px-3.5 py-2.5 text-sm leading-relaxed text-foreground transition-colors placeholder:text-muted-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50';

interface EditableInterviewRow {
  round: string;
  scheduled_at: string;
  interviewer: string;
  format: string;
  outcome: string;
  notes: string;
}

function toEditableRows(items?: InterviewDetailRecord[] | null): EditableInterviewRow[] {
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

function ApplicationDetailContent() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { user } = useAuth();
  const { toast } = useToast();
  const applicationId = typeof params?.id === 'string' ? params.id : '';

  const [application, setApplication] = React.useState<JobApplicationDetail | null>(null);
  const [resumes, setResumes] = React.useState<ResumeSummaryRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [notFound, setNotFound] = React.useState(false);

  const [updatingStatus, setUpdatingStatus] = React.useState(false);
  const [statusError, setStatusError] = React.useState<string | null>(null);

  const [notesDraft, setNotesDraft] = React.useState('');
  const [interviewsDraft, setInterviewsDraft] = React.useState<EditableInterviewRow[]>([]);
  const [savingNotes, setSavingNotes] = React.useState(false);
  const [notesError, setNotesError] = React.useState<string | null>(null);
  const [notesNotice, setNotesNotice] = React.useState<string | null>(null);

  const [editModalOpen, setEditModalOpen] = React.useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const syncDrafts = React.useCallback((detail: JobApplicationDetail) => {
    setNotesDraft(detail.notes || '');
    setInterviewsDraft(toEditableRows(detail.interview_details));
  }, []);

  const loadDetail = React.useCallback(async () => {
    if (!applicationId) return;
    setError(null);
    setNotFound(false);

    const [detailRes, resumesRes] = await Promise.allSettled([
      authenticatedApiRequest<JobApplicationDetail>(
        `/api/v1/applications/${encodeURIComponent(applicationId)}`
      ),
      authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes'),
    ]);

    if (resumesRes.status === 'fulfilled') {
      setResumes(Array.isArray(resumesRes.value) ? resumesRes.value : []);
    }

    if (detailRes.status === 'fulfilled') {
      setApplication(detailRes.value);
      syncDrafts(detailRes.value);
    } else {
      const reason = detailRes.reason;
      if (reason instanceof ApiError && reason.status === 404) {
        setNotFound(true);
      } else if (reason instanceof ApiError && reason.status === 401) {
        setError('Your session has expired. Please sign in again.');
      } else if (reason instanceof Error) {
        setError(reason.message);
      } else {
        setError('Unable to load this application right now.');
      }
    }
    setLoading(false);
  }, [applicationId, syncDrafts]);

  React.useEffect(() => {
    if (!user || !applicationId) return;
    let active = true;
    Promise.allSettled([
      authenticatedApiRequest<JobApplicationDetail>(
        `/api/v1/applications/${encodeURIComponent(applicationId)}`
      ),
      authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes'),
    ]).then(([detailRes, resumesRes]) => {
      if (!active) return;
      if (resumesRes.status === 'fulfilled') {
        setResumes(Array.isArray(resumesRes.value) ? resumesRes.value : []);
      }
      if (detailRes.status === 'fulfilled') {
        setError(null);
        setNotFound(false);
        setApplication(detailRes.value);
        syncDrafts(detailRes.value);
      } else {
        const reason = detailRes.reason;
        if (reason instanceof ApiError && reason.status === 404) {
          setNotFound(true);
        } else if (reason instanceof ApiError && reason.status === 401) {
          setError('Your session has expired. Please sign in again.');
        } else if (reason instanceof Error) {
          setError(reason.message);
        } else {
          setError('Unable to load this application right now.');
        }
      }
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [user, applicationId, syncDrafts]);

  const refreshApplicationQuietly = React.useCallback(async () => {
    if (!applicationId) return;
    const detail = await authenticatedApiRequest<JobApplicationDetail>(
      `/api/v1/applications/${encodeURIComponent(applicationId)}`
    );
    // Preserve any unsaved local edits in notesDraft / interviewsDraft.
    setApplication(detail);
  }, [applicationId]);

  async function handleStatusTransition(nextStatus: ApplicationStatus) {
    if (!application || updatingStatus || nextStatus === application.status) return;
    const allowed = getAllowedNextStatuses(application.status);
    if (!allowed.includes(nextStatus)) {
      setStatusError(
        `Cannot move directly from ${APPLICATION_STATUS_META[application.status].label} to ${APPLICATION_STATUS_META[nextStatus].label}.`
      );
      return;
    }

    setUpdatingStatus(true);
    setStatusError(null);
    try {
      const updated = await authenticatedApiRequest<JobApplicationDetail>(
        `/api/v1/applications/${encodeURIComponent(application.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        }
      );
      setApplication(updated);
      toast({
        title: 'Status updated',
        description: `Moved to ${APPLICATION_STATUS_META[updated.status].label}`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setStatusError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setStatusError(err.message);
      } else {
        setStatusError('Could not update application status.');
      }
    } finally {
      setUpdatingStatus(false);
    }
  }

  async function handleSaveNotesAndInterviews(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!application || savingNotes) return;

    setNotesError(null);
    setNotesNotice(null);

    const cleanedInterviews: InterviewDetailRecord[] = [];
    for (let i = 0; i < interviewsDraft.length; i += 1) {
      const row = interviewsDraft[i];
      const round = row.round.trim();
      if (!round) {
        setNotesError(`Interview entry #${i + 1} requires a round name.`);
        return;
      }
      let scheduledIso: string | null = null;
      if (row.scheduled_at.trim()) {
        const parsed = new Date(row.scheduled_at.trim());
        if (Number.isNaN(parsed.getTime())) {
          setNotesError(`Interview entry #${i + 1} has an invalid date.`);
          return;
        }
        scheduledIso = parsed.toISOString();
      }
      cleanedInterviews.push({
        round,
        scheduled_at: scheduledIso,
        interviewer: row.interviewer.trim() || null,
        format: row.format.trim() || null,
        outcome: row.outcome.trim() || null,
        notes: row.notes.trim() || null,
      });
    }

    setSavingNotes(true);
    try {
      const updated = await authenticatedApiRequest<JobApplicationDetail>(
        `/api/v1/applications/${encodeURIComponent(application.id)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            notes: notesDraft.trim() || null,
            interview_details: cleanedInterviews,
          }),
        }
      );
      setApplication(updated);
      syncDrafts(updated);
      setNotesNotice('Notes and interview details saved.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setNotesError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setNotesError(err.message);
      } else {
        setNotesError('Could not save notes and interview details.');
      }
    } finally {
      setSavingNotes(false);
    }
  }

  async function handleConfirmDelete() {
    if (!application || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await authenticatedApiRequest<{ success: boolean; message: string }>(
        `/api/v1/applications/${encodeURIComponent(application.id)}`,
        { method: 'DELETE' }
      );
      toast({
        title: 'Application deleted',
        description: `${application.job_title} at ${application.company}`,
      });
      router.push('/applications');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setDeleteError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setDeleteError(err.message);
      } else {
        setDeleteError('Could not delete this application.');
      }
      setDeleting(false);
    }
  }

  const pageTitle = application ? application.job_title : 'Application Details';
  const safeExternalUrl = application ? getSafeExternalUrl(application.job_url) : null;
  const allowedNextStatuses = application ? getAllowedNextStatuses(application.status) : [];
  const pipelineIndex = application
    ? APPLICATION_PIPELINE_STEPS.indexOf(application.status)
    : -1;

  return (
    <AppShell
      title={pageTitle}
      subtitle={
        application
          ? [application.company, application.location, application.employment_type]
              .filter(Boolean)
              .join(' · ')
          : undefined
      }
      action={
        application ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setEditModalOpen(true)}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              Edit
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="hover:text-destructive"
              onClick={() => {
                setDeleteError(null);
                setDeleteModalOpen(true);
              }}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              Delete
            </Button>
          </div>
        ) : undefined
      }
    >
      <div className="space-y-6">
        <div>
          <Link
            href="/applications"
            className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Back to Applications
          </Link>
        </div>

        {loading ? (
          <div className="space-y-4" aria-busy="true">
            <div className="h-32 animate-pulse rounded-2xl border border-border bg-card" />
            <div className="h-56 animate-pulse rounded-2xl border border-border bg-card" />
            <div className="h-56 animate-pulse rounded-2xl border border-border bg-card" />
          </div>
        ) : notFound ? (
          <EmptyState
            icon={<FileText className="h-5 w-5" aria-hidden="true" />}
            title="Application not found"
            description="This application may have been deleted or belongs to another account."
            action={
              <Button asChild variant="outline">
                <Link href="/applications">Return to Applications</Link>
              </Button>
            }
          />
        ) : error || !application ? (
          <StatusBanner
            tone="error"
            action={
              <Button type="button" size="sm" variant="outline" onClick={() => void loadDetail()}>
                Retry
              </Button>
            }
          >
            {error || 'Unable to display this application.'}
          </StatusBanner>
        ) : (
          <>
            {/* Overview & Metadata Card */}
            <Card>
              <CardContent className="grid grid-cols-1 gap-6 p-6 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Status</p>
                  <p
                    className={cn(
                      'inline-flex items-center gap-2 text-sm font-semibold',
                      APPLICATION_STATUS_META[application.status].textClassName
                    )}
                  >
                    <span
                      className={cn(
                        'h-2 w-2 rounded-full',
                        APPLICATION_STATUS_META[application.status].dotClassName
                      )}
                      aria-hidden="true"
                    />
                    {APPLICATION_STATUS_META[application.status].label}
                  </p>
                  <p className="text-xs text-muted-foreground">Source: {application.source}</p>
                </div>

                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Compensation</p>
                  <p className="text-sm font-medium text-foreground">
                    {application.salary_range || 'Not specified'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {application.employment_type || 'Employment type unset'}
                  </p>
                </div>

                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Dates</p>
                  <p className="inline-flex items-center gap-1.5 text-sm text-foreground">
                    <Calendar className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                    Applied: {formatApplicationDate(application.applied_at)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Deadline: {formatApplicationDate(application.deadline_at)}
                  </p>
                </div>

                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Linked Resume &amp; Link</p>
                  <p className="truncate text-sm font-medium text-foreground">
                    {resolveResumeLabel(application.resume_id, resumes)}
                  </p>
                  {safeExternalUrl ? (
                    <a
                      href={safeExternalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      Open posting
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  ) : (
                    <p className="text-xs text-muted-foreground">No external URL saved</p>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* Status Pipeline Stepper */}
            <Card>
              <CardHeader className="border-b border-border pb-4">
                <CardTitle>Pipeline Status</CardTitle>
                <CardDescription>
                  Select an allowed next stage. Disallowed transitions are disabled to match server validation rules.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4 pt-5">
                {statusError && <StatusBanner tone="error">{statusError}</StatusBanner>}

                <div
                  className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
                  role="group"
                  aria-label="Application pipeline stages"
                >
                  {APPLICATION_PIPELINE_STEPS.map((step, index) => {
                    const isCurrent = application.status === step;
                    const isCompleted = pipelineIndex !== -1 && index < pipelineIndex;
                    const isAllowed = allowedNextStatuses.includes(step);
                    return (
                      <button
                        key={step}
                        type="button"
                        disabled={updatingStatus || isCurrent || !isAllowed}
                        onClick={() => void handleStatusTransition(step)}
                        aria-current={isCurrent ? 'step' : undefined}
                        title={
                          isCurrent
                            ? 'Current status'
                            : isAllowed
                              ? `Move to ${APPLICATION_STATUS_META[step].label}`
                              : `Transition from ${APPLICATION_STATUS_META[application.status].label} to ${APPLICATION_STATUS_META[step].label} is not allowed`
                        }
                        className={cn(
                          'flex min-h-[44px] flex-col items-start justify-center rounded-lg border px-3 py-2 text-left text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          isCurrent
                            ? 'border-foreground bg-foreground text-background'
                            : isCompleted
                              ? 'border-primary/40 bg-accent/50 text-foreground hover:bg-accent disabled:opacity-80'
                              : isAllowed
                                ? 'border-border bg-card text-foreground hover:border-foreground/40 hover:bg-surface-subtle'
                                : 'cursor-not-allowed border-border/60 bg-surface-subtle/40 text-muted-foreground/60'
                        )}
                      >
                        <span className="font-mono text-[10px] opacity-70">0{index + 1}</span>
                        <span>{APPLICATION_STATUS_META[step].label}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
                  <span className="mr-1 text-xs text-muted-foreground">Exit statuses:</span>
                  {(['rejected', 'withdrawn'] as const).map((exitStatus) => {
                    const isCurrent = application.status === exitStatus;
                    const isAllowed = allowedNextStatuses.includes(exitStatus);
                    return (
                      <Button
                        key={exitStatus}
                        type="button"
                        size="sm"
                        variant={isCurrent ? 'secondary' : 'outline'}
                        disabled={updatingStatus || isCurrent || !isAllowed}
                        onClick={() => void handleStatusTransition(exitStatus)}
                        className={cn(
                          isCurrent && exitStatus === 'rejected' && 'text-destructive'
                        )}
                      >
                        {APPLICATION_STATUS_META[exitStatus].label}
                        {isCurrent ? ' (current)' : ''}
                      </Button>
                    );
                  })}
                  {(application.status === 'rejected' || application.status === 'withdrawn') && (
                    <span className="text-xs text-muted-foreground">
                      You can reopen this role by moving it back to Saved or Applied.
                    </span>
                  )}
                </div>
              </CardContent>
            </Card>

            {/* Deterministic Match Breakdown */}
            <ApplicationMatchPanel
              application={application}
              resumes={resumes}
              onApplicationUpdated={(updated) => setApplication(updated)}
              onEditRequested={() => setEditModalOpen(true)}
            />

            {/* Grounded AI Insights Tabs */}
            <ApplicationAIPanel
              application={application}
              resumes={resumes}
              onRefreshApplication={refreshApplicationQuietly}
            />

            {/* Job Description */}
            <Card>
              <CardHeader className="flex flex-row items-start justify-between gap-4 border-b border-border pb-4">
                <div className="space-y-1">
                  <CardTitle>Job Description</CardTitle>
                  <CardDescription>
                    Saved plain-text description used for deterministic matching and grounded AI insights.
                  </CardDescription>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setEditModalOpen(true)}
                >
                  {application.has_job_description ? 'Edit description' : 'Add description'}
                </Button>
              </CardHeader>
              <CardContent className="pt-5">
                {application.job_description ? (
                  <p className="max-h-96 overflow-y-auto whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
                    {application.job_description}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No job description has been saved for this application yet.
                  </p>
                )}
              </CardContent>
            </Card>

            {/* Notes & Interview Details Editor */}
            <Card>
              <CardHeader className="border-b border-border pb-4">
                <CardTitle>Notes &amp; Interview Details</CardTitle>
                <CardDescription>
                  Update notes or track upcoming and completed interview rounds without altering match results.
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-5">
                <form className="space-y-6" onSubmit={handleSaveNotesAndInterviews}>
                  {notesError && <StatusBanner tone="error">{notesError}</StatusBanner>}
                  {notesNotice && <StatusBanner tone="success">{notesNotice}</StatusBanner>}

                  <div className="space-y-1.5">
                    <Label htmlFor="detail-notes">Notes</Label>
                    <textarea
                      id="detail-notes"
                      rows={4}
                      value={notesDraft}
                      onChange={(event) => setNotesDraft(event.target.value)}
                      placeholder="Recruiter details, compensation expectations, follow-ups..."
                      maxLength={10000}
                      className={TEXTAREA_CLASS_NAME}
                    />
                  </div>

                  <div className="space-y-3 border-t border-border pt-5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <h3 className="text-sm font-medium text-foreground">
                          Interview rounds ({interviewsDraft.length})
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          Schedule, interviewer, format, outcome, and notes per round.
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={interviewsDraft.length >= 20}
                        onClick={() =>
                          setInterviewsDraft((prev) => [
                            ...prev,
                            {
                              round: `Round ${prev.length + 1}`,
                              scheduled_at: '',
                              interviewer: '',
                              format: '',
                              outcome: '',
                              notes: '',
                            },
                          ])
                        }
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Add round
                      </Button>
                    </div>

                    {interviewsDraft.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        No interview rounds recorded yet.
                      </p>
                    ) : (
                      <div className="divide-y divide-border rounded-xl border border-border bg-surface-subtle/40">
                        {interviewsDraft.map((row, idx) => (
                          <div key={idx} className="space-y-3 p-4">
                            <div className="flex items-center justify-between">
                              <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                                Entry {idx + 1}
                              </span>
                              <button
                                type="button"
                                aria-label={`Remove interview entry ${idx + 1}`}
                                onClick={() =>
                                  setInterviewsDraft((prev) => prev.filter((_, i) => i !== idx))
                                }
                                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                            </div>

                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                              <div className="space-y-1">
                                <Label htmlFor={`detail-int-round-${idx}`}>Round</Label>
                                <Input
                                  id={`detail-int-round-${idx}`}
                                  value={row.round}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, round: e.target.value } : item
                                      )
                                    )
                                  }
                                  maxLength={120}
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`detail-int-when-${idx}`}>Date &amp; time</Label>
                                <Input
                                  id={`detail-int-when-${idx}`}
                                  type="datetime-local"
                                  value={row.scheduled_at}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx
                                          ? { ...item, scheduled_at: e.target.value }
                                          : item
                                      )
                                    )
                                  }
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`detail-int-interviewer-${idx}`}>
                                  Interviewer
                                </Label>
                                <Input
                                  id={`detail-int-interviewer-${idx}`}
                                  value={row.interviewer}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx
                                          ? { ...item, interviewer: e.target.value }
                                          : item
                                      )
                                    )
                                  }
                                  maxLength={200}
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`detail-int-format-${idx}`}>Format</Label>
                                <Input
                                  id={`detail-int-format-${idx}`}
                                  value={row.format}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, format: e.target.value } : item
                                      )
                                    )
                                  }
                                  placeholder="Video / Phone / Onsite"
                                  maxLength={80}
                                />
                              </div>
                              <div className="space-y-1 sm:col-span-2">
                                <Label htmlFor={`detail-int-outcome-${idx}`}>Outcome</Label>
                                <Input
                                  id={`detail-int-outcome-${idx}`}
                                  value={row.outcome}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, outcome: e.target.value } : item
                                      )
                                    )
                                  }
                                  placeholder="Pending / Advanced / Offer"
                                  maxLength={80}
                                />
                              </div>
                              <div className="space-y-1 sm:col-span-2">
                                <Label htmlFor={`detail-int-notes-${idx}`}>Interview notes</Label>
                                <textarea
                                  id={`detail-int-notes-${idx}`}
                                  rows={2}
                                  value={row.notes}
                                  onChange={(e) =>
                                    setInterviewsDraft((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, notes: e.target.value } : item
                                      )
                                    )
                                  }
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

                  <div className="flex justify-end">
                    <Button type="submit" isLoading={savingNotes} disabled={savingNotes}>
                      <Save className="h-4 w-4" aria-hidden="true" />
                      Save notes &amp; interviews
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          </>
        )}
      </div>

      {/* Edit Modal */}
      {application && (
        <ApplicationFormModal
          open={editModalOpen}
          onClose={() => setEditModalOpen(false)}
          resumes={resumes}
          initialApplication={application}
          onSaved={(updated) => {
            setApplication(updated);
            syncDrafts(updated);
            toast({
              title: 'Application updated',
              description: `${updated.job_title} at ${updated.company}`,
            });
          }}
        />
      )}

      {/* Delete Confirmation Modal */}
      <DialogModal
        open={deleteModalOpen}
        onClose={() => {
          if (!deleting) {
            setDeleteModalOpen(false);
            setDeleteError(null);
          }
        }}
        title="Delete application?"
        description={
          application
            ? `This will permanently remove "${application.job_title}" at ${application.company}, including notes, interview details, match results, and AI insights.`
            : undefined
        }
        maxWidthClassName="max-w-md"
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => {
                setDeleteModalOpen(false);
                setDeleteError(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              isLoading={deleting}
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              Delete
            </Button>
          </>
        }
      >
        {deleteError && <StatusBanner tone="error">{deleteError}</StatusBanner>}
      </DialogModal>
    </AppShell>
  );
}

export default function ApplicationDetailPage() {
  return (
    <ProtectedRoute>
      <ApplicationDetailContent />
    </ProtectedRoute>
  );
}
