'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Eye, EyeOff, LogOut, Monitor, Moon, Sun } from 'lucide-react';
import { useTheme } from 'next-themes';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { AppShell } from '@/components/layout/AppShell';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { StatusBanner } from '@/components/ui/status-banner';
import { useAuth } from '@/lib/auth/auth-context';
import { authenticatedApiRequest } from '@/lib/api/api-client';
import { cn } from '@/lib/utils';

const emptySubscribe = () => () => {};

function ProfileContent() {
  const router = useRouter();
  const { user, signOut, updatePassword } = useAuth();
  const { theme, setTheme } = useTheme();
  const mounted = React.useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false
  );

  // Display name state
  const [displayName, setDisplayName] = React.useState('');
  const [savingProfile, setSavingProfile] = React.useState(false);
  const [profileMessage, setProfileMessage] = React.useState<string | null>(null);
  const [profileError, setProfileError] = React.useState<string | null>(null);

  // Password change state
  const [newPassword, setNewPassword] = React.useState('');
  const [confirmPassword, setConfirmPassword] = React.useState('');
  const [showNewPassword, setShowNewPassword] = React.useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = React.useState(false);
  const [updatingPassword, setUpdatingPassword] = React.useState(false);
  const [passwordMessage, setPasswordMessage] = React.useState<string | null>(null);
  const [passwordError, setPasswordError] = React.useState<string | null>(null);

  // Sign-out state
  const [signingOut, setSigningOut] = React.useState(false);

  React.useEffect(() => {
    let active = true;

    async function loadProfile() {
      const fallbackName =
        typeof user?.user_metadata?.display_name === 'string'
          ? user.user_metadata.display_name
          : '';
      if (fallbackName) setDisplayName(fallbackName);

      try {
        const data = await authenticatedApiRequest<{ display_name?: string | null }>(
          '/api/v1/profile'
        );
        if (active && typeof data?.display_name === 'string') {
          setDisplayName(data.display_name);
        }
      } catch {
        // Keep metadata fallback when backend API is offline
      }
    }

    if (user) {
      void loadProfile();
    }

    return () => {
      active = false;
    };
  }, [user]);

  async function handleSaveProfile(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingProfile) return;

    const trimmed = displayName.trim();
    if (trimmed.length > 200) {
      setProfileError('Display name cannot exceed 200 characters.');
      return;
    }

    setSavingProfile(true);
    setProfileError(null);
    setProfileMessage(null);

    try {
      await authenticatedApiRequest('/api/v1/profile', {
        method: 'PATCH',
        body: JSON.stringify({ display_name: trimmed || null }),
      });

      setProfileMessage('Profile settings updated.');
    } catch (error) {
      setProfileError(
        error instanceof Error ? error.message : 'Unable to update display name right now.'
      );
    } finally {
      setSavingProfile(false);
    }
  }

  async function handleUpdatePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (updatingPassword) return;

    setPasswordError(null);
    setPasswordMessage(null);

    if (!newPassword || newPassword.length < 6) {
      setPasswordError('New password must be at least 6 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('Passwords do not match.');
      return;
    }

    setUpdatingPassword(true);

    try {
      const result = await updatePassword(newPassword);
      if (result.error) {
        setPasswordError(result.error);
      } else {
        setPasswordMessage('Your password has been updated.');
        setNewPassword('');
        setConfirmPassword('');
      }
    } catch {
      setPasswordError('An unexpected error occurred while updating your password.');
    } finally {
      setUpdatingPassword(false);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
      router.replace('/');
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <AppShell
      title="Profile & Settings"
      subtitle="Manage your account identity, appearance preference, and password security."
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left Column: Account & Password */}
        <div className="space-y-6 lg:col-span-7">
          <Card>
            <CardHeader className="border-b border-border pb-4">
              <CardTitle>Account Identity</CardTitle>
              <CardDescription>
                Your primary authentication email is managed by Supabase Auth.
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-6">
              <form className="space-y-4" onSubmit={handleSaveProfile} noValidate>
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-foreground" htmlFor="profile-email">
                    Email address
                  </label>
                  <Input
                    id="profile-email"
                    type="email"
                    value={user?.email || ''}
                    disabled
                    readOnly
                    className="bg-surface-subtle text-muted-foreground"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-foreground" htmlFor="profile-name">
                    Display name
                  </label>
                  <Input
                    id="profile-name"
                    type="text"
                    value={displayName}
                    maxLength={200}
                    onChange={(event) => {
                      setDisplayName(event.target.value);
                      if (profileError) setProfileError(null);
                      if (profileMessage) setProfileMessage(null);
                    }}
                    placeholder="Your preferred name"
                  />
                </div>

                {profileError && <StatusBanner tone="error">{profileError}</StatusBanner>}
                {profileMessage && <StatusBanner tone="success">{profileMessage}</StatusBanner>}

                <div className="pt-1">
                  <Button type="submit" isLoading={savingProfile} disabled={savingProfile}>
                    {savingProfile ? 'Saving changes...' : 'Save profile'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border pb-4">
              <CardTitle>Password &amp; Security</CardTitle>
              <CardDescription>
                Choose a strong password of at least 6 characters for your account.
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-6">
              <form className="space-y-4" onSubmit={handleUpdatePassword} noValidate>
                <div className="space-y-1.5">
                  <label className="block text-sm font-medium text-foreground" htmlFor="new-password">
                    New password
                  </label>
                  <div className="relative">
                    <Input
                      id="new-password"
                      type={showNewPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={newPassword}
                      onChange={(event) => {
                        setNewPassword(event.target.value);
                        if (passwordError) setPasswordError(null);
                        if (passwordMessage) setPasswordMessage(null);
                      }}
                      placeholder="At least 6 characters"
                      className="pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPassword((prev) => !prev)}
                      aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {showNewPassword ? (
                        <EyeOff className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Eye className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    className="block text-sm font-medium text-foreground"
                    htmlFor="confirm-new-password"
                  >
                    Confirm new password
                  </label>
                  <div className="relative">
                    <Input
                      id="confirm-new-password"
                      type={showConfirmPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(event) => {
                        setConfirmPassword(event.target.value);
                        if (passwordError) setPasswordError(null);
                        if (passwordMessage) setPasswordMessage(null);
                      }}
                      placeholder="Repeat new password"
                      className="pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword((prev) => !prev)}
                      aria-label={
                        showConfirmPassword ? 'Hide confirmation password' : 'Show confirmation password'
                      }
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {showConfirmPassword ? (
                        <EyeOff className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Eye className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {passwordError && <StatusBanner tone="error">{passwordError}</StatusBanner>}
                {passwordMessage && <StatusBanner tone="success">{passwordMessage}</StatusBanner>}

                <div className="pt-1">
                  <Button
                    type="submit"
                    variant="outline"
                    isLoading={updatingPassword}
                    disabled={updatingPassword}
                  >
                    {updatingPassword ? 'Updating password...' : 'Update password'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        </div>

        {/* Right Column: Appearance & Session */}
        <div className="space-y-6 lg:col-span-5">
          <Card>
            <CardHeader className="border-b border-border pb-4">
              <CardTitle>Appearance</CardTitle>
              <CardDescription>
                Choose how AI Career Advisor looks on this device.
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-6">
              <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Color theme">
                {[
                  { id: 'light', label: 'Light', icon: Sun },
                  { id: 'dark', label: 'Dark', icon: Moon },
                  { id: 'system', label: 'System', icon: Monitor },
                ].map((option) => {
                  const Icon = option.icon;
                  const active = mounted && theme === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setTheme(option.id)}
                      className={cn(
                        'flex min-h-[44px] flex-col items-center justify-center gap-1.5 rounded-xl border px-3 py-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        active
                          ? 'border-primary bg-accent text-foreground'
                          : 'border-border bg-card text-muted-foreground hover:bg-secondary hover:text-foreground'
                      )}
                    >
                      <Icon className="h-4 w-4" aria-hidden="true" />
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="border-b border-border pb-4">
              <CardTitle>Session</CardTitle>
              <CardDescription>
                Signing out clears cached local resume state from this browser.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 pt-6">
              <div className="rounded-xl border border-border bg-surface-subtle p-4 text-xs leading-relaxed text-muted-foreground">
                <p className="font-medium text-foreground">Signed-in User ID</p>
                <p className="mt-1 break-all font-mono">{user?.id}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={handleSignOut}
                isLoading={signingOut}
                disabled={signingOut}
                className="w-full text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                {signingOut ? 'Signing out...' : 'Sign out'}
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
    </AppShell>
  );
}

export default function ProfilePage() {
  return (
    <ProtectedRoute>
      <ProfileContent />
    </ProtectedRoute>
  );
}
