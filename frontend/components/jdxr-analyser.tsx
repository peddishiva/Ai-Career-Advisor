'use client';

import * as React from 'react';
import { useDropzone } from 'react-dropzone';
import {
  Check,
  FileText,
  RotateCcw,
  Sparkles,
  Upload,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { StatusBanner } from '@/components/ui/status-banner';
import { JobMatchResults, type JobMatchAnalysis } from '@/components/job-match-panel';
import {
  AI_API_TIMEOUT_MS,
  RequestCancelledError,
  STANDARD_API_TIMEOUT_MS,
  extractApiErrorMessage,
  fetchJsonWithTimeout,
  resolveApiBaseUrl,
} from '@/lib/api/api-config';
import {
  buildJdxrEndpoints,
  extractJdxrSessionId,
  normalizeAiGuidanceResponse,
  normalizeAiImprovementsResponse,
  normalizeJdxrAnalyzeResponse,
  type NormalizedAIGuidance,
  type NormalizedAIImprovements,
} from '@/lib/api/contracts';
import { cn } from '@/lib/utils';

type Step = 1 | 2 | 3;
type JdMode = 'paste' | 'file';

const MAX_FILE_SIZE = 5 * 1024 * 1024;

export function JDxRAnalyser() {
  const [step, setStep] = React.useState<Step>(1);
  const [sessionId, setSessionId] = React.useState<string | null>(null);
  const [jdMode, setJdMode] = React.useState<JdMode>('paste');
  const [jdText, setJdText] = React.useState('');
  const [jdFile, setJdFile] = React.useState<File | null>(null);
  const [resumeFile, setResumeFile] = React.useState<File | null>(null);

  const [isProcessing, setIsProcessing] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [analysisResult, setAnalysisResult] = React.useState<JobMatchAnalysis | null>(null);

  // Optional grounded AI state
  const [explainLoading, setExplainLoading] = React.useState(false);
  const [explainError, setExplainError] = React.useState<string | null>(null);
  const [explainResult, setExplainResult] = React.useState<NormalizedAIGuidance | null>(null);

  const [improveLoading, setImproveLoading] = React.useState(false);
  const [improveError, setImproveError] = React.useState<string | null>(null);
  const [improveResult, setImproveResult] = React.useState<NormalizedAIImprovements | null>(null);

  // Restore saved JDxR session from localStorage if present
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      try {
        const savedSessionId = localStorage.getItem('jdxrSessionId');
        const savedResult = localStorage.getItem('jdxrResult');
        if (savedSessionId) setSessionId(savedSessionId);
        if (savedResult) {
          const parsed = JSON.parse(savedResult) as JobMatchAnalysis;
          if (parsed && typeof parsed.overall_score === 'number') {
            setAnalysisResult(parsed);
            setStep(3);
          }
        }
      } catch {
        // Ignore invalid stored state
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const activeControllersRef = React.useRef<Set<AbortController>>(new Set());

  const createController = React.useCallback(() => {
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseController = React.useCallback((controller: AbortController) => {
    activeControllersRef.current.delete(controller);
  }, []);

  const abortAllRequests = React.useCallback(() => {
    activeControllersRef.current.forEach((ctrl) => ctrl.abort());
    activeControllersRef.current.clear();
  }, []);

  React.useEffect(() => {
    return () => {
      abortAllRequests();
    };
  }, [abortAllRequests]);

  async function ensureSession(apiUrl: string, signal: AbortSignal): Promise<string> {
    if (sessionId) return sessionId;
    const { response, data } = await fetchJsonWithTimeout<unknown>(`${apiUrl}/api/jdxr/session`, {
      method: 'POST',
      timeoutMs: STANDARD_API_TIMEOUT_MS,
      signal,
    });
    if (!response.ok) {
      throw new Error(
        extractApiErrorMessage(
          data,
          'Could not initialize JDxR session. Verify the backend API is running.'
        )
      );
    }
    const id = extractJdxrSessionId(data);
    if (!id) throw new Error('Invalid JDxR session response.');
    if (!signal.aborted) {
      setSessionId(id);
    }
    if (typeof window !== 'undefined' && !signal.aborted) {
      localStorage.setItem('jdxrSessionId', id);
    }
    return id;
  }

  const jdDropzone = useDropzone({
    onDrop: (accepted) => {
      if (accepted.length > 0) {
        setJdFile(accepted[0]);
        setError(null);
      }
    },
    accept: {
      'application/pdf': ['.pdf'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    },
    maxFiles: 1,
    maxSize: MAX_FILE_SIZE,
  });

  const resumeDropzone = useDropzone({
    onDrop: (accepted) => {
      if (accepted.length > 0) {
        setResumeFile(accepted[0]);
        setError(null);
      }
    },
    accept: {
      'application/pdf': ['.pdf'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    },
    maxFiles: 1,
    maxSize: MAX_FILE_SIZE,
  });

  async function handleSubmitJd() {
    if (isProcessing) return;
    setError(null);

    if (jdMode === 'paste' && jdText.trim().length < 20) {
      setError('Please paste at least 20 characters of the job description.');
      return;
    }
    if (jdMode === 'file' && !jdFile) {
      setError('Please select a job description file (PDF or DOCX).');
      return;
    }

    const controller = createController();
    setIsProcessing(true);
    try {
      const apiUrl = resolveApiBaseUrl();
      const id = await ensureSession(apiUrl, controller.signal);
      const endpoints = buildJdxrEndpoints(apiUrl, id);

      let response: Response;
      let errData: unknown;
      if (jdMode === 'paste') {
        const res = await fetchJsonWithTimeout<unknown>(endpoints.jd, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ job_description: jdText.trim() }),
          timeoutMs: STANDARD_API_TIMEOUT_MS,
          signal: controller.signal,
        });
        response = res.response;
        errData = res.data;
      } else {
        const formData = new FormData();
        if (jdFile) {
          formData.append('file', jdFile);
        }
        const res = await fetchJsonWithTimeout<unknown>(endpoints.jd, {
          method: 'POST',
          body: formData,
          timeoutMs: STANDARD_API_TIMEOUT_MS,
          signal: controller.signal,
        });
        response = res.response;
        errData = res.data;
      }

      if (!response.ok) {
        throw new Error(extractApiErrorMessage(errData, 'Failed to process job description.'));
      }

      if (!controller.signal.aborted) {
        setStep(2);
      }
    } catch (err) {
      if (err instanceof RequestCancelledError || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Unable to upload job description.');
    } finally {
      releaseController(controller);
      if (!controller.signal.aborted) {
        setIsProcessing(false);
      }
    }
  }

  async function handleAnalyzeResume() {
    if (isProcessing) return;
    setError(null);

    if (!resumeFile) {
      setError('Please select your resume file (PDF or DOCX).');
      return;
    }

    const controller = createController();
    setIsProcessing(true);
    try {
      const apiUrl = resolveApiBaseUrl();
      const id = await ensureSession(apiUrl, controller.signal);
      const endpoints = buildJdxrEndpoints(apiUrl, id);

      const uploadForm = new FormData();
      uploadForm.append('file', resumeFile);

      const { response: uploadRes, data: uploadErr } = await fetchJsonWithTimeout<unknown>(
        endpoints.resume,
        {
          method: 'POST',
          body: uploadForm,
          timeoutMs: STANDARD_API_TIMEOUT_MS,
          signal: controller.signal,
        }
      );

      if (!uploadRes.ok) {
        throw new Error(
          extractApiErrorMessage(uploadErr, 'Failed to upload resume for comparison.')
        );
      }

      const { response: analyzeRes, data: resultPayload } = await fetchJsonWithTimeout<unknown>(
        endpoints.analyze,
        {
          method: 'POST',
          timeoutMs: STANDARD_API_TIMEOUT_MS,
          signal: controller.signal,
        }
      );

      if (!analyzeRes.ok) {
        throw new Error(
          extractApiErrorMessage(resultPayload, 'Failed to run deterministic JDxR analysis.')
        );
      }

      const normalized = normalizeJdxrAnalyzeResponse(resultPayload);
      if (!controller.signal.aborted) {
        setAnalysisResult(normalized);
        if (typeof window !== 'undefined') {
          localStorage.setItem('jdxrResult', JSON.stringify(normalized));
        }
        setExplainResult(null);
        setImproveResult(null);
        setStep(3);
      }
    } catch (err) {
      if (err instanceof RequestCancelledError || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Unable to complete JDxR comparison.');
    } finally {
      releaseController(controller);
      if (!controller.signal.aborted) {
        setIsProcessing(false);
      }
    }
  }

  async function handleRequestExplanation() {
    if (!sessionId || explainLoading) return;
    const controller = createController();
    setExplainLoading(true);
    setExplainError(null);

    try {
      const apiUrl = resolveApiBaseUrl();
      const endpoints = buildJdxrEndpoints(apiUrl, sessionId);
      const { response, data: payload } = await fetchJsonWithTimeout<unknown>(endpoints.ai, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: 'jdxr_match_explanation' }),
        timeoutMs: AI_API_TIMEOUT_MS,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(
          extractApiErrorMessage(payload, 'AI explanation is currently unavailable.')
        );
      }
      if (!controller.signal.aborted) {
        setExplainResult(normalizeAiGuidanceResponse(payload));
      }
    } catch (err) {
      if (err instanceof RequestCancelledError || controller.signal.aborted) return;
      setExplainError(err instanceof Error ? err.message : 'Unable to fetch AI explanation.');
    } finally {
      releaseController(controller);
      if (!controller.signal.aborted) {
        setExplainLoading(false);
      }
    }
  }

  async function handleRequestImprovements() {
    if (!sessionId || improveLoading) return;
    const controller = createController();
    setImproveLoading(true);
    setImproveError(null);

    try {
      const apiUrl = resolveApiBaseUrl();
      const endpoints = buildJdxrEndpoints(apiUrl, sessionId);
      const { response, data: payload } = await fetchJsonWithTimeout<unknown>(
        endpoints.aiImprovements,
        {
          method: 'POST',
          timeoutMs: AI_API_TIMEOUT_MS,
          signal: controller.signal,
        }
      );
      if (!response.ok) {
        throw new Error(
          extractApiErrorMessage(payload, 'AI resume improvements are currently unavailable.')
        );
      }
      if (!controller.signal.aborted) {
        setImproveResult(normalizeAiImprovementsResponse(payload));
      }
    } catch (err) {
      if (err instanceof RequestCancelledError || controller.signal.aborted) return;
      setImproveError(err instanceof Error ? err.message : 'Unable to fetch AI improvements.');
    } finally {
      releaseController(controller);
      if (!controller.signal.aborted) {
        setImproveLoading(false);
      }
    }
  }

  function handleReset() {
    abortAllRequests();
    setIsProcessing(false);
    setExplainLoading(false);
    setImproveLoading(false);
    setStep(1);
    setJdText('');
    setJdFile(null);
    setResumeFile(null);
    setAnalysisResult(null);
    setExplainResult(null);
    setImproveResult(null);
    setError(null);
    setExplainError(null);
    setImproveError(null);
    setSessionId(null);

    if (typeof window !== 'undefined') {
      localStorage.removeItem('jdxrSessionId');
      localStorage.removeItem('jdxrResult');
    }
  }

  const steps: Array<{ id: Step; label: string; detail: string }> = [
    { id: 1, label: 'Job Description', detail: 'Paste or upload target role' },
    { id: 2, label: 'Your Resume', detail: 'Upload PDF or DOCX' },
    { id: 3, label: 'Match Report', detail: 'Deterministic breakdown & AI' },
  ];

  return (
    <div className="space-y-8">
      {/* Stepper */}
      <nav aria-label="JDxR workflow steps">
        <ol className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {steps.map((item) => {
            const completed = step > item.id;
            const current = step === item.id;
            return (
              <li
                key={item.id}
                className={cn(
                  'flex items-center gap-3.5 rounded-xl border px-4 py-3.5 transition-colors',
                  current
                    ? 'border-primary bg-accent/40'
                    : completed
                      ? 'border-border bg-card'
                      : 'border-border bg-surface-subtle opacity-75'
                )}
              >
                <span
                  className={cn(
                    'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-mono text-xs font-semibold',
                    current
                      ? 'bg-primary text-primary-foreground'
                      : completed
                        ? 'bg-foreground text-background'
                        : 'border border-border bg-background text-muted-foreground'
                  )}
                >
                  {completed ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : `0${item.id}`}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{item.label}</p>
                  <p className="truncate text-xs text-muted-foreground">{item.detail}</p>
                </div>
              </li>
            );
          })}
        </ol>
      </nav>

      {error && <StatusBanner tone="error">{error}</StatusBanner>}

      {/* Step 1: Job Description */}
      {step === 1 && (
        <Card>
          <CardHeader className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <CardTitle>Step 1 · Provide Target Job Description</CardTitle>
              <CardDescription>
                Paste the role requirements directly or upload a PDF or DOCX posting.
              </CardDescription>
            </div>

            <div
              role="tablist"
              aria-label="Job description input mode"
              className="inline-flex shrink-0 rounded-lg border border-border bg-surface-subtle p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={jdMode === 'paste'}
                onClick={() => setJdMode('paste')}
                className={cn(
                  'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                  jdMode === 'paste'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                Paste text
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={jdMode === 'file'}
                onClick={() => setJdMode('file')}
                className={cn(
                  'rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                  jdMode === 'file'
                    ? 'bg-card text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                Upload file
              </button>
            </div>
          </CardHeader>

          <CardContent className="space-y-5 pt-6">
            {jdMode === 'paste' ? (
              <div className="space-y-2">
                <label htmlFor="jdxr-jd-textarea" className="block text-sm font-medium text-foreground">
                  Job description text
                </label>
                <textarea
                  id="jdxr-jd-textarea"
                  rows={9}
                  value={jdText}
                  onChange={(event) => {
                    setJdText(event.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="Paste the complete job description including responsibilities, required skills, and preferred qualifications..."
                  className="w-full rounded-xl border border-input bg-background px-4 py-3 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <p className="font-mono text-xs tabular-nums text-muted-foreground">
                  {jdText.trim().length} characters
                </p>
              </div>
            ) : (
              <div
                {...jdDropzone.getRootProps()}
                className={cn(
                  'cursor-pointer rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors',
                  jdDropzone.isDragActive
                    ? 'border-primary bg-accent/50'
                    : 'border-border bg-surface-subtle hover:border-foreground/30'
                )}
              >
                <input {...jdDropzone.getInputProps()} aria-label="Upload job description file" />
                <Upload className="mx-auto h-6 w-6 text-muted-foreground" aria-hidden="true" />
                {jdFile ? (
                  <div className="mt-3 space-y-1">
                    <p className="text-sm font-medium text-foreground">{jdFile.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">
                      {(jdFile.size / 1024).toFixed(1)} KB · Click to replace
                    </p>
                  </div>
                ) : (
                  <div className="mt-3 space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      Drop a job description file here, or click to select
                    </p>
                    <p className="text-xs text-muted-foreground">PDF or DOCX up to 5 MB</p>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                size="lg"
                onClick={handleSubmitJd}
                isLoading={isProcessing}
                disabled={isProcessing}
              >
                {isProcessing ? 'Processing job description...' : 'Continue to resume upload'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step 2: Upload Resume */}
      {step === 2 && (
        <Card>
          <CardHeader className="border-b border-border pb-5">
            <CardTitle>Step 2 · Upload Your Resume</CardTitle>
            <CardDescription>
              Upload the PDF or DOCX resume you want to compare against this job description.
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-6 pt-6">
            <div
              {...resumeDropzone.getRootProps()}
              className={cn(
                'cursor-pointer rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors',
                resumeDropzone.isDragActive
                  ? 'border-primary bg-accent/50'
                  : 'border-border bg-surface-subtle hover:border-foreground/30'
              )}
            >
              <input {...resumeDropzone.getInputProps()} aria-label="Upload resume file" />
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-card">
                {resumeFile ? (
                  <FileText className="h-5 w-5 text-primary" aria-hidden="true" />
                ) : (
                  <Upload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                )}
              </div>
              {resumeFile ? (
                <div className="mt-3 space-y-1">
                  <p className="text-sm font-medium text-foreground">{resumeFile.name}</p>
                  <p className="font-mono text-xs text-muted-foreground">
                    {(resumeFile.size / 1024).toFixed(1)} KB · Click to replace
                  </p>
                </div>
              ) : (
                <div className="mt-3 space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    Drop your resume here, or click to browse
                  </p>
                  <p className="text-xs text-muted-foreground">PDF or DOCX up to 5 MB</p>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button
                type="button"
                variant="outline"
                onClick={() => setStep(1)}
                disabled={isProcessing}
              >
                Back to job description
              </Button>
              <Button
                type="button"
                size="lg"
                onClick={handleAnalyzeResume}
                isLoading={isProcessing}
                disabled={!resumeFile || isProcessing}
              >
                {isProcessing ? 'Running JDxR comparison...' : 'Run JDxR Comparison'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Step 3: Results */}
      {step === 3 && analysisResult && (
        <div className="space-y-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Deterministic comparison complete. Start a new comparison anytime to evaluate another
              role.
            </p>
            <Button type="button" variant="outline" size="sm" onClick={handleReset}>
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              New comparison
            </Button>
          </div>

          <JobMatchResults analysis={analysisResult} />

          {/* Optional AI Grounded Layer */}
          <section className="rounded-2xl border border-border bg-surface-subtle p-6 sm:p-8">
            <div className="flex flex-col gap-4 border-b border-border pb-6 md:flex-row md:items-end md:justify-between">
              <div className="space-y-1">
                <p className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                  Optional Grounded AI
                </p>
                <h2 className="font-display text-lg font-semibold text-foreground">
                  AI Match Explanation &amp; Tailored Improvements
                </h2>
                <p className="max-w-2xl text-sm text-muted-foreground">
                  Request an on-demand explanation of your JDxR score or role-specific bullet
                  refinements grounded strictly in the matched and missing skills above.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  type="button"
                  onClick={handleRequestExplanation}
                  isLoading={explainLoading}
                  disabled={!sessionId || explainLoading}
                >
                  {explainLoading ? 'Explaining match...' : 'Explain Match Score'}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleRequestImprovements}
                  isLoading={improveLoading}
                  disabled={!sessionId || improveLoading}
                >
                  {improveLoading ? 'Generating improvements...' : 'Tailor Resume Suggestions'}
                </Button>
              </div>
            </div>

            {explainError && (
              <div className="mt-5">
                <StatusBanner tone="error">{explainError}</StatusBanner>
              </div>
            )}
            {improveError && (
              <div className="mt-5">
                <StatusBanner tone="error">{improveError}</StatusBanner>
              </div>
            )}

            {explainResult && (
              <div className="mt-6 rounded-xl border border-border bg-card p-6 space-y-4">
                <h3 className="font-display text-base font-semibold text-foreground">
                  Grounded Match Explanation
                </h3>
                {explainResult.notice && (
                  <StatusBanner tone="info">{explainResult.notice}</StatusBanner>
                )}
                {explainResult.summary && (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {explainResult.summary}
                  </p>
                )}
                {explainResult.strengths.length > 0 && (
                  <ul className="space-y-2 border-t border-border pt-4 text-sm text-muted-foreground">
                    {explainResult.strengths.map((item, idx) => (
                      <li key={idx}>· {item}</li>
                    ))}
                  </ul>
                )}
                {explainResult.gaps.length > 0 && (
                  <ul className="space-y-2 border-t border-border pt-4 text-sm text-muted-foreground">
                    {explainResult.gaps.map((item, idx) => (
                      <li key={idx}>· {item}</li>
                    ))}
                  </ul>
                )}
                {explainResult.actionPlan.length > 0 && (
                  <ul className="space-y-2 border-t border-border pt-4 text-sm text-muted-foreground">
                    {explainResult.actionPlan.map((item, idx) => (
                      <li key={idx}>· {item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {improveResult && (
              <div className="mt-6 rounded-xl border border-border bg-card p-6 space-y-5">
                <h3 className="font-display text-base font-semibold text-foreground">
                  Tailored Resume Suggestions
                </h3>
                {improveResult.notice && (
                  <StatusBanner tone="info">{improveResult.notice}</StatusBanner>
                )}
                {improveResult.summary && (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {improveResult.summary}
                  </p>
                )}
                {improveResult.suggestions.length > 0 && (
                  <div className="space-y-3">
                    {improveResult.suggestions.map((b, idx) => (
                      <div
                        key={idx}
                        className="rounded-xl border border-border bg-surface-subtle p-4 space-y-2 text-sm"
                      >
                        {b.title && (
                          <p className="font-medium text-foreground">{b.title}</p>
                        )}
                        {b.original && (
                          <p className="text-muted-foreground">
                            <span className="font-medium text-foreground">Finding: </span>
                            {b.original}
                          </p>
                        )}
                        {b.improved && (
                          <p className="text-foreground">
                            <span className="font-medium text-primary">Recommendation: </span>
                            {b.improved}
                          </p>
                        )}
                        {b.rationale && (
                          <p className="text-xs text-muted-foreground">Why: {b.rationale}</p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {improveResult.generalRecommendations.length > 0 && (
                  <ul className="space-y-2 border-t border-border pt-4 text-sm text-muted-foreground">
                    {improveResult.generalRecommendations.map((item, idx) => (
                      <li key={idx}>· {item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
