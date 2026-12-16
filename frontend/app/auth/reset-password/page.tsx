'use client';

import Link from 'next/link';
import { FormEvent, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { AuthShell } from '@/components/auth/AuthShell';
import { useAuth } from '@/lib/auth/auth-context';

const emptySubscribe = () => () => {};

function getRecoveryUrlError(): string | null {
  if (typeof window === 'undefined') return null;
  const searchParams = new URLSearchParams(window.location.search);
  const hash = window.location.hash.startsWith('#')
    ? window.location.hash.substring(1)
    : window.location.hash;
  const hashParams = new URLSearchParams(hash);

  const errorParam = searchParams.get('error') || hashParams.get('error');
  const errorCode = searchParams.get('error_code') || hashParams.get('error_code');
  const errorDesc = searchParams.get('error_description') || hashParams.get('error_description');

  if (errorParam || errorCode) {
    if (/expired/i.test(errorCode || '') || /expired/i.test(errorDesc || '')) {
      return 'This password reset link has expired. Please request a new one.';
    }
    return 'This password reset link is invalid or has expired. Please request a new one.';
  }
  return null;
}

export default function ResetPasswordPage() {
  const router = useRouter();
  const { configured, loading, user, isPasswordRecovery, updatePassword } = useAuth();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const urlError = useSyncExternalStore(emptySubscribe, getRecoveryUrlError, () => null);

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
        <p className="mt-3 text-sm text-muted-foreground">Verifying recovery link...</p>
      </main>
    );
  }

  const hasValidRecoverySession = Boolean(user || isPasswordRecovery);
  const isInvalid = Boolean(urlError) || !hasValidRecoverySession;

  if (isInvalid && !success) {
    return (
      <AuthShell
        title="Invalid or expired link"
        description={urlError || 'This password reset link is invalid or has expired.'}
        footer={
          <Link
            href="/auth/login"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Back to sign in
          </Link>
        }
      >
        <div className="space-y-5">
          <StatusBanner tone="warning">
            For your security, password reset links are time-limited and single-use. Request a fresh
            recovery link to continue.
          </StatusBanner>
          <Button asChild size="lg" className="w-full">
            <Link href="/auth/forgot-password">Request new reset link</Link>
          </Button>
        </div>
      </AuthShell>
    );
  }

  if (success) {
    return (
      <AuthShell
        title="Password updated"
        description="Your new password is active. Continue to your workspace."
      >
        <div className="space-y-5">
          <StatusBanner tone="success" role="status">
            Your account password has been updated successfully.
          </StatusBanner>
          <div className="flex flex-col gap-2.5">
            <Button size="lg" className="w-full" onClick={() => router.push('/profile')}>
              Continue to Profile
            </Button>
            <Button asChild variant="outline" size="lg" className="w-full">
              <Link href="/dashboard">Go to Dashboard</Link>
            </Button>
          </div>
        </div>
      </AuthShell>
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    if (!password) {
      setError('Please enter a new password.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters long.');
      return;
    }
    if (!confirmPassword) {
      setError('Please confirm your new password.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match. Please verify and try again.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const result = await updatePassword(password);
      if (result.error) {
        setError(result.error);
        setSubmitting(false);
      } else {
        setSuccess(true);
        setSubmitting(false);
      }
    } catch {
      setError('An unexpected error occurred while resetting your password. Please try again.');
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Set a new password"
      description="Choose a new password for your AI Career Advisor account."
      footer={
        <Link
          href="/auth/login"
          className="font-medium text-primary underline-offset-4 hover:underline"
        >
          Back to sign in
        </Link>
      }
    >
      {!configured && (
        <div className="mb-5">
          <StatusBanner tone="warning">
            Authentication is not configured in this environment.
          </StatusBanner>
        </div>
      )}

      <form className="space-y-4" onSubmit={handleSubmit} noValidate>
        <div className="space-y-1.5">
          <label className="block text-sm font-medium text-foreground" htmlFor="reset-password">
            New password
          </label>
          <div className="relative">
            <Input
              id="reset-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'reset-error' : 'reset-password-hint'}
              onChange={(event) => {
                setPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="At least 6 characters"
              className="pr-10"
              minLength={6}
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
          <p id="reset-password-hint" className="text-xs text-muted-foreground">
            Minimum 6 characters.
          </p>
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-sm font-medium text-foreground"
            htmlFor="reset-confirm-password"
          >
            Confirm new password
          </label>
          <div className="relative">
            <Input
              id="reset-confirm-password"
              type={showConfirmPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={confirmPassword}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error || (confirmPassword && password !== confirmPassword))}
              aria-describedby={error ? 'reset-error' : undefined}
              onChange={(event) => {
                setConfirmPassword(event.target.value);
                if (error) setError(null);
              }}
              placeholder="Repeat your new password"
              className="pr-10"
              minLength={6}
              required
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
            <span id="reset-error">{error}</span>
          </StatusBanner>
        )}

        <Button
          className="w-full"
          size="lg"
          type="submit"
          disabled={!configured || submitting}
          isLoading={submitting}
        >
          {submitting ? 'Updating password...' : 'Update password'}
        </Button>
      </form>
    </AuthShell>
  );
}
