'use client';

import * as React from 'react';
import { RefreshCw, Target } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBanner } from '@/components/ui/status-banner';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  buildApplicationMatchPayload,
  formatApplicationDate,
  normalizeApplicationMatchData,
  resolveResumeLabel,
  type JobApplicationDetail,
  type JobApplicationMatchResponse,
  type ResumeSummaryRecord,
} from '@/lib/api/contracts';

interface ApplicationMatchPanelProps {
  application: JobApplicationDetail;
  resumes: ResumeSummaryRecord[];
  onApplicationUpdated: (updated: JobApplicationDetail) => void;
  onEditRequested: () => void;
}

const BREAKDOWN_LABELS: Record<string, string> = {
  required_skills: 'Required skills',
  preferred_skills: 'Preferred skills',
  experience: 'Experience alignment',
  semantic_similarity: 'Project & education alignment',
};

export function ApplicationMatchPanel({
  application,
  resumes,
  onApplicationUpdated,
  onEditRequested,
}: ApplicationMatchPanelProps) {
  const [selectedResumeId, setSelectedResumeId] = React.useState('');
  const [running, setRunning] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const effectiveResumeId =
    selectedResumeId && resumes.some((r) => r.id === selectedResumeId)
      ? selectedResumeId
      : application.resume_id || resumes.find((r) => r.is_active)?.id || resumes[0]?.id || '';

  const normalized = React.useMemo(
    () => normalizeApplicationMatchData(application.match_data, application.job_title),
    [application.match_data, application.job_title]
  );

  const breakdownEntries = React.useMemo(
    () =>
      normalized?.score_breakdown
        ? Object.entries(normalized.score_breakdown).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number'
          )
        : [],
    [normalized]
  );
  const strengths = normalized?.strengths ?? [];
  const recommendations = normalized?.recommendations ?? [];

  const matchedSkills =
    application.matched_skills && application.matched_skills.length > 0
      ? application.matched_skills
      : normalized?.matched_skills || [];

  const missingSkills =
    application.missing_skills && application.missing_skills.length > 0
      ? application.missing_skills
      : normalized?.missing_skills || [];

  const score =
    typeof application.match_score === 'number'
      ? application.match_score
      : normalized?.overall_score ?? null;

  const canRun = Boolean(application.has_job_description && (effectiveResumeId || application.resume_id));

  async function handleRunMatch() {
    if (running) return;
    setError(null);
    setNotice(null);

    if (!application.has_job_description) {
      setError('Add a job description to this application before running a match.');
      return;
    }

    const resumeToUse = effectiveResumeId || application.resume_id;
    if (!resumeToUse) {
      setError('Select a resume to compare against this job description.');
      return;
    }

    setRunning(true);
    try {
      const response = await authenticatedApiRequest<JobApplicationMatchResponse>(
        `/api/v1/applications/${encodeURIComponent(application.id)}/match`,
        {
          method: 'POST',
          body: JSON.stringify(buildApplicationMatchPayload(resumeToUse)),
        }
      );
      if (response.application) {
        onApplicationUpdated(response.application);
      }
      setNotice(response.message || 'Deterministic match analysis updated.');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError('Your session has expired. Please sign in again.');
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Could not complete match analysis right now.');
      }
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-col gap-4 border-b border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <CardTitle className="flex items-center gap-2">
            <Target className="h-4 w-4 text-primary" aria-hidden="true" />
            Deterministic Match
          </CardTitle>
          <CardDescription>
            Authoritative resume-to-JD alignment computed by the deterministic matcher.
            {application.last_matched_at && (
              <> Last matched {formatApplicationDate(application.last_matched_at)}.</>
            )}
          </CardDescription>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {resumes.length > 0 && (
            <select
              aria-label="Resume for deterministic match"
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
            onClick={() => void handleRunMatch()}
            isLoading={running}
            disabled={running || !canRun}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {score !== null ? 'Re-run match' : 'Run match'}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-6 pt-5">
        {error && <StatusBanner tone="error">{error}</StatusBanner>}
        {notice && <StatusBanner tone="success">{notice}</StatusBanner>}

        {!application.has_job_description && (
          <StatusBanner
            tone="info"
            action={
              <Button type="button" size="sm" variant="outline" onClick={onEditRequested}>
                Add description
              </Button>
            }
          >
            No job description saved yet. Paste the role description to calculate skill overlap and readiness.
          </StatusBanner>
        )}

        {application.has_job_description && resumes.length === 0 && (
          <StatusBanner tone="info">
            Upload a resume on the home page or analysis workspace before running deterministic matching.
          </StatusBanner>
        )}

        {score === null && !normalized ? (
          <p className="py-4 text-sm text-muted-foreground">
            No deterministic match has been saved for this application yet.
            {application.resume_id && (
              <> Linked resume: {resolveResumeLabel(application.resume_id, resumes)}.</>
            )}
          </p>
        ) : (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-3">
              <div className="space-y-1">
                <p className="text-xs font-medium text-muted-foreground">Overall match</p>
                <p className="font-mono text-3xl font-semibold tabular-nums text-foreground">
                  {score !== null ? `${Math.round(score)}%` : '—'}
                </p>
                {application.readiness && (
                  <p className="text-xs font-medium text-primary">{application.readiness}</p>
                )}
              </div>

              <div className="space-y-1 sm:col-span-2">
                <p className="text-xs font-medium text-muted-foreground">Evaluated resume</p>
                <p className="text-sm font-medium text-foreground">
                  {resolveResumeLabel(application.resume_id, resumes)}
                </p>
                {breakdownEntries.length > 0 && (
                  <div className="grid grid-cols-1 gap-2 pt-2 sm:grid-cols-2">
                    {breakdownEntries.map(([key, value]) => (
                      <div key={key} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-muted-foreground">
                            {BREAKDOWN_LABELS[key] || key.replace(/_/g, ' ')}
                          </span>
                          <span className="font-mono font-medium tabular-nums text-foreground">
                            {Math.round(value)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                          <div
                            className="h-full rounded-full bg-primary transition-all"
                            style={{ width: `${Math.min(100, Math.max(0, Math.round(value)))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-6 border-t border-border pt-5 sm:grid-cols-2">
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Matched Skills ({matchedSkills.length})
                </h3>
                {matchedSkills.length > 0 ? (
                  <p className="text-sm leading-7 text-foreground">
                    {matchedSkills.join(' · ')}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No matched skills recorded yet.
                  </p>
                )}
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Missing or Partial Skills ({missingSkills.length})
                </h3>
                {missingSkills.length > 0 ? (
                  <p className="text-sm leading-7 text-foreground">
                    {missingSkills.join(' · ')}
                  </p>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No missing required skills detected.
                  </p>
                )}
              </div>
            </div>

            {(strengths.length > 0 || recommendations.length > 0) && (
              <div className="grid grid-cols-1 gap-6 border-t border-border pt-5 sm:grid-cols-2">
                {strengths.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Strengths
                    </h3>
                    <ul className="space-y-1.5 text-sm text-muted-foreground">
                      {strengths.slice(0, 6).map((item, idx) => (
                        <li key={idx} className="leading-relaxed">
                          <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                          {item}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {recommendations.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Actionable Gaps
                    </h3>
                    <ul className="space-y-1.5 text-sm text-muted-foreground">
                      {recommendations.slice(0, 6).map((item, idx) => (
                        <li key={idx} className="leading-relaxed">
                          <span className="mr-2 font-mono text-xs text-primary">0{idx + 1}</span>
                          {item}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
