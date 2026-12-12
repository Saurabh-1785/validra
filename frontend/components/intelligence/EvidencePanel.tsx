'use client';

import React, { useState } from 'react';
import { EvidenceBreakdown } from '@/types/models';
import { ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';

interface EvidencePanelProps {
  title: string;
  evidence: EvidenceBreakdown;
  compact?: boolean;
}

export function EvidencePanel({ title, evidence, compact = false }: EvidencePanelProps) {
  const [showAll, setShowAll] = useState(false);

  const metrics = [
    { label: 'Feedback volume', value: evidence.feedback_volume },
    { label: 'Semantic agreement', value: evidence.semantic_agreement },
    { label: 'Feedback specificity', value: evidence.feedback_specificity },
  ];

  const items = evidence.supporting_feedback || [];
  const visibleLimit = compact ? 3 : 5;
  const visibleItems = showAll ? items : items.slice(0, visibleLimit);

  return (
    <section aria-label="Evidence and traceability" className="card overflow-hidden">
      <div className="space-y-5 p-6 md:p-7">
        <div className="space-y-2">
          <p className="eyebrow flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-info" aria-hidden />
            evidence &amp; traceability
          </p>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-baseline sm:justify-between">
            <h3 className="font-display text-[24px] leading-tight text-ink">
              Recommendation: {title || 'Untitled cluster'}
            </h3>
            <div className="shrink-0 font-display text-[36px] leading-none tabular-nums text-ink">
              {Math.round(evidence.overall_score)}
              <span className="font-sans text-[15px] font-medium text-ink-3">/100</span>
            </div>
          </div>
          <p className="text-[13px] text-ink-3">{evidence.disclaimer}</p>
        </div>

        <div className="space-y-3.5 border-y border-line py-5">
          {metrics.map((m) => (
            <div key={m.label} className="space-y-1.5">
              <div className="flex items-center justify-between text-[13.5px]">
                <span className="font-medium text-ink-2">{m.label}</span>
                <span className="font-mono text-[12.5px] tabular-nums text-ink">{m.value}/100</span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-stone" aria-hidden>
                <div
                  className="h-full rounded-full bg-info transition-all duration-300"
                  style={{ width: `${Math.max(4, Math.min(100, m.value))}%` }}
                />
              </div>
            </div>
          ))}
        </div>

        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-[14px] font-semibold text-ink">Supporting feedback</h4>
            <span className="font-mono text-[12px] text-ink-3">{items.length} linked</span>
          </div>

          {items.length === 0 ? (
            <p className="rounded-xl border border-line bg-paper/60 px-4 py-3 text-[13.5px] text-ink-3">
              No supporting feedback rows are linked to this cluster yet.
            </p>
          ) : (
            <ul className="space-y-2.5">
              {visibleItems.map((item) => (
                <li key={item.id || item.ref_label} className="rounded-xl border border-line bg-paper/70 px-4 py-3.5">
                  <p className="text-[14px] leading-relaxed text-ink">&ldquo;{item.content}&rdquo;</p>
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-3">
                    <span className="font-medium text-ink-2">{item.ref_label}</span>
                    {item.author && item.author !== 'anonymous' && <span>· {item.author}</span>}
                    {typeof item.similarity_score === 'number' && (
                      <span className="font-mono">· {Math.round(item.similarity_score * 100)}% match</span>
                    )}
                    {item.timestamp && (
                      <span>· {new Date(item.timestamp).toLocaleDateString([], { dateStyle: 'medium' })}</span>
                    )}
                  </p>
                </li>
              ))}
            </ul>
          )}

          {items.length > visibleLimit && (
            <button
              type="button"
              onClick={() => setShowAll((v) => !v)}
              className="btn btn-ghost btn-sm w-full"
            >
              {showAll ? (
                <>
                  Show fewer <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                </>
              ) : (
                <>
                  Show all {items.length} supporting items <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
