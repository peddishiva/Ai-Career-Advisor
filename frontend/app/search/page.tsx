'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Search } from 'lucide-react';
import { AppShell } from '@/components/layout/AppShell';
import { SiteHeader } from '@/components/layout/SiteHeader';
import { SiteFooter } from '@/components/layout/SiteFooter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/lib/auth/auth-context';

const SUGGESTED_QUERIES = [
  'Software Engineer',
  'Frontend Engineer',
  'Backend Python Developer',
  'Data Analyst',
  'Machine Learning Engineer',
  'Product Manager',
];

export default function SearchPage() {
  const router = useRouter();
  const { user } = useAuth();
  const [query, setQuery] = React.useState('');

  function navigateToResults(term: string) {
    const cleaned = term.trim();
    if (!cleaned) return;
    router.push(`/job-recommendation?query=${encodeURIComponent(cleaned)}`);
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    navigateToResults(query);
  }

  const content = (
    <div className="mx-auto max-w-2xl py-8 sm:py-16">
      <div className="space-y-3 text-center">
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-primary">
          Role Discovery
        </p>
        <h1 className="text-balance font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
          Search open roles by title or skill
        </h1>
        <p className="mx-auto max-w-lg text-sm leading-relaxed text-muted-foreground">
          Enter a target role, technology stack, or domain to jump directly into curated job
          recommendations.
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="mt-8 flex flex-col gap-3 rounded-2xl border border-border bg-card p-3 sm:flex-row sm:items-center"
      >
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="e.g. Full Stack Engineer, FastAPI, Data Analyst..."
            aria-label="Search roles"
            className="h-11 border-0 bg-transparent pl-10 shadow-none focus-visible:ring-0"
            autoFocus
          />
        </div>
        <Button type="submit" size="lg" disabled={!query.trim()} className="sm:shrink-0">
          Search roles
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Button>
      </form>

      <div className="mt-8 space-y-3 text-center">
        <p className="text-xs font-medium text-muted-foreground">Quick role shortcuts</p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {SUGGESTED_QUERIES.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => navigateToResults(suggestion)}
              className="rounded-lg border border-border bg-card px-3.5 py-2 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {suggestion}
            </button>
          ))}
        </div>
      </div>
    </div>
  );

  if (user) {
    return (
      <AppShell title="Search Roles" subtitle="Find matching openings by title, skill, or domain.">
        {content}
      </AppShell>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <SiteHeader />
      <main id="main-content" className="mx-auto w-full max-w-5xl flex-1 px-4 sm:px-6 lg:px-8">
        {content}
      </main>
      <SiteFooter />
    </div>
  );
}
