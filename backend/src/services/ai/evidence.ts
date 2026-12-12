/**
 * Validra — Evidence snapshots.
 *
 * A snapshot is the server-owned, versioned set of feedback records a
 * generation step may cite. Records get short labels (F1…Fn) for the
 * prompt; the label → feedback UUID map never leaves the server, so the
 * model cannot introduce a record that was not retrieved for the owner.
 */

import crypto from 'crypto';
import { neutralizeDelimiters, redactPII } from '../governance/privacy';

type DbRow = Record<string, unknown>;

export interface EvidenceRecord {
  ref: string;
  feedback_id: string;
  source: string;
  content: string;
  similarity: number | null;
  timestamp: string;
}

export interface EvidenceSnapshot {
  version: string;
  records: EvidenceRecord[];
  /** Total linked feedback items, including ones beyond the prompt cap. */
  total_items: number;
}

export const MAX_EVIDENCE_RECORDS = 40;
export const MAX_EVIDENCE_CHARS = 24_000;
const EXCERPT_CHARS = 240;

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Deterministic JSON (sorted keys) for content hashing. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Content hash an approval is bound to: title + content. */
export function documentContentHash(doc: { title?: unknown; content?: unknown }): string {
  return sha256(stableStringify({ title: doc.title ?? null, content: doc.content ?? {} }));
}

/**
 * Builds a snapshot from cluster feedback rows. Order is deterministic
 * (most similar first, then oldest first, then id) so the same evidence
 * always yields the same labels and version.
 */
export function buildEvidenceSnapshot(items: DbRow[]): EvidenceSnapshot {
  const sorted = [...items].sort((a, b) => {
    const sa = typeof a['similarity_score'] === 'number' ? (a['similarity_score'] as number) : -1;
    const sb = typeof b['similarity_score'] === 'number' ? (b['similarity_score'] as number) : -1;
    if (sb !== sa) return sb - sa;
    const ta = String(a['timestamp'] ?? a['created_at'] ?? '');
    const tb = String(b['timestamp'] ?? b['created_at'] ?? '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return String(a['id']).localeCompare(String(b['id']));
  });

  const records: EvidenceRecord[] = [];
  let chars = 0;
  for (const item of sorted) {
    if (records.length >= MAX_EVIDENCE_RECORDS) break;
    const content = String(item['content'] ?? '').replace(/\s+/g, ' ').trim();
    if (!content) continue;
    if (chars + content.length > MAX_EVIDENCE_CHARS && records.length > 0) break;
    chars += content.length;
    records.push({
      ref: `F${records.length + 1}`,
      feedback_id: String(item['id']),
      source: String(item['source'] ?? 'unknown'),
      content,
      similarity: typeof item['similarity_score'] === 'number' ? (item['similarity_score'] as number) : null,
      timestamp: String(item['timestamp'] ?? item['created_at'] ?? ''),
    });
  }

  const version = sha256(records.map((r) => `${r.feedback_id}:${sha256(r.content)}`).join('|')).slice(0, 16);
  return { version, records, total_items: items.length };
}

export function allowedRefs(snapshot: EvidenceSnapshot): Set<string> {
  return new Set(snapshot.records.map((r) => r.ref));
}

/**
 * Renders evidence for a prompt: PII-redacted, delimiter-neutralized,
 * wrapped in a data block. Returns redaction counts for governance records.
 */
export function renderEvidenceForPrompt(snapshot: EvidenceSnapshot): { text: string; redactions: Record<string, number> } {
  const redactions: Record<string, number> = {};
  const lines = snapshot.records.map((r) => {
    const { text, counts } = redactPII(neutralizeDelimiters(r.content));
    for (const [k, v] of Object.entries(counts)) redactions[k] = (redactions[k] ?? 0) + v;
    return `[${r.ref}] (source: ${r.source}) ${text}`;
  });
  return { text: `<customer_feedback>\n${lines.join('\n')}\n</customer_feedback>`, redactions };
}

export interface ResolvedEvidence {
  ref: string;
  feedback_id: string;
  source: string;
  excerpt: string;
}

/** Maps labels to server-owned records with short, redacted excerpts. Unknown labels are dropped. */
export function resolveEvidence(refs: Iterable<string>, snapshot: EvidenceSnapshot): ResolvedEvidence[] {
  const byRef = new Map(snapshot.records.map((r) => [r.ref, r]));
  const out: ResolvedEvidence[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const r = byRef.get(ref);
    if (!r || seen.has(ref)) continue;
    seen.add(ref);
    const excerpt = redactPII(r.content).text;
    out.push({
      ref,
      feedback_id: r.feedback_id,
      source: r.source,
      excerpt: excerpt.length > EXCERPT_CHARS ? `${excerpt.slice(0, EXCERPT_CHARS - 1)}…` : excerpt,
    });
  }
  return out;
}
