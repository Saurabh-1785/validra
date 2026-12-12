/**
 * Validra — Adaption job lifecycle (optional, off by default).
 *
 * 1. approveUpload   — operator explicitly approves sending ONE dataset version.
 * 2. uploadAndEstimate — re-checks consent, uploads, asks Adaption for a credit
 *                        estimate (no run is started).
 * 3. startAdaptation — operator confirms the estimate; starts a credit-consuming
 *                      run with an idempotency key (the dataset version id).
 * 4. poller          — tracks status; on success downloads the adapted rows and
 *                      stores them as *candidate* reference examples. They are
 *                      used in prompts only after a human approves each one.
 *
 * Held-out examples are never part of an export, so they never reach Adaption.
 */

import settings from '../../config';
import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { BadRequestError, ConflictError, HttpError } from '../../utils/errors';
import { AdaptionClient } from './client';
import { getDatasetVersion, rebuildDatasetContent } from '../learning/datasets';
import { redactPII } from '../governance/privacy';

type DbRow = Record<string, unknown>;

export function adaptionGate(): void {
  if (!settings.adaptionEnabled) throw new HttpError(409, 'Adaption is disabled (ADAPTION_ENABLED=false). Use the local export instead.');
  if (!settings.adaptionApiKey) throw new HttpError(409, 'ADAPTION_API_KEY is not configured.');
  if (!settings.adaptionAllowExternalUpload) throw new HttpError(409, 'External uploads are blocked (ADAPTION_ALLOW_EXTERNAL_UPLOAD=false).');
}

async function patch(userId: string, id: string, update: DbRow): Promise<DbRow> {
  const { data, error } = await getSupabaseClient().from('dataset_versions').update(update).eq('user_id', userId).eq('id', id).select().single();
  if (error) throw new Error(`Failed to update dataset version: ${error.message}`);
  return data as DbRow;
}

export async function approveUpload(userId: string, id: string, confirm: unknown): Promise<DbRow> {
  if (confirm !== true) throw new BadRequestError("Send { confirm: true } to approve uploading this dataset to Adaption.");
  await getDatasetVersion(userId, id);
  return patch(userId, id, { operator_approved_at: new Date().toISOString() });
}

export async function uploadAndEstimate(userId: string, id: string, clientArg?: AdaptionClient): Promise<DbRow> {
  adaptionGate();
  const client = clientArg ?? new AdaptionClient();
  const version = await getDatasetVersion(userId, id);
  if (!version['operator_approved_at']) throw new ConflictError('An operator must approve this dataset version before it is uploaded.');
  if (version['adaption_dataset_id']) throw new ConflictError('This dataset version was already uploaded.');
  const { content, ids } = await rebuildDatasetContent(userId, version);
  if (ids.length === 0) throw new ConflictError('No examples in this version are still consented for export.');
  try {
    const { datasetId, status } = await client.uploadDataset(String(version['label']), content, (version['format'] as 'jsonl' | 'csv') ?? 'jsonl');
    const est = await client.estimate(datasetId, ids.length);
    return patch(userId, id, { adaption_dataset_id: datasetId, adaption_status: `estimated${status ? ` (${status})` : ''}`, adaption_estimate_credits: est.credits, adaption_error: null });
  } catch (err) {
    await patch(userId, id, { adaption_error: String(err instanceof Error ? err.message : err).slice(0, 500) });
    throw err;
  }
}

export async function startAdaptation(userId: string, id: string, confirmCredits: unknown, clientArg?: AdaptionClient): Promise<DbRow> {
  adaptionGate();
  const client = clientArg ?? new AdaptionClient();
  const version = await getDatasetVersion(userId, id);
  if (!version['adaption_dataset_id']) throw new ConflictError('Upload and estimate the dataset first.');
  if (typeof confirmCredits !== 'number' || confirmCredits !== version['adaption_estimate_credits']) {
    throw new BadRequestError('Confirm the estimated credit cost by sending { confirm_credits: <estimate> }.');
  }
  const { runId } = await client.adapt(String(version['adaption_dataset_id']), Number(version['record_count']), String(version['id']));
  return patch(userId, id, { adaption_status: 'running', adaption_error: runId ? null : 'Run started without a run id' });
}

/** Validates an adapted row before it can become a candidate reference example. */
export function adaptedRowToCandidate(row: DbRow): { input: string; output: string; task_type: string } | null {
  const input = typeof row['prompt'] === 'string' ? (row['prompt'] as string) : null;
  const output = typeof row['completion'] === 'string' ? (row['completion'] as string) : null;
  const taskType = typeof row['task_type'] === 'string' ? (row['task_type'] as string) : null;
  if (!input || !output || !taskType || !['brd', 'prd', 'stories', 'tasks'].includes(taskType)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null; // completions must remain structured artifacts
  }
  if (!parsed || typeof parsed !== 'object') return null;
  // Adapted data must not carry customer evidence references or ids.
  if (/evidence_refs|feedback_id|\bF\d+\b/.test(output)) return null;
  return { input: redactPII(input).text, output: redactPII(output).text, task_type: taskType };
}

export async function pollAdaptionJobs(client?: AdaptionClient): Promise<number> {
  if (!settings.adaptionEnabled || !settings.adaptionApiKey) return 0;
  const db = getSupabaseClient();
  const { data, error } = await db.from('dataset_versions').select('*').in('adaption_status', ['running', 'pending']).limit(20);
  if (error) {
    if (!isMissingTableError(error)) console.warn('Adaption poll failed:', error.message);
    return 0;
  }
  const c = client ?? new AdaptionClient();
  let updated = 0;
  for (const v of (data ?? []) as DbRow[]) {
    const userId = String(v['user_id']);
    try {
      const st = await c.status(String(v['adaption_dataset_id']));
      if (st.status === 'succeeded') {
        const text = await c.download(String(v['adaption_dataset_id']));
        const rows = text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as DbRow; } catch { return null; } }).filter(Boolean) as DbRow[];
        const candidates = rows.map(adaptedRowToCandidate).filter(Boolean) as Array<{ input: string; output: string; task_type: string }>;
        if (candidates.length) {
          await db.from('reference_examples').insert(candidates.map((cand) => ({ user_id: userId, ...cand, source: 'adaption', dataset_version_id: v['id'], status: 'candidate' })));
        }
        await patch(userId, String(v['id']), { adaption_status: 'succeeded', adaption_result_rows: candidates.length, adaption_error: rows.length - candidates.length ? `${rows.length - candidates.length} adapted rows failed validation and were dropped` : null });
      } else if (st.status === 'failed') {
        await patch(userId, String(v['id']), { adaption_status: 'failed', adaption_error: st.error ?? 'Adaption reported failure' });
      } else {
        // Keep the row in the polled set ('pending' | 'running'); other remote
        // states (e.g. awaiting_input) are surfaced as a note, not a new status.
        const next = st.status === 'pending' ? 'pending' : 'running';
        const note = st.status === 'pending' || st.status === 'running' ? null : `Adaption reports '${st.status}'; check the Adaption dashboard.`;
        if (next !== v['adaption_status'] || note !== (v['adaption_error'] ?? null)) {
          await patch(userId, String(v['id']), { adaption_status: next, adaption_error: note });
        }
      }
      updated++;
    } catch (err) {
      console.warn(`Adaption status check failed for ${v['id']}:`, err instanceof Error ? err.message : err);
    }
  }
  return updated;
}

let timer: NodeJS.Timeout | null = null;
export function startAdaptionPoller(intervalMs = 60_000): void {
  if (!settings.adaptionEnabled || !settings.adaptionApiKey || timer) return;
  timer = setInterval(() => void pollAdaptionJobs(), intervalMs);
  console.info('✅ Adaption job poller started');
}
