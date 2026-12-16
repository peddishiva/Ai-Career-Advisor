'use client';

import * as React from 'react';
import { Check, AlertTriangle } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export interface JobMatchAnalysis {
  overall_score: number;
  match_percentage?: number;
  skill_match_score?: number;
  semantic_similarity?: number;
  experience_match_score?: number;
  matched_skills?: string[];
  missing_skills?: string[];
  strengths?: string[];
  gaps?: string[];
  recommendations?: string[];
  summary?: string;
  job_title?: string;
  score_breakdown?: {
    required_skills?: number;
    preferred_skills?: number;
    semantic_similarity?: number;
    experience?: number;
    [key: string]: number | undefined;
  };
}

interface JobMatchResultsProps {
  analysis: JobMatchAnalysis;
  title?: string;
}

function clampPercent(value?: number): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 0;
  const normalized = value > 0 && value <= 1 ? value * 100 : value;
  return Math.min(100, Math.max(0, Math.round(normalized)));
}

function getAlignmentLabel(score: number): string {
  if (score >= 80) return 'Strong Alignment';
  if (score >= 60) return 'Moderate Alignment';
  if (score >= 40) return 'Partial Alignment';
  return 'Early Alignment';
}

export function JobMatchResults({ analysis, title }: JobMatchResultsProps) {
  const overall = clampPercent(analysis.overall_score ?? analysis.match_percentage);
  const breakdownEntries: Array<{ label: string; value: number }> = [];

  if (analysis.score_breakdown) {
    if (typeof analysis.score_breakdown.required_skills === 'number') {
      breakdownEntries.push({
        label: 'Required Skills',
        value: clampPercent(analysis.score_breakdown.required_skills),
      });
    }
    if (typeof analysis.score_breakdown.preferred_skills === 'number') {
      breakdownEntries.push({
        label: 'Preferred Skills',
        value: clampPercent(analysis.score_breakdown.preferred_skills),
      });
    }
    if (typeof analysis.score_breakdown.semantic_similarity === 'number') {
      breakdownEntries.push({
        label: 'Semantic Fit',
        value: clampPercent(analysis.score_breakdown.semantic_similarity),
      });
    }
    if (typeof analysis.score_breakdown.experience === 'number') {
      breakdownEntries.push({
        label: 'Experience Fit',
        value: clampPercent(analysis.score_breakdown.experience),
      });
    }
  } else {
    if (typeof analysis.skill_match_score === 'number') {
      breakdownEntries.push({
        label: 'Skill Match',
        value: clampPercent(analysis.skill_match_score),
      });
    }
    if (typeof analysis.semantic_similarity === 'number') {
      breakdownEntries.push({
        label: 'Semantic Similarity',
        value: clampPercent(analysis.semantic_similarity),
      });
    }
    if (typeof analysis.experience_match_score === 'number') {
      breakdownEntries.push({
        label: 'Experience Match',
        value: clampPercent(analysis.experience_match_score),
      });
    }
  }

  const matchedSkills = Array.isArray(analysis.matched_skills) ? analysis.matched_skills : [];
  const missingSkills = Array.isArray(analysis.missing_skills) ? analysis.missing_skills : [];
  const strengths = Array.isArray(analysis.strengths) ? analysis.strengths : [];
  const recommendations = Array.isArray(analysis.recommendations) ? analysis.recommendations : [];

  return (
    <div className="space-y-6">
      {/* Summary Header & Score */}
      <Card>
        <CardHeader className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div className="space-y-1">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
              Deterministic JDxR Comparison
            </p>
            <CardTitle className="text-xl">
              {title || analysis.job_title || 'Job Description vs. Resume Match'}
            </CardTitle>
            {analysis.summary && <CardDescription>{analysis.summary}</CardDescription>}
          </div>

          <div className="shrink-0 sm:text-right">
            <p className="font-mono text-4xl font-semibold tabular-nums text-foreground">
              {overall}%
            </p>
            <p className="mt-0.5 text-xs font-medium text-muted-foreground">
              {getAlignmentLabel(overall)}
            </p>
          </div>
        </CardHeader>

        {breakdownEntries.length > 0 && (
          <CardContent className="pt-6">
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
              {breakdownEntries.map((entry) => (
                <div key={entry.label} className="space-y-2">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {entry.label}
                    </span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-foreground">
                      {entry.value}%
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${entry.value}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        )}
      </Card>

      {/* Matched vs Missing Skills */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex items-center justify-between">
              <CardTitle>Matched Skills</CardTitle>
              <span className="font-mono text-xs tabular-nums text-emerald-700 dark:text-emerald-400">
                {matchedSkills.length} matched
              </span>
            </div>
            <CardDescription>
              Requirements explicitly evidenced in your uploaded resume.
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-5">
            {matchedSkills.length > 0 ? (
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {matchedSkills.map((skill, idx) => (
                  <li
                    key={`${skill}-${idx}`}
                    className="flex items-center gap-2 text-sm text-foreground"
                  >
                    <Check
                      className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    <span className="truncate">{skill}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                No direct skill matches detected between these two documents.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="border-b border-border pb-4">
            <div className="flex items-center justify-between">
              <CardTitle>Missing or Unverified Skills</CardTitle>
              <span className="font-mono text-xs tabular-nums text-amber-700 dark:text-amber-400">
                {missingSkills.length} gaps
              </span>
            </div>
            <CardDescription>
              Skills mentioned in the job description that were not detected in your resume.
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-5">
            {missingSkills.length > 0 ? (
              <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {missingSkills.map((skill, idx) => (
                  <li
                    key={`${skill}-${idx}`}
                    className="flex items-center gap-2 text-sm text-foreground"
                  >
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
                      aria-hidden="true"
                    />
                    <span className="truncate">{skill}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                No missing required skills detected.
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Strengths & Recommendations */}
      {(strengths.length > 0 || recommendations.length > 0) && (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {strengths.length > 0 && (
            <Card>
              <CardHeader className="border-b border-border pb-4">
                <CardTitle>Key Alignment Strengths</CardTitle>
              </CardHeader>
              <CardContent className="pt-5">
                <ul className="space-y-2.5 text-sm text-muted-foreground">
                  {strengths.map((item, idx) => (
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

          {recommendations.length > 0 && (
            <Card>
              <CardHeader className="border-b border-border pb-4">
                <CardTitle>Actionable Recommendations</CardTitle>
              </CardHeader>
              <CardContent className="pt-5">
                <ul className="space-y-2.5 text-sm text-muted-foreground">
                  {recommendations.map((item, idx) => (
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
    </div>
  );
}
