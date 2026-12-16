'use client';

import Link from 'next/link';
import { FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { AuthShell } from '@/components/auth/AuthShell';
import { useAuth } from '@/lib/auth/auth-context';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ForgotPasswordPage() {
  const { configured, loading, resetPasswordForEmail } = useAuth();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);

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
        <p className="mt-3 text-sm text-muted-foreground">Loading...</p>
      </main>
    );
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

    setSubmitting(true);
    setError(null);

    try {
      const result = await resetPasswordForEmail(trimmedEmail);
      if (result.error) {
        setError(result.error);
      } else {
        setSubmitted(true);
      }
    } catch {
      setError('An unexpected error occurred. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Reset your password"
      description="Enter your account email and we will send a single-use recovery link."
      footer={
        <p>
          Remembered your password?{' '}
          <Link
            href="/auth/login"
            className="font-medium text-primary underline-offset-4 hover:underline"
          >
            Back to sign in
          </Link>
        </p>
      }
    >
      {!configured && (
        <div className="mb-5">
          <StatusBanner tone="warning">
            Authentication is not configured in this environment.
          </StatusBanner>
        </div>
      )}

      {submitted ? (
        <div className="space-y-5">
          <StatusBanner tone="success" title="Check your email" role="status">
            If an account exists for that email address, a password reset link has been sent. Open
            the link from your inbox to set a new password.
          </StatusBanner>

          <div className="flex flex-col gap-2.5">
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => {
                setSubmitted(false);
                setError(null);
              }}
            >
              Send another link
            </Button>
            <Button asChild className="w-full">
              <Link href="/auth/login">Return to sign in</Link>
            </Button>
          </div>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={handleSubmit} noValidate>
          <div className="space-y-1.5">
            <label className="block text-sm font-medium text-foreground" htmlFor="forgot-email">
              Email address
            </label>
            <Input
              id="forgot-email"
              type="email"
              autoComplete="email"
              value={email}
              disabled={!configured || submitting}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? 'forgot-error' : undefined}
              onChange={(event) => {
                setEmail(event.target.value);
                if (error) setError(null);
              }}
              placeholder="name@example.com"
              required
            />
          </div>

          {error && (
            <StatusBanner tone="error" role="alert">
              <span id="forgot-error">{error}</span>
            </StatusBanner>
          )}

          <Button
            className="w-full"
            size="lg"
            type="submit"
            disabled={!configured || submitting}
            isLoading={submitting}
          >
            {submitting ? 'Sending reset link...' : 'Send reset link'}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
