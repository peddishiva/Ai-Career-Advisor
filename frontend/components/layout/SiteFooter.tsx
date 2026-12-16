import Link from 'next/link';
import { BrandWordmark } from '@/components/layout/BrandWordmark';

export function SiteFooter() {
  return (
    <footer className="border-t border-border bg-surface-subtle">
      <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 gap-10 md:grid-cols-12">
          <div className="space-y-3 md:col-span-5">
            <BrandWordmark href="/" />
            <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
              Structured resume diagnostics, job description matching (JDxR), and grounded AI career
              guidance engineered for clarity and privacy.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-8 sm:grid-cols-3 md:col-span-7">
            <div className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                Workspace
              </h2>
              <ul className="space-y-2.5 text-sm text-muted-foreground">
                <li>
                  <Link href="/#upload" className="transition-colors hover:text-foreground">
                    Upload Resume
                  </Link>
                </li>
                <li>
                  <Link href="/analysis" className="transition-colors hover:text-foreground">
                    Resume Analysis
                  </Link>
                </li>
                <li>
                  <Link href="/jdxr-analyser" className="transition-colors hover:text-foreground">
                    JDxR Analyser
                  </Link>
                </li>
                <li>
                  <Link href="/job-recommendation" className="transition-colors hover:text-foreground">
                    Job Recommendations
                  </Link>
                </li>
              </ul>
            </div>

            <div className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                Account
              </h2>
              <ul className="space-y-2.5 text-sm text-muted-foreground">
                <li>
                  <Link href="/dashboard" className="transition-colors hover:text-foreground">
                    Dashboard
                  </Link>
                </li>
                <li>
                  <Link href="/profile" className="transition-colors hover:text-foreground">
                    Profile &amp; Settings
                  </Link>
                </li>
                <li>
                  <Link href="/auth/login" className="transition-colors hover:text-foreground">
                    Sign in
                  </Link>
                </li>
                <li>
                  <Link href="/auth/signup" className="transition-colors hover:text-foreground">
                    Create account
                  </Link>
                </li>
              </ul>
            </div>

            <div className="space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground">
                Principles
              </h2>
              <ul className="space-y-2.5 text-sm text-muted-foreground">
                <li>Deterministic Scoring</li>
                <li>Grounded AI Guidance</li>
                <li>Private User Storage</li>
                <li>Row-Level Security</li>
              </ul>
            </div>
          </div>
        </div>

        <div className="mt-12 flex flex-col gap-2 border-t border-border pt-6 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <p>&copy; {new Date().getFullYear()} AI Career Advisor. All rights reserved.</p>
          <p>Deterministic analysis first · Optional AI guidance on demand</p>
        </div>
      </div>
    </footer>
  );
}
