'use client';

import * as React from 'react';
import { useTheme } from 'next-themes';
import { cn } from '@/lib/utils';

const emptySubscribe = () => () => {};

export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const mounted = React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );

  const isDark = mounted && resolvedTheme === 'dark';

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isDark}
      aria-label={isDark ? 'Dark mode enabled. Switch to light theme' : 'Light mode enabled. Switch to dark theme'}
      title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      className={cn(
        'relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        isDark
          ? 'border-primary/40 bg-primary'
          : 'border-border bg-secondary hover:bg-secondary/80',
        className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none block h-[18px] w-[18px] rounded-full bg-background shadow-sm transition-transform duration-200',
          mounted ? (isDark ? 'translate-x-[22px]' : 'translate-x-0.5') : 'translate-x-0.5 opacity-0'
        )}
      />
    </button>
  );
}
