/**
 * Validra — Correction management + versioned dataset export.
 *
 * Export rules (enforced here, not in the UI):
 *   - only consented, non-withdrawn, human-approved corrections
 *     (`approved_with_edits` with a preferred output) — never rejections,
 *     never unreviewed AI output;
 *   - only the `train` split; held-out examples never leave for adaptation;
 *   - every text field is re-redacted at export time and the output is
 *     scanned for secrets/PII leftovers; a hit aborts the export;
 *   - server-owned evidence ids and excerpts are stripped.
 *
 * Format: JSONL (default) or CSV with columns
 *   prompt, completion, rejected, task_type, correction_reason, review_status
 * which map to Adaption's column_mapping {prompt, completion} (and
 * chosen/rejected for preference pairs).
 */

import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { BadRequestError, HttpError, NotFoundError } from '../../utils/errors';
import { redactPII, totalRedactions } from '../governance/privacy';
import { sha256 } from '../ai/evidence';

type DbRow = Record<string, unknown>;

export class LearningMigrationRequired extends HttpError {
  constructor() {
    super(503, 'Learning tables are missing. Apply backend/src/db/migrations/001_agentic_integrations.sql.');
  }
}

function ok<T>(res: { data: T; error: { code?: string; message: string } | null }, what: string): T {
  if (res.error) {
    if (isMissingTableError(res.error)) throw new LearningMigrationRequired();
    throw new Error(`${what}: ${res.error.message}`);
  }
  return res.data;
}

export async function listCorrections(userId: string): Promise<DbRow[]> {
  return (ok(
    await getSupabaseClient().from('correction_examples').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(500),
    'Failed to list corrections',
  ) ?? []) as DbRow[];
}

export async function setConsent(userId: string, ids: string[], consent: boolean): Promise<number> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) throw new BadRequestError("'ids' must list 1–500 correction ids");
  const now = new Date().toISOString();
  const data = ok(
    await getSupabaseClient()
      .from('correction_examples')
      .update(consent ? { consent: true, consented_at: now, withdrawn: false, withdrawn_at: null } : { consent: false, withdrawn: true, withdrawn_at: now })
      .eq('user_id', userId)
      .in('id', ids)
      .select('id'),
    'Failed to update consent',
  ) as DbRow[] | null;
  return (data ?? []).length;
}

export async function deleteCorrection(userId: string, id: string): Promise<void> {
  const data = ok(await getSupabaseClient().from('correction_examples').delete().eq('user_id', userId).eq('id', id).select('id'), 'Failed to delete correction') as DbRow[] | null;
  if (!data || data.length === 0) throw new NotFoundError('Correction not found');
}

// ─── Export ───────────────────────────────────────────────────

const LEAK_PATTERNS = [/@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, /\b(?:sk|prune|pt_live|ghp)[-_][A-Za-z0-9]{12,}/, /\beyJ[A-Za-z0-9_-]{10,}\./];

function redactValue(v: unknown): unknown {
  if (typeof v === 'string') return redactPII(v).text;
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    const out: DbRow = {};
    for (const [k, val] of Object.entries(v as DbRow)) {
      if (k === 'evidence' || k === 'generation' || k === 'evidence_refs') continue;
      out[k] = redactValue(val);
    }
    return out;
  }
  return v;
}

export interface ExportRecord {
  prompt: string;
  completion: string;
  rejected: string;
  task_type: string;
  correction_reason: string;
  review_status: 'approved';
}

export function toExportRecord(c: DbRow): ExportRecord {
  const original = redactValue(c['original_output']);
  const preferred = redactValue(c['preferred_output']);
  const input = redactPII(String(c['input_redacted'] ?? '')).text;
  return {
    prompt: `${input}\n\nImprove this draft ${c['task_type']} artifact:\n${JSON.stringify(original)}`,
    completion: JSON.stringify(preferred),
    rejected: JSON.stringify(original),
    task_type: String(c['task_type']),
    correction_reason: redactPII(String(c['correction_reason'] ?? '')).text,
    review_status: 'approved',
  };
}

export function isExportable(c: DbRow): boolean {
  return c['consent'] === true && c['withdrawn'] !== true && c['review_outcome'] === 'approved_with_edits' && c['preferred_output'] != null && c['split'] === 'train';
}

function csvCell(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function serialize(records: ExportRecord[], format: 'jsonl' | 'csv'): string {
  if (format === 'jsonl') return records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  const cols: Array<keyof ExportRecord> = ['prompt', 'completion', 'rejected', 'task_type', 'correction_reason', 'review_status'];
  return [cols.join(','), ...records.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\n') + '\n';
}

export function scanForLeaks(text: string): string[] {
  const hits = LEAK_PATTERNS.filter((re) => re.test(text)).map((re) => re.source);
  if (totalRedactions(redactPII(text).counts) > 0) hits.push('unredacted PII');
  return hits;
}

/** Builds the export for a set of corrections (re-checking eligibility every time). */
export function buildExport(rows: DbRow[], format: 'jsonl' | 'csv'): { content: string; ids: string[]; heldout: number; sha: string } {
  const eligible = rows.filter(isExportable);
  const records = eligible.map(toExportRecord);
  const content = serialize(records, format);
  const leaks = scanForLeaks(content);
  if (leaks.length) throw new BadRequestError(`Export aborted: possible sensitive data detected (${leaks.join(', ')}).`);
  return { content, ids: eligible.map((r) => String(r['id'])), heldout: rows.filter((r) => r['split'] === 'heldout').length, sha: sha256(content) };
}

export async function createDatasetVersion(userId: string, format: 'jsonl' | 'csv' = 'jsonl'): Promise<{ version: DbRow; content: string }> {
  const rows = await listCorrections(userId);
  const { content, ids, heldout, sha } = buildExport(rows, format);
  if (ids.length === 0) throw new BadRequestError('No exportable corrections yet. Approve edited documents and give consent for export first.');
  const label = `corrections-${new Date().toISOString().slice(0, 10)}-${sha.slice(0, 8)}`;
  const version = ok(
    await getSupabaseClient()
      .from('dataset_versions')
      .insert({ user_id: userId, label, format, record_count: ids.length, heldout_count: heldout, sha256: sha, example_ids: ids })
      .select()
      .single(),
    'Failed to record dataset version',
  ) as DbRow;
  return { version, content };
}

export async function listDatasetVersions(userId: string): Promise<DbRow[]> {
  return (ok(await getSupabaseClient().from('dataset_versions').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(100), 'Failed to list datasets') ?? []) as DbRow[];
}

export async function getDatasetVersion(userId: string, id: string): Promise<DbRow> {
  const data = ok(await getSupabaseClient().from('dataset_versions').select('*').eq('user_id', userId).eq('id', id).maybeSingle(), 'Failed to load dataset');
  if (!data) throw new NotFoundError('Dataset version not found');
  return data as DbRow;
}

/** Rebuilds a stored version's content from its example ids, dropping any withdrawn since. */
export async function rebuildDatasetContent(userId: string, version: DbRow): Promise<{ content: string; ids: string[] }> {
  const ids = (version['example_ids'] as string[]) ?? [];
  if (ids.length === 0) return { content: '', ids: [] };
  const rows = (ok(await getSupabaseClient().from('correction_examples').select('*').eq('user_id', userId).in('id', ids), 'Failed to load examples') ?? []) as DbRow[];
  const built = buildExport(rows, (version['format'] as 'jsonl' | 'csv') ?? 'jsonl');
  return { content: built.content, ids: built.ids };
}

// ─── Reference examples (promotion requires a human action) ──

export async function promoteCorrection(userId: string, correctionId: string): Promise<DbRow> {
  const db = getSupabaseClient();
  const c = ok(await db.from('correction_examples').select('*').eq('user_id', userId).eq('id', correctionId).maybeSingle(), 'Failed to load correction') as DbRow | null;
  if (!c) throw new NotFoundError('Correction not found');
  if (c['review_outcome'] !== 'approved_with_edits' || !c['preferred_output']) throw new BadRequestError('Only approved corrections can become reference examples.');
  if (c['split'] !== 'train') throw new BadRequestError('Held-out examples are reserved for evaluation and cannot be used as reference examples.');
  if (c['withdrawn'] === true) throw new BadRequestError('This correction was withdrawn.');
  const rec = toExportRecord(c);
  return ok(
    await db
      .from('reference_examples')
      .insert({ user_id: userId, task_type: c['task_type'], input: rec.prompt, output: rec.completion, source: 'correction', correction_id: correctionId, status: 'approved', approved_by: userId, approved_at: new Date().toISOString() })
      .select()
      .single(),
    'Failed to create reference example',
  ) as DbRow;
}

export async function listReferenceExamples(userId: string): Promise<DbRow[]> {
  return (ok(await getSupabaseClient().from('reference_examples').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(200), 'Failed to list reference examples') ?? []) as DbRow[];
}

export async function reviewReferenceExample(userId: string, id: string, approve: boolean): Promise<DbRow> {
  const data = ok(
    await getSupabaseClient()
      .from('reference_examples')
      .update(approve ? { status: 'approved', approved_by: userId, approved_at: new Date().toISOString() } : { status: 'rejected' })
      .eq('user_id', userId)
      .eq('id', id)
      .select()
      .maybeSingle(),
    'Failed to update reference example',
  );
  if (!data) throw new NotFoundError('Reference example not found');
  return data as DbRow;
}
