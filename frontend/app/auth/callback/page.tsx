'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { supabase } from '@/lib/supabase';
import AuthShell from '@/components/app/AuthShell';
import { FormError } from '@/components/app/FormError';
import { LoadingState } from '@/components/app/primitives';
import { friendlyAuthError, type FriendlyError } from '@/lib/authErrors';
import { ArrowRight } from 'lucide-react';

function AuthCallbackContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [error, setError] = useState<FriendlyError | null>(null);

  useEffect(() => {
    let active = true;

    // Supabase reports a failed email link (expired, already used) in the query
    // string for PKCE, and in the URL hash for the implicit flow.
    const hashParams = new URLSearchParams(typeof window !== 'undefined' ? window.location.hash.slice(1) : '');
    const param = (key: string) => searchParams.get(key) || hashParams.get(key);
    const rawError = param('error_description') || param('error');
    if (rawError) {
      setError(friendlyAuthError({ message: rawError, code: param('error_code') || undefined }, 'signin'));
      return;
    }

    const nextParam = searchParams.get('next');
    const safeNext = nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//') ? nextParam : '/dashboard';

    const finish = async () => {
      const code = searchParams.get('code');
      if (code) {
        const { error: exchangeErr } = await supabase.auth.exchangeCodeForSession(code);
        if (exchangeErr && active) {
          // If supabase-js already auto-exchanged the code on client init, check session before failing.
          const { data: sessionData } = await supabase.auth.getSession();
          if (!sessionData.session) {
            setError(friendlyAuthError(exchangeErr, 'signin'));
            return;
          }
        }
      }

      const { data } = await supabase.auth.getSession();
      if (!active) return;

      if (data.session) {
        router.replace(safeNext);
        return;
      }

      // Give onAuthStateChange a brief moment for hash-fragment tokens.
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((_event, session) => {
        if (session && active) {
          router.replace(safeNext);
        }
      });

      const timer = setTimeout(() => {
        if (active) {
          setError({
            message: 'Sign-in could not be completed. The link may have expired or already been used.',
          });
        }
      }, 4000);

      return () => {
        subscription.unsubscribe();
        clearTimeout(timer);
      };
    };

    let cleanup: (() => void) | undefined;
    finish().then((fn) => {
      if (typeof fn === 'function') cleanup = fn;
    });

    return () => {
      active = false;
      cleanup?.();
    };
  }, [router, searchParams]);

  if (!error) {
    return <LoadingState label="Completing sign in…" className="min-h-screen" />;
  }

  return (
    <AuthShell
      eyebrow="authentication"
      title="We couldn’t finish signing you in."
      description="Try signing in again with Google or your email."
    >
      <FormError error={error} />
      <Link href="/login" className="btn btn-primary btn-lg w-full">
        Back to sign in <ArrowRight className="arrow h-4 w-4" aria-hidden />
      </Link>
    </AuthShell>
  );
}

export default function AuthCallbackPage() {
  return (
    <Suspense fallback={<LoadingState label="Completing sign in…" className="min-h-screen" />}>
      <AuthCallbackContent />
    </Suspense>
  );
}
