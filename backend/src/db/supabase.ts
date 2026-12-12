/**
 * Validra — Supabase Client
 *
 * Creates a singleton Supabase client for database operations.
 * Fails gracefully with a clear error if credentials are missing.
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js';
import settings from '../config';

let _supabaseClient: SupabaseClient | null = null;

/** Tests only: install an in-memory client (null restores the real one). */
export function setSupabaseClientForTests(client: unknown): void {
  _supabaseClient = client as SupabaseClient | null;
}

export function getSupabaseClient(): SupabaseClient {
  if (_supabaseClient) return _supabaseClient;

  if (!settings.supabaseConfigured) {
    throw new RuntimeError(
      'Supabase is not configured. Please set SUPABASE_URL and SUPABASE_KEY in your .env file.',
    );
  }

  try {
    _supabaseClient = createClient(settings.supabaseUrl, settings.supabaseKey);
    console.info('✅ Supabase client initialized successfully');
    return _supabaseClient;
  } catch (err) {
    throw new RuntimeError(`Failed to connect to Supabase: ${err}`);
  }
}

export async function checkSupabaseConnection(): Promise<boolean> {
  try {
    const client = getSupabaseClient();
    const { error } = await client.from('feedback').select('id').limit(1);
    if (error) {
      console.error('Supabase health check failed:', error.message);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Typed runtime error to distinguish from DB errors */
export class RuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeError';
  }
}

// ─── Query Helpers ────────────────────────────────────────────

type PageResult<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/**
 * Fetches every row of a query by paging through it.
 * PostgREST caps responses at 1000 rows by default, so any "select all"
 * must page or it silently truncates.
 *
 * @param buildPage - builds the query for rows [from, to] (inclusive)
 */
export async function fetchAllRows<T>(
  buildPage: (from: number, to: number) => PageResult<T>,
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildPage(from, from + pageSize - 1);
    if (error) throw new Error(`Query failed: ${error.message}`);
    const page = data ?? [];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

/** Splits an array into chunks (keeps `.in()` filters under URL length limits). */
export function chunk<T>(items: T[], size = 200): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ─── Optional-column tolerance ────────────────────────────────

/**
 * True when PostgREST rejected a write because a column does not exist yet
 * (migration not applied). Lets new optional columns degrade gracefully.
 */
export function isMissingColumnError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST204' || error.code === '42703' || /column .* (does not exist|of .* in the schema cache)/i.test(error.message ?? '');
}

/** True when the table itself does not exist yet (migration not applied). */
export function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST205' || error.code === '42P01' || /Could not find the table|relation .* does not exist/i.test(error.message ?? '');
}

/** Drops the listed optional keys from a row. */
export function withoutKeys<T extends Record<string, unknown>>(row: T, keys: string[]): T {
  const copy = { ...row };
  for (const k of keys) delete copy[k];
  return copy;
}
