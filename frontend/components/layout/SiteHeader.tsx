'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Menu, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BrandWordmark } from '@/components/layout/BrandWordmark';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { AccountMenu } from '@/components/layout/AccountMenu';
import { useAuth } from '@/lib/auth/auth-context';
import { cn } from '@/lib/utils';

const NAV_ITEMS = [
  { label: 'Analysis', href: '/analysis' },
  { label: 'JDxR Analyser', href: '/jdxr-analyser' },
  { label: 'Jobs', href: '/job-recommendation' },
  { label: 'Search', href: '/search' },
];

export function SiteHeader() {
  const pathname = usePathname();
  const { user, loading } = useAuth();
  const [openPathname, setOpenPathname] = React.useState<string | null>(null);
  const mobileOpen = openPathname === pathname;

  const setMobileOpen = React.useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setOpenPathname((prev) => {
        const currentlyOpen = prev === pathname;
        const shouldOpen = typeof next === 'function' ? next(currentlyOpen) : next;
        return shouldOpen ? pathname : null;
      });
    },
    [pathname]
  );

  React.useEffect(() => {
    if (!mobileOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenPathname(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileOpen]);

  return (
    <header className="sticky top-0 z-40 border-b border-border/80 bg-background/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6 lg:gap-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-4 lg:gap-8">
          <BrandWordmark href="/" />

          <nav aria-label="Primary navigation" className="hidden items-center gap-1 lg:flex">
            {NAV_ITEMS.map((item) => {
              const isActive =
                pathname === item.href ||
                (item.href !== '/' && pathname?.startsWith(`${item.href}/`));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isActive
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <ThemeToggle />

          {!loading && user ? (
            <div className="hidden items-center gap-2 sm:flex">
              <Button asChild variant="ghost" size="sm">
                <Link href="/applications">Applications</Link>
              </Button>
              <Button asChild variant="ghost" size="sm">
                <Link href="/dashboard">Dashboard</Link>
              </Button>
              <AccountMenu />
            </div>
          ) : (
            <div className="hidden items-center gap-2 sm:flex">
              <Button asChild variant="ghost" size="sm">
                <Link href="/auth/login">Sign in</Link>
              </Button>
              <Button asChild size="sm">
                <Link href="/auth/signup">Get started</Link>
              </Button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setMobileOpen((prev) => !prev)}
            aria-expanded={mobileOpen}
            aria-controls="mobile-site-nav"
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-border text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
          >
            {mobileOpen ? (
              <X className="h-5 w-5" aria-hidden="true" />
            ) : (
              <Menu className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div
          id="mobile-site-nav"
          className="border-t border-border bg-background px-4 pb-6 pt-3 lg:hidden"
        >
          <nav aria-label="Mobile navigation" className="flex flex-col space-y-1">
            {NAV_ITEMS.map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'flex min-h-[44px] items-center rounded-lg px-3 text-sm font-medium transition-colors',
                    isActive
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="mt-4 border-t border-border pt-4">
            {!loading && user ? (
              <div className="flex flex-col gap-2">
                <Button asChild variant="outline" className="w-full justify-center">
                  <Link href="/applications">Applications</Link>
                </Button>
                <Button asChild variant="outline" className="w-full justify-center">
                  <Link href="/dashboard">Open Dashboard</Link>
                </Button>
                <Button asChild variant="ghost" className="w-full justify-center">
                  <Link href="/profile">Profile &amp; Settings</Link>
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <Button asChild className="w-full justify-center">
                  <Link href="/auth/signup">Get started</Link>
                </Button>
                <Button asChild variant="outline" className="w-full justify-center">
                  <Link href="/auth/login">Sign in</Link>
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
