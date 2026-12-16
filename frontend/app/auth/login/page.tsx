'use client';

import Link from 'next/link';
import { FormEvent, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { AuthShell } from '@/components/auth/AuthShell';
import { useAuth } from '@/lib/auth/auth-context';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function LoginPage() {
  const router = useRouter();
  const { configured, loading, user, isPasswordRecovery, signIn } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!loading && user) {
      if (isPasswordRecovery) {
        router.replace('/auth/reset-password');
      } else {
        router.replace('/dashboard');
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
        <p className="mt-3 text-sm text-muted-foreground">Loading session...</p>
      </main>
    );
  }

  if (user) {
    return null;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Please enter your email address.');
      return;
    }
    if (!EMAIL_REGEX.test(trimmedEmail)) {
      setError('Please enter a valid email address.');
      return;
    }
    if (!password) {
      setError('Please enter your password.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const result = await signIn(trimmedEmail, password);
      if (result.error) {
        setError(result.error);
        setSubmitting(false);
      } else {
        router.push('/dashboard');
      }
    } catch {
      setError('An unexpected error occurred while signing in. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Sign in"
      description="Access your saved resume analyses, JDxR comparisons, and career workspace."
      footer={
        <p>
          New to AI Career Advisor?{' '}
          <Link
            href="/auth/signup"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Create an account
          </Link>
        </p>
      }
    >
      {!configured && (
        <div className="mb-5">
          <StatusBanner tone="warning">
            Authentication is not configured in this environment. Set Supabase environment variables
            to enable sign-in.
          </StatusBanner>
        </div>
      )}

      <form className="space-y-4" onSubmit={handleSubmit} noValidate>
        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="login-email">
            Email address
          </label>
          <Input
            id="login-email"
            type="email"
            autoComplete="email"
            value={email}
            disabled={!configured || submitting}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'login-error' : undefined}
            onChange={(event) => {
              setEmail(event.target.value);
              if (error) setError(null);
            }}
            placeholder="name@example.com"
            required
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="block text-sm font-medium text-foreground" htmlFor="login-password">
              Password
            </label>
            <Link
              href="/auth/forgot-password"
              className="text-xs font-medium text-primary underline-offset-4 hover:underline"
            >
              Forgot password?
            </Link>
          </div>
          <div className="relative">
            <Input
              id="login-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'login-error' : undefined}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Enter your password"
              className="pr-10"
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {error && (
          <StatusBanner tone="error" role="alert">
            <span id="login-error">{error}</span>
          </StatusBanner>
        )}

        <Button
          className="w-full"
          size="lg"
          type="submit"
          disabled={!configured || submitting}
          isLoading={submitting}
        >
          {submitting ? 'Signing in...' : 'Sign in'}
        </Button>
      </form>
    </AuthShell>
  );
}
