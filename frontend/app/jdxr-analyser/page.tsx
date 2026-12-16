'use client';

import { AppShell } from '@/components/layout/AppShell';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { JDxRAnalyser } from '@/components/jdxr-analyser';
import { useAuth } from '@/lib/auth/auth-context';

export default function JDxRAnalyserPage() {
  const { user } = useAuth();

  if (user) {
    return (
      <AppShell
        title="JDxR Analyser"
        subtitle="Compare any target job description directly against your resume to see deterministic skill overlap and gaps."
      >
        <JDxRAnalyser />
      </AppShell>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />
      <main id="main-content" className="mx-auto w-full max-w-5xl flex-1 px-4 py-10 sm:px-6 lg:px-8">
        <div className="mb-8 space-y-1.5 border-b border-border pb-6">
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
            Job Description × Resume
          </p>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            JDxR Analyser
          </h1>
          <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
            Compare a target job description directly against your resume to evaluate required skill
            coverage, missing keywords, and optional AI tailoring.
          </p>
        </div>
        <JDxRAnalyser />
      </main>
      <SiteFooter />
    </div>
  );
}
