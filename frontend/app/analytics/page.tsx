'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '@/services/api';
import { TimeSavingsSummary } from '@/types/models';
import ProtectedRoute from '@/components/ProtectedRoute';
import { useAuth } from '@/components/AuthContext';
import { useToast } from '@/components/ui/ToastProvider';
import { LoadingState, PageHeader, SectionHeader } from '@/components/app/primitives';
import { TimeSavingCalculator } from '@/components/intelligence/TimeSavingCalculator';
import { AlertTriangle, ArrowRight, Plus, RefreshCw, Trash2 } from 'lucide-react';

interface ExperimentEntry {
  id: string;
  label: string;
  datasetSize: number;
  manualMinutes: number;
  validraMinutes: number;
  reviewMinutes: number;
  qualityNotes: string;
  createdAt: string;
}

const STORAGE_KEY = 'validra_time_experiments_v1';

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const hrs = minutes / 60;
  return `${hrs.toFixed(1)} hrs`;
}

function AnalyticsWorkspace() {
  const { session, loading: authLoading } = useAuth();
  const { toast } = useToast();

  const [summary, setSummary] = useState<TimeSavingsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [experiments, setExperiments] = useState<ExperimentEntry[]>([]);
  const [label, setLabel] = useState('');
  const [datasetSize, setDatasetSize] = useState('40');
  const [manualMins, setManualMins] = useState('180');
  const [validraMins, setValidraMins] = useState('5');
  const [reviewMins, setReviewMins] = useState('10');
  const [qualityNotes, setQualityNotes] = useState('');

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) setExperiments(JSON.parse(raw));
    } catch {
      // ignore storage errors
    }
  }, []);

  const persistExperiments = (next: ExperimentEntry[]) => {
    setExperiments(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  const loadSummary = useCallback(async () => {
    try {
      setError(null);
      const res = await api.getTimeSavings();
      setSummary(res);
    } catch (err: any) {
      setError(err.message || 'Failed to load time-saving analytics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && session) {
      loadSummary();
    } else if (!authLoading && !session) {
      setLoading(false);
    }
  }, [authLoading, session, loadSummary]);

  const handleAddExperiment = (e: React.FormEvent) => {
    e.preventDefault();
    const m = Number(manualMins);
    const v = Number(validraMins);
    const r = Number(reviewMins);
    const count = Number(datasetSize) || 0;
    if (!label.trim()) {
      toast('Enter an experiment name or dataset label', 'error');
      return;
    }
    if (!Number.isFinite(m) || m <= 0 || !Number.isFinite(v + r) || v + r <= 0) {
      toast('Enter valid positive durations in minutes', 'error');
      return;
    }

    const entry: ExperimentEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      label: label.trim(),
      datasetSize: count,
      manualMinutes: m,
      validraMinutes: v,
      reviewMinutes: r,
      qualityNotes: qualityNotes.trim() || 'Reviewed and validated against source feedback.',
      createdAt: new Date().toISOString(),
    };
    persistExperiments([entry, ...experiments]);
    setLabel('');
    setQualityNotes('');
    toast('Controlled experiment logged', 'success');
  };

  const removeExperiment = (id: string) => {
    persistExperiments(experiments.filter((item) => item.id !== id));
  };

  if (loading) return <LoadingState label="Calculating time-saving analytics…" />;

  return (
    <div className="space-y-12">
      <PageHeader
        eyebrow="workspace · analytics"
        title="Time-saving analytics"
        description="Compare manual product ops workflows against Validra (including human review and correction time) and log controlled dataset experiments."
        actions={
          <>
            <button type="button" onClick={loadSummary} className="btn btn-secondary btn-icon" aria-label="Refresh analytics" title="Refresh">
              <RefreshCw className="h-4 w-4" aria-hidden />
            </button>
            <Link href="/decisions" className="btn btn-primary">
              Founder decisions <ArrowRight className="arrow h-4 w-4" aria-hidden />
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

      {/* Workspace-wide time savings */}
      {summary && (
        <section aria-label="Workspace ROI summary" className="card overflow-hidden">
          <div className="border-b border-line px-6 py-5 md:px-8">
            <h2 className="section-title">Workspace benchmark estimate</h2>
            <p className="mt-1 text-[13.5px] text-ink-3">
              Derived from your current feedback items, clusters, BRDs, PRDs, user stories, and task breakdowns (including human review time).
            </p>
          </div>

          <div className="grid grid-cols-2 divide-x divide-y divide-line md:grid-cols-4 md:divide-y-0">
            {[
              { label: 'Manual estimate', value: formatDuration(summary.manual_minutes), tone: 'text-ink' },
              { label: 'Validra + review', value: formatDuration(summary.validra_minutes), tone: 'text-ink' },
              { label: 'Time saved', value: formatDuration(summary.time_saved_minutes), tone: 'text-success' },
              {
                label: 'Speedup',
                value: summary.speedup_factor > 0 ? `${summary.speedup_factor.toFixed(1)}x` : '—',
                tone: 'text-info',
              },
            ].map((stat) => (
              <div key={stat.label} className="flex flex-col justify-between gap-4 p-6">
                <p className="text-[13px] font-semibold text-ink-2">{stat.label}</p>
                <p className={`font-display text-[36px] leading-none tabular-nums sm:text-[42px] ${stat.tone}`}>
                  {stat.value}
                </p>
              </div>
            ))}
          </div>

          <div className="overflow-x-auto border-t border-line">
            <table className="w-full text-left text-[13.5px]">
              <thead className="border-b border-line bg-paper/60 text-[12px] font-semibold text-ink-3">
                <tr>
                  <th className="px-6 py-3">Workflow stage</th>
                  <th className="px-4 py-3 text-right">Items</th>
                  <th className="px-4 py-3 text-right">Manual (min)</th>
                  <th className="px-4 py-3 text-right">Validra + review (min)</th>
                  <th className="px-6 py-3 text-right">Saved (min)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {summary.breakdown.map((row) => (
                  <tr key={row.stage} className="hover:bg-stone/30">
                    <td className="px-6 py-3 font-medium text-ink">{row.stage}</td>
                    <td className="px-4 py-3 text-right font-mono text-[12.5px] tabular-nums text-ink-2">{row.items_count}</td>
                    <td className="px-4 py-3 text-right font-mono text-[12.5px] tabular-nums text-ink-2">{row.manual_minutes}</td>
                    <td className="px-4 py-3 text-right font-mono text-[12.5px] tabular-nums text-ink-2">{row.validra_minutes}</td>
                    <td className="px-6 py-3 text-right font-mono text-[12.5px] font-semibold tabular-nums text-success">
                      {row.saved_minutes}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="grid gap-8 lg:grid-cols-2">
        {/* Interactive Time-saving Calculator */}
        <TimeSavingCalculator
          workspaceManualMinutes={summary?.manual_minutes}
          workspaceValidraMinutes={summary?.validra_minutes}
        />

        {/* Controlled Experiment Logger */}
        <section aria-label="Log controlled experiment" className="card overflow-hidden">
          <div className="border-b border-line px-6 py-5">
            <h3 className="text-[16px] font-semibold text-ink">Controlled experiment log</h3>
            <p className="mt-0.5 text-[13px] text-ink-3">
              Run the same feedback dataset manually and through Validra, including human review time, then compare quality.
            </p>
          </div>

          <form onSubmit={handleAddExperiment} className="space-y-4 p-6">
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_120px]">
              <div>
                <label htmlFor="exp-label" className="field-label">
                  Experiment / dataset name
                </label>
                <input
                  id="exp-label"
                  type="text"
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="e.g. Q4 App Store & Intercom batch"
                  className="field"
                />
              </div>
              <div>
                <label htmlFor="exp-size" className="field-label">
                  Feedback items
                </label>
                <input
                  id="exp-size"
                  type="number"
                  min={1}
                  value={datasetSize}
                  onChange={(e) => setDatasetSize(e.target.value)}
                  className="field font-mono tabular-nums"
                />
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div>
                <label htmlFor="exp-manual" className="field-label">
                  Manual (min)
                </label>
                <input
                  id="exp-manual"
                  type="number"
                  min={1}
                  value={manualMins}
                  onChange={(e) => setManualMins(e.target.value)}
                  className="field font-mono tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="exp-validra" className="field-label">
                  Validra AI (min)
                </label>
                <input
                  id="exp-validra"
                  type="number"
                  min={0.5}
                  step="0.5"
                  value={validraMins}
                  onChange={(e) => setValidraMins(e.target.value)}
                  className="field font-mono tabular-nums"
                />
              </div>
              <div>
                <label htmlFor="exp-review" className="field-label">
                  Human review (min)
                </label>
                <input
                  id="exp-review"
                  type="number"
                  min={0}
                  step="0.5"
                  value={reviewMins}
                  onChange={(e) => setReviewMins(e.target.value)}
                  className="field font-mono tabular-nums"
                />
              </div>
            </div>

            <div>
              <label htmlFor="exp-quality" className="field-label">
                Output quality comparison
              </label>
              <textarea
                id="exp-quality"
                rows={2}
                value={qualityNotes}
                onChange={(e) => setQualityNotes(e.target.value)}
                placeholder="Compare clarity, missed edge cases, acceptance criteria completeness, and spec accuracy..."
                className="field"
              />
            </div>

            <button type="submit" className="btn btn-primary w-full">
              <Plus className="h-4 w-4" aria-hidden />
              Record experiment
            </button>
          </form>
        </section>
      </div>

      {experiments.length > 0 && (
        <section className="space-y-4">
          <SectionHeader
            title="Recorded experiments"
            count={experiments.length}
            description="Measured workflow comparisons stored in this browser."
          />
          <ul className="card divide-y divide-line overflow-hidden">
            {experiments.map((exp) => {
              const totalAuto = exp.validraMinutes + exp.reviewMinutes;
              const saved = Math.max(0, Math.round((exp.manualMinutes - totalAuto) * 10) / 10);
              const reduction = exp.manualMinutes > 0 ? Math.max(0, ((exp.manualMinutes - totalAuto) / exp.manualMinutes) * 100) : 0;
              const speedup = totalAuto > 0 ? exp.manualMinutes / totalAuto : 0;
              return (
                <li key={exp.id} className="flex flex-col gap-4 p-5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h4 className="text-[15.5px] font-semibold text-ink">{exp.label}</h4>
                      <span className="font-mono text-[12px] text-ink-3">{exp.datasetSize} items</span>
                      <span className="rounded-md border border-success/30 bg-success/[0.08] px-2 py-0.5 font-mono text-[11.5px] font-semibold text-success">
                        {reduction.toFixed(1)}% faster · {speedup.toFixed(1)}x
                      </span>
                    </div>
                    <p className="text-[13px] text-ink-2">
                      Manual: <span className="font-mono">{exp.manualMinutes}m</span> vs. Validra + review:{' '}
                      <span className="font-mono">{totalAuto}m</span> ({exp.validraMinutes}m AI + {exp.reviewMinutes}m human) →{' '}
                      <span className="font-semibold text-success">{saved}m saved</span>
                    </p>
                    <p className="text-[13.5px] text-ink-3">{exp.qualityNotes}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeExperiment(exp.id)}
                    aria-label={`Delete experiment ${exp.label}`}
                    className="btn btn-ghost btn-icon btn-sm shrink-0 text-ink-3 hover:text-danger"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

export default function AnalyticsPage() {
  return (
    <ProtectedRoute>
      <AnalyticsWorkspace />
    </ProtectedRoute>
  );
}
