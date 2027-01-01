'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ClipboardList,
  ExternalLink,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { AppShell } from '@/components/layout/AppShell';
import { ApplicationFormModal } from '@/components/applications/ApplicationFormModal';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DialogModal } from '@/components/ui/dialog-modal';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { useToast } from '@/components/ui/use-toast';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  APPLICATION_SORT_OPTIONS,
  APPLICATION_STATUS_META,
  APPLICATION_STATUS_ORDER,
  buildApplicationsQueryString,
  formatApplicationDate,
  isDeadlinePast,
  isDeadlineSoon,
  type ApplicationSortOption,
  type ApplicationStatus,
  type JobApplicationDetail,
  type JobApplicationListResponse,
  type JobApplicationStats,
  type JobApplicationSummary,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';
import { useAuth } from '@/lib/auth/auth-context';
import { getSafeExternalUrl } from '@/lib/url-safety';
import { cn } from '@/lib/utils';

const PAGE_SIZE = 10;

function ApplicationsDashboardContent() {
  const { user } = useAuth();
  const { toast } = useToast();

  const [applications, setApplications] = React.useState<JobApplicationSummary[]>([]);
  const [total, setTotal] = React.useState(0);
  const [offset, setOffset] = React.useState(0);
  const [stats, setStats] = React.useState<JobApplicationStats | null>(null);
  const [resumes, setResumes] = React.useState<ResumeSummaryRecord[]>([]);

  const [statusFilter, setStatusFilter] = React.useState<ApplicationStatus | 'all'>('all');
  const [searchInput, setSearchInput] = React.useState('');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [sort, setSort] = React.useState<ApplicationSortOption>('updated_desc');

  const [loadingList, setLoadingList] = React.useState(true);
  const [loadingStats, setLoadingStats] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [formOpen, setFormOpen] = React.useState(false);
  const [editingApp, setEditingApp] = React.useState<JobApplicationDetail | null>(null);
  const [loadingEditId, setLoadingEditId] = React.useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = React.useState<JobApplicationSummary | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  // Debounce search input into the query sent to the backend.
  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearchQuery(searchInput.trim());
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const fetchStatsAndResumes = React.useCallback(async () => {
    setLoadingStats(true);
    const [statsRes, resumesRes] = await Promise.allSettled([
      authenticatedApiRequest<JobApplicationStats>('/api/v1/applications/stats'),
      authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes'),
    ]);

    if (statsRes.status === 'fulfilled') {
      setStats(statsRes.value);
    }
    if (resumesRes.status === 'fulfilled') {
      setResumes(Array.isArray(resumesRes.value) ? resumesRes.value : []);
    }
    setLoadingStats(false);
  }, []);

  const fetchApplications = React.useCallback(async () => {
    setLoadingList(true);
    setError(null);
    try {
      const qs = buildApplicationsQueryString({
        status: statusFilter,
        search: searchQuery,
        sort,
        limit: PAGE_SIZE,
        offset,
      });
      const response = await authenticatedApiRequest<JobApplicationListResponse>(
        `/api/v1/applications${qs}`
      );
      setApplications(Array.isArray(response.items) ? response.items : []);
      setTotal(typeof response.total === 'number' ? response.total : 0);
    } catch (err) {
      setApplications([]);
      setTotal(0);
      if (err instanceof ApiError && err.status === 401) {
        setError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not load job applications right now.');
      }
    } finally {
      setLoadingList(false);
    }
  }, [statusFilter, searchQuery, sort, offset]);

  React.useEffect(() => {
    if (!user) return;
    let active = true;
    Promise.allSettled([
      authenticatedApiRequest<JobApplicationStats>('/api/v1/applications/stats'),
      authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes'),
    ]).then(([statsRes, resumesRes]) => {
      if (!active) return;
      if (statsRes.status === 'fulfilled') {
        setStats(statsRes.value);
      }
      if (resumesRes.status === 'fulfilled') {
        setResumes(Array.isArray(resumesRes.value) ? resumesRes.value : []);
      }
      setLoadingStats(false);
    });
    return () => {
      active = false;
    };
  }, [user]);

  React.useEffect(() => {
    if (!user) return;
    let active = true;
    const qs = buildApplicationsQueryString({
      status: statusFilter,
      search: searchQuery,
      sort,
      limit: PAGE_SIZE,
      offset,
    });
    authenticatedApiRequest<JobApplicationListResponse>(`/api/v1/applications${qs}`)
      .then((response) => {
        if (!active) return;
        setError(null);
        setApplications(Array.isArray(response.items) ? response.items : []);
        setTotal(typeof response.total === 'number' ? response.total : 0);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setApplications([]);
        setTotal(0);
        if (err instanceof ApiError && err.status === 401) {
          setError('Your session has expired. Please sign in again.');
        } else if (err instanceof Error) {
          setError(err.message);
        } else {
          setError('Could not load job applications right now.');
        }
      })
      .finally(() => {
        if (active) setLoadingList(false);
      });
    return () => {
      active = false;
    };
  }, [user, statusFilter, searchQuery, sort, offset]);

  async function handleOpenEdit(summary: JobApplicationSummary) {
    if (loadingEditId) return;
    setLoadingEditId(summary.id);
    setError(null);
    try {
      // Load full record so job_description, notes, and interview_details are preserved.
      const detail = await authenticatedApiRequest<JobApplicationDetail>(
        `/api/v1/applications/${encodeURIComponent(summary.id)}`
      );
      setEditingApp(detail);
      setFormOpen(true);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not load application details for editing.');
      }
    } finally {
      setLoadingEditId(null);
    }
  }

  function handleSaved(_application: JobApplicationDetail, mode: 'create' | 'edit') {
    toast({
      title: mode === 'create' ? 'Application added' : 'Application updated',
      description: `${_application.job_title} at ${_application.company}`,
    });
    if (mode === 'create' && offset !== 0) {
      setOffset(0);
    } else {
      void fetchApplications();
    }
    void fetchStatsAndResumes();
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await authenticatedApiRequest<{ success: boolean; message: string }>(
        `/api/v1/applications/${encodeURIComponent(deleteTarget.id)}`,
        { method: 'DELETE' }
      );
      toast({
        title: 'Application deleted',
        description: `${deleteTarget.job_title} at ${deleteTarget.company}`,
      });
      setDeleteTarget(null);
      if (applications.length === 1 && offset > 0) {
        setOffset((prev) => Math.max(0, prev - PAGE_SIZE));
      } else {
        void fetchApplications();
      }
      void fetchStatsAndResumes();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setDeleteError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setDeleteError(err.message);
      } else {
        setDeleteError('Could not delete this application.');
      }
    } finally {
      setDeleting(false);
    }
  }

  const statTotal = stats?.total ?? 0;
  const statApplied = stats?.by_status?.applied ?? 0;
  const statInterviewing = stats?.interviews ?? stats?.by_status?.interview ?? 0;
  const statOffers = stats?.offers ?? stats?.by_status?.offer ?? 0;
  const statRejected = stats?.by_status?.rejected ?? 0;

  const hasActiveFilters = statusFilter !== 'all' || searchQuery.length > 0;
  const rangeStart = total === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(total, offset + applications.length);
  const canPrev = offset > 0;
  const canNext = offset + PAGE_SIZE < total;

  return (
    <AppShell
      title="Applications"
      subtitle="Track saved roles, pipeline progress, deterministic resume matches, and grounded AI insights."
      action={
        <Button
          type="button"
          size="sm"
          onClick={() => {
            setEditingApp(null);
            setFormOpen(true);
          }}
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          Add Application
        </Button>
      }
    >
      <div className="space-y-8">
        {/* Pipeline Summary Strip */}
        <section aria-label="Application pipeline statistics" className="space-y-2">
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card sm:grid-cols-5 sm:divide-x sm:divide-y-0">
            {[
              { label: 'Total', value: statTotal, tone: 'text-foreground' },
              { label: 'Applied', value: statApplied, tone: 'text-primary' },
              { label: 'Interviewing', value: statInterviewing, tone: 'text-warning' },
              { label: 'Offers', value: statOffers, tone: 'text-success' },
              { label: 'Rejected', value: statRejected, tone: 'text-destructive' },
            ].map((item) => (
              <div key={item.label} className="p-5">
                <p className="text-xs font-medium text-muted-foreground">{item.label}</p>
                <p
                  className={cn(
                    'mt-2 font-mono text-2xl font-semibold tabular-nums',
                    loadingStats ? 'text-muted-foreground' : item.tone
                  )}
                >
                  {loadingStats ? '—' : item.value}
                </p>
              </div>
            ))}
          </div>
          {!loadingStats && stats && (
            <p className="px-1 text-xs text-muted-foreground">
              Active pipeline:{' '}
              <span className="font-mono font-medium tabular-nums text-foreground">
                {stats.active_pipeline}
              </span>
              <span className="mx-2" aria-hidden="true">
                ·
              </span>
              Average match score:{' '}
              <span className="font-mono font-medium tabular-nums text-foreground">
                {stats.average_match_score !== null
                  ? `${Math.round(stats.average_match_score)}%`
                  : '—'}
              </span>
              <span className="mx-2" aria-hidden="true">
                ·
              </span>
              Upcoming deadlines:{' '}
              <span className="font-mono font-medium tabular-nums text-foreground">
                {stats.upcoming_deadlines}
              </span>
            </p>
          )}
        </section>

        {/* Search, Sort & Filter Controls */}
        <section className="rounded-2xl border border-border bg-card p-5 sm:p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <form
              className="relative flex-1"
              onSubmit={(event) => {
                event.preventDefault();
                setSearchQuery(searchInput.trim());
                setOffset(0);
              }}
            >
              <Search
                className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="Search by company or job title..."
                aria-label="Search applications by company or job title"
                className="pl-10"
              />
            </form>

            <div className="flex items-center gap-2">
              <label htmlFor="applications-sort" className="sr-only">
                Sort applications
              </label>
              <select
                id="applications-sort"
                value={sort}
                onChange={(event) => {
                  setSort(event.target.value as ApplicationSortOption);
                  setOffset(0);
                }}
                className="h-10 rounded-lg border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {APPLICATION_SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div
            role="tablist"
            aria-label="Filter applications by status"
            className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-border pt-4"
          >
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === 'all'}
              onClick={() => {
                setStatusFilter('all');
                setOffset(0);
              }}
              className={cn(
                'min-h-[34px] rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                statusFilter === 'all'
                  ? 'border-foreground bg-foreground text-background'
                  : 'border-border bg-surface-subtle text-muted-foreground hover:text-foreground'
              )}
            >
              All ({statTotal})
            </button>
            {APPLICATION_STATUS_ORDER.map((statusKey) => {
              const count = stats?.by_status?.[statusKey] ?? 0;
              const selected = statusFilter === statusKey;
              return (
                <button
                  key={statusKey}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => {
                    setStatusFilter(statusKey);
                    setOffset(0);
                  }}
                  className={cn(
                    'min-h-[34px] rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border bg-surface-subtle text-muted-foreground hover:text-foreground'
                  )}
                >
                  {APPLICATION_STATUS_META[statusKey].label}
                  {stats ? ` (${count})` : ''}
                </button>
              );
            })}
          </div>
        </section>

        {error && (
          <StatusBanner
            tone="error"
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void fetchApplications()}
              >
                Retry
              </Button>
            }
          >
            {error}
          </StatusBanner>
        )}

        {/* Applications List */}
        {loadingList ? (
          <div className="space-y-3" aria-busy="true">
            {[1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-28 animate-pulse rounded-2xl border border-border bg-card"
              />
            ))}
          </div>
        ) : applications.length === 0 ? (
          <EmptyState
            icon={<ClipboardList className="h-5 w-5" aria-hidden="true" />}
            title={
              hasActiveFilters
                ? 'No matching applications'
                : 'No tracked applications yet'
            }
            description={
              hasActiveFilters
                ? 'Try clearing your search or switching to another status filter.'
                : 'Add a job manually or track openings directly from Job Recommendations to monitor your pipeline and run deterministic matches.'
            }
            action={
              hasActiveFilters ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setStatusFilter('all');
                    setSearchInput('');
                    setSearchQuery('');
                    setOffset(0);
                  }}
                >
                  Clear filters
                </Button>
              ) : (
                <Button
                  type="button"
                  onClick={() => {
                    setEditingApp(null);
                    setFormOpen(true);
                  }}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add your first application
                </Button>
              )
            }
            secondaryAction={
              !hasActiveFilters ? (
                <Button asChild variant="outline">
                  <Link href="/job-recommendation">Browse job recommendations</Link>
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
              <p>
                Showing{' '}
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {rangeStart}–{rangeEnd}
                </span>{' '}
                of{' '}
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {total}
                </span>{' '}
                {total === 1 ? 'application' : 'applications'}
              </p>
            </div>

            <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
              {applications.map((app) => {
                const statusMeta =
                  APPLICATION_STATUS_META[app.status] || APPLICATION_STATUS_META.saved;
                const safeUrl = getSafeExternalUrl(app.job_url);
                const deadlinePast = isDeadlinePast(app.deadline_at);
                const deadlineSoon = !deadlinePast && isDeadlineSoon(app.deadline_at);

                return (
                  <Card
                    key={app.id}
                    className="rounded-none border-0 shadow-none transition-colors hover:bg-surface-subtle/60"
                  >
                    <CardContent className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <Link
                            href={`/applications/${encodeURIComponent(app.id)}`}
                            className="font-display text-base font-semibold text-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {app.job_title}
                          </Link>
                          <span
                            className={cn(
                              'inline-flex items-center gap-1.5 text-xs font-medium',
                              statusMeta.textClassName
                            )}
                          >
                            <span
                              className={cn('h-1.5 w-1.5 rounded-full', statusMeta.dotClassName)}
                              aria-hidden="true"
                            />
                            {statusMeta.label}
                          </span>
                        </div>

                        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground/90">{app.company}</span>
                          {app.location && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{app.location}</span>
                            </>
                          )}
                          {app.applied_at && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>Applied {formatApplicationDate(app.applied_at)}</span>
                            </>
                          )}
                          {app.deadline_at && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span
                                className={cn(
                                  deadlinePast
                                    ? 'text-destructive'
                                    : deadlineSoon
                                      ? 'font-medium text-warning'
                                      : undefined
                                )}
                              >
                                Due {formatApplicationDate(app.deadline_at)}
                              </span>
                            </>
                          )}
                          {app.interviews_count > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>
                                {app.interviews_count}{' '}
                                {app.interviews_count === 1 ? 'interview' : 'interviews'}
                              </span>
                            </>
                          )}
                        </p>
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-3 sm:justify-end">
                        <div className="min-w-[72px] text-left sm:text-right">
                          <p className="text-[11px] uppercase tracking-wider text-muted-foreground">
                            Match
                          </p>
                          <p className="font-mono text-sm font-semibold tabular-nums text-foreground">
                            {typeof app.match_score === 'number'
                              ? `${Math.round(app.match_score)}%`
                              : '—'}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {safeUrl && (
                            <Button
                              asChild
                              variant="ghost"
                              size="icon"
                              className="h-9 w-9"
                            >
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Open job posting for ${app.job_title}`}
                              >
                                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                              </a>
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-9 w-9"
                            aria-label={`Edit ${app.job_title} at ${app.company}`}
                            isLoading={loadingEditId === app.id}
                            disabled={loadingEditId === app.id}
                            onClick={() => void handleOpenEdit(app)}
                          >
                            {loadingEditId !== app.id && (
                              <Pencil className="h-4 w-4" aria-hidden="true" />
                            )}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="h-9 w-9 hover:text-destructive"
                            aria-label={`Delete ${app.job_title} at ${app.company}`}
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(app);
                            }}
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </Button>
                          <Button asChild variant="outline" size="sm">
                            <Link href={`/applications/${encodeURIComponent(app.id)}`}>
                              Details
                              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                            </Link>
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>

            {total > PAGE_SIZE && (
              <div className="flex items-center justify-between pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canPrev || loadingList}
                  onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  Previous
                </Button>
                <span className="font-mono text-xs tabular-nums text-muted-foreground">
                  Page {Math.floor(offset / PAGE_SIZE) + 1} of{' '}
                  {Math.max(1, Math.ceil(total / PAGE_SIZE))}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canNext || loadingList}
                  onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
                >
                  Next
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Add / Edit Modal */}
      <ApplicationFormModal
        open={formOpen}
        onClose={() => {
          setFormOpen(false);
          setEditingApp(null);
        }}
        onSaved={handleSaved}
        resumes={resumes}
        initialApplication={editingApp}
      />

      {/* Delete Confirmation Modal */}
      <DialogModal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
        title="Delete application?"
        description={
          deleteTarget
            ? `This will permanently remove "${deleteTarget.job_title}" at ${deleteTarget.company}, including saved notes, interviews, match results, and AI insights.`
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
                setDeleteTarget(null);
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

export default function ApplicationsPage() {
  return (
    <ProtectedRoute>
      <ApplicationsDashboardContent />
    </ProtectedRoute>
  );
}
