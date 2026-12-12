'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { ArrowRight, CheckCircle2, Loader2, MailCheck, RefreshCw } from 'lucide-react';
import { useAuth } from '@/components/AuthContext';
import AuthShell from '@/components/app/AuthShell';
import { FormError } from '@/components/app/FormError';
import { GoogleAuthButton } from '@/components/app/GoogleAuthButton';
import { friendlyAuthError, type FriendlyError } from '@/lib/authErrors';

export default function SignupPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [dob, setDob] = useState('');
  const [error, setError] = useState<FriendlyError | null>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [resendLoading, setResendLoading] = useState(false);
  const [resendNotice, setResendNotice] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [verified, setVerified] = useState(false);
  const [waitExpired, setWaitExpired] = useState(false);
  const router = useRouter();
  const { user } = useAuth();

  // If already logged in, redirect (in an effect — never navigate during render)
  useEffect(() => {
    if (user) router.replace('/dashboard');
  }, [user, router]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  // The verification link is often opened on another device (e.g. a phone),
  // which signs in only that device. While this screen waits, quietly retry
  // signing in with the password just entered: Supabase refuses with
  // "email not confirmed" until the link is clicked anywhere, then succeeds,
  // and this device moves to the dashboard too.
  useEffect(() => {
    if (!success) return;

    const POLL_MS = 20_000; // stays well under Supabase's sign-in rate limit
    const MIN_GAP_MS = 5_000;
    const GIVE_UP_MS = 30 * 60_000;
    const startedAt = Date.now();
    const signInEmail = email.trim();
    let stopped = false;
    let inFlight = false;
    let lastCheck = 0;

    const check = async () => {
      if (stopped || inFlight || document.visibilityState !== 'visible') return;
      if (Date.now() - startedAt > GIVE_UP_MS) {
        stopped = true;
        setWaitExpired(true);
        return;
      }
      if (Date.now() - lastCheck < MIN_GAP_MS) return;

      inFlight = true;
      lastCheck = Date.now();
      const { data, error } = await supabase.auth
        .signInWithPassword({ email: signInEmail, password })
        .catch((err) => ({ data: null, error: err }));
      inFlight = false;
      if (stopped) return;

      if (!error && data?.session) {
        stopped = true;
        setVerified(true);
        router.replace('/dashboard');
        return;
      }
      const code = (error as { code?: string } | null)?.code;
      const stillWaiting =
        code === 'email_not_confirmed' ||
        /email not confirmed/i.test(error?.message ?? '') ||
        code === 'over_request_rate_limit' ||
        error?.status === 429 ||
        error?.name === 'AuthRetryableFetchError';
      if (!stillWaiting) {
        // Something else went wrong (e.g. password changed): stop and let them sign in by hand.
        stopped = true;
        setWaitExpired(true);
      }
    };

    const interval = setInterval(check, POLL_MS);
    // Coming back to this tab after clicking the link elsewhere checks right away.
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      clearInterval(interval);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [success, email, password, router]);

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      setError({ message: "The two passwords don't match. Re-type the second one so they're identical." });
      return;
    }
    if (!dob) {
      setError({ message: 'Add your date of birth to continue.' });
      return;
    }

    setLoading(true);
    setError(null);
    setResendNotice(null);

    try {
      const redirectTo =
        typeof window !== 'undefined' ? `${window.location.origin}/auth/callback?next=%2Fdashboard` : undefined;
      const { error } = await supabase.auth.signUp({
        email: email.trim(),
        password,
        options: {
          emailRedirectTo: redirectTo,
          data: {
            dob: dob
          }
        }
      });

      if (error) {
        setError(friendlyAuthError(error, 'signup', { email: email.trim() }));
        setLoading(false);
      } else {
        setSuccess(true);
        setCooldown(60);
        setLoading(false);
      }
    } catch (err) {
      setError(friendlyAuthError(err, 'signup'));
      setLoading(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0 || resendLoading) return;
    setResendLoading(true);
    setError(null);
    setResendNotice(null);

    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}/auth/callback?next=%2Fdashboard` : undefined;
    const { error } = await supabase.auth
      .resend({
        type: 'signup',
        email: email.trim(),
        options: {
          emailRedirectTo: redirectTo,
        },
      })
      .catch((err) => ({ error: err }));

    if (error) {
      setError(friendlyAuthError(error, 'resend', { email: email.trim() }));
    } else {
      setResendNotice(`A new verification link was sent to ${email.trim()}. Links from earlier emails no longer work.`);
      setCooldown(60);
    }
    setResendLoading(false);
  };

  if (user) return null;

  const mismatch = confirmPassword.length > 0 && password !== confirmPassword;

  return (
    <AuthShell
      eyebrow="create account"
      title={success ? 'Check your email.' : 'Start with the noise.'}
      description={
        success
          ? undefined
          : 'Create a workspace and turn the feedback you already have into work your team can ship.'
      }
      topRight={
        <>
          Have an account?{' '}
          <Link href="/login" className="link">
            Sign in
          </Link>
        </>
      }
    >
      <FormError error={error} />

      {success && verified ? (
        <div role="status" className="alert alert-success">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>Email verified. Taking you to your dashboard…</p>
        </div>
      ) : success ? (
        <div className="space-y-4">
          <div role="status" className="alert alert-success">
            <MailCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <p>
              We sent a verification link to <strong className="font-semibold">{email}</strong>. Click it to confirm
              your address and we&apos;ll take you straight to your dashboard.
            </p>
          </div>
          {waitExpired ? (
            <p className="text-[13.5px] text-ink-2">
              Already clicked the link?{' '}
              <Link href="/login" className="link">
                Sign in
              </Link>{' '}
              to continue.
            </p>
          ) : (
            <p className="flex items-center gap-2 text-[13.5px] text-ink-2" aria-live="polite">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-ink-3" aria-hidden />
              Waiting for verification. Opening the link on your phone works too: this page will continue on its own.
            </p>
          )}
          {resendNotice && (
            <div role="status" className="alert alert-info">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
              <p>{resendNotice}</p>
            </div>
          )}
          <button
            type="button"
            onClick={handleResend}
            disabled={resendLoading || cooldown > 0}
            className="btn btn-secondary btn-lg w-full"
          >
            {resendLoading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCw className="h-4 w-4" aria-hidden />}
            {resendLoading
              ? 'Sending new link…'
              : cooldown > 0
              ? `Resend link in ${cooldown}s`
              : 'Resend verification email'}
          </button>
        </div>
      ) : (
        <>
          <div className="space-y-5">
            <GoogleAuthButton label="Sign up with Google" disabled={loading} onError={setError} />

            <div className="relative flex items-center py-1" aria-hidden>
              <div className="flex-1 border-t border-line" />
              <span className="px-3 font-mono text-[11.5px] uppercase tracking-wider text-ink-3">or</span>
              <div className="flex-1 border-t border-line" />
            </div>
          </div>

          <form className="mt-5 space-y-5" onSubmit={handleSignup}>
            <div>
              <label htmlFor="email" className="field-label">
                Email
              </label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="field"
                placeholder="name@company.com"
              />
            </div>

            <div>
              <label htmlFor="dob" className="field-label">
                Date of birth
              </label>
              <input
                id="dob"
                type="date"
                autoComplete="bday"
                required
                value={dob}
                onChange={(e) => setDob(e.target.value)}
                className="field"
              />
            </div>

            <div className="grid gap-5 sm:grid-cols-2">
              <div>
                <label htmlFor="password" className="field-label">
                  Password
                </label>
                <input
                  id="password"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="field"
                />
              </div>
              <div>
                <label htmlFor="confirm" className="field-label">
                  Confirm password
                </label>
                <input
                  id="confirm"
                  type="password"
                  autoComplete="new-password"
                  required
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  aria-invalid={mismatch}
                  aria-describedby={mismatch ? 'confirm-hint' : undefined}
                  className="field"
                />
              </div>
            </div>
            {mismatch && (
              <p id="confirm-hint" className="-mt-2 text-[12.5px] font-medium text-danger">
                The passwords don&apos;t match yet.
              </p>
            )}

            <button type="submit" disabled={loading} className="btn btn-primary btn-lg mt-2 w-full">
              {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {loading ? 'Creating account…' : 'Create account'}
              {!loading && <ArrowRight className="arrow h-4 w-4" aria-hidden />}
            </button>
          </form>

          <p className="mt-8 text-[14px] text-ink-2">
            Already have an account?{' '}
            <Link href="/login" className="link">
              Sign in
            </Link>
          </p>
        </>
      )}
    </AuthShell>
  );
}
