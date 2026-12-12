/**
 * Validra — Human correction capture (learning dataset, Feature A).
 *
 * When a reviewer approves a document WITH edits, or rejects it, the
 * original draft, the approved revision (if any), the reason, the
 * prompt/model/evidence versions and the outcome are recorded.
 *
 * - Only human-reviewed outcomes are recorded; unreviewed AI output never is.
 * - A rejection has no preferred output, so it is never exported as a
 *   positive training example.
 * - Input context is redacted and kept separate from raw customer evidence.
 * - Records start WITHOUT consent; export requires explicit consent and
 *   excludes withdrawn records.
 * - Split is assigned per cluster (group), so related examples never
 *   straddle train and held-out sets.
 */

import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { redactPII } from '../governance/privacy';
import { sha256 } from '../ai/evidence';

type DbRow = Record<string, unknown>;

const SERVER_FIELDS = ['evidence', 'generation'];
export const HELDOUT_PERCENT = 20;

export function stripServerFields(content: unknown): DbRow {
  if (!content || typeof content !== 'object' || Array.isArray(content)) return {};
  const out: DbRow = {};
  for (const [k, v] of Object.entries(content as DbRow)) if (!SERVER_FIELDS.includes(k)) out[k] = v;
  return out;
}

/** Deterministic group split: every example from one cluster lands in the same split. */
export function splitForGroup(groupKey: string): 'train' | 'heldout' {
  const bucket = parseInt(sha256(`split:${groupKey}`).slice(0, 8), 16) % 100;
  return bucket < HELDOUT_PERCENT ? 'heldout' : 'train';
}

const TASK_TYPE: Record<string, string> = { brd: 'brd', prd: 'prd', story: 'stories', task: 'tasks' };

export function buildCorrectionRecord(params: {
  userId: string;
  doc: DbRow;
  cluster: DbRow | null;
  approvalId: string | null;
  approved: boolean;
  editedContent: DbRow | null;
  reason: string | null;
}): DbRow | null {
  const { doc, cluster, approved, editedContent } = params;
  const taskType = TASK_TYPE[String(doc['type'])];
  if (!taskType) return null;

  const original = stripServerFields(doc['content']);
  const edited = editedContent ? stripServerFields(editedContent) : null;
  const changed = edited !== null && JSON.stringify(edited) !== JSON.stringify(original);
  if (approved && !changed) return null; // plain approval: not a correction

  const gen = ((doc['content'] ?? {}) as DbRow)['generation'] as DbRow | undefined;
  const clusterId = String(doc['cluster_id'] ?? '');
  const context = [
    `Artifact type: ${doc['type']}`,
    `Problem: ${cluster?.['title'] ?? 'unknown'}`,
    `Summary: ${cluster?.['summary'] ?? 'not available'}`,
  ].join('\n');

  return {
    user_id: params.userId,
    document_id: doc['id'],
    approval_id: params.approvalId,
    cluster_id: clusterId || null,
    task_type: taskType,
    input_redacted: redactPII(context).text,
    original_output: original,
    preferred_output: approved ? edited : null,
    correction_reason: params.reason ? redactPII(params.reason).text.slice(0, 2000) : null,
    review_outcome: approved ? 'approved_with_edits' : 'rejected',
    prompt_version: (gen?.['prompt_version'] as string) ?? null,
    model: (gen?.['model'] as string) ?? null,
    evidence_version: (gen?.['evidence_version'] as string) ?? null,
    split: splitForGroup(clusterId || String(doc['id'])),
  };
}

/** Records a correction; never fails the approval if the table is missing. */
export async function recordCorrection(params: Parameters<typeof buildCorrectionRecord>[0]): Promise<DbRow | null> {
  const row = buildCorrectionRecord(params);
  if (!row) return null;
  const { data, error } = await getSupabaseClient().from('correction_examples').insert(row).select().maybeSingle();
  if (error) {
    if (!isMissingTableError(error)) console.warn(`⚠️  Correction not recorded: ${error.message}`);
    return null;
  }
  return (data as DbRow) ?? null;
}
