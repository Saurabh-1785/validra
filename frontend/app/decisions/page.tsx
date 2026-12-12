'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '@/services/api';
import {
  DevilsAdvocateReport,
  EffortLevel,
  EvidenceBreakdown,
  FounderDashboardResponse,
  FounderPriorityItem,
  PriorityTier,
} from '@/types/models';
import ProtectedRoute from '@/components/ProtectedRoute';
import { useAuth } from '@/components/AuthContext';
import { useToast } from '@/components/ui/ToastProvider';
import { LoadingState, PageHeader, SectionHeader } from '@/components/app/primitives';
import { SlideOver } from '@/components/app/SlideOver';
import { EvidencePanel } from '@/components/intelligence/EvidencePanel';
import { DecisionChallengerCard } from '@/components/intelligence/DecisionChallengerCard';
import {
  AlertTriangle,
  ArrowRight,
  Brain,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';

const PRIORITY_BADGE: Record<PriorityTier, { label: string; cls: string }> = {
  high: { label: 'High priority', cls: 'border-danger/30 bg-danger/[0.08] text-danger' },
  medium: { label: 'Medium priority', cls: 'border-warning/30 bg-warning/[0.08] text-warning' },
  low: { label: 'Low priority', cls: 'border-line bg-stone/70 text-ink-2' },
};

const EFFORT_OPTIONS: EffortLevel[] = ['Low', 'Medium', 'High'];

function FounderDecisionsWorkspace() {
  const { session, loading: authLoading } = useAuth();
  const { toast } = useToast();

  const [data, setData] = useState<FounderDashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filterTier, setFilterTier] = useState<'all' | PriorityTier>('all');
  const [sortBy, setSortBy] = useState<'rice' | 'evidence' | 'mentions'>('rice');
  const [updatingId, setUpdatingId] = useState<string | null>(null);

  // Slide-over inspector for Feature 2 & Feature 3 on a selected cluster
  const [selected, setSelected] = useState<FounderPriorityItem | null>(null);
  const [fullEvidence, setFullEvidence] = useState<EvidenceBreakdown | null>(null);
  const [challengerReport, setChallengerReport] = useState<DevilsAdvocateReport | null>(null);
  const [inspectorLoading, setInspectorLoading] = useState(false);

  const loadDashboard = useCallback(async () => {
    try {
      setError(null);
      const res = await api.getFounderDashboard();
      setData(res);
    } catch (err: any) {
      setError(err.message || 'Failed to load Founder Decision Dashboard');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && session) {
      loadDashboard();
    } else if (!authLoading && !session) {
      setLoading(false);
    }
  }, [authLoading, session, loadDashboard]);

  const openInspector = async (item: FounderPriorityItem) => {
    setSelected(item);
    setFullEvidence(null);
    setChallengerReport(null);
    setInspectorLoading(true);
    try {
      const [evRes, chRes] = await Promise.allSettled([
        api.getClusterEvidence(item.cluster_id),
        api.getDevilsAdvocate(item.cluster_id),
      ]);
      if (evRes.status === 'fulfilled') {
        setFullEvidence(evRes.value.evidence);
      }
      if (chRes.status === 'fulfilled') {
        setChallengerReport(chRes.value.report);
      }
    } finally {
      setInspectorLoading(false);
    }
  };

  const handleEffortChange = async (clusterId: string, effort: EffortLevel) => {
    setUpdatingId(clusterId);
    try {
      await api.updateClusterRice(clusterId, { effort_level: effort });
      toast(`Effort updated to ${effort}`, 'success');
      await loadDashboard();
    } catch (err: any) {
      toast(err.message || 'Failed to update effort estimate', 'error');
    } finally {
      setUpdatingId(null);
    }
  };

  const filteredItems = useMemo(() => {
    const items = data?.priorities ?? [];
    const filtered = filterTier === 'all' ? items : items.filter((p) => p.rice.priority_tier === filterTier);
    return [...filtered].sort((a, b) => {
      if (sortBy === 'evidence') return b.evidence_score - a.evidence_score || b.rice.rice_score - a.rice.rice_score;
      if (sortBy === 'mentions') return b.mentions - a.mentions || b.rice.rice_score - a.rice.rice_score;
      return b.rice.rice_score - a.rice.rice_score || b.evidence_score - a.evidence_score;
    });
  }, [data, filterTier, sortBy]);

  if (loading) return <LoadingState label="Loading founder decision layer…" />;

  const summary = data?.summary ?? {
    total_feedback: 0,
    total_problems: 0,
    high_priority_count: 0,
    avg_evidence_score: 0,
    challenged_count: 0,
  };

  return (
    <div className="space-y-10">
      <PageHeader
        eyebrow="workspace · founder layer"
        title="Founder decisions"
        description="Decide what is actually worth building before generating specs. Ranked using modified RICE (Reach, Impact, Confidence, Effort) and supporting evidence strength."
        actions={
          <>
            <button type="button" onClick={loadDashboard} className="btn btn-secondary btn-icon" aria-label="Refresh dashboard" title="Refresh">
              <RefreshCw className="h-4 w-4" aria-hidden />
            </button>
            <Link href="/analytics" className="btn btn-secondary">
              Time-saving analytics
            </Link>
            <Link href="/dashboard" className="btn btn-primary">
              Open inbox <ArrowRight className="arrow h-4 w-4" aria-hidden />
            </Link>
          </>
        }
      />

      {error && (
        <div role="alert" className="alert alert-error">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>{error}</p>
        </div>
      )}

      {/* Feature 1: Founder Intelligence Dashboard */}
      <section aria-label="Founder Intelligence Dashboard" className="card overflow-hidden">
        <div className="border-b border-line px-6 py-5 md:px-8">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="section-title">Founder Intelligence Dashboard</h2>
              <p className="mt-1 text-[13.5px] text-ink-3">
                Analysis of {summary.total_feedback.toLocaleString()} customer feedback entries across {summary.total_problems} problem cluster{summary.total_problems === 1 ? '' : 's'}
              </p>
            </div>
            <span className="font-mono text-[12px] text-ink-3">
              Avg evidence: {summary.avg_evidence_score}% · {summary.challenged_count} challenged
            </span>
          </div>
        </div>

        <div className="grid grid-cols-3 divide-x divide-line border-b border-line">
          {[
            { label: 'Feedback', value: summary.total_feedback },
            { label: 'Problems', value: summary.total_problems },
            { label: 'High priority', value: summary.high_priority_count },
          ].map((stat) => (
            <div key={stat.label} className="flex flex-col justify-between gap-4 p-5 sm:p-6">
              <p className="text-[13px] font-semibold text-ink-2">{stat.label}</p>
              <p className="font-display text-[40px] leading-none tabular-nums sm:text-[52px]">
                {stat.value.toLocaleString()}
              </p>
            </div>
          ))}
        </div>

        <div className="flex flex-col gap-3 border-b border-line bg-paper/50 px-6 py-4 sm:flex-row sm:items-center sm:justify-between md:px-8">
          <div className="seg" role="group" aria-label="Filter by priority">
            {(['all', 'high', 'medium', 'low'] as const).map((tier) => (
              <button
                key={tier}
                type="button"
                aria-pressed={filterTier === tier}
                onClick={() => setFilterTier(tier)}
                className="seg-btn capitalize"
              >
                {tier === 'all' ? 'All' : tier}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[13px]">
            <SlidersHorizontal className="h-3.5 w-3.5 text-ink-3" aria-hidden />
            <label htmlFor="sort-priorities" className="text-ink-3">
              Sort by
            </label>
            <select
              id="sort-priorities"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'rice' | 'evidence' | 'mentions')}
              className="rounded-lg border border-line bg-card px-2.5 py-1.5 text-[13px] font-medium text-ink"
            >
              <option value="rice">RICE priority score</option>
              <option value="evidence">Evidence score</option>
              <option value="mentions">Feedback mentions</option>
            </select>
          </div>
        </div>

        {filteredItems.length === 0 ? (
          <div className="flex flex-col items-center px-6 py-14 text-center">
            <p className="font-display text-[26px] leading-tight">No problem clusters to prioritize yet.</p>
            <p className="mt-2 max-w-md text-[14.5px] leading-relaxed text-ink-2">
              Ingest customer feedback in your Inbox and run clustering to generate a RICE-ranked founder priority list.
            </p>
            <Link href="/dashboard" className="btn btn-primary mt-6">
              Go to Inbox
            </Link>
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {filteredItems.map((item) => {
              const prio = PRIORITY_BADGE[item.rice.priority_tier] ?? PRIORITY_BADGE.medium;
              const barWidth = Math.max(4, Math.min(100, item.evidence_score));
              return (
                <li key={item.cluster_id} className="space-y-3.5 px-6 py-5 transition-colors hover:bg-stone/30 md:px-8">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                      <h3 className="text-[16px] font-semibold text-ink">{item.title}</h3>
                      <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${prio.cls}`}>
                        {prio.label}
                      </span>
                      {item.has_devils_advocate && (
                        <span className="inline-flex items-center gap-1 rounded-md border border-ai/30 bg-ai/[0.08] px-2 py-0.5 text-[11.5px] font-semibold text-ai">
                          <Brain className="h-3 w-3" aria-hidden /> Challenged
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-3 text-[13.5px]">
                      <span className="font-mono text-[12px] text-ink-3">RICE {item.rice.rice_score}</span>
                      <span className="font-semibold tabular-nums text-ink">{item.evidence_score}% evidence score</span>
                    </div>
                  </div>

                  <div className="h-2 overflow-hidden rounded-full bg-stone" aria-hidden>
                    <div
                      className="h-full rounded-full bg-info transition-all duration-300"
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-ink-3">
                      <span>{item.mentions} mention{item.mentions === 1 ? '' : 's'}</span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1.5">
                        Estimated effort:
                        <select
                          aria-label={`Estimated effort for ${item.title}`}
                          value={item.rice.effort_level}
                          disabled={updatingId === item.cluster_id}
                          onChange={(e) => handleEffortChange(item.cluster_id, e.target.value as EffortLevel)}
                          className="rounded-md border border-line bg-card px-2 py-0.5 text-[12.5px] font-semibold text-ink"
                        >
                          {EFFORT_OPTIONS.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </span>
                      <span>·</span>
                      <span className="font-mono text-[12px]">
                        R:{item.rice.reach} · I:{item.rice.impact} · C:{item.rice.confidence}
                      </span>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openInspector(item)}
                        className="btn btn-secondary btn-sm"
                      >
                        <ShieldCheck className="h-3.5 w-3.5 text-info" aria-hidden />
                        Evidence &amp; challenger
                      </button>
                      <Link href={`/pipeline/${item.cluster_id}`} className="btn btn-primary btn-sm">
                        Pipeline <ArrowRight className="arrow h-3.5 w-3.5" aria-hidden />
                      </Link>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <SlideOver
        open={Boolean(selected)}
        onClose={() => setSelected(null)}
        title={selected?.title || 'Decision review'}
        description="Inspect supporting feedback traceability and challenge assumptions before generating or approving specs."
      >
        {selected && (
          <div className="space-y-6">
            {inspectorLoading && !fullEvidence ? (
              <LoadingState label="Loading evidence and decision challenger…" className="min-h-[240px]" />
            ) : (
              <>
                <EvidencePanel
                  title={selected.title}
                  compact
                  evidence={
                    fullEvidence ?? {
                      ...selected.evidence_breakdown,
                      supporting_feedback: selected.supporting_feedback,
                    }
                  }
                />
                <DecisionChallengerCard
                  clusterId={selected.cluster_id}
                  clusterTitle={selected.title}
                  report={challengerReport}
                  onReportUpdated={(report) => {
                    setChallengerReport(report);
                    loadDashboard();
                  }}
                />
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
                  <Link href={`/pipeline/${selected.cluster_id}`} className="btn btn-secondary btn-sm">
                    Open pipeline
                  </Link>
                  <Link href={`/review/${selected.cluster_id}`} className="btn btn-primary btn-sm">
                    Review drafts <ArrowRight className="arrow h-3.5 w-3.5" aria-hidden />
                  </Link>
                </div>
              </>
            )}
          </div>
        )}
      </SlideOver>
    </div>
  );
}

export default function DecisionsPage() {
  return (
    <ProtectedRoute>
      <FounderDecisionsWorkspace />
    </ProtectedRoute>
  );
}
