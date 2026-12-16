'use client';

import * as React from 'react';
import { Check, FileText, ArrowLeftRight, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';

type PreviewTab = 'analysis' | 'jdxr' | 'guidance';

const TABS: { id: PreviewTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: 'analysis', label: 'Resume Analysis', icon: FileText },
  { id: 'jdxr', label: 'JDxR Match', icon: ArrowLeftRight },
  { id: 'guidance', label: 'Grounded AI', icon: Sparkles },
];

export function ProductPreview() {
  const [activeTab, setActiveTab] = React.useState<PreviewTab>('analysis');

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-[0_18px_48px_-24px_rgba(0,0,0,0.16)] dark:shadow-[0_18px_48px_-24px_rgba(0,0,0,0.65)]">
      {/* Window chrome */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-surface-subtle px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-border" aria-hidden="true" />
          <span className="h-2.5 w-2.5 rounded-full bg-border" aria-hidden="true" />
          <span className="h-2.5 w-2.5 rounded-full bg-border" aria-hidden="true" />
          <span className="ml-2 font-mono text-[11px] text-muted-foreground">
            Interactive Workspace Preview
          </span>
        </div>

        <div
          role="tablist"
          aria-label="Workspace preview modes"
          className="inline-flex rounded-lg border border-border bg-background p-0.5"
        >
          {TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  selected
                    ? 'bg-foreground text-background'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Preview body */}
      <div className="p-5 sm:p-6" role="tabpanel">
        {activeTab === 'analysis' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-border pb-4">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Deterministic Assessment · Sample Output
                </p>
                <h3 className="mt-1 font-display text-lg font-semibold text-foreground">
                  Software Engineer Resume
                </h3>
              </div>
              <div className="text-right">
                <span className="font-mono text-2xl font-semibold tabular-nums text-foreground">
                  84<span className="text-sm font-normal text-muted-foreground">/100</span>
                </span>
                <p className="text-xs text-muted-foreground">Readiness score</p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div className="space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Skill Coverage
                </p>
                {[
                  { name: 'Python & FastAPI', value: 90 },
                  { name: 'TypeScript & React', value: 84 },
                  { name: 'PostgreSQL & SQL', value: 78 },
                  { name: 'Cloud & CI/CD', value: 64 },
                ].map((skill) => (
                  <div key={skill.name} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">{skill.name}</span>
                      <span className="font-mono tabular-nums text-muted-foreground">
                        {skill.value}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                      <div
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${skill.value}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="space-y-3 border-t border-border pt-4 sm:border-l sm:border-t-0 sm:pl-5 sm:pt-0">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Extracted Highlights
                </p>
                <ul className="space-y-2.5 text-xs leading-relaxed text-muted-foreground">
                  <li className="flex items-start gap-2">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span>Clear backend &amp; full-stack engineering skill distribution</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span>Role match computed against structured competency rubrics</span>
                  </li>
                  <li className="flex items-start gap-2">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                    <span>Missing production observability &amp; metrics keywords flagged</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'jdxr' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-border pb-4">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Job Description × Resume · Sample Output
                </p>
                <h3 className="mt-1 font-display text-lg font-semibold text-foreground">
                  Backend Systems Engineer Comparison
                </h3>
              </div>
              <div className="text-right">
                <span className="font-mono text-2xl font-semibold tabular-nums text-foreground">
                  79%
                </span>
                <p className="text-xs text-muted-foreground">Overall JD alignment</p>
              </div>
            </div>

            <div className="grid grid-cols-3 divide-x divide-border rounded-xl border border-border bg-surface-subtle text-center">
              <div className="px-3 py-3">
                <p className="font-mono text-lg font-semibold tabular-nums text-foreground">82%</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">Required skills</p>
              </div>
              <div className="px-3 py-3">
                <p className="font-mono text-lg font-semibold tabular-nums text-foreground">74%</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">Semantic fit</p>
              </div>
              <div className="px-3 py-3">
                <p className="font-mono text-lg font-semibold tabular-nums text-foreground">80%</p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">Experience</p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 text-xs sm:grid-cols-2">
              <div className="space-y-1.5">
                <p className="font-semibold text-foreground">Matched Skills</p>
                <p className="leading-relaxed text-muted-foreground">
                  Python · FastAPI · PostgreSQL · REST APIs · Docker · Git
                </p>
              </div>
              <div className="space-y-1.5">
                <p className="font-semibold text-foreground">Identified Gaps</p>
                <p className="leading-relaxed text-muted-foreground">
                  Kubernetes · OpenTelemetry · Redis Caching
                </p>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'guidance' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-border pb-4">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Optional AI Layer · Evidence-Constrained
                </p>
                <h3 className="mt-1 font-display text-lg font-semibold text-foreground">
                  Grounded Resume Improvements
                </h3>
              </div>
              <span className="font-mono text-xs text-muted-foreground">
                On-demand only
              </span>
            </div>

            <div className="space-y-3 text-xs leading-relaxed">
              <div className="rounded-xl border border-border bg-surface-subtle p-3.5">
                <p className="font-semibold text-foreground">Original bullet</p>
                <p className="mt-1 text-muted-foreground">
                  &ldquo;Built backend APIs for resume analysis and authentication.&rdquo;
                </p>
              </div>
              <div className="rounded-xl border border-primary/30 bg-accent/50 p-3.5">
                <p className="font-semibold text-foreground">Grounded suggestion</p>
                <p className="mt-1 text-foreground">
                  &ldquo;Designed FastAPI endpoints with JWT verification and PostgreSQL persistence
                  for deterministic resume parsing and skill-gap diagnostics.&rdquo;
                </p>
                <p className="mt-2 text-[11px] text-muted-foreground">
                  Grounded solely in skills already detected on the resume — no fabricated metrics.
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
