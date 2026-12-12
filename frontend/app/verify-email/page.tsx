'use client';

import React, { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import { ArrowRight, Loader2, CheckCircle2, MailCheck, RefreshCw } from 'lucide-react';
import { useAuth } from '@/components/AuthContext';
import AuthShell from '@/components/app/AuthShell';
import { LoadingState } from '@/components/app/primitives';
import { FormError } from '@/components/app/FormError';
import { friendlyAuthError, type FriendlyError } from '@/lib/authErrors';

/**
 * Shown when someone needs to confirm their email (e.g. they tried to sign in
 * before clicking the link). Verification happens only through the link in
 * the email, which lands on /auth/callback and then the dashboard.
 */
function VerifyEmailContent() {
  const [error, setError] = useState<FriendlyError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resendLoading, setResendLoading] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const searchParams = useSearchParams();
  const email = searchParams.get('email');
  const router = useRouter();
  const { user } = useAuth();

  // Verified in another tab: the session syncs here, so go straight in.
  useEffect(() => {
    if (user) router.replace('/dashboard');
  }, [user, router]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  if (!email) {
    return (
      <AuthShell
        eyebrow="verify email"
        title="This link is incomplete."
        description="We couldn't tell which email to verify. Sign up again and we'll send a fresh verification link."
      >
        <Link href="/signup" className="btn btn-primary btn-lg w-full">
          Back to sign up <ArrowRight className="arrow h-4 w-4" aria-hidden />
        </Link>
      </AuthShell>
    );
  }

  const handleResend = async () => {
    if (cooldown > 0 || resendLoading) return;
    setResendLoading(true);
    setError(null);
    setNotice(null);

    const redirectTo =
      typeof window !== 'undefined' ? `${window.location.origin}/auth/callback?next=%2Fdashboard` : undefined;
    const { error } = await supabase.auth
      .resend({
        type: 'signup',
        email,
        options: {
          emailRedirectTo: redirectTo,
        },
      })
      .catch((err) => ({ error: err }));

    if (error) {
      setError(friendlyAuthError(error, 'resend', { email }));
    } else {
      setNotice('A new verification link is on its way. Links from earlier emails no longer work.');
      setCooldown(60);
    }
    setResendLoading(false);
  };

  return (
    <AuthShell
      eyebrow="verify email"
      title="Check your email."
      description={
        <>
          We sent a verification link to <strong className="font-semibold text-ink">{email}</strong>.
        </>
      }
    >
      <FormError error={error} />
      {notice && (
        <div role="status" className="alert alert-success mb-6">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>{notice}</p>
        </div>
      )}

      <div className="space-y-4">
        <div role="status" className="alert alert-info">
          <MailCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>Click the link in that email to confirm your address. We&apos;ll take you straight to your dashboard.</p>
        </div>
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

      <p className="mt-8 text-[14px] text-ink-2">
        Already verified?{' '}
        <Link href="/login" className="link">
          Sign in
        </Link>
      </p>
    </AuthShell>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<LoadingState className="min-h-screen" />}>
      <VerifyEmailContent />
    </Suspense>
  );
}
