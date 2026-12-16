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

export default function SignupPage() {
  const router = useRouter();
  const { configured, loading, user, isPasswordRecovery, signUp } = useAuth();
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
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

    const trimmedName = displayName.trim();
    if (trimmedName.length > 200) {
      setError('Display name cannot exceed 200 characters.');
      return;
    }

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
      setError('Please enter a password.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters long.');
      return;
    }
    if (!confirmPassword) {
      setError('Please confirm your password.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match. Please verify and try again.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setMessage(null);

    try {
      const result = await signUp(trimmedEmail, password, trimmedName || undefined);
      if (result.error) {
        setError(result.error);
        setSubmitting(false);
      } else if (result.requiresEmailConfirmation) {
        setMessage(
          'Account created. Check your email to confirm your address, then sign in.'
        );
        setSubmitting(false);
      } else {
        router.push('/dashboard');
      }
    } catch {
      setError('An unexpected error occurred while creating your account. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Create an account"
      description="Persist resume analyses, compare roles with JDxR, and keep your career history private."
      footer={
        <p>
          Already have an account?{' '}
          <Link
            href="/auth/login"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Sign in
          </Link>
        </p>
      }
    >
      {!configured && (
        <div className="mb-5">
          <StatusBanner tone="warning">
            Authentication is not configured in this environment. Set Supabase environment variables
            to enable account registration.
          </StatusBanner>
        </div>
      )}

      <form className="space-y-4" onSubmit={handleSubmit} noValidate>
        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="signup-name">
            Display name <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id="signup-name"
            type="text"
            autoComplete="name"
            value={displayName}
            maxLength={200}
            disabled={!configured || submitting}
            onChange={(event) => {
              setDisplayName(event.target.value);
              if (error) setError(null);
            }}
            placeholder="How you would like to be addressed"
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="signup-email">
            Email address
          </label>
          <Input
            id="signup-email"
            type="email"
            autoComplete="email"
            value={email}
            disabled={!configured || submitting}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'signup-error' : undefined}
            onChange={(event) => {
              setEmail(event.target.value);
              if (error) setError(null);
            }}
            placeholder="name@example.com"
            required
          />
        </div>

        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="signup-password">
            Password
          </label>
          <div className="relative">
            <Input
              id="signup-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'signup-error' : 'password-hint'}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="At least 6 characters"
              className="pr-10"
              required
              minLength={6}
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
          <p id="password-hint" className="text-xs text-muted-foreground">
            Minimum 6 characters. Managed securely by Supabase Auth.
          </p>
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-sm font-medium text-foreground"
            htmlFor="signup-confirm-password"
          >
            Confirm password
          </label>
          <div className="relative">
            <Input
              id="signup-confirm-password"
              type={showConfirmPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassword}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error || (confirmPassword && password !== confirmPassword))}
              aria-describedby={error ? 'signup-error' : undefined}
              onChange={(event) => {
                setConfirmPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Repeat your password"
              className="pr-10"
              required
              minLength={6}
            />
            <button
              type="button"
              onClick={() => setShowConfirmPassword((prev) => !prev)}
              aria-label={
                showConfirmPassword ? 'Hide confirmation password' : 'Show confirmation password'
              }
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {showConfirmPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Eye className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </div>
          {confirmPassword && password !== confirmPassword && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              Passwords do not match yet.
            </p>
          )}
        </div>

        {error && (
          <StatusBanner tone="error" role="alert">
            <span id="signup-error">{error}</span>
          </StatusBanner>
        )}

        {message && (
          <StatusBanner tone="success" role="status">
            {message}
          </StatusBanner>
        )}

        <Button
          className="w-full"
          size="lg"
          type="submit"
          disabled={!configured || submitting}
          isLoading={submitting}
        >
          {submitting ? 'Creating account...' : 'Create account'}
        </Button>
      </form>
    </AuthShell>
  );
}
