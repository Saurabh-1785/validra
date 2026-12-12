/**
 * Validra — n8n ingestion: credentials, normalized events, batch trigger.
 *
 * - Each workspace (user) gets server-generated ingestion tokens, stored only
 *   as SHA-256 hashes in `integrations` (type 'n8n'). Ownership is resolved
 *   from the token; any user/owner id in a request body is ignored.
 * - Events are validated and bounded, then saved through the existing
 *   deduplicating feedback writer (owner + source + external_id), so a
 *   replayed sheet row or webhook is accepted once.
 * - After N8N_BATCH_THRESHOLD new items (or an authorized manual trigger) a
 *   deduplicated batch analysis runs: clustering, then at most
 *   N8N_MAX_RUNS_PER_BATCH workflow runs (each pauses for human review;
 *   nothing is ever published automatically).
 * - Logs and sync records carry counts only — no secrets, no customer text.
 */

import settings from '../../config';
import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { saveFeedbackBatchDeduped } from '../saveFeedback';
import { FeedbackItem } from '../../types/feedback';
import { generateToken, hashToken } from '../governance/secrets';
import { BadRequestError, HttpError } from '../../utils/errors';

type DbRow = Record<string, unknown>;

export const MAX_EVENTS_PER_REQUEST = 200;
export const MAX_CONTENT_CHARS = 10_000;
const SOURCE_RE = /^[a-z][a-z0-9_]{1,31}$/;

export class IngestionAuthError extends HttpError {
  constructor(message = 'Missing or invalid ingestion credential') {
    super(401, message);
  }
}

export function assertN8nEnabled(): void {
  if (!settings.n8nEnabled) throw new HttpError(503, 'n8n ingestion is disabled (N8N_ENABLED=false). Manual and CSV ingestion remain available.');
}

// ─── Credentials ──────────────────────────────────────────────

export async function createIngestionCredential(userId: string, name?: string): Promise<{ integration: DbRow; token: string }> {
  const token = generateToken();
  const { data, error } = await getSupabaseClient()
    .from('integrations')
    .insert({
      user_id: userId,
      type: 'n8n',
      name: (name ?? 'n8n feedback ingestion').trim().slice(0, 100) || 'n8n feedback ingestion',
      api_key: hashToken(token),
      config: { token_hint: `${token.slice(0, 12)}…`, total_accepted: 0, total_duplicates: 0, total_errors: 0, new_since_analysis: 0 },
      is_active: true,
    })
    .select()
    .single();
  if (error || !data) throw new Error(`Failed to create ingestion credential: ${error?.message}`);
  return { integration: { ...(data as DbRow), api_key: '***hashed***' }, token };
}

/** Resolves the owning integration from a presented token (header). */
export async function authenticateIngestion(token: string | undefined): Promise<DbRow> {
  if (!token || !/^vld_n8n_[A-Za-z0-9_-]{20,}$/.test(token)) throw new IngestionAuthError();
  const { data, error } = await getSupabaseClient()
    .from('integrations')
    .select('*')
    .eq('type', 'n8n')
    .eq('api_key', hashToken(token))
    .eq('is_active', true)
    .limit(1);
  if (error) throw new Error(`Credential lookup failed: ${error.message}`);
  const row = ((data ?? []) as DbRow[])[0];
  if (!row || !row['user_id']) throw new IngestionAuthError();
  return row;
}

export function tokenFromHeaders(headers: Record<string, string | string[] | undefined>): string | undefined {
  const direct = headers['x-validra-ingestion-key'];
  if (typeof direct === 'string' && direct) return direct.trim();
  const auth = headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer vld_n8n_')) return auth.slice(7).trim();
  return undefined;
}

// ─── Simple per-credential rate limit (in-memory token bucket) ─

const buckets = new Map<string, { tokens: number; at: number }>();
export function rateLimit(key: string, perMinute = 60): void {
  const now = Date.now();
  const b = buckets.get(key) ?? { tokens: perMinute, at: now };
  b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60_000) * perMinute);
  b.at = now;
  if (b.tokens < 1) throw new HttpError(429, 'Too many ingestion requests. Slow down the workflow schedule.');
  b.tokens -= 1;
  buckets.set(key, b);
}

// ─── Event normalization ──────────────────────────────────────

export interface NormalizedEvent {
  source: string;
  external_id: string;
  content: string;
  rating?: number;
  created_at?: string;
  author?: string;
}

export function validateEvent(raw: unknown): { ok: true; event: NormalizedEvent } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'event must be an object' };
  const e = raw as DbRow;
  const source = typeof e['source'] === 'string' ? e['source'].trim().toLowerCase() : '';
  if (!SOURCE_RE.test(source)) return { ok: false, error: "'source' must be 2–32 chars: lowercase letters, digits, underscore" };
  const externalId = typeof e['external_id'] === 'string' ? e['external_id'].trim() : typeof e['external_id'] === 'number' ? String(e['external_id']) : '';
  if (!externalId || externalId.length > 200) return { ok: false, error: "'external_id' is required (≤ 200 chars) — use a stable response id, not a row number" };
  const content = typeof e['content'] === 'string' ? e['content'].trim() : '';
  if (!content) return { ok: false, error: "'content' is required" };
  if (content.length > MAX_CONTENT_CHARS) return { ok: false, error: `'content' exceeds ${MAX_CONTENT_CHARS} characters` };
  const out: NormalizedEvent = { source, external_id: externalId, content };
  if (e['rating'] !== undefined && e['rating'] !== null && e['rating'] !== '') {
    const r = Number(e['rating']);
    if (!Number.isFinite(r) || r < 0 || r > 10) return { ok: false, error: "'rating' must be a number between 0 and 10" };
    out.rating = r;
  }
  if (e['created_at'] !== undefined && e['created_at'] !== null && e['created_at'] !== '') {
    const t = Date.parse(String(e['created_at']));
    if (!Number.isFinite(t)) return { ok: false, error: "'created_at' must be an ISO-8601 timestamp" };
    out.created_at = new Date(t).toISOString();
  }
  if (typeof e['author'] === 'string' && e['author'].trim()) out.author = e['author'].trim().slice(0, 200);
  return { ok: true, event: out };
}

function toFeedbackItem(ev: NormalizedEvent, userId: string, integrationId: string): FeedbackItem {
  return {
    source: ev.source,
    author: ev.author ?? 'anonymous',
    content: ev.content,
    timestamp: ev.created_at ?? new Date().toISOString(),
    external_id: ev.external_id,
    userId,
    metadata: { ingested_via: 'n8n', integration_id: integrationId, ...(ev.rating !== undefined ? { rating: ev.rating } : {}) },
  } as FeedbackItem;
}

// ─── Ingest ───────────────────────────────────────────────────

export interface IngestResult {
  accepted: number;
  duplicates: number;
  errors: Array<{ index: number; error: string }>;
  batch_analysis: 'not_triggered' | 'triggered' | 'already_running';
}

export async function ingestEvents(integration: DbRow, body: unknown): Promise<IngestResult> {
  const userId = String(integration['user_id']);
  const integrationId = String(integration['id']);
  const rawEvents: unknown[] = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as DbRow)['events'])
      ? ((body as DbRow)['events'] as unknown[])
      : [body];
  if (rawEvents.length === 0) throw new BadRequestError('No events provided');
  if (rawEvents.length > MAX_EVENTS_PER_REQUEST) throw new HttpError(413, `At most ${MAX_EVENTS_PER_REQUEST} events per request`);

  const items: FeedbackItem[] = [];
  const errors: IngestResult['errors'] = [];
  rawEvents.forEach((raw, index) => {
    const v = validateEvent(raw);
    if (v.ok) items.push(toFeedbackItem(v.event, userId, integrationId));
    else errors.push({ index, error: v.error });
  });

  const { saved, skipped } = items.length ? await saveFeedbackBatchDeduped(items) : { saved: [], skipped: 0 };
  const accepted = saved.length;

  // Update sync stats on the credential's integration row (counts only).
  const cfg = { ...((integration['config'] ?? {}) as DbRow) };
  cfg['last_sync_at'] = new Date().toISOString();
  cfg['last_sync'] = { accepted, duplicates: skipped, errors: errors.length };
  cfg['total_accepted'] = Number(cfg['total_accepted'] ?? 0) + accepted;
  cfg['total_duplicates'] = Number(cfg['total_duplicates'] ?? 0) + skipped;
  cfg['total_errors'] = Number(cfg['total_errors'] ?? 0) + errors.length;
  cfg['new_since_analysis'] = Number(cfg['new_since_analysis'] ?? 0) + accepted;
  if (errors.length) cfg['last_error_at'] = cfg['last_sync_at'];

  let batch: IngestResult['batch_analysis'] = 'not_triggered';
  if (Number(cfg['new_since_analysis']) >= settings.n8nBatchThreshold) {
    batch = requestBatchAnalysis(userId, 'threshold');
    if (batch === 'triggered') cfg['new_since_analysis'] = 0;
  }
  await getSupabaseClient().from('integrations').update({ config: cfg }).eq('id', integrationId).eq('user_id', userId);

  const { error: syncErr } = await getSupabaseClient()
    .from('ingestion_syncs')
    .insert({ user_id: userId, integration_id: integrationId, source: 'n8n', accepted, duplicates: skipped, errors: errors.length, batch_triggered: batch === 'triggered' });
  if (syncErr && !isMissingTableError(syncErr)) console.warn('⚠️  Sync log not recorded:', syncErr.message);

  console.info(`📥 n8n ingest: accepted=${accepted} duplicates=${skipped} errors=${errors.length} batch=${batch}`);
  return { accepted, duplicates: skipped, errors, batch_analysis: batch };
}

// ─── Batch analysis (deduplicated per user) ──────────────────

const inFlight = new Set<string>();
let analyzer: (userId: string, reason: string) => Promise<unknown> = (u, r) => runBatchAnalysis(u, r);
/** Tests only: replace the batch analysis job. */
export function setBatchAnalyzerForTests(fn: ((userId: string, reason: string) => Promise<unknown>) | null): void {
  analyzer = fn ?? ((u, r) => runBatchAnalysis(u, r));
}
export const MAX_RUNS_PER_BATCH = Math.max(0, parseInt(process.env.N8N_MAX_RUNS_PER_BATCH ?? '1', 10) || 0);

/** Fire-and-forget; returns immediately. One batch per user at a time. */
export function requestBatchAnalysis(userId: string, reason: 'threshold' | 'manual'): 'triggered' | 'already_running' {
  if (inFlight.has(userId)) return 'already_running';
  inFlight.add(userId);
  void analyzer(userId, reason)
    .catch((err) => console.error('Batch analysis failed:', err instanceof Error ? err.message : err))
    .finally(() => inFlight.delete(userId));
  return 'triggered';
}

export async function runBatchAnalysis(userId: string, reason: string): Promise<DbRow> {
  const { clusterUnprocessedFeedback } = await import('../../ai/clusteringService');
  const { startRun, ACTIVE_STATUSES } = await import('../agent/runService');
  const clustering = await clusterUnprocessedFeedback(userId);

  const started: string[] = [];
  if (MAX_RUNS_PER_BATCH > 0) {
    const db = getSupabaseClient();
    const { data } = await db.from('clusters').select('id, feedback_count, status').eq('user_id', userId).neq('status', 'archived').order('updated_at', { ascending: false }).limit(10);
    const { data: active } = await db.from('workflow_runs').select('cluster_id').eq('user_id', userId).in('status', ACTIVE_STATUSES);
    const busy = new Set(((active ?? []) as DbRow[]).map((r) => String(r['cluster_id'])));
    for (const c of (data ?? []) as DbRow[]) {
      if (started.length >= MAX_RUNS_PER_BATCH) break;
      if (busy.has(String(c['id'])) || ['tasks_generated', 'approved', 'tickets_created'].includes(String(c['status']))) continue;
      try {
        const { created } = await startRun(userId, String(c['id']), 'n8n_batch');
        if (created) started.push(String(c['id']));
      } catch (err) {
        console.warn('Batch: could not start workflow:', err instanceof Error ? err.message : err);
        break; // e.g. migration not applied
      }
    }
  }
  console.info(`🧮 Batch analysis (${reason}): ${String(clustering['message'] ?? '')} Workflows started: ${started.length}`);
  return { clustering, workflows_started: started };
}

// ─── Status for the integrations page ────────────────────────

export async function getN8nStatus(userId: string): Promise<DbRow> {
  const db = getSupabaseClient();
  const { data } = await db.from('integrations').select('*').eq('user_id', userId).eq('type', 'n8n').order('created_at', { ascending: false });
  const creds = ((data ?? []) as DbRow[]).map((c) => {
    const cfg = (c['config'] ?? {}) as DbRow;
    return {
      id: c['id'],
      name: c['name'],
      is_active: c['is_active'],
      token_hint: cfg['token_hint'] ?? null,
      last_sync_at: cfg['last_sync_at'] ?? null,
      last_sync: cfg['last_sync'] ?? null,
      last_error_at: cfg['last_error_at'] ?? null,
      total_accepted: cfg['total_accepted'] ?? 0,
      total_duplicates: cfg['total_duplicates'] ?? 0,
      total_errors: cfg['total_errors'] ?? 0,
      new_since_analysis: cfg['new_since_analysis'] ?? 0,
      created_at: c['created_at'],
    };
  });
  let recent: DbRow[] = [];
  const syncs = await db.from('ingestion_syncs').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(10);
  if (!syncs.error) recent = (syncs.data ?? []) as DbRow[];
  return { enabled: settings.n8nEnabled, batch_threshold: settings.n8nBatchThreshold, max_runs_per_batch: MAX_RUNS_PER_BATCH, credentials: creds, recent_syncs: recent, batch_running: inFlight.has(userId) };
}
