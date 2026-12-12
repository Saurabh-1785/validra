'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { api } from '@/services/api';
import { CorrectionExample, DatasetVersion, EvaluationRun, LearningSummary, ReferenceExample } from '@/types/models';
import { useToast } from '@/components/ui/ToastProvider';
import ProtectedRoute from '@/components/ProtectedRoute';
import { useAuth } from '@/components/AuthContext';
import { LoadingState, PageHeader } from '@/components/app/primitives';
import { AlertTriangle, Download, FlaskConical, Loader2, Trash2 } from 'lucide-react';

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const OUTCOME_LABEL: Record<CorrectionExample['review_outcome'], string> = {
  approved_with_edits: 'Approved with edits',
  rejected: 'Rejected',
};

function Section({ id, title, description, actions, children }: { id: string; title: string; description?: string; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="card overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-line px-6 py-4 sm:flex-row sm:items-center sm:justify-between md:px-8">
        <div>
          <h2 id={id} className="text-[15px] font-semibold">
            {title}
          </h2>
          {description && <p className="text-[13px] text-ink-3">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
      </div>
      <div className="px-6 py-5 md:px-8">{children}</div>
    </section>
  );
}

function LearningWorkspace() {
  const { toast } = useToast();
  const { session, loading: authLoading } = useAuth();
  const [summary, setSummary] = useState<LearningSummary | null>(null);
  const [corrections, setCorrections] = useState<CorrectionExample[]>([]);
  const [datasets, setDatasets] = useState<DatasetVersion[]>([]);
  const [refs, setRefs] = useState<ReferenceExample[]>([]);
  const [evals, setEvals] = useState<EvaluationRun[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [format, setFormat] = useState<'jsonl' | 'csv'>('jsonl');

  const load = useCallback(async () => {
    try {
      const [s, c, d, r, e] = await Promise.all([
        api.getLearningSummary(),
        api.listCorrections(),
        api.listDatasets(),
        api.listReferenceExamples(),
        api.listEvaluations(),
      ]);
      setSummary(s);
      setCorrections(c.corrections);
      setDatasets(d.datasets);
      setRefs(r.reference_examples);
      setEvals(e.evaluations);
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Could not load learning data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authLoading || !session) return;
    load();
  }, [authLoading, session, load]);

  const run = async (label: string, fn: () => Promise<unknown>, success?: string) => {
    setBusy(label);
    try {
      await fn();
      if (success) toast(success, 'success');
      await load();
    } catch (err: any) {
      toast(err.message || 'That did not go through.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const setConsent = (consent: boolean) => {
    const ids = Array.from(selected);
    if (!ids.length) return;
    run(
      consent ? 'consent' : 'withdraw',
      () => api.setCorrectionConsent(ids, consent),
      consent ? `Consent recorded for ${ids.length} correction(s).` : `Consent withdrawn for ${ids.length} correction(s).`,
    ).then(() => setSelected(new Set()));
  };

  const exportDataset = () =>
    run(
      'export',
      async () => {
        const { dataset, content } = await api.createDataset(format);
        const type = format === 'csv' ? 'text/csv' : 'application/x-ndjson';
        saveBlob(new Blob([content], { type }), `${dataset.label}.${format}`);
      },
      'Dataset version created and downloaded.',
    );

  const download = (d: DatasetVersion) =>
    run(`dl-${d.id}`, async () => {
      const { blob, filename } = await api.downloadDataset(d.id);
      saveBlob(blob, filename);
    });

  const approveUpload = (d: DatasetVersion) => {
    if (
      !confirm(
        `Allow "${d.label}" (${d.record_count} records) to be uploaded to Adaption Labs, an external service? ` +
          'Only consented, redacted records are included. You can still decline to start a paid job after seeing the estimate.',
      )
    )
      return;
    run(`approve-${d.id}`, () => api.approveDatasetUpload(d.id), 'Upload approved for this dataset version.');
  };

  const startAdaption = (d: DatasetVersion) => {
    const answer = prompt(
      `Adaption estimates ${d.adaption_estimate_credits ?? '?'} credits for this job. Type the credit amount to confirm and start it.`,
    );
    if (answer === null) return;
    const credits = Number(answer);
    if (!Number.isFinite(credits)) {
      toast('Enter the credit amount as a number.', 'error');
      return;
    }
    run(`start-${d.id}`, () => api.startAdaption(d.id, credits), 'Adaption job started. Results arrive as candidate reference examples.');
  };

  const runEval = () => {
    if (!confirm('Run an evaluation on up to 10 held-out corrections? It makes AI requests for both the baseline and the reference-example variant.')) return;
    run('eval', () => api.runEvaluation(), 'Evaluation finished.');
  };

  if (loading) return <LoadingState label="Loading learning workspace…" />;

  const adaptionOn = summary?.adaption.state === 'enabled';

  return (
    <div className="mx-auto max-w-[960px] space-y-8 pb-8">
      <PageHeader
        eyebrow="workspace · learning & evaluation"
        title="Learning & evaluation"
        description="Your review edits become a consented correction dataset. Nothing trains a model, and nothing leaves Validra without your explicit approval."
      />

      {error && (
        <div role="alert" className="alert alert-error">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>{error}</p>
        </div>
      )}

      {summary && (
        <dl className="card grid grid-cols-2 gap-x-6 gap-y-4 px-6 py-5 text-[13px] sm:grid-cols-4 md:px-8">
          <div>
            <dt className="text-ink-3">Corrections captured</dt>
            <dd className="font-mono text-[18px] text-ink">{summary.corrections.total}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Consented / exportable</dt>
            <dd className="font-mono text-[18px] text-ink">
              {summary.corrections.consented} / {summary.corrections.exportable}
            </dd>
          </div>
          <div>
            <dt className="text-ink-3">Held out for evaluation</dt>
            <dd className="font-mono text-[18px] text-ink">{summary.corrections.heldout}</dd>
          </div>
          <div>
            <dt className="text-ink-3">Reference examples</dt>
            <dd className="font-mono text-[18px] text-ink">
              {summary.reference_examples.approved}
              <span className="ml-1 text-[12px] text-ink-3">
                approved · {summary.reference_examples_in_prompts ? 'used in prompts' : 'not used (REFERENCE_EXAMPLES_ENABLED=false)'}
              </span>
            </dd>
          </div>
        </dl>
      )}

      <Section
        id="corrections-title"
        title="Corrections"
        description="Captured when you approve an edited draft or reject one. Only consented, approved-with-edits, training-split records are exported."
        actions={
          <>
            <button type="button" className="btn btn-secondary btn-sm" disabled={!selected.size || busy !== null} onClick={() => setConsent(true)}>
              Consent to export
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={!selected.size || busy !== null} onClick={() => setConsent(false)}>
              Withdraw consent
            </button>
          </>
        }
      >
        {corrections.length === 0 ? (
          <p className="text-[14px] text-ink-2">No corrections yet. Edit and approve a draft in the review workspace to create one.</p>
        ) : (
          <ul className="divide-y divide-line">
            {corrections.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-2.5 text-[13px]">
                <input
                  type="checkbox"
                  aria-label={`Select ${c.task_type} correction`}
                  checked={selected.has(c.id)}
                  onChange={() => toggle(c.id)}
                  className="h-4 w-4"
                />
                <span className="w-16 font-mono uppercase text-ink-3">{c.task_type}</span>
                <span className="text-ink">{OUTCOME_LABEL[c.review_outcome]}</span>
                <span className="font-mono text-[11.5px] text-ink-3">{c.split}</span>
                <span className={c.withdrawn ? 'text-danger' : c.consent ? 'text-success' : 'text-ink-3'}>
                  {c.withdrawn ? 'withdrawn' : c.consent ? 'consented' : 'no consent'}
                </span>
                {c.correction_reason && <span className="min-w-0 flex-1 truncate text-ink-2">“{c.correction_reason}”</span>}
                <span className="ml-auto flex gap-1">
                  {c.review_outcome === 'approved_with_edits' && c.split === 'train' && !c.withdrawn && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={busy !== null}
                      onClick={() => run(`promote-${c.id}`, () => api.promoteCorrection(c.id), 'Added as an approved reference example.')}
                    >
                      Use as reference
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm btn-icon"
                    aria-label="Delete correction"
                    disabled={busy !== null}
                    onClick={() => confirm('Delete this correction permanently?') && run(`del-${c.id}`, () => api.deleteCorrection(c.id), 'Correction deleted.')}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        id="datasets-title"
        title="Dataset versions"
        description="Exports are redacted, versioned and hashed. Downloads are rebuilt from records that are still consented."
        actions={
          <>
            <select aria-label="Export format" className="field h-8 w-auto py-0 text-[13px]" value={format} onChange={(e) => setFormat(e.target.value as 'jsonl' | 'csv')}>
              <option value="jsonl">JSONL</option>
              <option value="csv">CSV</option>
            </select>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || !summary?.corrections.exportable} onClick={exportDataset}>
              {busy === 'export' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Download className="h-3.5 w-3.5" aria-hidden />}
              Export new version
            </button>
          </>
        }
      >
        <p className="mb-4 text-[12.5px] text-ink-3">
          Adaption Labs: <strong>{summary?.adaption.state ?? 'unknown'}</strong> — {summary?.adaption.detail}
        </p>
        {datasets.length === 0 ? (
          <p className="text-[14px] text-ink-2">No dataset versions yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {datasets.map((d) => (
              <li key={d.id} className="space-y-2 py-3 text-[13px]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-medium text-ink">{d.label}</span>
                  <span className="font-mono text-ink-3">
                    {d.record_count} records · {d.format} · sha256 {d.sha256.slice(0, 12)}…
                  </span>
                  <button type="button" className="btn btn-ghost btn-sm ml-auto" disabled={busy !== null} onClick={() => download(d)}>
                    <Download className="h-3.5 w-3.5" aria-hidden /> Download
                  </button>
                </div>
                {adaptionOn && (
                  <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                    {!d.operator_approved_at ? (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => approveUpload(d)}>
                        Approve external upload
                      </button>
                    ) : !d.adaption_dataset_id ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy !== null}
                        onClick={() => run(`est-${d.id}`, () => api.estimateAdaption(d.id), 'Uploaded and estimated. No credits used yet.')}
                      >
                        Upload &amp; estimate cost
                      </button>
                    ) : d.adaption_status?.startsWith('estimated') ? (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => startAdaption(d)}>
                        Start job ({d.adaption_estimate_credits ?? '?'} credits)
                      </button>
                    ) : null}
                    {d.adaption_status && <span className="font-mono text-ink-3">adaption: {d.adaption_status}</span>}
                    {d.adaption_result_rows !== null && <span className="text-ink-3">{d.adaption_result_rows} candidate examples</span>}
                    {d.adaption_error && <span className="text-danger">{d.adaption_error}</span>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        id="refs-title"
        title="Reference examples"
        description="Approved examples may be added to generation prompts as style guidance. Adaption results arrive as candidates and need your approval."
      >
        {refs.length === 0 ? (
          <p className="text-[14px] text-ink-2">No reference examples yet.</p>
        ) : (
          <ul className="divide-y divide-line">
            {refs.map((r) => (
              <li key={r.id} className="space-y-1.5 py-3 text-[13px]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="w-16 font-mono uppercase text-ink-3">{r.task_type}</span>
                  <span className="text-ink-2">from {r.source}</span>
                  <span className={r.status === 'approved' ? 'text-success' : r.status === 'rejected' ? 'text-danger' : 'text-warning'}>{r.status}</span>
                  {r.status === 'candidate' && (
                    <span className="ml-auto flex gap-1">
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={() => run(`ra-${r.id}`, () => api.reviewReferenceExample(r.id, true), 'Approved.')}>
                        Approve
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => run(`rr-${r.id}`, () => api.reviewReferenceExample(r.id, false), 'Rejected.')}>
                        Reject
                      </button>
                    </span>
                  )}
                </div>
                <details>
                  <summary className="cursor-pointer text-ink-3">Show example</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-paper p-2 font-mono text-[11.5px] text-ink-2">{r.output}</pre>
                </details>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        id="evals-title"
        title="Evaluations"
        description="Compares drafts with and without reference examples on held-out corrections. Scores are schema validity and grounding, plus your 1–5 rating."
        actions={
          <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null || !summary?.corrections.heldout} onClick={runEval}>
            {busy === 'eval' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <FlaskConical className="h-3.5 w-3.5" aria-hidden />}
            Run evaluation
          </button>
        }
      >
        {evals.length === 0 ? (
          <p className="text-[14px] text-ink-2">
            No evaluations yet.{' '}
            {summary && !summary.corrections.heldout && 'One in five corrections is held out automatically; you need at least one approved-with-edits held-out correction.'}
          </p>
        ) : (
          <ul className="space-y-4">
            {evals.map((e) => (
              <li key={e.id} className="rounded-lg border border-line p-3 text-[13px]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-medium text-ink">{e.variant === 'baseline' ? 'Baseline' : 'With reference examples'}</span>
                  <span className="font-mono text-ink-3">
                    valid {e.schema_valid}/{e.sample_size} · grounded {e.grounded}/{e.sample_size}
                  </span>
                  <span className="text-ink-3">{new Date(e.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
                </div>
                {e.notes && <p className="mt-1 font-mono text-[11.5px] text-ink-3">{e.notes}</p>}
                <ul className="mt-2 divide-y divide-line">
                  {e.results.map((r) => {
                    const scored = e.human_scores.find((s) => s.correction_id === r.correction_id);
                    return (
                      <li key={r.correction_id} className="flex flex-wrap items-center gap-3 py-1.5">
                        <span className="w-16 font-mono uppercase text-ink-3">{r.task_type}</span>
                        <span className={r.valid ? 'text-success' : 'text-danger'}>{r.valid ? 'valid' : 'invalid'}</span>
                        <span className={r.grounded ? 'text-success' : 'text-warning'}>{r.grounded ? 'grounded' : 'not grounded'}</span>
                        <span className="font-mono text-ink-3">{r.latency_ms} ms</span>
                        {r.error && <span className="truncate text-danger">{r.error}</span>}
                        <label className="ml-auto flex items-center gap-1.5 text-ink-3">
                          Your score
                          <select
                            className="field h-7 w-auto py-0 text-[12.5px]"
                            value={scored?.score ?? ''}
                            disabled={busy !== null}
                            onChange={(ev) =>
                              ev.target.value && run(`score-${e.id}`, () => api.scoreEvaluation(e.id, r.correction_id, Number(ev.target.value)))
                            }
                          >
                            <option value="">—</option>
                            {[1, 2, 3, 4, 5].map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </select>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

export default function LearningPage() {
  return (
    <ProtectedRoute>
      <LearningWorkspace />
    </ProtectedRoute>
  );
}
