'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  FileText,
  Sparkles,
  Upload,
} from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { StatusBanner } from '@/components/ui/status-banner';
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
  buildAnonymousAiGuidanceRequest,
  buildAnonymousAiImprovementsUrl,
  buildAuthenticatedAiGuidancePayload,
  buildAuthenticatedAiImprovementsPayload,
  normalizeAiGuidanceResponse,
  normalizeAiImprovementsResponse,
  normalizeDeterministicAnalysis,
  selectActiveResume,
  type NormalizedAIGuidance,
  type NormalizedAIImprovements,
  type NormalizedAnalysis,
  type ResumeDetailRecord,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';

export default function AnalysisPage() {
  const { user, loading: authLoading } = useAuth();
  const [analysis, setAnalysis] = React.useState<NormalizedAnalysis | null>(null);
  const [loadingAnalysis, setLoadingAnalysis] = React.useState(true);
  const [loadNotice, setLoadNotice] = React.useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = React.useState<'account' | 'session' | null>(null);

  // Optional AI Guidance state (Phase 4C)
  const [showTargetJd, setShowTargetJd] = React.useState(false);
  const [targetJdText, setTargetJdText] = React.useState('');

  const [guidanceLoading, setGuidanceLoading] = React.useState(false);
  const [guidanceError, setGuidanceError] = React.useState<string | null>(null);
  const [guidanceResult, setGuidanceResult] = React.useState<NormalizedAIGuidance | null>(null);

  const [improvementsLoading, setImprovementsLoading] = React.useState(false);
  const [improvementsError, setImprovementsError] = React.useState<string | null>(null);
  const [improvementsResult, setImprovementsResult] =
    React.useState<NormalizedAIImprovements | null>(null);

  React.useEffect(() => {
    if (authLoading) return;
    let active = true;

    async function loadData() {
      setLoadingAnalysis(true);
      setLoadNotice(null);
      setGuidanceResult(null);
      setImprovementsResult(null);
      setGuidanceError(null);
      setImprovementsError(null);

      // 1. Authenticated user: load active/latest resume summary, then fetch its full detail
      if (user) {
        try {
          const list = await authenticatedApiRequest<ResumeSummaryRecord[]>('/api/v1/resumes');
          if (!active) return;
          const resumes = Array.isArray(list) ? list : [];
          const selected = selectActiveResume(resumes);

          if (!selected) {
            setAnalysis(null);
            setSourceLabel(null);
            setLoadingAnalysis(false);
            return;
          }

          const detail = await authenticatedApiRequest<ResumeDetailRecord>(
            `/api/v1/resumes/${encodeURIComponent(selected.id)}`
          );
          if (!active) return;

          const normalized = normalizeDeterministicAnalysis(detail.analysis, {
            resumeId: detail.id,
            filename: detail.filename,
          });
          setAnalysis(normalized);
          setSourceLabel('account');

          if (detail.analysis && typeof detail.analysis === 'object') {
            const rawDetail = detail.analysis as Record<string, unknown>;
            if (rawDetail.ai_guidance && typeof rawDetail.ai_guidance === 'object') {
              setGuidanceResult(
                normalizeAiGuidanceResponse({
                  ai_status: 'complete',
                  ai: rawDetail.ai_guidance,
                })
              );
            }
            if (rawDetail.ai_improvements && typeof rawDetail.ai_improvements === 'object') {
              setImprovementsResult(
                normalizeAiImprovementsResponse({
                  ai_status: 'complete',
                  ai: rawDetail.ai_improvements,
                })
              );
            }
          }
        } catch (err) {
          if (!active) return;
          setAnalysis(null);
          setSourceLabel(null);
          if (err instanceof ApiError && err.status === 401) {
            setLoadNotice('Your session has expired. Please sign in again to view saved analyses.');
          } else if (err instanceof ApiError && err.status === 503) {
            setLoadNotice(err.message);
          } else {
            setLoadNotice(
              'Unable to load your saved resume analysis from the backend API right now.'
            );
          }
        } finally {
          if (active) setLoadingAnalysis(false);
        }
        return;
      }

      // 2. Anonymous visitor: load unwrapped browser session analysis & file_id
      if (typeof window !== 'undefined') {
        try {
          const raw = localStorage.getItem('resumeAnalysis');
          const savedFileId = localStorage.getItem('resumeFileId') || undefined;
          if (raw) {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const normalized = normalizeDeterministicAnalysis(parsed, {
              fileId: savedFileId,
            });
            if (active && normalized) {
              setAnalysis(normalized);
              setSourceLabel('session');
              setLoadingAnalysis(false);
              return;
            }
          }
        } catch {
          // Ignore malformed local storage
        }
      }

      if (active) {
        setAnalysis(null);
        setSourceLabel(null);
        setLoadingAnalysis(false);
      }
    }

    void loadData();
    return () => {
      active = false;
    };
  }, [authLoading, user]);

  const guidanceControllerRef = React.useRef<AbortController | null>(null);
  const improvementsControllerRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    return () => {
      guidanceControllerRef.current?.abort();
      improvementsControllerRef.current?.abort();
    };
  }, []);

  async function requestAiGuidance() {
    if (!analysis || guidanceLoading) return;
    guidanceControllerRef.current?.abort();
    const controller = new AbortController();
    guidanceControllerRef.current = controller;
    setGuidanceLoading(true);
    setGuidanceError(null);

    try {
      let rawPayload: unknown;
      if (user) {
        if (!analysis.resumeId) {
          throw new Error('No saved resume ID was found. Please re-upload your resume.');
        }
        const bodyPayload = buildAuthenticatedAiGuidancePayload(
          showTargetJd ? targetJdText : undefined
        );
        rawPayload = await authenticatedApiRequest<unknown>(
          `/api/v1/resumes/${encodeURIComponent(analysis.resumeId)}/ai`,
          {
            method: 'POST',
            body: JSON.stringify(bodyPayload),
            timeoutMs: AI_API_TIMEOUT_MS,
            signal: controller.signal,
          }
        );
      } else {
        const fileId =
          analysis.fileId ||
          (typeof window !== 'undefined' ? localStorage.getItem('resumeFileId') || undefined : undefined);
        if (!fileId) {
          throw new Error(
            'Missing session analysis identifier. Please upload your resume again to request AI guidance.'
          );
        }
        const apiUrl = resolveApiBaseUrl();
        const request = buildAnonymousAiGuidanceRequest(apiUrl, fileId);
        const response = await fetchWithTimeout(request.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.body),
          timeoutMs: AI_API_TIMEOUT_MS,
          signal: controller.signal,
        });

        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(
            extractApiErrorMessage(payload, 'AI career guidance is currently unavailable.')
          );
        }
        rawPayload = payload;
      }

      if (!controller.signal.aborted) {
        setGuidanceResult(normalizeAiGuidanceResponse(rawPayload));
      }
    } catch (error) {
      if (
        error instanceof RequestCancelledError ||
        (error instanceof ApiError && error.status === 499) ||
        controller.signal.aborted
      ) {
        return;
      }
      setGuidanceError(
        error instanceof Error ? error.message : 'Unable to generate AI career guidance.'
      );
    } finally {
      if (guidanceControllerRef.current === controller) {
        guidanceControllerRef.current = null;
        setGuidanceLoading(false);
      }
    }
  }

  async function requestAiImprovements() {
    if (!analysis || improvementsLoading) return;
    improvementsControllerRef.current?.abort();
    const controller = new AbortController();
    improvementsControllerRef.current = controller;
    setImprovementsLoading(true);
    setImprovementsError(null);

    try {
      let rawPayload: unknown;
      if (user) {
        if (!analysis.resumeId) {
          throw new Error('No saved resume ID was found. Please re-upload your resume.');
        }
        const bodyPayload = buildAuthenticatedAiImprovementsPayload(
          showTargetJd ? targetJdText : undefined
        );
        rawPayload = await authenticatedApiRequest<unknown>(
          `/api/v1/resumes/${encodeURIComponent(analysis.resumeId)}/ai/improvements`,
          {
            method: 'POST',
            body: JSON.stringify(bodyPayload),
            timeoutMs: AI_API_TIMEOUT_MS,
            signal: controller.signal,
          }
        );
      } else {
        const fileId =
          analysis.fileId ||
          (typeof window !== 'undefined' ? localStorage.getItem('resumeFileId') || undefined : undefined);
        if (!fileId) {
          throw new Error(
            'Missing session analysis identifier. Please upload your resume again to request resume improvements.'
          );
        }
        const apiUrl = resolveApiBaseUrl();
        const url = buildAnonymousAiImprovementsUrl(apiUrl, fileId);
        const response = await fetchWithTimeout(url, {
          method: 'POST',
          timeoutMs: AI_API_TIMEOUT_MS,
          signal: controller.signal,
        });

        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(
            extractApiErrorMessage(
              payload,
              'Resume improvement suggestions are currently unavailable.'
            )
          );
        }
        rawPayload = payload;
      }

      if (!controller.signal.aborted) {
        setImprovementsResult(normalizeAiImprovementsResponse(rawPayload));
      }
    } catch (error) {
      if (
        error instanceof RequestCancelledError ||
        (error instanceof ApiError && error.status === 499) ||
        controller.signal.aborted
      ) {
        return;
      }
      setImprovementsError(
        error instanceof Error ? error.message : 'Unable to generate resume improvements.'
      );
    } finally {
      if (improvementsControllerRef.current === controller) {
        improvementsControllerRef.current = null;
        setImprovementsLoading(false);
      }
    }
  }

  const score = analysis?.score ?? null;
  const skills = analysis?.skills ?? [];
  const skillsCount = analysis?.skillsCount ?? skills.length;
  const skillProgress = analysis?.skillProgress ?? [];
  const roleMatches = analysis?.roleMatches ?? [];
  const highlights = analysis?.highlights ?? [];
  const nextActions = analysis?.nextActions ?? [];

  const guidanceSummary = guidanceResult?.summary;
  const guidanceGaps = guidanceResult?.gaps ?? [];
  const guidanceSteps = guidanceResult?.actionPlan ?? [];

  const bulletRewrites = improvementsResult?.suggestions ?? [];
  const generalRecs = improvementsResult?.generalRecommendations ?? [];

  const body = (
    <div className="space-y-8">
      {loadNotice && <StatusBanner tone="warning">{loadNotice}</StatusBanner>}

      {loadingAnalysis || authLoading ? (
        <div className="space-y-4" aria-busy="true">
          <div className="h-28 animate-pulse rounded-2xl border border-border bg-card" />
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="h-64 animate-pulse rounded-2xl border border-border bg-card lg:col-span-7" />
            <div className="h-64 animate-pulse rounded-2xl border border-border bg-card lg:col-span-5" />
          </div>
        </div>
      ) : !analysis ? (
        <EmptyState
          icon={<FileText className="h-5 w-5" aria-hidden="true" />}
          title="No resume analysis available yet"
          description="Upload a PDF or DOCX resume to inspect deterministic skill coverage, role matches, and optional grounded AI coaching."
          action={
            <Button asChild>
              <Link href="/#upload">
                <Upload className="h-4 w-4" aria-hidden="true" />
                Upload Resume
              </Link>
            </Button>
          }
          secondaryAction={
            <Button asChild variant="outline">
              <Link href="/jdxr-analyser">
                <ArrowLeftRight className="h-4 w-4" aria-hidden="true" />
                Compare with a Job Description
              </Link>
            </Button>
          }
        />
      ) : (
        <>
          {/* Section 1: Authoritative Deterministic Analysis */}
          <section aria-labelledby="deterministic-heading" className="space-y-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
                  Deterministic Engine · Authoritative Source
                </p>
                <h2
                  id="deterministic-heading"
                  className="mt-1 font-display text-xl font-semibold text-foreground"
                >
                  {analysis.filename || 'Uploaded Resume Analysis'}
                </h2>
              </div>
              <p className="text-xs text-muted-foreground">
                Source: {sourceLabel === 'account' ? 'Saved account record' : 'Current browser session'}
              </p>
            </div>

            {/* Metric Strip */}
            <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card sm:grid-cols-4 sm:divide-x sm:divide-y-0">
              <div className="p-5">
                <p className="text-xs font-medium text-muted-foreground">Overall Score</p>
                <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-foreground">
                  {score !== null ? `${score}%` : '—'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Deterministic assessment</p>
              </div>
              <div className="p-5">
                <p className="text-xs font-medium text-muted-foreground">Skills Detected</p>
                <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-foreground">
                  {skillsCount}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Parsed from resume</p>
              </div>
              <div className="p-5">
                <p className="text-xs font-medium text-muted-foreground">Role Matches</p>
                <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-foreground">
                  {roleMatches.length}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Aligned career tracks</p>
              </div>
              <div className="p-5">
                <p className="text-xs font-medium text-muted-foreground">Action Items</p>
                <p className="mt-2 font-mono text-3xl font-semibold tabular-nums text-foreground">
                  {nextActions.length}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Prioritized improvements</p>
              </div>
            </div>

            {analysis.summary && (
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle>Document Summary</CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {analysis.summary}
                  </p>
                </CardContent>
              </Card>
            )}

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              {/* Skills & Progress */}
              <Card className="lg:col-span-7">
                <CardHeader className="border-b border-border pb-4">
                  <CardTitle>Skills &amp; Competency Coverage</CardTitle>
                  <CardDescription>
                    Structured skills extracted directly from your resume.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-6 pt-6">
                  {skillProgress.length > 0 && (
                    <div className="space-y-4">
                      {skillProgress.map((item) => (
                        <div key={item.name} className="space-y-1.5">
                          <div className="flex items-center justify-between text-sm">
                            <span className="font-medium text-foreground">{item.name}</span>
                            <span className="font-mono text-xs tabular-nums text-muted-foreground">
                              {item.score}%
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${item.score}%` }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Extracted Skill Inventory
                    </h3>
                    {skills.length > 0 ? (
                      <p className="text-sm leading-7 text-foreground">
                        {skills.join(' · ')}
                      </p>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        No structured skill keywords were extracted from this document.
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>

              {/* Role Matches */}
              <Card className="lg:col-span-5">
                <CardHeader className="border-b border-border pb-4">
                  <CardTitle>Matched Roles</CardTitle>
                  <CardDescription>
                    Roles ranked by deterministic overlap with your resume.
                  </CardDescription>
                </CardHeader>
                <CardContent className="pt-5">
                  {roleMatches.length > 0 ? (
                    <ul className="divide-y divide-border">
                      {roleMatches.map((role, idx) => (
                        <li key={`${role.title}-${idx}`} className="py-3.5 first:pt-0 last:pb-0">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="text-sm font-medium text-foreground">{role.title}</span>
                            {role.match > 0 && (
                              <span className="font-mono text-sm font-semibold tabular-nums text-primary">
                                {role.match}%
                              </span>
                            )}
                          </div>
                          {role.summary && (
                            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                              {role.summary}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      No role match records returned for this resume.
                    </p>
                  )}

                  <div className="mt-6 flex flex-col gap-2 border-t border-border pt-4">
                    <Button asChild variant="outline" size="sm" className="w-full">
                      <Link href="/jdxr-analyser">Compare against a specific JD</Link>
                    </Button>
                    <Button asChild variant="ghost" size="sm" className="w-full">
                      <Link href="/job-recommendation">View matching job listings</Link>
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </div>

            {/* Highlights & Next Actions */}
            {(highlights.length > 0 || nextActions.length > 0) && (
              <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                {highlights.length > 0 && (
                  <Card>
                    <CardHeader className="border-b border-border pb-4">
                      <CardTitle>Detected Highlights</CardTitle>
                    </CardHeader>
                    <CardContent className="pt-5">
                      <ul className="space-y-2.5 text-sm text-muted-foreground">
                        {highlights.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2.5 leading-relaxed">
                            <span className="mt-0.5 font-mono text-xs text-primary">
                              {String(idx + 1).padStart(2, '0')}
                            </span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </CardContent>
                  </Card>
                )}

                {nextActions.length > 0 && (
                  <Card>
                    <CardHeader className="border-b border-border pb-4">
                      <CardTitle>Recommended Next Actions</CardTitle>
                    </CardHeader>
                    <CardContent className="pt-5">
                      <ul className="space-y-2.5 text-sm text-muted-foreground">
                        {nextActions.map((item, idx) => (
                          <li key={idx} className="flex items-start gap-2.5 leading-relaxed">
                            <span className="mt-0.5 font-mono text-xs text-primary">
                              {String(idx + 1).padStart(2, '0')}
                            </span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </CardContent>
                  </Card>
                )}
              </div>
            )}
          </section>

          {/* Section 2: Optional Grounded AI Layer */}
          <section
            aria-labelledby="ai-guidance-heading"
            className="rounded-2xl border border-border bg-surface-subtle p-6 sm:p-8"
          >
            <div className="flex flex-col gap-4 border-b border-border pb-6 md:flex-row md:items-end md:justify-between">
              <div className="space-y-1.5">
                <p className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                  Optional Grounded AI Layer
                </p>
                <h2
                  id="ai-guidance-heading"
                  className="font-display text-xl font-semibold text-foreground"
                >
                  AI Career Guidance &amp; Resume Improvements
                </h2>
                <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
                  Generated strictly on demand from your deterministic analysis above. AI outputs
                  explain and refine your evidence without overriding deterministic scores.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  type="button"
                  onClick={requestAiGuidance}
                  isLoading={guidanceLoading}
                  disabled={guidanceLoading}
                >
                  {guidanceLoading ? 'Generating guidance...' : 'Get AI Career Guidance'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={requestAiImprovements}
                  isLoading={improvementsLoading}
                  disabled={improvementsLoading}
                >
                  {improvementsLoading ? 'Generating suggestions...' : 'Resume Improvements'}
                </Button>
              </div>
            </div>

            {/* Optional Target JD context (supported for authenticated resumes) */}
            {user && (
              <div className="mt-5">
                <button
                  type="button"
                  onClick={() => setShowTargetJd((prev) => !prev)}
                  aria-expanded={showTargetJd}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {showTargetJd ? (
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {showTargetJd ? 'Hide optional target job description' : 'Add optional target job description for tailored guidance'}
                </button>

                {showTargetJd && (
                  <div className="mt-3 space-y-1.5">
                    <label
                      htmlFor="analysis-target-jd"
                      className="block text-xs font-medium text-foreground"
                    >
                      Target job description (optional)
                    </label>
                    <textarea
                      id="analysis-target-jd"
                      rows={4}
                      value={targetJdText}
                      onChange={(event) => setTargetJdText(event.target.value)}
                      placeholder="Paste a role description to tailor AI guidance and bullet suggestions..."
                      className="w-full rounded-xl border border-input bg-card px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                  </div>
                )}
              </div>
            )}

            {/* AI Errors */}
            {guidanceError && (
              <div className="mt-5">
                <StatusBanner tone="error">{guidanceError}</StatusBanner>
              </div>
            )}
            {improvementsError && (
              <div className="mt-5">
                <StatusBanner tone="error">{improvementsError}</StatusBanner>
              </div>
            )}

            {/* AI Guidance Result */}
            {guidanceResult && (
              <div className="mt-6 rounded-xl border border-border bg-card p-6 space-y-5">
                <div className="border-b border-border pb-3">
                  <h3 className="font-display text-base font-semibold text-foreground">
                    Grounded Career Guidance
                  </h3>
                  {guidanceResult.notice && (
                    <div className="mt-3">
                      <StatusBanner tone="info">{guidanceResult.notice}</StatusBanner>
                    </div>
                  )}
                  {guidanceSummary && (
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                      {guidanceSummary}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
                  {guidanceResult.strengths.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Key Strengths
                      </h4>
                      <ul className="space-y-2 text-sm text-foreground">
                        {guidanceResult.strengths.map((item, idx) => (
                          <li key={idx} className="leading-relaxed">
                            · {item}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {guidanceGaps.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Priority Gaps
                      </h4>
                      <ul className="space-y-2 text-sm text-foreground">
                        {guidanceGaps.map((item, idx) => (
                          <li key={idx} className="leading-relaxed">
                            · {item}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                {guidanceSteps.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-4">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Recommended Action Plan
                    </h4>
                    <ol className="space-y-2 text-sm text-muted-foreground">
                      {guidanceSteps.map((step, idx) => (
                        <li key={idx} className="flex items-start gap-2.5">
                          <span className="font-mono text-xs text-primary">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <span className="leading-relaxed">{step}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
              </div>
            )}

            {/* AI Improvements Result */}
            {improvementsResult && (
              <div className="mt-6 rounded-xl border border-border bg-card p-6 space-y-6">
                <div className="border-b border-border pb-3">
                  <h3 className="font-display text-base font-semibold text-foreground">
                    Resume Improvement Suggestions
                  </h3>
                  {improvementsResult.notice && (
                    <div className="mt-3">
                      <StatusBanner tone="info">{improvementsResult.notice}</StatusBanner>
                    </div>
                  )}
                  {improvementsResult.summary && (
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                      {improvementsResult.summary}
                    </p>
                  )}
                </div>

                {bulletRewrites.length > 0 && (
                  <div className="space-y-4">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Grounded Improvement Opportunities
                    </h4>
                    <div className="space-y-3">
                      {bulletRewrites.map((item, idx) => (
                        <div
                          key={idx}
                          className="rounded-xl border border-border bg-surface-subtle p-4 space-y-2.5 text-sm"
                        >
                          {item.title && (
                            <p className="font-medium text-foreground">{item.title}</p>
                          )}
                          {item.original && (
                            <div>
                              <span className="text-xs font-medium text-muted-foreground">
                                Finding
                              </span>
                              <p className="mt-0.5 text-muted-foreground">{item.original}</p>
                            </div>
                          )}
                          {item.improved && (
                            <div>
                              <span className="text-xs font-medium text-primary">
                                Suggested refinement
                              </span>
                              <p className="mt-0.5 font-medium text-foreground">
                                {item.improved}
                              </p>
                            </div>
                          )}
                          {item.rationale && (
                            <p className="text-xs text-muted-foreground">
                              Why: {item.rationale}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {improvementsResult.sectionFeedback.length > 0 && (
                    <div className="space-y-3 border-t border-border pt-4">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Section Feedback
                      </h4>
                      <div className="divide-y divide-border">
                        {improvementsResult.sectionFeedback.map((sec, idx) => (
                          <div key={idx} className="py-3 first:pt-0 last:pb-0">
                            <p className="text-sm font-medium text-foreground">
                              {sec.section || 'Section'}
                            </p>
                            {sec.feedback && (
                              <p className="mt-1 text-sm text-muted-foreground">{sec.feedback}</p>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {generalRecs.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-4">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      General Recommendations
                    </h4>
                    <ul className="space-y-2 text-sm text-muted-foreground">
                      {generalRecs.map((rec, idx) => (
                        <li key={idx} className="leading-relaxed">
                          · {rec}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );

  if (user) {
    return (
      <AppShell
        title="Resume Analysis"
        subtitle="Deterministic skill evaluation separated cleanly from optional, evidence-grounded AI coaching."
        action={
          <Button asChild size="sm" variant="outline">
            <Link href="/#upload">
              <Upload className="h-4 w-4" aria-hidden="true" />
              Upload new version
            </Link>
          </Button>
        }
      >
        {body}
      </AppShell>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />
      <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6 lg:px-8">
        <div className="mb-8 flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
              Resume Analysis
            </h1>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Review your deterministic skill diagnostics and optionally request grounded AI
              guidance.
            </p>
          </div>
          <Button asChild size="sm">
            <Link href="/#upload">
              Upload Resume
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
        {body}
      </main>
      <SiteFooter />
    </div>
  );
}
