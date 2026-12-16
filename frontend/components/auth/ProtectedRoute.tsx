'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/lib/auth/auth-context';

export function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading, isPasswordRecovery } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading) {
      if (!user) {
        router.replace('/auth/login');
      } else if (isPasswordRecovery) {
        router.replace('/auth/reset-password');
      }
    }
  }, [isPasswordRecovery, loading, router, user]);

  if (loading) {
    return (
      <main
        id="main-content"
        className="flex min-h-screen flex-col items-center justify-center bg-background px-4"
        aria-busy="true"
      >
        <div
          className="h-7 w-7 animate-spin rounded-full border-2 border-border border-t-primary"
          aria-hidden="true"
        />
        <p className="mt-3 text-sm text-muted-foreground">Loading your workspace...</p>
      </main>
    );
  }

  if (!user || isPasswordRecovery) {
    return null;
  }

  return <>{children}</>;
}
