'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  ArrowLeftRight,
  Briefcase,
  ClipboardList,
  FileText,
  LayoutDashboard,
  Menu,
  Search,
  Settings,
  Upload,
  X,
} from 'lucide-react';
import { BrandWordmark } from '@/components/layout/BrandWordmark';
import { ThemeToggle } from '@/components/layout/ThemeToggle';
import { AccountMenu, getUserInitials } from '@/components/layout/AccountMenu';
import { useAuth } from '@/lib/auth/auth-context';
import { cn } from '@/lib/utils';

interface AppShellProps {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}

const WORKSPACE_NAV = [
  { label: 'Dashboard', href: '/dashboard', icon: LayoutDashboard },
  { label: 'Applications', href: '/applications', icon: ClipboardList },
  { label: 'Resume Analysis', href: '/analysis', icon: FileText },
  { label: 'JDxR Analyser', href: '/jdxr-analyser', icon: ArrowLeftRight },
  { label: 'Job Matches', href: '/job-recommendation', icon: Briefcase },
  { label: 'Search Roles', href: '/search', icon: Search },
];

const SECONDARY_NAV = [
  { label: 'Upload Resume', href: '/#upload', icon: Upload },
  { label: 'Profile & Settings', href: '/profile', icon: Settings },
];

export function AppShell({ title, subtitle, action, children }: AppShellProps) {
  const pathname = usePathname();
  const { user } = useAuth();
  const [openPathname, setOpenPathname] = React.useState<string | null>(null);
  const drawerOpen = openPathname === pathname;

  const setDrawerOpen = React.useCallback(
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
    if (!drawerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenPathname(null);
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [drawerOpen]);

  const displayName =
    (typeof user?.user_metadata?.display_name === 'string' &&
      user.user_metadata.display_name.trim()) ||
    user?.email?.split('@')[0] ||
    'Member';

  const renderNavLinks = (onNavigate?: () => void) => (
    <div className="flex flex-1 flex-col justify-between overflow-y-auto px-3 py-4">
      <div className="space-y-6">
        <div>
          <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Workspace
          </p>
          <nav aria-label="Workspace navigation" className="space-y-1">
            {WORKSPACE_NAV.map((item) => {
              const Icon = item.icon;
              const isActive =
                pathname === item.href ||
                (item.href !== '/' && pathname?.startsWith(`${item.href}/`));
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'flex min-h-[40px] items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isActive
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  )}
                >
                  <Icon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      isActive ? 'text-primary' : 'text-muted-foreground'
                    )}
                    aria-hidden="true"
                  />
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>

        <div>
          <p className="px-3 pb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Account
          </p>
          <nav aria-label="Account navigation" className="space-y-1">
            {SECONDARY_NAV.map((item) => {
              const Icon = item.icon;
              const isActive = pathname === item.href;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  onClick={onNavigate}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(
                    'flex min-h-[40px] items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isActive
                      ? 'bg-secondary text-foreground'
                      : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
                  )}
                >
                  <Icon
                    className={cn(
                      'h-4 w-4 shrink-0',
                      isActive ? 'text-primary' : 'text-muted-foreground'
                    )}
                    aria-hidden="true"
                  />
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            })}
          </nav>
        </div>
      </div>

      {user && (
        <div className="mt-6 border-t border-border pt-4">
          <Link
            href="/profile"
            onClick={onNavigate}
            className="flex items-center gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-secondary"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-foreground text-xs font-semibold text-background">
              {getUserInitials(displayName, user.email)}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-foreground">{displayName}</p>
              {user.email && (
                <p className="truncate text-xs text-muted-foreground">{user.email}</p>
              )}
            </div>
          </Link>
        </div>
      )}
    </div>
  );

  return (
    <div className="min-h-screen bg-background lg:grid lg:grid-cols-[248px_minmax(0,1fr)]">
      {/* Desktop Sidebar */}
      <aside className="hidden border-r border-border bg-surface-subtle lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col">
        <div className="flex h-16 items-center border-b border-border px-5">
          <BrandWordmark href="/" />
        </div>
        {renderNavLinks()}
      </aside>

      {/* Mobile Navigation Drawer */}
      {drawerOpen && (
        <div
          className="fixed inset-0 z-50 flex bg-black/50 backdrop-blur-[2px] lg:hidden"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setDrawerOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Workspace navigation"
            className="flex h-full w-72 max-w-[85vw] flex-col border-r border-border bg-background shadow-2xl"
          >
            <div className="flex h-16 items-center justify-between border-b border-border px-5">
              <BrandWordmark href="/" />
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close navigation menu"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            {renderNavLinks(() => setDrawerOpen(false))}
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-col">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-4 border-b border-border/80 bg-background/90 px-4 backdrop-blur-md sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open navigation menu"
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <Link
                href="/dashboard"
                className="hidden text-muted-foreground transition-colors hover:text-foreground sm:inline"
              >
                Workspace
              </Link>
              <span className="hidden text-muted-foreground/50 sm:inline" aria-hidden="true">
                /
              </span>
              <span className="truncate font-display font-semibold text-foreground">{title}</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {action && <div className="hidden sm:block">{action}</div>}
            <ThemeToggle />
            <AccountMenu />
          </div>
        </header>

        <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
          {(subtitle || action) && (
            <div className="mb-8 flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-1">
                <h1 className="font-display text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
                  {title}
                </h1>
                {subtitle && (
                  <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
                    {subtitle}
                  </p>
                )}
              </div>
              {action && <div className="sm:hidden">{action}</div>}
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
