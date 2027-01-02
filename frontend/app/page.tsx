'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useDropzone, type FileRejection } from 'react-dropzone';
import {
  ArrowRight,
  Check,
  FileText,
  Lock,
  ShieldCheck,
  Sparkles,
  Upload,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatusBanner } from '@/components/ui/status-banner';
import { useToast } from '@/components/ui/use-toast';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { ProductPreview } from '@/components/landing/ProductPreview';
import { useAuth } from '@/lib/auth/auth-context';
import { ApiError, authenticatedApiRequest } from '@/lib/api/api-client';
import {
  RequestCancelledError,
  STANDARD_API_TIMEOUT_MS,
  extractApiErrorMessage,
  fetchJsonWithTimeout,
  resolveApiBaseUrl,
} from '@/lib/api/api-config';
import {
  unwrapAnonymousUpload,
  unwrapAuthenticatedUpload,
  type AnonymousUploadResponse,
  type AuthenticatedUploadResponse,
} from '@/lib/api/contracts';
import { cn } from '@/lib/utils';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const CAPABILITIES = [
  {
    number: '01',
    title: 'Deterministic Resume Scoring',
    summary:
      'Parse PDF and DOCX resumes into structured skill inventories, experience sections, highlights, and reproducible readiness scores computed deterministically before any language model runs.',
    detail: 'Structured parsing · Skill extraction · Repeatable scoring',
    span: 'lg:col-span-7',
  },
  {
    number: '02',
    title: 'JDxR Job Description Comparison',
    summary:
      'Compare your resume directly against a target job description to isolate matched skills, missing requirements, and experience alignment.',
    detail: 'Paste or upload JD · Requirement breakdown · Gap visibility',
    span: 'lg:col-span-5',
  },
  {
    number: '03',
    title: 'Grounded AI Coaching & Rewrites',
    summary:
      'Request optional AI explanations and targeted bullet-point improvements constrained strictly to your extracted resume evidence and deterministic results.',
    detail: 'Evidence-bound · On-demand · Transparent source separation',
    span: 'lg:col-span-5',
  },
  {
    number: '04',
    title: 'Role Discovery & Private History',
    summary:
      'Explore tailored job recommendations derived from your skills and save resume versions securely under your authenticated workspace.',
    detail: 'Role recommendations · Saved jobs · Persistent workspace',
    span: 'lg:col-span-7',
  },
];

const WORKFLOW_STEPS = [
  {
    step: '01',
    title: 'Upload your resume',
    description:
      'Drop a PDF or DOCX file up to 5 MB. Signed-in accounts persist resumes automatically; visitors can run an immediate session analysis.',
  },
  {
    step: '02',
    title: 'Inspect deterministic diagnostics',
    description:
      'Review extracted skills, competency coverage, role-fit scores, and structured JDxR job description comparisons with clear numeric breakdowns.',
  },
  {
    step: '03',
    title: 'Generate grounded improvements',
    description:
      'Optionally trigger AI guidance and resume bullet suggestions that explain your deterministic score and recommend concrete edits.',
  },
];

export default function HomePage() {
  const [file, setFile] = React.useState<File | null>(null);
  const [isUploading, setIsUploading] = React.useState(false);
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const router = useRouter();
  const { toast } = useToast();
  const { user, loading: authLoading } = useAuth();

  const onDrop = React.useCallback(
    (acceptedFiles: File[], rejectedFiles: FileRejection[]) => {
      setUploadError(null);

      if (rejectedFiles.length > 0) {
        const firstError = rejectedFiles[0]?.errors?.[0];
        const message =
          firstError?.code === 'file-too-large'
            ? 'File exceeds the 5 MB limit. Please upload a smaller PDF or DOCX.'
            : firstError?.code === 'file-invalid-type'
              ? 'Unsupported file type. Please upload a PDF or DOCX document.'
              : 'Could not accept this file. Please choose a valid PDF or DOCX under 5 MB.';
        setUploadError(message);
        return;
      }

      if (acceptedFiles.length > 0) {
        setFile(acceptedFiles[0]);
      }
    },
    []
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      'application/pdf': ['.pdf'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
    },
    maxFiles: 1,
    maxSize: MAX_FILE_SIZE,
  });

  const uploadControllerRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    return () => {
      uploadControllerRef.current?.abort();
    };
  }, []);

  const handleUpload = async () => {
    if (!file || isUploading) return;
    uploadControllerRef.current?.abort();
    const controller = new AbortController();
    uploadControllerRef.current = controller;

    setIsUploading(true);
    setUploadError(null);

    const formData = new FormData();
    formData.append('file', file);

    try {
      if (user) {
        const record = await authenticatedApiRequest<AuthenticatedUploadResponse>(
          '/api/v1/resumes',
          {
            method: 'POST',
            body: formData,
            timeoutMs: STANDARD_API_TIMEOUT_MS,
            signal: controller.signal,
          }
        );

        const unwrapped = unwrapAuthenticatedUpload(record, file.name);
        if (!unwrapped.resumeId) {
          throw new Error('Unexpected response from resume upload service.');
        }

        // Keep authenticated persistence strictly separate from anonymous browser storage
        if (typeof window !== 'undefined') {
          localStorage.removeItem('resumeAnalysis');
          localStorage.removeItem('resumeFileId');
        }
      } else {
        const apiUrl = resolveApiBaseUrl();
        const { response, data: payload } = await fetchJsonWithTimeout<AnonymousUploadResponse>(
          `${apiUrl}/api/upload`,
          {
            method: 'POST',
            body: formData,
            timeoutMs: STANDARD_API_TIMEOUT_MS,
            signal: controller.signal,
          }
        );

        if (!response.ok) {
          throw new Error(
            extractApiErrorMessage(
              payload,
              'Failed to upload resume. Please verify the backend API is reachable.'
            )
          );
        }

        const unwrapped = unwrapAnonymousUpload(
          (payload || {}) as AnonymousUploadResponse,
          file.name
        );

        if (typeof window !== 'undefined') {
          localStorage.setItem(
            'resumeAnalysis',
            JSON.stringify({
              ...unwrapped.analysis,
              fileId: unwrapped.fileId,
              filename: unwrapped.filename,
            })
          );
          if (unwrapped.fileId) {
            localStorage.setItem('resumeFileId', unwrapped.fileId);
          } else {
            localStorage.removeItem('resumeFileId');
          }
        }
      }

      if (controller.signal.aborted) return;

      toast({
        title: 'Resume analyzed',
        description: user
          ? 'Your resume has been saved to your account.'
          : 'Your analysis is ready to view.',
      });

      router.push('/analysis');
    } catch (error) {
      if (
        error instanceof RequestCancelledError ||
        (error instanceof ApiError && error.status === 499) ||
        controller.signal.aborted
      ) {
        return;
      }
      const message =
        error instanceof Error
          ? error.message
          : 'Failed to analyze resume. Please try again.';
      setUploadError(message);
      toast({
        title: 'Upload failed',
        description: message,
        variant: 'destructive',
      });
    } finally {
      if (uploadControllerRef.current === controller) {
        uploadControllerRef.current = null;
        setIsUploading(false);
      }
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />

      <main id="main-content" className="flex-1">
        {/* Hero */}
        <section className="border-b border-border/80">
          <div className="mx-auto max-w-6xl px-4 pb-16 pt-14 sm:px-6 sm:pb-24 sm:pt-20 lg:px-8">
            <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12 lg:gap-10">
              <div className="space-y-6 lg:col-span-6">
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
                  Structured Career Intelligence
                </p>

                <h1 className="text-balance font-display text-[clamp(2.25rem,4.2vw,3.5rem)] font-semibold leading-[1.08] tracking-[-0.03em] text-foreground">
                  Clarity on every resume, before you apply.
                </h1>

                <p className="max-w-xl text-base leading-relaxed text-muted-foreground sm:text-lg">
                  AI Career Advisor separates deterministic resume analysis from optional AI
                  coaching—giving you repeatable skill scores, direct job-description comparisons
                  (JDxR), and evidence-grounded improvements.
                </p>

                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Button asChild size="lg">
                    <a href="#upload">
                      Upload Resume
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </a>
                  </Button>
                  <Button asChild variant="outline" size="lg">
                    <Link href="/jdxr-analyser">Open JDxR Analyser</Link>
                  </Button>
                </div>

                <p className="pt-2 text-xs text-muted-foreground">
                  Supports PDF &amp; DOCX up to 5 MB · Deterministic scoring first · Private
                  Supabase-authenticated history
                </p>
              </div>

              <div className="lg:col-span-6">
                <ProductPreview />
              </div>
            </div>
          </div>
        </section>

        {/* Capabilities — Asymmetric Editorial Bento */}
        <section className="border-b border-border/80 bg-surface-subtle">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24 lg:px-8">
            <div className="max-w-2xl space-y-3">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                Capabilities
              </p>
              <h2 className="text-balance font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                Built around verifiable evidence, not black-box guesses.
              </h2>
              <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
                Every core workflow operates on structured document extraction first, with optional
                AI commentary layered transparently on top.
              </p>
            </div>

            <div className="mt-10 grid grid-cols-1 gap-5 lg:grid-cols-12">
              {CAPABILITIES.map((cap) => (
                <article
                  key={cap.number}
                  className={cn(
                    'flex flex-col justify-between rounded-2xl border border-border bg-card p-6 sm:p-8',
                    cap.span
                  )}
                >
                  <div className="space-y-3">
                    <span className="font-mono text-xs font-medium text-muted-foreground">
                      {cap.number}
                    </span>
                    <h3 className="font-display text-xl font-semibold tracking-tight text-foreground">
                      {cap.title}
                    </h3>
                    <p className="max-w-prose text-sm leading-relaxed text-muted-foreground">
                      {cap.summary}
                    </p>
                  </div>
                  <p className="mt-6 border-t border-border pt-4 text-xs font-medium text-foreground/80">
                    {cap.detail}
                  </p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* How It Works */}
        <section className="border-b border-border/80">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24 lg:px-8">
            <div className="max-w-2xl space-y-3">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                How It Works
              </p>
              <h2 className="text-balance font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                From raw document to prioritized next steps.
              </h2>
            </div>

            <ol className="mt-10 grid grid-cols-1 divide-y divide-border border-y border-border md:grid-cols-3 md:divide-x md:divide-y-0">
              {WORKFLOW_STEPS.map((item) => (
                <li key={item.step} className="py-7 md:px-7 md:first:pl-0 md:last:pr-0">
                  <span className="font-mono text-xs font-semibold text-primary">
                    STEP {item.step}
                  </span>
                  <h3 className="mt-3 font-display text-lg font-semibold text-foreground">
                    {item.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {item.description}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        {/* Resume Upload Studio */}
        <section id="upload" className="scroll-mt-20 border-b border-border/80 bg-surface-subtle">
          <div className="mx-auto max-w-4xl px-4 py-16 sm:px-6 sm:py-24 lg:px-8">
            <div className="text-center">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
                Analyze Now
              </p>
              <h2 className="mt-2 font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                Upload your resume
              </h2>
              <p className="mx-auto mt-2.5 max-w-xl text-sm leading-relaxed text-muted-foreground">
                Drop a PDF or DOCX resume to compute your skill inventory, role alignment, and
                actionable recommendations.
              </p>
            </div>

            <div className="mt-8 rounded-2xl border border-border bg-card p-6 sm:p-8">
              <div
                {...getRootProps()}
                className={cn(
                  'cursor-pointer rounded-xl border-2 border-dashed px-6 py-12 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card',
                  isDragActive
                    ? 'border-primary bg-accent/60'
                    : 'border-border bg-surface-subtle hover:border-foreground/30'
                )}
              >
                <input {...getInputProps()} aria-label="Upload resume file in PDF or DOCX format" />
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-border bg-card text-foreground">
                  {file ? (
                    <FileText className="h-5 w-5 text-primary" aria-hidden="true" />
                  ) : (
                    <Upload className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  )}
                </div>

                {file ? (
                  <div className="mt-4 space-y-1">
                    <p className="font-medium text-foreground">{file.name}</p>
                    <p className="font-mono text-xs tabular-nums text-muted-foreground">
                      {(file.size / 1024).toFixed(1)} KB · Click or drop another file to replace
                    </p>
                  </div>
                ) : (
                  <div className="mt-4 space-y-1.5">
                    <p className="text-sm font-medium text-foreground">
                      {isDragActive
                        ? 'Drop your resume here'
                        : 'Drag and drop your resume, or click to browse'}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      PDF or DOCX format · Maximum size 5 MB
                    </p>
                  </div>
                )}
              </div>

              {uploadError && (
                <div className="mt-4">
                  <StatusBanner tone="error">{uploadError}</StatusBanner>
                </div>
              )}

              <div className="mt-6 flex flex-col items-stretch justify-between gap-4 sm:flex-row sm:items-center">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {!authLoading && user ? (
                    <span>
                      Signed in as <strong className="font-medium text-foreground">{user.email}</strong>
                      . This resume will be saved to your workspace.
                    </span>
                  ) : (
                    <span>
                      Session preview mode.{' '}
                      <Link
                        href="/auth/login"
                        className="font-medium text-primary underline-offset-4 hover:underline"
                      >
                        Sign in
                      </Link>{' '}
                      to persist resumes across sessions.
                    </span>
                  )}
                </p>

                <div className="flex shrink-0 items-center gap-2.5">
                  {file && !isUploading && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setFile(null);
                        setUploadError(null);
                      }}
                    >
                      Clear
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="lg"
                    disabled={!file || isUploading}
                    isLoading={isUploading}
                    onClick={handleUpload}
                    className="w-full sm:w-auto"
                  >
                    {isUploading ? 'Analyzing resume...' : 'Analyze Resume'}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Architecture & Privacy Transparency */}
        <section className="border-b border-border/80">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24 lg:px-8">
            <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-5">
                <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                  Architecture &amp; Privacy
                </p>
                <h2 className="text-balance font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                  Designed for predictable results and user-owned data.
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Career documents contain sensitive personal history. Every layer of the workspace
                  keeps scoring transparent and account data isolated.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:col-span-7">
                <div className="space-y-2 rounded-2xl border border-border bg-card p-6">
                  <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
                  <h3 className="pt-1 font-display text-base font-semibold text-foreground">
                    Deterministic Source of Truth
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Skill matching, role fit, and JDxR score breakdowns are calculated by
                    deterministic backend analyzers so scores stay consistent across views.
                  </p>
                </div>

                <div className="space-y-2 rounded-2xl border border-border bg-card p-6">
                  <Sparkles className="h-5 w-5 text-primary" aria-hidden="true" />
                  <h3 className="pt-1 font-display text-base font-semibold text-foreground">
                    Optional Grounded AI
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    AI explanations and bullet rewrites only run when you explicitly request them
                    and stay grounded in your extracted resume data.
                  </p>
                </div>

                <div className="space-y-2 rounded-2xl border border-border bg-card p-6">
                  <Lock className="h-5 w-5 text-primary" aria-hidden="true" />
                  <h3 className="pt-1 font-display text-base font-semibold text-foreground">
                    Authenticated Isolation
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Signed-in sessions use Supabase Authentication, JWT-verified API requests, and
                    row-level security policies to isolate every user&apos;s resumes.
                  </p>
                </div>

                <div className="space-y-2 rounded-2xl border border-border bg-card p-6">
                  <Check className="h-5 w-5 text-primary" aria-hidden="true" />
                  <h3 className="pt-1 font-display text-base font-semibold text-foreground">
                    Session Hygiene
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Switching accounts or signing out automatically clears cached browser analysis
                    artifacts so resume state never leaks across sessions.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Final CTA */}
        <section className="bg-background">
          <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8">
            <div className="flex flex-col items-start justify-between gap-6 rounded-2xl border border-border bg-surface p-8 sm:flex-row sm:items-center sm:p-10">
              <div className="max-w-xl space-y-2">
                <h2 className="font-display text-2xl font-semibold tracking-tight text-foreground">
                  Ready to evaluate your next target role?
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  Create a free account to persist resume analyses, or open JDxR Analyser to compare
                  a resume directly against a job posting.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {user ? (
                  <Button asChild size="lg">
                    <Link href="/dashboard">
                      Go to Dashboard
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </Button>
                ) : (
                  <>
                    <Button asChild size="lg">
                      <Link href="/auth/signup">Create account</Link>
                    </Button>
                    <Button asChild variant="outline" size="lg">
                      <Link href="/jdxr-analyser">Try JDxR</Link>
                    </Button>
                  </>
                )}
              </div>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
