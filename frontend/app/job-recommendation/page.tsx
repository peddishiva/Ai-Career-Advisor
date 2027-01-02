'use client';

import * as React from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  Bell,
  Bookmark,
  Briefcase,
  ClipboardCheck,
  ExternalLink,
  MapPin,
  Plus,
  Search,
} from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DialogModal } from '@/components/ui/dialog-modal';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { useToast } from '@/components/ui/use-toast';
import { useAuth } from '@/lib/auth/auth-context';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  AI_API_TIMEOUT_MS,
  RequestCancelledError,
  extractApiErrorMessage,
  fetchWithTimeout,
  resolveApiBaseUrl,
} from '@/lib/api/api-config';
import {
  findDuplicateApplication,
  type JobApplicationCreatePayload,
  type JobApplicationDetail,
  type JobApplicationListResponse,
  type JobApplicationSummary,
} from '@/lib/api/contracts';
import { getSafeExternalUrl } from '@/lib/url-safety';
import { cn } from '@/lib/utils';

interface JobListing {
  id: string;
  title: string;
  company: string;
  location: string;
  salary?: string;
  type?: string;
  posted?: string;
  match?: number;
  description?: string;
  skills?: string[];
  url?: string;
  source?: string;
}

const QUICK_ROLE_FILTERS = [
  'Software Engineer',
  'Full Stack Developer',
  'Data Analyst',
  'Backend Engineer',
  'Product Manager',
  'Machine Learning',
];

function normalizeJobs(payload: unknown): JobListing[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { jobs?: unknown[] }).jobs)
      ? (payload as { jobs: unknown[] }).jobs
      : [];

  return list.map((raw, index) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const rawSkills = Array.isArray(item.skills)
      ? item.skills
      : Array.isArray(item.tags)
        ? item.tags
        : undefined;
    return {
      id: String(item.id || item.job_id || `job-${index}`),
      title: String(item.title || item.job_title || 'Untitled Role'),
      company: String(item.company || item.company_name || 'Company'),
      location: String(item.location || 'Location not specified'),
      salary: typeof item.salary === 'string' ? item.salary : undefined,
      type: typeof item.type === 'string' ? item.type : typeof item.job_type === 'string' ? item.job_type : undefined,
      posted: typeof item.posted === 'string' ? item.posted : typeof item.date_posted === 'string' ? item.date_posted : undefined,
      match: typeof item.match === 'number' ? item.match : typeof item.match_score === 'number' ? item.match_score : undefined,
      description: typeof item.description === 'string' ? item.description : undefined,
      skills: rawSkills
        ? rawSkills.filter((s): s is string => typeof s === 'string')
        : undefined,
      url:
        getSafeExternalUrl(
          typeof item.url === 'string'
            ? item.url
            : typeof item.apply_link === 'string'
              ? item.apply_link
              : undefined
        ) ?? undefined,
      source: typeof item.source === 'string' ? item.source : undefined,
    };
  });
}

function JobRecommendationsInner() {
  const searchParams = useSearchParams();
  const initialQuery = searchParams?.get('query') || 'Software Engineer';

  const { user } = useAuth();
  const { toast } = useToast();

  const [query, setQuery] = React.useState(initialQuery);
  const [activeQuery, setActiveQuery] = React.useState(initialQuery);
  const [jobs, setJobs] = React.useState<JobListing[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  const [savedIds, setSavedIds] = React.useState<Set<string>>(new Set());
  const [showSavedOnly, setShowSavedOnly] = React.useState(false);

  const [trackedApps, setTrackedApps] = React.useState<
    Array<Pick<JobApplicationSummary, 'id' | 'company' | 'job_title'>>
  >([]);
  const [trackedTotal, setTrackedTotal] = React.useState<number>(0);
  const [trackingJobId, setTrackingJobId] = React.useState<string | null>(null);
  const fetchControllerRef = React.useRef<AbortController | null>(null);

  const [selectedJob, setSelectedJob] = React.useState<JobListing | null>(null);
  const [alertModalOpen, setAlertModalOpen] = React.useState(false);
  const [alertEmail, setAlertEmail] = React.useState('');
  const [alertFrequency, setAlertFrequency] = React.useState<'daily' | 'weekly'>('weekly');

  React.useEffect(() => {
    if (!user) return;
    let active = true;
    authenticatedApiRequest<JobApplicationListResponse>('/api/v1/applications?limit=100')
      .then((res) => {
        if (!active) return;
        const items = Array.isArray(res.items) ? res.items : [];
        setTrackedTotal(typeof res.total === 'number' ? res.total : items.length);
        setTrackedApps(
          items.map((item) => ({
            id: item.id,
            company: item.company,
            job_title: item.job_title,
          }))
        );
      })
      .catch(() => {
        // Non-blocking: recommendation browsing still works if tracker stats cannot be loaded.
      });
    return () => {
      active = false;
    };
  }, [user]);

  const fetchJobs = React.useCallback(async (searchTerm: string) => {
    const trimmed = searchTerm.trim() || 'Software Engineer';
    fetchControllerRef.current?.abort();
    const controller = new AbortController();
    fetchControllerRef.current = controller;

    setLoading(true);
    setError(null);
    setActiveQuery(trimmed);

    try {
      const apiUrl = resolveApiBaseUrl();
      const response = await fetchWithTimeout(
        `${apiUrl}/api/jobs/recommendations?query=${encodeURIComponent(trimmed)}`,
        { signal: controller.signal, timeoutMs: AI_API_TIMEOUT_MS }
      );

      if (!response.ok) {
        const errPayload = await response.json().catch(() => null);
        throw new Error(
          extractApiErrorMessage(
            errPayload,
            'Could not load job recommendations from the backend API.'
          )
        );
      }

      const data = await response.json();
      if (!controller.signal.aborted) {
        setJobs(normalizeJobs(data));
      }
    } catch (err) {
      if (err instanceof RequestCancelledError || controller.signal.aborted) return;
      setJobs([]);
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to reach the job recommendation service right now.'
      );
    } finally {
      if (fetchControllerRef.current === controller) {
        setLoading(false);
      }
    }
  }, []);

  React.useEffect(() => {
    const controller = new AbortController();
    fetchControllerRef.current = controller;
    const trimmed = initialQuery.trim() || 'Software Engineer';

    async function loadInitialJobs() {
      try {
        const apiUrl = resolveApiBaseUrl();
        const response = await fetchWithTimeout(
          `${apiUrl}/api/jobs/recommendations?query=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal, timeoutMs: AI_API_TIMEOUT_MS }
        );

        if (!response.ok) {
          const errPayload = await response.json().catch(() => null);
          throw new Error(
            extractApiErrorMessage(
              errPayload,
              'Could not load job recommendations from the backend API.'
            )
          );
        }

        const data = await response.json();
        if (!controller.signal.aborted) {
          setActiveQuery(trimmed);
          setError(null);
          setJobs(normalizeJobs(data));
        }
      } catch (err) {
        if (err instanceof RequestCancelledError || controller.signal.aborted) return;
        setActiveQuery(trimmed);
        setJobs([]);
        setError(
          err instanceof Error
            ? err.message
            : 'Unable to reach the job recommendation service right now.'
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void loadInitialJobs();
    return () => {
      controller.abort();
    };
  }, [initialQuery]);

  function toggleSaveJob(job: JobListing) {
    setSavedIds((prev) => {
      const next = new Set(prev);
      if (next.has(job.id)) {
        next.delete(job.id);
        toast({ title: 'Removed from saved jobs', description: job.title });
      } else {
        next.add(job.id);
        toast({ title: 'Saved job', description: `${job.title} at ${job.company}` });
      }
      return next;
    });
  }

  async function handleTrackApplication(job: JobListing) {
    if (!user || trackingJobId) return;
    const existing = findDuplicateApplication(effectiveTrackedApps, job.company, job.title);
    if (existing) {
      toast({
        title: 'Already tracked',
        description: `${job.title} at ${job.company} is already in your Application Tracker.`,
      });
      return;
    }

    setTrackingJobId(job.id);
    try {
      // Beyond the initial 100-record cache, query the server by company across
      // paginated results so already-tracked applications are not duplicated.
      if (trackedTotal > trackedApps.length) {
        let offset = 0;
        for (let page = 0; page < 5; page += 1) {
          const searchRes = await authenticatedApiRequest<JobApplicationListResponse>(
            `/api/v1/applications?search=${encodeURIComponent(job.company.slice(0, 200))}&limit=100&offset=${offset}`
          );
          const matches = Array.isArray(searchRes.items) ? searchRes.items : [];
          const remoteDup = findDuplicateApplication(matches, job.company, job.title);
          if (remoteDup) {
            setTrackedApps((prev) => [
              ...prev,
              { id: remoteDup.id, company: remoteDup.company, job_title: remoteDup.job_title },
            ]);
            toast({
              title: 'Already tracked',
              description: `${job.title} at ${job.company} is already in your Application Tracker.`,
            });
            return;
          }
          offset += matches.length;
          if (matches.length < 100 || offset >= searchRes.total) break;
        }
      }

      const safeUrl = getSafeExternalUrl(job.url);
      const payload: JobApplicationCreatePayload = {
        company: job.company.slice(0, 200),
        job_title: job.title.slice(0, 200),
        location:
          job.location && job.location !== 'Location not specified'
            ? job.location.slice(0, 200)
            : null,
        salary_range: job.salary ? job.salary.slice(0, 120) : null,
        employment_type: job.type ? job.type.slice(0, 80) : null,
        job_url: safeUrl ? safeUrl.slice(0, 1000) : null,
        job_description: job.description ? job.description.slice(0, 20000) : null,
        source: 'job_recommendation',
        status: 'saved',
      };
      const created = await authenticatedApiRequest<JobApplicationDetail>(
        '/api/v1/applications',
        {
          method: 'POST',
          body: JSON.stringify(payload),
        }
      );
      setTrackedTotal((prev) => prev + 1);
      setTrackedApps((prev) => [
        ...prev,
        { id: created.id, company: created.company, job_title: created.job_title },
      ]);
      toast({
        title: 'Added to Application Tracker',
        description: `${created.job_title} at ${created.company}`,
      });
    } catch (err) {
      toast({
        title: 'Could not track application',
        description:
          err instanceof ApiError && err.status === 401
            ? 'Your session has expired. Please sign in again.'
            : err instanceof Error
              ? err.message
              : 'Please try again.',
      });
    } finally {
      setTrackingJobId(null);
    }
  }

  function handleSearchSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setShowSavedOnly(false);
    void fetchJobs(query);
  }

  function handleSaveAlert(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!alertEmail.trim()) return;
    toast({
      title: 'Alert preference noted',
      description: `Preference recorded for "${activeQuery}" (${alertFrequency}) in this session.`,
    });
    setAlertModalOpen(false);
    setAlertEmail('');
  }

  const effectiveTrackedApps = user ? trackedApps : [];
  const displayedJobs = showSavedOnly ? jobs.filter((job) => savedIds.has(job.id)) : jobs;

  const content = (
    <div className="space-y-8">
      {/* Search & Controls */}
      <section className="rounded-2xl border border-border bg-card p-5 sm:p-6">
        <form onSubmit={handleSearchSubmit} className="flex flex-col gap-3 sm:flex-row">
          <div className="relative flex-1">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search role title, skill, or domain..."
              aria-label="Search job recommendations"
              className="pl-10"
            />
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" isLoading={loading} disabled={loading} className="flex-1 sm:flex-none">
              Search
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setAlertModalOpen(true)}
            >
              <Bell className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">Alerts</span>
            </Button>
          </div>
        </form>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick role queries">
            {QUICK_ROLE_FILTERS.map((role) => {
              const active = activeQuery.toLowerCase() === role.toLowerCase() && !showSavedOnly;
              return (
                <button
                  key={role}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setQuery(role);
                    setShowSavedOnly(false);
                    void fetchJobs(role);
                  }}
                  className={cn(
                    'rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    active
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border bg-surface-subtle text-muted-foreground hover:text-foreground'
                  )}
                >
                  {role}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setShowSavedOnly((prev) => !prev)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              showSavedOnly
                ? 'border-primary bg-accent text-foreground'
                : 'border-border bg-background text-muted-foreground hover:text-foreground'
            )}
          >
            <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
            Saved ({savedIds.size})
          </button>
        </div>
      </section>

      {/* Honest live result summary strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>
          Showing <span className="font-mono font-medium tabular-nums text-foreground">{displayedJobs.length}</span>{' '}
          {displayedJobs.length === 1 ? 'AI-suggested role' : 'AI-suggested roles'} for{' '}
          <span className="font-medium text-foreground">&ldquo;{activeQuery}&rdquo;</span>
          {showSavedOnly ? ' (saved only)' : ''}
          {' · '}
          <span className="italic">Not verified live postings; verify before applying.</span>
        </p>
        <p className="font-mono tabular-nums">Saved in session: {savedIds.size}</p>
      </div>

      {error && (
        <StatusBanner
          tone="warning"
          action={
            <Button type="button" size="sm" variant="outline" onClick={() => void fetchJobs(activeQuery)}>
              Retry
            </Button>
          }
        >
          {error}
        </StatusBanner>
      )}

      {/* Results List */}
      {loading ? (
        <div className="space-y-3" aria-busy="true" aria-live="polite">
          <p className="text-xs text-muted-foreground">
            Loading AI role suggestions… Free-tier backend instances can take up to 60 seconds to wake up; AI requests time out after 90 seconds.
          </p>
          {[1, 2, 3].map((idx) => (
            <div key={idx} className="h-32 animate-pulse rounded-2xl border border-border bg-card" />
          ))}
        </div>
      ) : displayedJobs.length === 0 ? (
        <EmptyState
          icon={<Briefcase className="h-5 w-5" aria-hidden="true" />}
          title={showSavedOnly ? 'No saved jobs yet' : 'No listings found'}
          description={
            showSavedOnly
              ? 'Save any listing from your search results to review it here.'
              : 'Try a broader role title or verify that the backend job recommendation API is running.'
          }
          action={
            showSavedOnly ? (
              <Button type="button" variant="outline" onClick={() => setShowSavedOnly(false)}>
                View all results
              </Button>
            ) : (
              <Button type="button" variant="outline" onClick={() => void fetchJobs(activeQuery)}>
                Retry search
              </Button>
            )
          }
        />
      ) : (
        <div className="space-y-4">
          {displayedJobs.map((job) => {
            const isSaved = savedIds.has(job.id);
            const metaParts = [job.company, job.location, job.type, job.salary, job.posted].filter(
              Boolean
            );

            return (
              <Card key={job.id} className="transition-colors hover:border-foreground/25">
                <CardContent className="p-6">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <h2 className="font-display text-lg font-semibold text-foreground">
                          {job.title}
                        </h2>
                        {typeof job.match === 'number' && (
                          <span className="font-mono text-xs font-semibold tabular-nums text-primary">
                            {Math.round(job.match)}% match
                          </span>
                        )}
                      </div>

                      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        {metaParts.join(' · ')}
                      </p>

                      {job.description && (
                        <p className="line-clamp-2 max-w-3xl text-sm leading-relaxed text-muted-foreground">
                          {job.description}
                        </p>
                      )}

                      {job.skills && job.skills.length > 0 && (
                        <p className="pt-1 text-xs text-foreground/80">
                          <span className="font-medium text-muted-foreground">Skills: </span>
                          {job.skills.slice(0, 8).join(' · ')}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {user ? (
                        (() => {
                          const trackedMatch = findDuplicateApplication(
                            effectiveTrackedApps,
                            job.company,
                            job.title
                          );
                          return trackedMatch ? (
                            <Button asChild variant="secondary" size="sm">
                              <Link
                                href={`/applications/${encodeURIComponent(trackedMatch.id)}`}
                              >
                                <ClipboardCheck
                                  className="h-4 w-4 text-success"
                                  aria-hidden="true"
                                />
                                Tracked
                              </Link>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="default"
                              size="sm"
                              isLoading={trackingJobId === job.id}
                              disabled={Boolean(trackingJobId)}
                              onClick={() => void handleTrackApplication(job)}
                            >
                              {trackingJobId !== job.id && (
                                <Plus className="h-4 w-4" aria-hidden="true" />
                              )}
                              Track
                            </Button>
                          );
                        })()
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => toggleSaveJob(job)}
                          aria-pressed={isSaved}
                        >
                          <Bookmark
                            className={cn('h-4 w-4', isSaved && 'fill-current text-primary')}
                            aria-hidden="true"
                          />
                          {isSaved ? 'Saved' : 'Save'}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setSelectedJob(job)}
                      >
                        Details
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Accessible Job Details Modal */}
      <DialogModal
        open={Boolean(selectedJob)}
        onClose={() => setSelectedJob(null)}
        title={selectedJob?.title || 'Job Details'}
        description={
          selectedJob
            ? [selectedJob.company, selectedJob.location, selectedJob.type]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        maxWidthClassName="max-w-xl"
        footer={
          selectedJob ? (
            (() => {
              const safeExternalUrl = getSafeExternalUrl(selectedJob.url);
              return (
                <>
                  {!safeExternalUrl && (
                    <span className="mr-auto text-xs text-muted-foreground">
                      External application link unavailable
                    </span>
                  )}
                  {user ? (
                    (() => {
                      const trackedMatch = findDuplicateApplication(
                        effectiveTrackedApps,
                        selectedJob.company,
                        selectedJob.title
                      );
                      return trackedMatch ? (
                        <Button asChild variant="outline">
                          <Link
                            href={`/applications/${encodeURIComponent(trackedMatch.id)}`}
                          >
                            <ClipboardCheck className="h-4 w-4 text-success" aria-hidden="true" />
                            View in Tracker
                          </Link>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          isLoading={trackingJobId === selectedJob.id}
                          disabled={Boolean(trackingJobId)}
                          onClick={() => void handleTrackApplication(selectedJob)}
                        >
                          {trackingJobId !== selectedJob.id && (
                            <Plus className="h-4 w-4" aria-hidden="true" />
                          )}
                          Track Application
                        </Button>
                      );
                    })()
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => toggleSaveJob(selectedJob)}
                    >
                      {savedIds.has(selectedJob.id) ? 'Remove from saved' : 'Save job'}
                    </Button>
                  )}
                  {safeExternalUrl ? (
                    <Button asChild>
                      <a href={safeExternalUrl} target="_blank" rel="noopener noreferrer">
                        Open listing
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      </a>
                    </Button>
                  ) : (
                    <Button type="button" onClick={() => setSelectedJob(null)}>
                      Close
                    </Button>
                  )}
                </>
              );
            })()
          ) : null
        }
      >
        {selectedJob && (
          <div className="space-y-5 text-sm">
            <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                {selectedJob.location}
              </span>
              {selectedJob.salary && <span>{selectedJob.salary}</span>}
              {typeof selectedJob.match === 'number' && (
                <span className="font-mono font-semibold tabular-nums text-primary">
                  {Math.round(selectedJob.match)}% match
                </span>
              )}
            </div>

            {selectedJob.description ? (
              <p className="whitespace-pre-line leading-relaxed text-muted-foreground">
                {selectedJob.description}
              </p>
            ) : (
              <p className="text-muted-foreground">
                No extended description was supplied by the listing source.
              </p>
            )}

            {selectedJob.skills && selectedJob.skills.length > 0 && (
              <div className="border-t border-border pt-4">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Key Skills
                </p>
                <p className="mt-1.5 leading-relaxed text-foreground">
                  {selectedJob.skills.join(' · ')}
                </p>
              </div>
            )}
          </div>
        )}
      </DialogModal>

      {/* Accessible Job Alerts Modal */}
      <DialogModal
        open={alertModalOpen}
        onClose={() => setAlertModalOpen(false)}
        title="Job Alert Preference"
        description={`Receive updates when new listings match "${activeQuery}".`}
      >
        <form className="space-y-4" onSubmit={handleSaveAlert}>
          <div className="space-y-1.5">
            <label htmlFor="alert-email" className="block text-sm font-medium text-foreground">
              Notification email
            </label>
            <Input
              id="alert-email"
              type="email"
              value={alertEmail}
              onChange={(event) => setAlertEmail(event.target.value)}
              placeholder={user?.email || 'name@example.com'}
              required
            />
          </div>

          <div className="space-y-1.5">
            <span className="block text-sm font-medium text-foreground">Frequency</span>
            <div className="grid grid-cols-2 gap-2">
              {(['daily', 'weekly'] as const).map((freq) => (
                <button
                  key={freq}
                  type="button"
                  onClick={() => setAlertFrequency(freq)}
                  className={cn(
                    'min-h-[40px] rounded-lg border text-sm font-medium capitalize transition-colors',
                    alertFrequency === freq
                      ? 'border-primary bg-accent text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:text-foreground'
                  )}
                >
                  {freq}
                </button>
              ))}
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setAlertModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit">Save alert</Button>
          </div>
        </form>
      </DialogModal>
    </div>
  );

  if (user) {
    return (
      <AppShell
        title="Job Recommendations"
        subtitle="Explore role listings aligned with your target domain and compare requirements with JDxR."
      >
        {content}
      </AppShell>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />
      <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6 lg:px-8">
        <div className="mb-8 space-y-1.5 border-b border-border pb-6">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            Job Recommendations
          </h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Search live role listings and shortlist openings relevant to your skill profile.
          </p>
        </div>
        {content}
      </main>
      <SiteFooter />
    </div>
  );
}

export default function JobRecommendationPage() {
  return (
    <React.Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-background">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-border border-t-primary" />
        </main>
      }
    >
      <JobRecommendationsInner />
    </React.Suspense>
  );
}
