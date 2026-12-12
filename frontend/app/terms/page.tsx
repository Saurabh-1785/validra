import React from 'react';
import Link from 'next/link';
import { Wordmark } from '@/components/app/primitives';
import { ArrowLeft } from 'lucide-react';

export const metadata = {
  title: 'Terms of Service — Validra',
  description: 'Terms governing access and use of the Validra product operations workspace.',
};

export default function TermsPage() {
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
          <p className="eyebrow">legal · terms of service</p>
          <h1 className="page-title">Terms of Service</h1>
          <p className="text-[14px] text-ink-3">Last updated: December 10, 2026</p>
        </div>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">1. Use of the service</h2>
          <p>
            Validra provides AI-assisted feedback clustering, prioritization, critical-thinking evaluation, and
            draft specification generation. You retain full ownership of all feedback, documents, and tickets created in
            your workspace.
          </p>
        </section>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">2. Human review responsibility</h2>
          <p>
            AI-generated summaries, evidence scores, decision challenges, and specification drafts are advisory. You are
            responsible for reviewing and approving all work before publishing to external issue trackers such as Jira.
          </p>
        </section>

        <section className="space-y-3 text-[15px] leading-relaxed text-ink-2">
          <h2 className="section-title">3. Contact</h2>
          <p>
            Questions regarding these terms can be directed to{' '}
            <span className="font-mono text-ink">saurabhchauhan19188@gmail.com</span>.
          </p>
        </section>
      </main>
    </div>
  );
}
