import React from 'react';
import Link from 'next/link';
import { Wordmark } from '@/components/app/primitives';
import { ArrowLeft } from 'lucide-react';

export const metadata = {
  title: 'Privacy Policy — Validra',
  description: 'How Validra collects, processes, and protects your workspace and authentication data.',
};

export default function PrivacyPolicyPage() {
  return (
    <div className="min-h-screen bg-paper text-ink">
      <header className="border-b border-line bg-paper">
        <div className="mx-auto flex h-16 max-w-[840px] items-center justify-between px-5 sm:px-8">
          <Link href="/" aria-label="Validra home" className="rounded-sm">
            <Wordmark />
          </Link>
          <Link href="/" className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-ink-2 hover:text-ink">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            Back to Validra
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-[840px] space-y-8 px-5 py-12 sm:px-8 md:py-16">
        <div className="space-y-3 border-b border-line pb-8">
          <p className="eyebrow">legal · privacy policy</p>
          <h1 className="page-title">Privacy Policy</h1>
          <p className="text-[14px] text-ink-3">Last updated: December 10, 2026</p>
        </div>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">1. Information we collect</h2>
          <p>
            When you create a Validra account or sign in with Google OAuth, we collect only the basic account details
            provided by your authentication provider—such as your email address, full name, and profile avatar—along
            with customer feedback, clusters, and engineering specification drafts you explicitly upload or create inside
            your workspace.
          </p>
        </section>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">2. How we use your data</h2>
          <p>
            Your workspace data is used solely to cluster customer feedback, compute evidence strength and prioritization
            scores, generate draft engineering documents (BRDs, PRDs, user stories, and tasks), and publish approved
            items to integrations you explicitly connect (such as Jira Cloud). Every workspace query is strictly scoped to
            your authenticated account.
          </p>
        </section>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">3. Data storage &amp; third-party services</h2>
          <p>
            Authentication and workspace records are stored in Supabase (PostgreSQL). AI analysis and embedding
            generation are processed via the Google Gemini API solely for generating your requested outputs. We do not
            sell your personal data or workspace feedback to third parties.
          </p>
        </section>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">4. Data deletion &amp; contact</h2>
          <p>
            You may delete clusters, documents, integrations, or request account deletion at any time. For privacy
            questions, contact <span className="font-mono text-ink">saurabhchauhan19188@gmail.com</span>.
          </p>
        </section>
      </main>
    </div>
  );
}
