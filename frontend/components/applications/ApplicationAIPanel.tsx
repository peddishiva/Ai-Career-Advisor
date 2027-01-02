'use client';

import * as React from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBanner } from '@/components/ui/status-banner';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import { AI_API_TIMEOUT_MS } from '@/lib/api/api-config';
import {
  JDXR_TASK_TABS,
  buildApplicationAiPayload,
  formatApplicationDate,
  normalizeAiGuidanceResponse,
  normalizeAiImprovementsResponse,
  resolveResumeLabel,
  type JdxrTaskType,
  type JobApplicationAIInsight,
  type JobApplicationAIResponse,
  type JobApplicationDetail,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';
import { cn } from '@/lib/utils';

interface ApplicationAIPanelProps {
  application: JobApplicationDetail;
  resumes: ResumeSummaryRecord[];
  onRefreshApplication: () => Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim();
      const rec = asRecord(entry);
      if (!rec) return '';
      const candidate =
        rec.text ??
        rec.question ??
        rec.topic ??
        rec.title ??
        rec.recommendation ??
        rec.action ??
        rec.reason ??
        rec.description ??
        rec.skill;
      return typeof candidate === 'string' ? candidate.trim() : '';
    })
    .filter((entry) => entry.length > 0);
}

interface LiveTaskResult {
  status: string;
  resumeId: string;
  ai: Record<string, unknown> | null;
  notice?: string;
}

function renderTaskInsight(task: JdxrTaskType, aiPayload: Record<string, unknown>) {
  if (task === 'jdxr_resume_improvement') {
    const normalized = normalizeAiImprovementsResponse({
      ai_status: 'complete',
      ai: aiPayload,
    });
    return (
      <div className="space-y-5">
        {normalized.summary && (
          <p className="text-sm leading-relaxed text-foreground">{normalized.summary}</p>
        )}

        {normalized.suggestions.length > 0 && (
          <div className="divide-y divide-border rounded-xl border border-border bg-surface-subtle/40">
            {normalized.suggestions.map((item, idx) => (
              <div key={idx} className="space-y-2 p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm font-medium text-foreground">
                    {item.title || `Suggestion ${idx + 1}`}
                  </p>
                  <span className="text-xs text-muted-foreground">
                    {[item.category, item.priority, item.factStatus]
                      .filter(Boolean)
                      .map((v) => String(v).replace(/_/g, ' '))
                      .join(' · ')}
                  </span>
                </div>
                {item.original && (
                  <p className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">Observation: </span>
                    {item.original}
                  </p>
                )}
                {item.improved && (
                  <p className="text-sm leading-relaxed text-foreground">
                    <span className="font-medium text-primary">Suggested revision: </span>
                    {item.improved}
                  </p>
                )}
                {item.rationale && (
                  <p className="text-xs text-muted-foreground">{item.rationale}</p>
                )}
              </div>
            ))}
          </div>
        )}

        {normalized.generalRecommendations.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              General Recommendations
            </h4>
            <ul className="space-y-1.5 text-sm text-muted-foreground">
              {normalized.generalRecommendations.map((item, idx) => (
                <li key={idx} className="leading-relaxed">
                  <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                  {item}
                </li>
              ))}
            </ul>
          </div>
        )}

        {normalized.confidenceNotes.length > 0 && (
          <p className="border-t border-border pt-3 text-xs text-muted-foreground">
            {normalized.confidenceNotes.join(' · ')}
          </p>
        )}
      </div>
    );
  }

  const normalized = normalizeAiGuidanceResponse({
    ai_status: 'complete',
    ai: aiPayload,
  });

  const extraInterviewQuestions =
    task === 'jdxr_interview_guidance'
      ? [
          ...extractTextList(aiPayload.interview_questions),
          ...extractTextList(aiPayload.likely_questions),
          ...extractTextList(aiPayload.questions),
          ...extractTextList(aiPayload.preparation_topics),
          ...extractTextList(aiPayload.topics),
        ]
      : [];

  const explanationHighlights =
    task === 'jdxr_match_explanation' || task === 'jdxr_gap_explanation'
      ? [
          ...extractTextList(aiPayload.match_drivers),
          ...extractTextList(aiPayload.key_points),
          ...extractTextList(aiPayload.evidence_notes),
        ]
      : [];

  const hasContent = Boolean(
    normalized.summary ||
      normalized.strengths.length > 0 ||
      normalized.gaps.length > 0 ||
      normalized.actionPlan.length > 0 ||
      extraInterviewQuestions.length > 0 ||
      explanationHighlights.length > 0
  );

  return (
    <div className="space-y-5">
      {normalized.summary && (
        <p className="text-sm leading-relaxed text-foreground">{normalized.summary}</p>
      )}

      {explanationHighlights.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Key Grounded Observations
          </h4>
          <ul className="space-y-1.5 text-sm text-muted-foreground">
            {explanationHighlights.map((item, idx) => (
              <li key={idx} className="leading-relaxed">
                <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {normalized.strengths.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Strengths
          </h4>
          <ul className="space-y-1.5 text-sm text-muted-foreground">
            {normalized.strengths.map((item, idx) => (
              <li key={idx} className="leading-relaxed">
                <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {normalized.gaps.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Priority Gaps
          </h4>
          <ul className="space-y-1.5 text-sm text-muted-foreground">
            {normalized.gaps.map((item, idx) => (
              <li key={idx} className="leading-relaxed">
                <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {extraInterviewQuestions.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Interview Topics &amp; Questions
          </h4>
          <ul className="space-y-1.5 text-sm text-muted-foreground">
            {extraInterviewQuestions.map((item, idx) => (
              <li key={idx} className="leading-relaxed">
                <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {normalized.actionPlan.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Recommended Actions
          </h4>
          <ul className="space-y-1.5 text-sm text-muted-foreground">
            {normalized.actionPlan.map((item, idx) => (
              <li key={idx} className="leading-relaxed">
                <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!hasContent && (
        <p className="text-sm text-muted-foreground">
          The completed insight did not include displayable sections for this task.
        </p>
      )}

      {normalized.confidenceNotes.length > 0 && (
        <p className="border-t border-border pt-3 text-xs text-muted-foreground">
          {normalized.confidenceNotes.join(' · ')}
        </p>
      )}
    </div>
  );
}

export function ApplicationAIPanel({
  application,
  resumes,
  onRefreshApplication,
}: ApplicationAIPanelProps) {
  const [activeTask, setActiveTask] = React.useState<JdxrTaskType>('jdxr_match_explanation');
  const [selectedResumeId, setSelectedResumeId] = React.useState('');
  const [runningTask, setRunningTask] = React.useState<JdxrTaskType | null>(null);
  const [errorByTask, setErrorByTask] = React.useState<Partial<Record<JdxrTaskType, string>>>({});
  const [liveResults, setLiveResults] = React.useState<
    Partial<Record<JdxrTaskType, LiveTaskResult>>
  >({});

  const effectiveResumeId =
    selectedResumeId && resumes.some((r) => r.id === selectedResumeId)
      ? selectedResumeId
      : application.resume_id || resumes.find((r) => r.is_active)?.id || resumes[0]?.id || '';

  const savedInsights = application.ai_insights || {};
  const activeTabMeta = JDXR_TASK_TABS.find((tab) => tab.task === activeTask) ?? JDXR_TASK_TABS[0];
  const savedInsight: JobApplicationAIInsight | undefined = savedInsights[activeTask];
  const liveResult = liveResults[activeTask];
  const activeError = errorByTask[activeTask];

  const canGenerate = Boolean(
    application.has_job_description && (effectiveResumeId || application.resume_id)
  );

  async function handleGenerate(task: JdxrTaskType) {
    if (runningTask) return;
    setErrorByTask((prev) => ({ ...prev, [task]: undefined }));

    if (!application.has_job_description) {
      setErrorByTask((prev) => ({
        ...prev,
        [task]: 'Add a job description before requesting grounded AI insights.',
      }));
      return;
    }

    const resumeToUse = effectiveResumeId || application.resume_id;
    if (!resumeToUse) {
      setErrorByTask((prev) => ({
        ...prev,
        [task]: 'Select a resume before requesting AI insights.',
      }));
      return;
    }

    setRunningTask(task);
    try {
      const response = await authenticatedApiRequest<JobApplicationAIResponse>(
        `/api/v1/applications/${encodeURIComponent(application.id)}/ai`,
        {
          method: 'POST',
          body: JSON.stringify(buildApplicationAiPayload(task, resumeToUse)),
          timeoutMs: AI_API_TIMEOUT_MS,
        }
      );

      const aiStatus = response.ai_status || 'unavailable';
      const normalizedNotice =
        aiStatus !== 'complete'
          ? task === 'jdxr_resume_improvement'
            ? normalizeAiImprovementsResponse(response).notice
            : normalizeAiGuidanceResponse(response).notice
          : undefined;

      setLiveResults((prev) => ({
        ...prev,
        [task]: {
          status: aiStatus,
          resumeId: resumeToUse,
          ai: aiStatus === 'complete' ? (response.ai ?? null) : null,
          notice: normalizedNotice,
        },
      }));

      // Refresh persisted detail so saved ai_insights and any newly saved match_data stay in sync.
      await onRefreshApplication();
    } catch (err) {
      let message = 'Could not generate AI insights right now.';
      if (err instanceof ApiError && err.status === 401) {
        message = 'Your session has expired. Please sign in again.';
      } else if (err instanceof ApiError && err.status === 429) {
        message = err.message || 'Please wait a moment before requesting AI insights again.';
      } else if (err instanceof Error) {
        message = err.message;
      }
      setErrorByTask((prev) => ({ ...prev, [task]: message }));
    } finally {
      setRunningTask(null);
    }
  }

  // Show the saved insight only if complete; if the latest live run returned non-complete, display its honest notice above.
  const displayAi =
    savedInsight && savedInsight.status === 'complete' && savedInsight.ai
      ? savedInsight.ai
      : liveResult?.status === 'complete' && liveResult.ai
        ? liveResult.ai
        : null;

  const displayResumeId = savedInsight?.resume_id || liveResult?.resumeId || null;
  const isDifferentFromLinkedResume = Boolean(
    displayResumeId && application.resume_id && displayResumeId !== application.resume_id
  );

  return (
    <Card>
      <CardHeader className="flex flex-col gap-4 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-primary" aria-hidden="true" />
            Grounded AI Intelligence
          </CardTitle>
          <CardDescription>
            Optional AI commentary grounded in your deterministic match. Never alters your match score.
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {resumes.length > 0 && (
            <select
              aria-label="Resume for AI insights"
              value={effectiveResumeId}
              onChange={(event) => setSelectedResumeId(event.target.value)}
              className="h-9 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {resumes.map((resume) => (
                <option key={resume.id} value={resume.id}>
                  {resume.filename}
                  {resume.is_active ? ' (active)' : ''}
                </option>
              ))}
            </select>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void handleGenerate(activeTask)}
            isLoading={runningTask === activeTask}
            disabled={Boolean(runningTask) || !canGenerate}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {displayAi ? 'Regenerate' : 'Generate insight'}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        <div
          role="tablist"
          aria-label="Application AI insight sections"
          className="flex flex-wrap gap-1.5 border-b border-border pb-3"
        >
          {JDXR_TASK_TABS.map((tab) => {
            const isSelected = tab.task === activeTask;
            const hasSaved = Boolean(savedInsights[tab.task]?.status === 'complete');
            return (
              <button
                key={tab.task}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => setActiveTask(tab.task)}
                className={cn(
                  'inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  isSelected
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border bg-surface-subtle text-muted-foreground hover:text-foreground'
                )}
              >
                <span>{tab.label}</span>
                {hasSaved && (
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      isSelected ? 'bg-background' : 'bg-success'
                    )}
                    aria-label="Saved insight available"
                  />
                )}
              </button>
            );
          })}
        </div>

        <p className="text-xs text-muted-foreground">{activeTabMeta.description}</p>

        {activeError && <StatusBanner tone="error">{activeError}</StatusBanner>}

        {liveResult && liveResult.status !== 'complete' && (
          <StatusBanner tone="warning">
            {liveResult.notice ||
              `AI returned status "${liveResult.status}". Deterministic results remain unchanged.`}
          </StatusBanner>
        )}

        {displayResumeId && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>
              Generated from resume:{' '}
              <span className="font-medium text-foreground">
                {resolveResumeLabel(displayResumeId, resumes)}
              </span>
            </span>
            {savedInsight?.updated_at && (
              <>
                <span aria-hidden="true">·</span>
                <span>Updated {formatApplicationDate(savedInsight.updated_at)}</span>
              </>
            )}
            {isDifferentFromLinkedResume && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-warning">
                  Different from currently linked resume ({resolveResumeLabel(application.resume_id, resumes)})
                </span>
              </>
            )}
          </div>
        )}

        {displayAi ? (
          renderTaskInsight(activeTask, displayAi)
        ) : (
          <p className="py-4 text-sm text-muted-foreground">
            {application.has_job_description
              ? 'No grounded AI insight has been generated for this section yet. Click "Generate insight" to request one from the backend.'
              : 'Add a job description to unlock grounded AI insights for this application.'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
