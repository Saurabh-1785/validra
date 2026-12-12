'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '@/services/api';
import { Document, Integration, WorkflowRun } from '@/types/models';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { useToast } from '@/components/ui/ToastProvider';
import { WorkflowGovernancePanel } from './WorkflowGovernancePanel';
import { AlertTriangle, Bot, Check, ExternalLink, Loader2, Play, RotateCcw, X } from 'lucide-react';

/** Graph nodes in execution order, with the labels shown to founders. */
const STEPS: Array<{ id: string; label: string }> = [
  { id: 'load_evidence', label: 'Load evidence' },
  { id: 'summarize', label: 'Summarize' },
  { id: 'generate_brd', label: 'BRD' },
  { id: 'generate_prd', label: 'PRD' },
  { id: 'generate_stories', label: 'Stories' },
  { id: 'generate_tasks', label: 'Tasks' },
  { id: 'validate', label: 'Validate' },
  { id: 'critic', label: 'Critic' },
  { id: 'human_review', label: 'Human review' },
  { id: 'publish', label: 'Publish' },
];

const ACTIVE: WorkflowRun['status'][] = ['queued', 'running', 'needs_evidence', 'awaiting_review'];
const POLLING: WorkflowRun['status'][] = ['queued', 'running'];

interface Props {
  clusterId: string;
  documents: Document[];
  /** Called when the run produced or changed documents, so the page can reload them. */
  onDocumentsChanged?: () => void;
  disabled?: boolean;
}

export function AgentWorkflowPanel({ clusterId, documents, onDocumentsChanged, disabled }: Props) {
  const { toast } = useToast();
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notes, setNotes] = useState('');
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [integrationId, setIntegrationId] = useState<string>('');
  const lastSignature = useRef<string>('');

  const load = useCallback(async () => {
    try {
      const { runs } = await api.listWorkflows(clusterId);
      setRun(runs[0] ?? null);
      setLoadError(null);
    } catch (err: any) {
      setLoadError(err.message || 'Could not load the agent workflow.');
    } finally {
      setLoading(false);
    }
  }, [clusterId]);

  useEffect(() => {
    load();
  }, [load]);

  // Poll while the worker owns the run.
  useEffect(() => {
    if (!run || !POLLING.includes(run.status)) return;
    const timer = setInterval(async () => {
      try {
        const { run: fresh } = await api.getWorkflow(run.id);
        setRun(fresh);
      } catch {
        // transient; next tick retries
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [run?.id, run?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reload documents whenever the run moves to a new step or status.
  useEffect(() => {
    if (!run) return;
    const sig = `${run.id}:${run.status}:${run.current_step}`;
    if (lastSignature.current && lastSignature.current !== sig) onDocumentsChanged?.();
    lastSignature.current = sig;
  }, [run, onDocumentsChanged]);

  useEffect(() => {
    if (run?.status !== 'awaiting_review') return;
    api
      .getIntegrations()
      .then(({ integrations: list }) => {
        const jira = (list || []).filter((i) => i.type === 'jira' && i.is_active);
        setIntegrations(jira);
        setIntegrationId((current) => current || jira[0]?.id || '');
      })
      .catch(() => setIntegrations([]));
  }, [run?.status]);

  const docsById = useMemo(() => new Map(documents.map((d) => [d.id, d])), [documents]);

  const reviewDocs = useMemo(() => {
    if (!run?.interrupt || run.interrupt.type !== 'review') return [];
    const ids = [...(run.interrupt.story_ids ?? []), ...(run.interrupt.task_ids ?? [])];
    return ids.map((id) => docsById.get(id)).filter((d): d is Document => Boolean(d));
  }, [run, docsById]);

  const act = async (label: string, fn: () => Promise<{ run: WorkflowRun }>, success?: string) => {
    setBusy(label);
    try {
      const { run: next } = await fn();
      setRun(next);
      if (success) toast(success, 'success');
    } catch (err: any) {
      toast(err.message || 'That did not go through.', 'error');
      load();
    } finally {
      setBusy(null);
    }
  };

  const start = () => act('start', () => api.startWorkflow(clusterId), 'Agent workflow started.');

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const selectedIds = Array.from(selected).filter((id) => docsById.has(id));
  const publishable = selectedIds.filter((id) => {
    const d = docsById.get(id)!;
    return d.status === 'approved' && !d.stale;
  });

  const submitReview = (decision: 'approve' | 'revise' | 'reject') => {
    if (!run) return;
    const body: Record<string, unknown> = { decision, notes: notes.trim() || undefined };
    if (decision === 'approve') {
      body.publish_document_ids = publishable;
      if (publishable.length > 0) body.integration_id = integrationId || null;
    }
    if (decision === 'revise') body.regenerate_document_ids = selectedIds;
    const msg =
      decision === 'approve'
        ? publishable.length > 0
          ? 'Publishing approved documents.'
          : 'Workflow finished without publishing.'
        : decision === 'revise'
          ? 'Regenerating selected drafts.'
          : 'Workflow rejected.';
    act(decision, () => api.resumeWorkflow(run.id, body), msg).then(() => {
      setSelected(new Set());
      setNotes('');
    });
  };

  const stepIndex = run?.current_step ? STEPS.findIndex((s) => s.id === run.current_step) : -1;
  const failedIndex = run?.failed_step ? STEPS.findIndex((s) => s.id === run.failed_step) : -1;
  const isActive = run ? ACTIVE.includes(run.status) : false;
  const warnings = run?.interrupt?.validation_warnings ?? run?.artifact_ids?.validation_warnings ?? [];

  return (
    <section aria-labelledby="agent-workflow-title" className="card overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-line px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 id="agent-workflow-title" className="flex items-center gap-2 text-[16px] font-semibold text-ink">
              <Bot className="h-4 w-4 text-ai" aria-hidden />
              Agent workflow
            </h2>
            {run && <StatusBadge status={run.status} />}
            {run && (
              <span
                className="rounded-md border border-line px-2 py-0.5 font-mono text-[11px] text-ink-3"
                title={
                  run.durability === 'postgres'
                    ? 'Checkpoints are stored in Postgres; the run survives a server restart.'
                    : 'Checkpoints are in memory: after a server restart the run starts over, reusing drafts that already exist. Set LANGGRAPH_DATABASE_URL for durable runs.'
                }
              >
                {run.durability === 'postgres' ? 'durable checkpoints' : 'in-memory checkpoints'}
              </span>
            )}
          </div>
          <p className="text-[13px] text-ink-3">
            Drafts every stage from the supporting feedback, pauses for your review, and publishes only what you approve.
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          {run && ['queued', 'needs_evidence', 'awaiting_review', 'failed'].includes(run.status) && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy !== null}
              onClick={() => act('cancel', () => api.cancelWorkflow(run.id), 'Workflow cancelled.')}
            >
              <X className="h-3.5 w-3.5" aria-hidden /> Cancel run
            </button>
          )}
          {!isActive && (
            <button type="button" className="btn btn-primary btn-sm" onClick={start} disabled={busy !== null || disabled || loading}>
              {busy === 'start' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Play className="h-3.5 w-3.5" aria-hidden />}
              {run ? 'Start new run' : 'Run agent workflow'}
            </button>
          )}
        </div>
      </div>

      <div className="space-y-5 p-6">
        {loading && <p className="text-[13.5px] text-ink-3">Loading workflow…</p>}
        {loadError && (
          <div role="alert" className="alert alert-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <p>{loadError}</p>
          </div>
        )}
        {!loading && !run && !loadError && (
          <p className="text-[14px] leading-relaxed text-ink-2">
            No agent run yet. The manual steps above still work; the agent runs the same generators with evidence checks,
            schema validation, a critic pass and a review gate.
          </p>
        )}

        {run && (
          <>
            <ol className="flex flex-wrap gap-1.5" aria-label="Workflow steps">
              {STEPS.map((step, idx) => {
                const failed = run.status === 'failed' && idx === failedIndex;
                const done =
                  run.status === 'completed' ||
                  (stepIndex > idx && !failed) ||
                  (run.status === 'awaiting_review' && idx < STEPS.findIndex((s) => s.id === 'human_review'));
                const current = !done && !failed && idx === stepIndex && isActive;
                const tone = failed
                  ? 'border-danger/40 bg-danger/[0.06] text-danger'
                  : done
                    ? 'border-success/30 bg-success/[0.07] text-success'
                    : current
                      ? 'border-ai/40 bg-ai/[0.07] text-ai'
                      : 'border-line text-ink-3';
                return (
                  <li key={step.id} className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] font-medium ${tone}`}>
                    {done && <Check className="h-3 w-3" aria-hidden />}
                    {current && POLLING.includes(run.status) && <Loader2 className="h-3 w-3 animate-spin" aria-hidden />}
                    {step.label}
                  </li>
                );
              })}
            </ol>

            <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-[13px] sm:grid-cols-4">
              <div>
                <dt className="text-ink-3">Current step</dt>
                <dd className="font-mono text-ink">{run.current_step ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-ink-3">Evidence score</dt>
                <dd className="font-mono text-ink">{run.evidence_score ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-ink-3">AI requests</dt>
                <dd className="font-mono text-ink">{run.ai_requests_used}</dd>
              </div>
              <div>
                <dt className="text-ink-3">Trigger</dt>
                <dd className="font-mono text-ink">{run.trigger}</dd>
              </div>
            </dl>

            {run.status === 'needs_evidence' && run.interrupt && (
              <div className="space-y-3 rounded-xl border border-warning/30 bg-warning/[0.07] p-4">
                <p className="flex items-start gap-2 text-[14px] text-ink">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
                  <span>
                    {run.interrupt.message}{' '}
                    <span className="font-mono text-[12.5px] text-ink-2">
                      (score {run.interrupt.evidence_score ?? '—'} / threshold {run.interrupt.threshold ?? '—'}, {run.interrupt.feedback_count ?? 0} feedback)
                    </span>
                  </span>
                </p>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null}
                    onClick={() => act('recheck', () => api.resumeWorkflow(run.id, { action: 'recheck' }), 'Re-checking evidence.')}
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden /> Re-check after adding feedback
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null}
                    onClick={() =>
                      act('acknowledge', () => api.resumeWorkflow(run.id, { action: 'acknowledge' }), 'Drafting with weak evidence acknowledged.')
                    }
                  >
                    Acknowledge and draft anyway
                  </button>
                </div>
              </div>
            )}

            {run.status === 'failed' && (
              <div role="alert" className="space-y-3 rounded-xl border border-danger/30 bg-danger/[0.06] p-4">
                <p className="text-[14px] text-danger">
                  <strong>Failed at {run.failed_step ?? run.current_step ?? 'an unknown step'}.</strong> {run.error}
                  {run.error_kind && <span className="ml-1 font-mono text-[12px]">({run.error_kind})</span>}
                </p>
                <p className="text-[12.5px] text-ink-2">
                  Retry resumes from the last saved checkpoint; completed stages are not regenerated.
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={busy !== null}
                  onClick={() => act('retry', () => api.retryWorkflow(run.id), 'Retry queued.')}
                >
                  {busy === 'retry' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RotateCcw className="h-3.5 w-3.5" aria-hidden />}
                  Retry from checkpoint
                </button>
              </div>
            )}

            {warnings.length > 0 && (
              <div className="alert alert-warning">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <div>
                  <p className="font-semibold">Validation warnings on edited documents</p>
                  <ul className="mt-1 list-disc pl-5 text-[13px]">
                    {warnings.slice(0, 8).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {run.status === 'awaiting_review' && run.interrupt?.type === 'review' && (
              <div className="space-y-4 rounded-xl border border-info/30 bg-info/[0.05] p-4">
                <div className="space-y-1">
                  <p className="text-[14px] font-semibold text-ink">Waiting for your review</p>
                  <p className="text-[13px] text-ink-2">
                    Approve documents in the{' '}
                    <Link href={`/review/${clusterId}`} className="underline">
                      review workspace
                    </Link>{' '}
                    first. Only approved, current versions can be published; edits after approval require re-approval.
                  </p>
                </div>
                {(run.interrupt.errors ?? []).length > 0 && (
                  <div role="alert" className="alert alert-error">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                    <ul className="list-disc pl-4 text-[13px]">
                      {run.interrupt.errors!.map((e, i) => (
                        <li key={i}>{e}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {reviewDocs.length > 0 ? (
                  <ul className="divide-y divide-line rounded-lg border border-line bg-card">
                    {reviewDocs.map((doc) => (
                      <li key={doc.id} className="flex items-center gap-3 px-3 py-2">
                        <input
                          id={`wf-doc-${doc.id}`}
                          type="checkbox"
                          checked={selected.has(doc.id)}
                          onChange={() => toggle(doc.id)}
                          className="h-4 w-4"
                        />
                        <label htmlFor={`wf-doc-${doc.id}`} className="flex-1 truncate text-[13.5px] text-ink">
                          <span className="mr-2 font-mono text-[11px] uppercase text-ink-3">{doc.type}</span>
                          {doc.title || 'Untitled'}
                        </label>
                        {doc.stale && <span className="text-[11.5px] font-semibold text-warning">Needs re-approval</span>}
                        <StatusBadge status={doc.status} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-[13px] text-ink-3">No story or task drafts were produced.</p>
                )}
                {integrations.length > 0 ? (
                  <div>
                    <label htmlFor="wf-integration" className="field-label">
                      Publish to
                    </label>
                    <select id="wf-integration" className="field" value={integrationId} onChange={(e) => setIntegrationId(e.target.value)}>
                      {integrations.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <p className="text-[12.5px] text-ink-3">
                    No active Jira connection. <Link href="/integrations" className="underline">Connect one</Link> to publish.
                  </p>
                )}
                <div>
                  <label htmlFor="wf-notes" className="field-label">
                    Review notes (optional)
                  </label>
                  <textarea id="wf-notes" className="field min-h-[64px]" value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy !== null || (publishable.length > 0 && !integrationId)}
                    onClick={() => submitReview('approve')}
                    title={selectedIds.length > publishable.length ? 'Unapproved or stale selections are skipped.' : undefined}
                  >
                    {busy === 'approve' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
                    {publishable.length > 0 ? `Publish ${publishable.length} approved` : 'Finish without publishing'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy !== null || selectedIds.length === 0}
                    onClick={() => submitReview('revise')}
                  >
                    Regenerate selected
                  </button>
                  <button type="button" className="btn btn-danger btn-sm" disabled={busy !== null} onClick={() => submitReview('reject')}>
                    Reject run
                  </button>
                </div>
              </div>
            )}

            {(run.artifact_ids?.publish_results ?? []).length > 0 && (
              <div className="space-y-2">
                <p className="text-[13.5px] font-semibold text-ink">Publish results</p>
                <ul className="space-y-1.5 text-[13px]">
                  {run.artifact_ids.publish_results!.map((r) => (
                    <li key={r.documentId} className="flex items-center gap-2">
                      {r.ok ? <Check className="h-3.5 w-3.5 text-success" aria-hidden /> : <X className="h-3.5 w-3.5 text-danger" aria-hidden />}
                      <span className="truncate text-ink-2">{docsById.get(r.documentId)?.title || r.documentId}</span>
                      {r.externalUrl && (
                        <a href={r.externalUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-info underline">
                          {r.externalId} <ExternalLink className="h-3 w-3" aria-hidden />
                        </a>
                      )}
                      {r.error && <span className="text-danger">{r.error}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <WorkflowGovernancePanel runId={run.id} refreshKey={`${run.status}:${run.ai_requests_used}`} />
          </>
        )}
      </div>
    </section>
  );
}
