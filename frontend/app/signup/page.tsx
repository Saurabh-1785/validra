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
      setResendNotice(`A new verification email and code were sent to ${email.trim()}.`);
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

      {success ? (
        <div className="space-y-4">
          <div role="status" className="alert alert-success">
            <MailCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <p>
              We sent a verification email to <strong className="font-semibold">{email}</strong>. Click the link in it, or
              enter the 6-digit code if you received one.
            </p>
          </div>
          {resendNotice && (
            <div role="status" className="alert alert-info">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
              <p>{resendNotice}</p>
            </div>
          )}
          <Link href={`/verify-otp?email=${encodeURIComponent(email.trim())}`} className="btn btn-primary btn-lg w-full">
            Enter verification code <ArrowRight className="arrow h-4 w-4" aria-hidden />
          </Link>
          <button
            type="button"
            onClick={handleResend}
            disabled={resendLoading || cooldown > 0}
            className="btn btn-secondary btn-lg w-full"
          >
            {resendLoading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCw className="h-4 w-4" aria-hidden />}
            {resendLoading
              ? 'Sending new code…'
              : cooldown > 0
              ? `Resend code in ${cooldown}s`
              : 'Resend code'}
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
