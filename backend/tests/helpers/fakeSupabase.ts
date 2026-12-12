/**
 * In-memory stand-in for the subset of the Supabase JS query builder the
 * backend uses. Supports filters, ordering, ranges, counts, single/maybeSingle,
 * insert/update/delete/select chaining, unique constraints (23505), missing
 * tables (PGRST205), missing columns (PGRST204) and documents.parent_id
 * cascade deletes. Deterministic, monotonic timestamps.
 */

import crypto from 'crypto';

type Row = Record<string, unknown>;
type Err = { code?: string; message: string } | null;

export interface FakeOptions {
  /** Tables that exist. Others return PGRST205. */
  tables: string[];
  /** Optional column allowlists (simulate a pre-migration schema). */
  columns?: Record<string, string[]>;
  /** Unique keys per table. */
  unique?: Record<string, string[][]>;
  /** Partial unique checks: return an error message when a row conflicts. */
  partialUnique?: Record<string, (row: Row, all: Row[]) => boolean>;
  /** Auth token → user id map for auth.getUser. */
  tokens?: Record<string, string>;
}

let clock = Date.parse('2026-12-12T10:00:00.000Z');
const nowIso = () => new Date((clock += 7)).toISOString();

export class FakeSupabase {
  data: Record<string, Row[]> = {};
  constructor(public opts: FakeOptions) {
    for (const t of opts.tables) this.data[t] = [];
  }
  from(table: string) {
    return new Query(this, table);
  }
  seed(table: string, rows: Row[]): Row[] {
    const out = rows.map((r) => ({ id: crypto.randomUUID(), created_at: nowIso(), updated_at: nowIso(), ...r }));
    this.data[table].push(...out);
    return out;
  }
  auth = {
    getUser: async (token: string) => {
      const id = this.opts.tokens?.[token];
      return id ? { data: { user: { id } }, error: null } : { data: { user: null }, error: { message: 'invalid' } };
    },
  };
  rpc() {
    return Promise.resolve({ data: [], error: null });
  }
}

type Filter = (r: Row) => boolean;

class Query implements PromiseLike<{ data: unknown; error: Err; count?: number | null }> {
  private op: 'select' | 'insert' | 'update' | 'delete' = 'select';
  private filters: Filter[] = [];
  private orders: Array<[string, boolean]> = [];
  private rangeFrom = 0;
  private rangeTo = Infinity;
  private payload: Row[] | Row | null = null;
  private returning = false;
  private mode: 'many' | 'single' | 'maybe' = 'many';
  private countMode = false;
  private head = false;

  constructor(private db: FakeSupabase, private table: string) {}

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === 'select') this.op = 'select';
    else this.returning = true;
    if (opts?.count) this.countMode = true;
    if (opts?.head) this.head = true;
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = 'insert';
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }
  update(obj: Row) {
    this.op = 'update';
    this.payload = obj;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  eq(c: string, v: unknown) { this.filters.push((r) => r[c] === v || (r[c] !== undefined && r[c] !== null && String(r[c]) === String(v) && typeof v !== 'boolean')); return this; }
  neq(c: string, v: unknown) { this.filters.push((r) => r[c] !== v); return this; }
  in(c: string, vs: unknown[]) { this.filters.push((r) => vs.includes(r[c])); return this; }
  is(c: string, v: unknown) { this.filters.push((r) => (r[c] ?? null) === v); return this; }
  not(c: string, op: string, v: string) {
    if (op === 'in') { const list = v.replace(/[()]/g, '').split(','); this.filters.push((r) => !list.includes(String(r[c]))); }
    else if (op === 'is') this.filters.push((r) => (r[c] ?? null) !== (v === 'null' ? null : v));
    return this;
  }
  lt(c: string, v: unknown) { this.filters.push((r) => String(r[c]) < String(v)); return this; }
  lte(c: string, v: unknown) { this.filters.push((r) => String(r[c]) <= String(v)); return this; }
  gt(c: string, v: unknown) { this.filters.push((r) => String(r[c]) > String(v)); return this; }
  gte(c: string, v: unknown) { this.filters.push((r) => String(r[c]) >= String(v)); return this; }
  order(c: string, o?: { ascending?: boolean }) { this.orders.push([c, o?.ascending !== false]); return this; }
  range(a: number, b: number) { this.rangeFrom = a; this.rangeTo = b; return this; }
  limit(n: number) { this.rangeTo = this.rangeFrom + n - 1; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }

  then<A, B>(ok?: ((v: { data: unknown; error: Err; count?: number | null }) => A) | null, bad?: ((e: unknown) => B) | null): PromiseLike<A | B> {
    return Promise.resolve()
      .then(() => this.exec())
      .then(ok, bad);
  }

  private missingColumn(row: Row): Err {
    const allowed = this.db.opts.columns?.[this.table];
    if (!allowed) return null;
    const bad = Object.keys(row).find((k) => !allowed.includes(k));
    return bad ? { code: 'PGRST204', message: `Could not find the '${bad}' column of '${this.table}' in the schema cache` } : null;
  }

  private uniqueViolation(row: Row, all: Row[], self?: Row): Err {
    for (const key of this.db.opts.unique?.[this.table] ?? []) {
      if (key.some((k) => row[k] === undefined || row[k] === null)) continue;
      if (all.some((o) => o !== self && key.every((k) => o[k] === row[k]))) return { code: '23505', message: `duplicate key on ${this.table}(${key.join(',')})` };
    }
    const partial = this.db.opts.partialUnique?.[this.table];
    if (partial && partial(row, all.filter((o) => o !== self))) return { code: '23505', message: `duplicate key (partial) on ${this.table}` };
    return null;
  }

  private exec(): { data: unknown; error: Err; count?: number | null } {
    const rows = this.db.data[this.table];
    if (!rows) return { data: null, error: { code: 'PGRST205', message: `Could not find the table 'public.${this.table}' in the schema cache` } };
    const match = (r: Row) => this.filters.every((f) => f(r));
    let result: Row[] = [];

    if (this.op === 'insert') {
      const created: Row[] = [];
      for (const raw of this.payload as Row[]) {
        const err = this.missingColumn(raw);
        if (err) return { data: null, error: err };
        const row = { id: crypto.randomUUID(), created_at: nowIso(), updated_at: nowIso(), ...structuredClone(raw) };
        const dup = this.uniqueViolation(row, [...rows, ...created]);
        if (dup) return { data: null, error: dup };
        created.push(row);
      }
      rows.push(...created);
      result = created;
      if (!this.returning) return { data: null, error: null };
    } else if (this.op === 'update') {
      const err = this.missingColumn(this.payload as Row);
      if (err) return { data: null, error: err };
      const targets = rows.filter(match);
      for (const r of targets) {
        const next = { ...r, ...structuredClone(this.payload as Row), updated_at: nowIso() };
        const dup = this.uniqueViolation(next, rows, r);
        if (dup) return { data: null, error: dup };
      }
      for (const r of targets) Object.assign(r, structuredClone(this.payload as Row), { updated_at: nowIso() });
      result = targets;
      if (!this.returning) return { data: null, error: null };
    } else if (this.op === 'delete') {
      const targets = rows.filter(match);
      const ids = new Set(targets.map((t) => t['id']));
      if (this.table === 'documents') {
        // ON DELETE CASCADE parent_id
        let frontier = [...ids];
        while (frontier.length) {
          const kids = rows.filter((r) => frontier.includes(r['parent_id']) && !ids.has(r['id']));
          kids.forEach((k) => ids.add(k['id']));
          frontier = kids.map((k) => k['id']);
        }
      }
      this.db.data[this.table] = rows.filter((r) => !ids.has(r['id']));
      result = targets;
      if (!this.returning) return { data: null, error: null };
    } else {
      result = rows.filter(match);
    }

    for (const [c, asc] of [...this.orders].reverse()) {
      result = [...result].sort((a, b) => {
        const x = String(a[c] ?? ''), y = String(b[c] ?? '');
        return x === y ? 0 : (x < y ? -1 : 1) * (asc ? 1 : -1);
      });
    }
    const count = result.length;
    if (this.op === 'select') result = result.slice(this.rangeFrom, this.rangeTo === Infinity ? undefined : this.rangeTo + 1);
    const out = structuredClone(result);
    if (this.head) return { data: null, error: null, count };
    if (this.mode === 'single') {
      if (out.length !== 1) return { data: null, error: { code: 'PGRST116', message: `expected 1 row, got ${out.length}` } };
      return { data: out[0], error: null, count };
    }
    if (this.mode === 'maybe') return { data: out[0] ?? null, error: null, count };
    return { data: out, error: null, count: this.countMode ? count : null };
  }
}

export const ALL_TABLES = [
  'feedback', 'embeddings', 'clusters', 'cluster_feedback', 'documents', 'approvals', 'integrations', 'ticket_links', 'profiles',
  'workflow_runs', 'ai_invocations', 'publish_operations', 'ingestion_syncs', 'correction_examples', 'dataset_versions', 'reference_examples', 'evaluation_runs',
];

export const ACTIVE = ['queued', 'running', 'needs_evidence', 'awaiting_review'];

export function createFakeDb(overrides: Partial<FakeOptions> = {}): FakeSupabase {
  return new FakeSupabase({
    tables: ALL_TABLES,
    unique: {
      ticket_links: [['document_id', 'integration_id']],
      publish_operations: [['operation_id']],
      workflow_runs: [['thread_id']],
    },
    partialUnique: {
      workflow_runs: (row, all) => ACTIVE.includes(String(row['status'])) && all.some((o) => o['cluster_id'] === row['cluster_id'] && ACTIVE.includes(String(o['status']))),
    },
    ...overrides,
  });
}

export const USER_A = '00000000-0000-4000-8000-00000000000a';
export const USER_B = '00000000-0000-4000-8000-00000000000b';

/** Seeds a cluster with feedback for a user; returns ids. */
export function seedCluster(db: FakeSupabase, userId: string, texts: string[], summary: string | null = 'Order history is slow') {
  const [cluster] = db.seed('clusters', [{ user_id: userId, title: 'Slow order history', summary, status: 'clustered', feedback_count: texts.length, confidence_score: 0 }]);
  const fb = db.seed('feedback', texts.map((t, i) => ({ user_id: userId, source: 'synthetic', author: `u${i}`, content: t, timestamp: `2026-12-0${(i % 9) + 1}T10:00:00Z`, metadata: {} })));
  db.seed('cluster_feedback', fb.map((f) => ({ cluster_id: cluster['id'], feedback_id: f['id'], similarity_score: 0.9 })));
  return { clusterId: String(cluster['id']), feedbackIds: fb.map((f) => String(f['id'])) };
}
