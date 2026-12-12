/**
 * Validra — AI invocation records (usage, latency, gateway receipts).
 *
 * One row per model request in `ai_invocations`. Only redacted metadata is
 * stored: no prompts, no outputs, no customer text. Recording never breaks
 * generation: if the table is missing (migration not applied) a single
 * warning is logged and records are kept in a small in-memory ring buffer.
 */

import crypto from 'crypto';
import { getSupabaseClient } from '../../db/supabase';

export interface InvocationRecord {
  id: string;
  user_id: string;
  workflow_run_id: string | null;
  node: string | null;
  operation: string;
  provider: 'gemini_direct' | 'prune' | 'fake';
  requested_model: string;
  routed_model: string | null;
  prompt_version: string;
  evidence_version: string | null;
  status: 'success' | 'invalid_output' | 'error' | 'rejected';
  error_kind: string | null;
  attempts: number;
  correction_attempts: number;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_status: string | null;
  security_result: string | null;
  fallback_used: boolean;
  redaction_counts: Record<string, number>;
  receipt: Record<string, unknown> | null;
  receipt_status: 'absent' | 'unverified' | 'verified';
  created_at: string;
}

const RING_MAX = 500;
const ring: InvocationRecord[] = [];
let tableMissingWarned = false;

export function newInvocationId(): string {
  return crypto.randomUUID();
}

export async function recordInvocation(rec: InvocationRecord): Promise<void> {
  ring.push(rec);
  if (ring.length > RING_MAX) ring.shift();
  try {
    const { error } = await getSupabaseClient().from('ai_invocations').insert(rec);
    if (error) throw new Error(error.message);
  } catch (err) {
    if (!tableMissingWarned) {
      tableMissingWarned = true;
      console.warn(`⚠️  ai_invocations not recorded in the database (${err instanceof Error ? err.message : err}). Apply backend/src/db/migrations/001_agentic_integrations.sql.`);
    }
  }
}

export function recentInMemoryInvocations(userId: string): InvocationRecord[] {
  return ring.filter((r) => r.user_id === userId);
}

export interface GovernanceSummary {
  source: 'database' | 'memory';
  total_requests: number;
  by_provider: Record<string, number>;
  by_status: Record<string, number>;
  input_tokens: number;
  output_tokens: number;
  avg_latency_ms: number;
  cache: { hits: number; misses_or_off: number };
  security_events: number;
  fallbacks: number;
  redactions: number;
  receipts: { unverified: number; verified: number; absent: number };
  /** Sum of gateway-reported savings estimates (list-price), if any. NOT billed cost. */
  estimated_savings_usd_list_price: number | null;
  recent: InvocationRecord[];
}

export function summarizeInvocations(rows: InvocationRecord[], source: 'database' | 'memory'): GovernanceSummary {
  const by_provider: Record<string, number> = {};
  const by_status: Record<string, number> = {};
  let inTok = 0, outTok = 0, lat = 0, hits = 0, sec = 0, fb = 0, red = 0;
  const receipts = { unverified: 0, verified: 0, absent: 0 };
  let savings: number | null = null;
  for (const r of rows) {
    by_provider[r.provider] = (by_provider[r.provider] ?? 0) + 1;
    by_status[r.status] = (by_status[r.status] ?? 0) + 1;
    inTok += r.input_tokens ?? 0;
    outTok += r.output_tokens ?? 0;
    lat += r.latency_ms ?? 0;
    if (r.cache_status === 'hit') hits++;
    if (r.security_result && r.security_result !== 'pass' && r.security_result !== 'none') sec++;
    if (r.fallback_used) fb++;
    red += Object.values(r.redaction_counts ?? {}).reduce((a, b) => a + b, 0);
    receipts[r.receipt_status ?? 'absent']++;
    const saved = r.receipt?.['cost_saved'];
    if (typeof saved === 'number') savings = (savings ?? 0) + saved;
  }
  return {
    source,
    total_requests: rows.length,
    by_provider,
    by_status,
    input_tokens: inTok,
    output_tokens: outTok,
    avg_latency_ms: rows.length ? Math.round(lat / rows.length) : 0,
    cache: { hits, misses_or_off: rows.length - hits },
    security_events: sec,
    fallbacks: fb,
    redactions: red,
    receipts,
    estimated_savings_usd_list_price: savings === null ? null : Math.round(savings * 1e6) / 1e6,
    recent: rows.slice(0, 25),
  };
}

export async function getGovernanceSummary(userId: string, workflowRunId?: string): Promise<GovernanceSummary> {
  try {
    let q = getSupabaseClient()
      .from('ai_invocations')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(500);
    if (workflowRunId) q = q.eq('workflow_run_id', workflowRunId);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return summarizeInvocations((data ?? []) as InvocationRecord[], 'database');
  } catch {
    const rows = recentInMemoryInvocations(userId)
      .filter((r) => !workflowRunId || r.workflow_run_id === workflowRunId)
      .reverse();
    return summarizeInvocations(rows, 'memory');
  }
}
