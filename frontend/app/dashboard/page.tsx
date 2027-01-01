'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  ArrowLeftRight,
  ArrowRight,
  Briefcase,
  ClipboardList,
  FileText,
  Upload,
} from 'lucide-react';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { AppShell } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { StatusBanner } from '@/components/ui/status-banner';
import { useAuth } from '@/lib/auth/auth-context';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  normalizeDeterministicAnalysis,
  selectActiveResume,
  type JobApplicationStats,
  type NormalizedAnalysis,
  type ResumeDetailRecord,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';

interface ProfileRecord {
  user_id?: string;
  id?: string;
  email?: string;
  display_name?: string | null;
}

function formatDate(iso?: string): string {
  if (!iso) return 'Recently uploaded';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return 'Recently uploaded';
  return parsed.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function DashboardContent() {
  const { user } = useAuth();
  const [profile, setProfile] = React.useState<ProfileRecord | null>(null);
  const [resumes, setResumes] = React.useState<ResumeSummaryRecord[]>([]);
  const [activeResume, setActiveResume] = React.useState<ResumeSummaryRecord | null>(null);
  const [analysis, setAnalysis] = React.useState<NormalizedAnalysis | null>(null);
  const [appStats, setAppStats] = React.useState<JobApplicationStats | null>(null);
  const [loadingData, setLoadingData] = React.useState(true);
  const [apiError, setApiError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;

    async function loadDashboard() {
      setLoadingData(true);
      setApiError(null);

      try {
        const [profileRes, resumesRes, appStatsRes] = await Promise.allSettled([
          authenticatedApiRequest<ProfileRecord>('/api/v1/profile'),
          authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes'),
          authenticatedApiRequest<JobApplicationStats>('/api/v1/applications/stats'),
        ]);

        if (!active) return;

        if (profileRes.status === 'fulfilled' && profileRes.value) {
          setProfile(profileRes.value);
        }

        if (appStatsRes.status === 'fulfilled' && appStatsRes.value) {
          setAppStats(appStatsRes.value);
        } else {
          setAppStats(null);
        }

        if (resumesRes.status === 'fulfilled') {
          const list = Array.isArray(resumesRes.value) ? resumesRes.value : [];
          setResumes(list);
          const selected = selectActiveResume(list);
          setActiveResume(selected);

          if (selected) {
            try {
              const detail = await authenticatedApiRequest<ResumeDetailRecord>(
                `/api/v1/resumes/${encodeURIComponent(selected.id)}`
              );
              if (!active) return;
              setAnalysis(
                normalizeDeterministicAnalysis(detail.analysis, {
                  resumeId: detail.id,
                  filename: detail.filename,
                })
              );
            } catch (detailErr) {
              if (!active) return;
              setAnalysis(null);
              if (detailErr instanceof ApiError && detailErr.status === 401) {
                setApiError('Your session has expired. Please sign in again.');
              } else {
                setApiError(
                  detailErr instanceof Error
                    ? detailErr.message
                    : 'Unable to load the selected resume analysis right now.'
                );
              }
            }
          } else {
            setAnalysis(null);
          }
        } else {
          setResumes([]);
          setActiveResume(null);
          setAnalysis(null);
          const reason = resumesRes.reason;
          if (reason instanceof ApiError && reason.status === 401) {
            setApiError('Your session has expired. Please sign in again.');
          } else if (reason instanceof ApiError && reason.status === 503) {
            setApiError(reason.message);
          } else {
            setApiError(
              'Unable to reach the backend API right now. Saved resumes will appear once the API server is available.'
            );
          }
        }
      } catch (err) {
        if (active) {
          setResumes([]);
          setActiveResume(null);
          setAnalysis(null);
          setApiError(
            err instanceof Error
              ? err.message
              : 'Unable to load workspace data from the backend API. Please verify your connection.'
          );
        }
      } finally {
        if (active) setLoadingData(false);
      }
    }

    if (user) {
      void loadDashboard();
    }

    return () => {
      active = false;
    };
  }, [user]);

  const displayName =
    profile?.display_name?.trim() ||
    (typeof user?.user_metadata?.display_name === 'string' &&
      user.user_metadata.display_name.trim()) ||
    user?.email?.split('@')[0] ||
    'there';

  const latestResume = activeResume;
  const score = analysis?.score ?? null;
  const skills = analysis?.skills ?? [];
  const skillsCount = analysis?.skillsCount ?? skills.length;
  const roles = analysis?.roleMatches ?? [];
  const actions = analysis?.nextActions ?? [];

  return (
    <AppShell
      title="Dashboard"
      subtitle={`Welcome back, ${displayName}. Review your deterministic resume metrics and move directly into targeted role comparisons.`}
      action={
        <Button asChild size="sm">
          <Link href="/#upload">
            <Upload className="h-4 w-4" aria-hidden="true" />
            Upload Resume
          </Link>
        </Button>
      }
    >
      <div className="space-y-8">
        {apiError && <StatusBanner tone="warning">{apiError}</StatusBanner>}

        {/* Metric Strip */}
        <section aria-label="Workspace summary metrics">
          <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="p-5">
              <p className="text-xs font-medium text-muted-foreground">Readiness Score</p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-foreground">
                {loadingData ? '—' : score !== null ? `${score}%` : '—'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {latestResume ? 'Deterministic score' : 'No resume uploaded'}
              </p>
            </div>

            <div className="p-5">
              <p className="text-xs font-medium text-muted-foreground">Extracted Skills</p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-foreground">
                {loadingData ? '—' : skillsCount}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Verified from document</p>
            </div>

            <div className="p-5">
              <p className="text-xs font-medium text-muted-foreground">Matched Roles</p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-foreground">
                {loadingData ? '—' : roles.length}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Computed role alignment</p>
            </div>

            <div className="p-5">
              <p className="text-xs font-medium text-muted-foreground">Saved Resumes</p>
              <p className="mt-2 font-mono text-2xl font-semibold tabular-nums text-foreground">
                {loadingData ? '—' : resumes.length}
              </p>
              <p className="mt-1 truncate text-xs text-muted-foreground">
                {latestResume?.filename || 'Private account storage'}
              </p>
            </div>
          </div>
        </section>

        {/* Main Content */}
        {loadingData ? (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12" aria-busy="true">
            <div className="h-56 animate-pulse rounded-2xl border border-border bg-card lg:col-span-7" />
            <div className="h-56 animate-pulse rounded-2xl border border-border bg-card lg:col-span-5" />
          </div>
        ) : !latestResume ? (
          <EmptyState
            icon={<FileText className="h-5 w-5" aria-hidden="true" />}
            title="No resume analyzed yet"
            description="Upload a PDF or DOCX resume to compute deterministic skill scores, discover matched roles, and unlock grounded AI coaching."
            action={
              <Button asChild>
                <Link href="/#upload">
                  Upload your first resume
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </Button>
            }
            secondaryAction={
              <Button asChild variant="outline">
                <Link href="/jdxr-analyser">Open JDxR Analyser</Link>
              </Button>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Latest Resume Summary & Skills */}
            <Card className="lg:col-span-7">
              <CardHeader className="flex flex-row items-start justify-between gap-4 border-b border-border pb-4">
                <div className="min-w-0 space-y-1">
                  <CardTitle className="truncate">
                    {latestResume.filename || 'Latest Resume'}
                  </CardTitle>
                  <CardDescription>
                    Uploaded {formatDate(latestResume.created_at || latestResume.updated_at)}
                  </CardDescription>
                </div>
                <Button asChild variant="outline" size="sm">
                  <Link href="/analysis">
                    Full analysis
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </Button>
              </CardHeader>

              <CardContent className="space-y-6 pt-6">
                {analysis?.summary && (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {analysis.summary}
                  </p>
                )}

                <div className="space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Extracted Skills ({skills.length})
                  </h3>
                  {skills.length > 0 ? (
                    <p className="text-sm leading-7 text-foreground">
                      {skills.slice(0, 24).join(' · ')}
                      {skills.length > 24 ? ` · +${skills.length - 24} more` : ''}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No skills were extracted from this document.
                    </p>
                  )}
                </div>

                {actions.length > 0 && (
                  <div className="space-y-2.5 border-t border-border pt-5">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Priority Next Actions
                    </h3>
                    <ul className="space-y-2 text-sm text-foreground">
                      {actions.slice(0, 4).map((item, idx) => (
                        <li key={idx} className="flex items-start gap-2.5">
                          <span className="mt-0.5 font-mono text-xs text-primary">
                            0{idx + 1}
                          </span>
                          <span className="leading-relaxed text-muted-foreground">{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Matched Roles */}
            <Card className="lg:col-span-5">
              <CardHeader className="border-b border-border pb-4">
                <CardTitle>Top Role Matches</CardTitle>
                <CardDescription>
                  Deterministic alignment against extracted resume competencies.
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-5">
                {roles.length > 0 ? (
                  <ul className="divide-y divide-border">
                    {roles.slice(0, 5).map((role, idx) => (
                      <li
                        key={`${role.title}-${idx}`}
                        className="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0"
                      >
                        <span className="text-sm font-medium text-foreground">{role.title}</span>
                        {typeof role.match === 'number' && (
                          <span className="font-mono text-sm font-semibold tabular-nums text-primary">
                            {Math.round(role.match)}%
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Role recommendations will appear once skill matching completes.
                  </p>
                )}

                <div className="mt-6 border-t border-border pt-4">
                  <Button asChild variant="outline" className="w-full">
                    <Link href="/job-recommendation">Explore job recommendations</Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>
        )}

        {/* Application Tracker Summary */}
        <section aria-label="Application tracking summary">
          <Card>
            <CardContent className="flex flex-col gap-5 p-6 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ClipboardList className="h-4 w-4 text-primary" aria-hidden="true" />
                  <h2 className="font-display text-base font-semibold text-foreground">
                    Application Tracker
                  </h2>
                </div>
                <p className="text-sm text-muted-foreground">
                  {loadingData
                    ? 'Loading your job application pipeline…'
                    : appStats && appStats.total > 0
                      ? `${appStats.total} tracked · ${appStats.active_pipeline} active · ${appStats.interviews} interviewing · ${appStats.offers} ${appStats.offers === 1 ? 'offer' : 'offers'}`
                      : 'Keep saved roles, status milestones, interview notes, and deterministic match scores in one place.'}
                </p>
              </div>
              <Button asChild variant="outline" size="sm" className="shrink-0">
                <Link href="/applications">
                  Open Tracker
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </Button>
            </CardContent>
          </Card>
        </section>

        {/* Quick Actions */}
        <section aria-label="Workspace tools" className="space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Workspace Tools
          </h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              {
                title: 'Applications',
                description: 'Manage your saved jobs, application stages, interviews, and AI insights.',
                href: '/applications',
                icon: ClipboardList,
              },
              {
                title: 'Resume Analysis',
                description: 'Inspect full deterministic scoring and request grounded AI coaching.',
                href: '/analysis',
                icon: FileText,
              },
              {
                title: 'JDxR Analyser',
                description: 'Compare your resume side by side against any target job description.',
                href: '/jdxr-analyser',
                icon: ArrowLeftRight,
              },
              {
                title: 'Job Matches',
                description: 'Browse role recommendations tailored to your skill profile.',
                href: '/job-recommendation',
                icon: Briefcase,
              },
            ].map((tool) => {
              const Icon = tool.icon;
              return (
                <Link
                  key={tool.href}
                  href={tool.href}
                  className="group flex flex-col justify-between rounded-xl border border-border bg-card p-5 transition-colors hover:border-foreground/30 hover:bg-surface-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <div>
                    <Icon
                      className="h-5 w-5 text-muted-foreground transition-colors group-hover:text-primary"
                      aria-hidden="true"
                    />
                    <h3 className="mt-3 font-display text-sm font-semibold text-foreground">
                      {tool.title}
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {tool.description}
                    </p>
                  </div>
                  <span className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-primary">
                    Open
                    <ArrowRight
                      className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </span>
                </Link>
              );
            })}
          </div>
        </section>
      </div>
    </AppShell>
  );
}

export default function DashboardPage() {
  return (
    <ProtectedRoute>
      <DashboardContent />
    </ProtectedRoute>
  );
}
