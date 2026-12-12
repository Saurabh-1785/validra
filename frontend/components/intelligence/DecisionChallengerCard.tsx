'use client';

import React, { useState } from 'react';
import { DevilsAdvocateReport } from '@/types/models';
import { api } from '@/services/api';
import { useToast } from '@/components/ui/ToastProvider';
import { AlertTriangle, Brain, CheckCircle2, Lightbulb, Loader2, RefreshCw } from 'lucide-react';

interface DecisionChallengerCardProps {
  clusterId: string;
  clusterTitle?: string;
  report: DevilsAdvocateReport | null;
  onReportUpdated?: (report: DevilsAdvocateReport) => void;
}

const VERDICT_META: Record<
  DevilsAdvocateReport['verdict'],
  { label: string; tone: string }
> = {
  strong_case: {
    label: 'Strong case',
    tone: 'border-success/35 bg-success/[0.08] text-success',
  },
  proceed_with_caution: {
    label: 'Proceed with caution',
    tone: 'border-warning/35 bg-warning/[0.08] text-warning',
  },
  validate_further: {
    label: 'Validate further',
    tone: 'border-danger/35 bg-danger/[0.08] text-danger',
  },
};

export function DecisionChallengerCard({
  clusterId,
  clusterTitle,
  report,
  onReportUpdated,
}: DecisionChallengerCardProps) {
  const { toast } = useToast();
  const [running, setRunning] = useState(false);

  const handleRun = async (refresh: boolean) => {
    setRunning(true);
    try {
      const next = await api.runDevilsAdvocate(clusterId, refresh);
      onReportUpdated?.(next);
      toast('AI Decision Challenger analysis ready', 'success');
    } catch (err: any) {
      toast(err.message || 'Failed to run AI Decision Challenger', 'error');
    } finally {
      setRunning(false);
    }
  };

  const verdict = report ? VERDICT_META[report.verdict] ?? VERDICT_META.proceed_with_caution : null;

  return (
    <section aria-label="AI Decision Challenger" className="card overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-line px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="flex items-center gap-2 text-[16px] font-semibold text-ink">
              <Brain className="h-4 w-4 text-ai" aria-hidden />
              AI Decision Challenger
            </h3>
            {verdict && (
              <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${verdict.tone}`}>
                {verdict.label}
              </span>
            )}
          </div>
          <p className="text-[13px] text-ink-3">
            Independent Devil&apos;s Advocate review before a founder approves{clusterTitle ? ` "${clusterTitle}"` : ' this feature'}.
          </p>
        </div>

        <button
          type="button"
          onClick={() => handleRun(Boolean(report))}
          disabled={running}
          className={`btn btn-sm shrink-0 ${report ? 'btn-secondary' : 'btn-primary'}`}
        >
          {running ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          )}
          {running ? 'Challenging…' : report ? 'Re-run challenge' : 'Challenge decision'}
        </button>
      </div>

      {!report ? (
        <div className="space-y-3 p-6">
          <p className="text-[14px] leading-relaxed text-ink-2">
            Before committing engineering time or approving specifications, run an adversarial check to test whether
            supporting feedback truly justifies the proposed solution or whether a simpler alternative exists.
          </p>
        </div>
      ) : (
        <div className="space-y-5 p-6">
          <div>
            <p className="eyebrow">proposed feature</p>
            <p className="mt-1.5 text-[15px] font-semibold leading-snug text-ink">{report.proposed_feature}</p>
          </div>

          <div className="space-y-4 border-y border-line py-5">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
              <div className="space-y-1">
                <p className="text-[13.5px] font-semibold text-ink">Supporting evidence</p>
                <p className="text-[14px] leading-relaxed text-ink-2">{report.supporting_evidence}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
              <div className="space-y-1">
                <p className="text-[13.5px] font-semibold text-ink">Counterargument</p>
                <p className="text-[14px] leading-relaxed text-ink-2">{report.counterargument}</p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <Lightbulb className="mt-0.5 h-4 w-4 shrink-0 text-info" aria-hidden />
              <div className="space-y-1">
                <p className="text-[13.5px] font-semibold text-ink">Alternative recommendation</p>
                <p className="text-[14px] leading-relaxed text-ink-2">{report.alternative_recommendation}</p>
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            <p className="text-[13.5px] font-semibold text-ink">Questions for the founder</p>
            <ul className="space-y-2">
              {report.founder_questions.map((q, idx) => (
                <li key={idx} className="flex items-start gap-2.5 text-[14px] leading-relaxed text-ink-2">
                  <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-ink-3" aria-hidden />
                  <span>{q}</span>
                </li>
              ))}
            </ul>
          </div>

          {(report.unsupported_assumptions?.length ?? 0) > 0 && (
            <div className="space-y-2">
              <p className="text-[13.5px] font-semibold text-ink">Unsupported assumptions</p>
              <ul className="list-disc space-y-1 pl-5 text-[14px] leading-relaxed text-ink-2">
                {report.unsupported_assumptions!.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </div>
          )}

          {(report.contradictory_evidence?.length ?? 0) > 0 && (
            <div className="space-y-2">
              <p className="text-[13.5px] font-semibold text-ink">Contradicting feedback</p>
              <ul className="list-disc space-y-1 pl-5 text-[14px] leading-relaxed text-ink-2">
                {report.contradictory_evidence!.map((c, i) => (
                  <li key={i}>
                    {c.claim} <span className="font-mono text-[11.5px] text-ink-3">{c.evidence_refs.join(', ')}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(report.risks?.length ?? 0) > 0 && (
            <div className="space-y-2">
              <p className="text-[13.5px] font-semibold text-ink">Risks</p>
              <ul className="list-disc space-y-1 pl-5 text-[14px] leading-relaxed text-ink-2">
                {report.risks!.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {(report.evidence?.length ?? 0) > 0 && (
            <details className="rounded-lg border border-line px-3 py-2">
              <summary className="cursor-pointer text-[13px] font-semibold text-ink-2">
                Cited feedback ({report.evidence!.length})
              </summary>
              <ul className="mt-2 space-y-1.5">
                {report.evidence!.map((e) => (
                  <li key={e.ref} className="text-[13px] leading-relaxed text-ink-2">
                    <span className="mr-1.5 font-mono text-[11px] text-ink-3">{e.ref}</span>
                    {e.excerpt}
                  </li>
                ))}
              </ul>
            </details>
          )}

          <p className="text-[12.5px] text-ink-3">
            {report.advisory_notice || 'Advisory only: the critic cannot approve, reject or publish anything. You decide.'}
          </p>

          <p className="font-mono text-[11.5px] text-ink-3">
            {report.source_mode === 'heuristic' ? 'Heuristic check (set GOOGLE_API_KEY for Gemini deep critique)' : 'Generated by Validra Decision Challenger'}
            {report.generated_at ? ` · ${new Date(report.generated_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : ''}
          </p>
        </div>
      )}
    </section>
  );
}
