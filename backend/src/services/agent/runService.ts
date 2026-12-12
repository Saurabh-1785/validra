/**
 * Validra — Workflow runs: start, status, resume, retry, cancel, and the
 * durable in-process worker.
 *
 * Durability model
 *   - `workflow_runs` (Supabase) is the job queue + status record.
 *   - LangGraph checkpoints (PostgresSaver) hold graph state per thread.
 *   - HTTP requests only enqueue; a worker claims runs with a lease and
 *     executes them. If the process dies, the lease expires and any worker
 *     (including the restarted process) reclaims the run and resumes from
 *     the last checkpoint — completed nodes are not re-run.
 *   - One active run per cluster (unique partial index) serializes runs.
 *   - Resume commands are stored on the run row until the graph moves past
 *     the interrupt, so a crash between "resume" and "checkpoint" is safe.
 */

import crypto from 'crypto';
import { Command, type BaseCheckpointSaver } from '@langchain/langgraph';
import settings from '../../config';
import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { getOwnedCluster } from '../ownership';
import { BadRequestError, ConflictError, HttpError, NotFoundError } from '../../utils/errors';
import { buildWorkflowGraph, initialState, type EvidenceCommand, type NodeContext, type ReviewCommand, type WorkflowDeps } from './graph';
import { checkpointMode, getCheckpointer } from './checkpointer';
import { createProductionDeps } from './deps';
import { RequestBudget } from '../ai/modelService';
import { classifyError } from '../ai/retry';

type DbRow = Record<string, unknown>;

export const ACTIVE_STATUSES = ['queued', 'running', 'needs_evidence', 'awaiting_review'];
const MAX_MANUAL_RETRIES = 5;

export class MigrationRequiredError extends HttpError {
  constructor() {
    super(503, 'Workflow tables are missing. Apply backend/src/db/migrations/001_agentic_integrations.sql in the Supabase SQL editor.');
    this.name = 'MigrationRequiredError';
  }
}

function check<T>(res: { data: T; error: { code?: string; message: string } | null }, what: string): T {
  if (res.error) {
    if (isMissingTableError(res.error)) throw new MigrationRequiredError();
    throw new Error(`${what}: ${res.error.message}`);
  }
  return res.data;
}

// ─── Dependency / checkpointer seams (tests inject fakes) ─────

type DepsFactory = (o: { budget: RequestBudget; onStep: (ctx: NodeContext, step: string) => Promise<void> }) => WorkflowDeps;
let depsFactory: DepsFactory = createProductionDeps;
let checkpointerOverride: BaseCheckpointSaver | null = null;

export function setWorkflowDepsFactoryForTests(f: DepsFactory | null): void {
  depsFactory = f ?? createProductionDeps;
}
export function setCheckpointerForTests(c: BaseCheckpointSaver | null): void {
  checkpointerOverride = c;
}
async function checkpointer(): Promise<BaseCheckpointSaver> {
  return checkpointerOverride ?? getCheckpointer();
}
function durability(): string {
  return checkpointerOverride ? 'test' : checkpointMode();
}

// ─── Queries ──────────────────────────────────────────────────

async function loadRun(runId: string, userId?: string): Promise<DbRow> {
  let q = getSupabaseClient().from('workflow_runs').select('*').eq('id', runId);
  if (userId) q = q.eq('user_id', userId);
  const data = check(await q.maybeSingle(), 'Failed to load workflow run');
  if (!data) throw new NotFoundError(`Workflow run not found: ${runId}`);
  return data as DbRow;
}

async function patchRun(runId: string, update: DbRow, guard?: { status?: string; updated_at?: string; lease_owner?: string }): Promise<DbRow | null> {
  let q = getSupabaseClient().from('workflow_runs').update(update).eq('id', runId);
  if (guard?.status) q = q.eq('status', guard.status);
  if (guard?.updated_at) q = q.eq('updated_at', guard.updated_at);
  if (guard?.lease_owner) q = q.eq('lease_owner', guard.lease_owner);
  const data = check(await q.select(), 'Failed to update workflow run') as DbRow[] | null;
  return data?.[0] ?? null;
}

/** Graph state snapshot for a thread: the pending interrupt payload (if any) and channel values. */
async function graphSnapshot(threadId: string): Promise<{ values: DbRow; interrupt: DbRow | null; next: string[] }> {
  const dummy = depsFactory({ budget: new RequestBudget(0), onStep: async () => {} });
  const graph = buildWorkflowGraph(dummy, await checkpointer());
  const snap = await graph.getState({ configurable: { thread_id: threadId } });
  const intr = (snap.tasks ?? []).flatMap((t) => (t.interrupts ?? []) as Array<{ value?: unknown }>)[0];
  return { values: (snap.values ?? {}) as DbRow, interrupt: (intr?.value as DbRow) ?? null, next: [...(snap.next ?? [])] };
}

export async function runView(row: DbRow): Promise<DbRow> {
  let interrupt: DbRow | null = null;
  let artifacts: DbRow = (row['artifact_ids'] as DbRow) ?? {};
  try {
    const snap = await graphSnapshot(String(row['thread_id']));
    interrupt = snap.interrupt;
    if (Object.keys(snap.values).length) {
      const v = snap.values;
      artifacts = { brd_id: v['brdId'], prd_id: v['prdId'], story_ids: v['storyIds'], task_ids: v['taskIds'], critic_id: v['criticId'], publish_results: v['publishResults'], validation_warnings: v['validationWarnings'] };
    }
  } catch {
    /* checkpoint store unavailable: fall back to the row */
  }
  const { lease_owner: _lo, pending_command: _pc, ...rest } = row;
  return { ...rest, artifact_ids: artifacts, interrupt, has_pending_command: row['pending_command'] != null };
}

export async function listRuns(userId: string, clusterId?: string): Promise<DbRow[]> {
  let q = getSupabaseClient().from('workflow_runs').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(50);
  if (clusterId) q = q.eq('cluster_id', clusterId);
  const rows = (check(await q, 'Failed to list workflow runs') ?? []) as DbRow[];
  return rows.map(({ lease_owner: _lo, pending_command: _pc, ...r }) => r);
}

export async function getRun(runId: string, userId: string): Promise<DbRow> {
  return runView(await loadRun(runId, userId));
}

// ─── Commands ─────────────────────────────────────────────────

export async function startRun(userId: string, clusterId: string, trigger: 'manual' | 'n8n_batch' = 'manual'): Promise<{ run: DbRow; created: boolean }> {
  await getOwnedCluster(clusterId, userId);
  const db = getSupabaseClient();
  const id = crypto.randomUUID();
  const ins = await db
    .from('workflow_runs')
    .insert({ id, user_id: userId, cluster_id: clusterId, thread_id: `wf-${id}`, status: 'queued', trigger, durability: durability(), current_step: 'queued' })
    .select()
    .single();
  if (ins.error) {
    if (isMissingTableError(ins.error)) throw new MigrationRequiredError();
    if (ins.error.code === '23505') {
      const { data } = await db.from('workflow_runs').select('*').eq('cluster_id', clusterId).eq('user_id', userId).in('status', ACTIVE_STATUSES).limit(1);
      const active = ((data ?? []) as DbRow[])[0];
      if (active) return { run: await runView(active), created: false };
    }
    throw new Error(`Failed to start workflow: ${ins.error.message}`);
  }
  workerKick();
  return { run: await runView(ins.data as DbRow), created: true };
}

function validateEvidenceCommand(body: DbRow): EvidenceCommand {
  const action = body['action'];
  if (action !== 'recheck' && action !== 'acknowledge' && action !== 'cancel') {
    throw new BadRequestError("'action' must be recheck, acknowledge or cancel");
  }
  return { action };
}

function idList(v: unknown, name: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== 'string' || !/^[0-9a-f-]{36}$/i.test(x))) {
    throw new BadRequestError(`'${name}' must be a list of up to 50 document ids`);
  }
  return [...new Set(v as string[])];
}

function validateReviewCommand(body: DbRow): ReviewCommand {
  const decision = body['decision'];
  if (decision !== 'approve' && decision !== 'revise' && decision !== 'reject') {
    throw new BadRequestError("'decision' must be approve, revise or reject");
  }
  const integration = body['integration_id'];
  if (integration !== undefined && integration !== null && (typeof integration !== 'string' || !/^[0-9a-f-]{36}$/i.test(integration))) {
    throw new BadRequestError("'integration_id' must be a uuid");
  }
  const notes = typeof body['notes'] === 'string' ? (body['notes'] as string).slice(0, 2000) : undefined;
  return {
    decision,
    publish_document_ids: decision === 'approve' ? idList(body['publish_document_ids'], 'publish_document_ids') : [],
    regenerate_document_ids: decision === 'revise' ? idList(body['regenerate_document_ids'], 'regenerate_document_ids') : [],
    integration_id: (integration as string | null | undefined) ?? null,
    notes,
  };
}

/** Authenticated resume. The command comes from the signed-in owner, never from the model. */
export async function resumeRun(runId: string, userId: string, body: DbRow): Promise<DbRow> {
  const run = await loadRun(runId, userId);
  const status = String(run['status']);
  let command: EvidenceCommand | ReviewCommand;
  if (status === 'needs_evidence') command = validateEvidenceCommand(body);
  else if (status === 'awaiting_review') command = validateReviewCommand(body);
  else throw new ConflictError(`Run is ${status}; it can only be resumed while waiting for evidence or review.`);

  const update: DbRow = { status: 'queued', pending_command: command, current_step: 'resuming', error: null, error_kind: null, lease_expires_at: null };
  if ('action' in command && command.action === 'acknowledge') update['low_evidence_acknowledged'] = true;
  const updated = await patchRun(runId, update, { status, updated_at: String(run['updated_at']) });
  if (!updated) throw new ConflictError('The run changed while you were submitting. Reload and try again.');
  workerKick();
  return runView(updated);
}

export async function retryRun(runId: string, userId: string): Promise<DbRow> {
  const run = await loadRun(runId, userId);
  if (run['status'] !== 'failed') throw new ConflictError(`Only failed runs can be retried (status: ${run['status']}).`);
  const counts = { ...((run['retry_counts'] as DbRow) ?? {}) } as Record<string, number>;
  counts['manual'] = (counts['manual'] ?? 0) + 1;
  if (counts['manual'] > MAX_MANUAL_RETRIES) throw new ConflictError(`Retry limit (${MAX_MANUAL_RETRIES}) reached for this run. Start a new run.`);
  const updated = await patchRun(runId, { status: 'queued', retry_counts: counts, error: null, error_kind: null, lease_expires_at: null }, { status: 'failed' });
  if (!updated) throw new ConflictError('The run changed while retrying. Reload and try again.');
  workerKick();
  return runView(updated);
}

export async function cancelRun(runId: string, userId: string): Promise<DbRow> {
  const run = await loadRun(runId, userId);
  if (!['queued', 'needs_evidence', 'awaiting_review', 'failed'].includes(String(run['status']))) {
    throw new ConflictError(`A ${run['status']} run cannot be cancelled.`);
  }
  const updated = await patchRun(runId, { status: 'cancelled', completed_at: new Date().toISOString(), pending_command: null }, { status: String(run['status']) });
  if (!updated) throw new ConflictError('The run changed while cancelling. Reload and try again.');
  return runView(updated);
}

// ─── Execution ────────────────────────────────────────────────

const workerId = `worker-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

/** Executes one claimed run until it pauses, fails or finishes. */
export async function executeRun(run: DbRow, owner = workerId): Promise<DbRow | null> {
  const runId = String(run['id']);
  const ctx: NodeContext = { runId, userId: String(run['user_id']), clusterId: String(run['cluster_id']) };
  const budget = new RequestBudget(settings.aiMaxRequestsPerRun, Number(run['ai_requests_used'] ?? 0));
  let currentStep = String(run['current_step'] ?? 'start');
  const leaseMs = settings.workflowLeaseSeconds * 1000;

  const deps = depsFactory({
    budget,
    onStep: async (_ctx, step) => {
      currentStep = step;
      await patchRun(runId, { current_step: step, ai_requests_used: budget.used, lease_expires_at: new Date(Date.now() + leaseMs).toISOString() });
    },
  });
  const graph = buildWorkflowGraph(deps, await checkpointer());
  // durability 'sync': each node's checkpoint is persisted before the next
  // node starts. The default ('async') can lose completed stages if the
  // process dies mid-run (verified in tests/durableRestart.test.ts).
  const config = { configurable: { thread_id: String(run['thread_id']) }, recursionLimit: 80, durability: 'sync' as const };

  const heartbeat = setInterval(() => {
    void patchRun(runId, { lease_expires_at: new Date(Date.now() + leaseMs).toISOString() }, { lease_owner: owner }).catch(() => {});
  }, Math.max(5_000, leaseMs / 3));

  try {
    const before = await graph.getState(config);
    const hasCheckpoint = Boolean(before.createdAt) || Object.keys(before.values ?? {}).length > 0;
    const pendingInterrupt = (before.tasks ?? []).some((t) => (t.interrupts ?? []).length > 0);
    const pending = run['pending_command'] as DbRow | null;

    let input: unknown;
    if (!hasCheckpoint) input = initialState(ctx);
    else if (pendingInterrupt && pending) input = new Command({ resume: pending });
    else input = null; // continue from the last checkpoint (crash recovery / retry)

    if (!(hasCheckpoint && pendingInterrupt && !pending)) {
      await graph.invoke(input as never, config);
    }

    const after = await graph.getState(config);
    const intr = (after.tasks ?? []).flatMap((t) => (t.interrupts ?? []) as Array<{ value?: DbRow }>)[0]?.value;
    const values = (after.values ?? {}) as DbRow;
    const artifacts = { brd_id: values['brdId'] ?? null, prd_id: values['prdId'] ?? null, story_ids: values['storyIds'] ?? [], task_ids: values['taskIds'] ?? [], critic_id: values['criticId'] ?? null };
    const base: DbRow = {
      pending_command: null,
      lease_owner: null,
      lease_expires_at: null,
      ai_requests_used: budget.used,
      artifact_ids: artifacts,
      evidence_version: values['evidenceVersion'] ?? null,
      evidence_score: values['evidenceScore'] ?? null,
    };

    if (intr) {
      const status = intr['type'] === 'needs_evidence' ? 'needs_evidence' : 'awaiting_review';
      return patchRun(runId, {
        ...base,
        status,
        current_step: status === 'needs_evidence' ? 'needs_evidence' : 'human_review',
        ...(status === 'awaiting_review' && !run['review_requested_at'] ? { review_requested_at: new Date().toISOString() } : {}),
      });
    }
    const outcome = values['outcome'];
    const status = outcome === 'rejected' ? 'rejected' : outcome === 'cancelled' ? 'cancelled' : 'completed';
    return patchRun(runId, { ...base, status, current_step: status, completed_at: new Date().toISOString() });
  } catch (raw) {
    const err = classifyError(raw);
    const kind = (raw as { kind?: string })?.kind ?? err.kind;
    const counts = { ...((run['retry_counts'] as DbRow) ?? {}) } as Record<string, number>;
    const autoKey = `auto:${currentStep}`;
    // Transient faults get bounded automatic retries with backoff; everything else fails visibly.
    if (err.retryable && (counts[autoKey] ?? 0) < settings.langgraphMaxRetries) {
      counts[autoKey] = (counts[autoKey] ?? 0) + 1;
      const delay = Math.min(60_000, 2_000 * 2 ** counts[autoKey] + Math.floor(Math.random() * 1000));
      return patchRun(runId, {
        status: 'queued', retry_counts: counts, lease_owner: null, ai_requests_used: budget.used,
        lease_expires_at: new Date(Date.now() + Math.max(delay, err.retryAfterMs ?? 0)).toISOString(),
        error: `Retrying after transient error: ${err.message}`.slice(0, 1000), error_kind: kind,
      });
    }
    console.error(`❌ Workflow ${runId} failed at ${currentStep}:`, raw instanceof Error ? raw.message : raw);
    return patchRun(runId, {
      status: 'failed', failed_step: currentStep, current_step: currentStep, error: (raw instanceof Error ? raw.message : String(raw)).slice(0, 1000),
      error_kind: kind, lease_owner: null, lease_expires_at: null, ai_requests_used: budget.used, retry_counts: counts,
    });
  } finally {
    clearInterval(heartbeat);
  }
}

/** Claims one runnable run (queued and due, or running with an expired lease). */
export async function claimNextRun(owner = workerId): Promise<DbRow | null> {
  const db = getSupabaseClient();
  const { data, error } = await db.from('workflow_runs').select('*').in('status', ['queued', 'running']).order('created_at', { ascending: true }).limit(20);
  if (error) {
    if (isMissingTableError(error)) {
      if (!migrationWarned) console.warn('⚠️  workflow_runs table is missing: agent workflows are unavailable until 001_agentic_integrations.sql is applied.');
      migrationWarned = true;
      return null;
    }
    throw new Error(error.message);
  }
  const now = Date.now();
  for (const c of (data ?? []) as DbRow[]) {
    const lease = c['lease_expires_at'] ? Date.parse(String(c['lease_expires_at'])) : 0;
    const due = c['status'] === 'queued' ? lease <= now : lease > 0 && lease <= now;
    if (!due) continue;
    const claimed = await patchRun(
      String(c['id']),
      {
        status: 'running',
        lease_owner: owner,
        lease_expires_at: new Date(now + settings.workflowLeaseSeconds * 1000).toISOString(),
        durability: durability(),
        ...(c['started_at'] ? {} : { started_at: new Date().toISOString() }),
      },
      { status: String(c['status']), updated_at: String(c['updated_at']) },
    );
    if (claimed) {
      if (c['status'] === 'running') console.info(`♻️  Reclaimed workflow ${c['id']} after an expired lease (process restart recovery)`);
      return claimed;
    }
  }
  return null;
}

// ─── Worker loop ──────────────────────────────────────────────

let timer: NodeJS.Timeout | null = null;
let running = 0;
const MAX_CONCURRENT = 2;
let migrationWarned = false;

export async function workerTick(): Promise<void> {
  while (running < MAX_CONCURRENT) {
    let run: DbRow | null;
    try {
      run = await claimNextRun();
    } catch (err) {
      if (!migrationWarned) console.warn('⚠️  Workflow worker cannot read runs:', err instanceof Error ? err.message : err);
      migrationWarned = true;
      return;
    }
    if (!run) return;
    running++;
    void executeRun(run)
      .catch((err) => console.error('Workflow execution error:', err))
      .finally(() => {
        running--;
        workerKick();
      });
  }
}

function workerKick(): void {
  if (timer) setImmediate(() => void workerTick());
}

export function startWorkflowWorker(intervalMs = 2_000): void {
  if (!settings.workflowWorkerEnabled || timer) return;
  timer = setInterval(() => void workerTick(), intervalMs);
  void workerTick();
  console.info(`✅ Workflow worker started (${workerId})`);
}

export function stopWorkflowWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
