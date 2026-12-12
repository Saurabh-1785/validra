/**
 * Validra — Shared approval service (version-bound human review).
 *
 * Used by POST /approvals, the LangGraph review checkpoint and every
 * publishing entry point, so the same rules apply everywhere:
 *
 *   - Approval data comes only from an authenticated backend action.
 *   - An approval is bound to the document id + version + content hash.
 *     Any later edit to title/content changes the hash and invalidates it.
 *   - Evidence in an approved artifact must reference feedback that belongs
 *     to the artifact's cluster; invented ids/labels are refused.
 *   - Editing a parent marks its descendants stale and returns approved
 *     descendants to draft, so they must be re-approved.
 */

import { getSupabaseClient, isMissingColumnError, withoutKeys, fetchAllRows } from '../db/supabase';
import { advanceClusterStatus, getOwnedDocument } from './ownership';
import { BadRequestError, ConflictError, HttpError } from '../utils/errors';
import { documentContentHash, stableStringify } from './ai/evidence';
import { recordCorrection } from './learning/corrections';

type DbRow = Record<string, unknown>;

const APPROVAL_CLUSTER_STATUS: Record<string, string> = {
  brd: 'brd_generated',
  prd: 'prd_generated',
  story: 'stories_generated',
  task: 'tasks_generated',
};

export class PublishBlockedError extends HttpError {
  constructor(message: string) {
    super(409, message);
    this.name = 'PublishBlockedError';
  }
}

// ─── Evidence integrity ───────────────────────────────────────

async function clusterFeedbackIds(clusterId: string): Promise<Set<string>> {
  const db = getSupabaseClient();
  const rows = await fetchAllRows<DbRow>((from, to) =>
    db.from('cluster_feedback').select('feedback_id').eq('cluster_id', clusterId).range(from, to),
  );
  return new Set(rows.map((r) => String(r['feedback_id'])));
}

/**
 * Returns problems with an artifact's evidence: unknown feedback ids, or
 * evidence_refs that do not resolve to a listed evidence entry.
 */
export function evidenceProblems(content: unknown, clusterFeedback: Set<string>): string[] {
  if (!content || typeof content !== 'object') return [];
  const c = content as DbRow;
  const problems: string[] = [];
  const evidence = Array.isArray(c['evidence']) ? (c['evidence'] as DbRow[]) : [];
  const listed = new Set<string>();
  for (const e of evidence) {
    const fid = String(e?.['feedback_id'] ?? '');
    const ref = String(e?.['ref'] ?? '');
    if (!fid || !clusterFeedback.has(fid)) problems.push(`evidence ${ref || '(unlabelled)'} references feedback ${fid || '(none)'} that is not part of this cluster`);
    if (ref) listed.add(ref);
  }
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v as DbRow)) {
        if (k === 'evidence') continue;
        if (k === 'evidence_refs' && Array.isArray(val)) {
          for (const r of val) if (typeof r === 'string' && !listed.has(r)) problems.push(`evidence_refs label ${r} is not backed by a listed evidence record`);
        } else walk(val);
      }
    }
  };
  walk(c);
  return [...new Set(problems)];
}

// ─── Stale propagation ────────────────────────────────────────

/** Marks every descendant stale; approved descendants go back to draft. Published ones are left alone. */
export async function markDescendantsStale(documentId: string, userId: string): Promise<string[]> {
  const db = getSupabaseClient();
  const affected: string[] = [];
  let frontier = [documentId];
  while (frontier.length > 0) {
    const { data, error } = await db.from('documents').select('id, status').eq('user_id', userId).in('parent_id', frontier);
    if (error) throw new Error(`Failed to load dependent documents: ${error.message}`);
    const children = (data ?? []) as DbRow[];
    frontier = children.map((c) => String(c['id']));
    for (const child of children) {
      if (child['status'] === 'published') continue;
      const update: DbRow = { stale: true };
      if (child['status'] === 'approved') update['status'] = 'draft';
      let { error: upErr } = await db.from('documents').update(update).eq('id', child['id']).eq('user_id', userId);
      if (isMissingColumnError(upErr)) {
        ({ error: upErr } = await db.from('documents').update(withoutKeys(update, ['stale'])).eq('id', child['id']).eq('user_id', userId));
      }
      if (upErr) throw new Error(`Failed to mark dependent document stale: ${upErr.message}`);
      affected.push(String(child['id']));
    }
  }
  return affected;
}

// ─── Review decision ──────────────────────────────────────────

export interface ReviewInput {
  documentId: string;
  userId: string;
  approved: boolean;
  reviewNotes?: string;
  editedContent?: DbRow | null;
  /** Hash of the version the reviewer was looking at; rejects the decision if the document changed since. */
  expectedContentHash?: string;
}

export async function reviewDocument(input: ReviewInput): Promise<DbRow> {
  const db = getSupabaseClient();
  const { documentId, userId, approved, reviewNotes, editedContent } = input;

  const doc = await getOwnedDocument(documentId, userId);
  if (doc['status'] === 'published') {
    throw new ConflictError('Document is already published; its review decision can no longer change');
  }
  if (editedContent !== undefined && editedContent !== null && (typeof editedContent !== 'object' || Array.isArray(editedContent))) {
    throw new BadRequestError("'edited_content' must be a JSON object");
  }
  const currentHash = documentContentHash(doc);
  if (input.expectedContentHash && input.expectedContentHash !== currentHash) {
    throw new ConflictError('This document changed after you opened it. Reload it and review the latest version.');
  }

  const hasEdits = Boolean(editedContent) && stableStringify(editedContent) !== stableStringify(doc['content']);
  const finalContent = approved && hasEdits ? (editedContent as DbRow) : (doc['content'] as DbRow);

  if (approved) {
    const problems = evidenceProblems(finalContent, await clusterFeedbackIds(String(doc['cluster_id'])));
    if (problems.length > 0) {
      throw new BadRequestError(`Cannot approve: ${problems.slice(0, 5).join('; ')}`);
    }
  }

  const finalVersion = approved && hasEdits ? ((doc['version'] as number) ?? 1) + 1 : ((doc['version'] as number) ?? 1);
  const finalHash = documentContentHash({ title: doc['title'], content: finalContent });

  const approvalRow: DbRow = {
    document_id: documentId,
    approved,
    reviewed_by: userId,
    review_notes: reviewNotes ?? null,
    original_content: doc['content'],
    edited_content: editedContent ?? null,
    content_hash: approved ? finalHash : currentHash,
    document_version: finalVersion,
  };
  let ins = await db.from('approvals').insert(approvalRow).select().single();
  if (isMissingColumnError(ins.error)) {
    ins = await db.from('approvals').insert(withoutKeys(approvalRow, ['content_hash', 'document_version'])).select().single();
  }
  if (ins.error || !ins.data) throw new Error(`Failed to create approval: ${ins.error?.message}`);
  const approval = ins.data as DbRow;

  const docUpdate: DbRow = { status: approved ? 'approved' : 'rejected', content_hash: approved ? finalHash : currentHash };
  if (approved) docUpdate['stale'] = false;
  if (approved && hasEdits) {
    docUpdate['content'] = finalContent;
    docUpdate['version'] = finalVersion;
  }
  let upd = await db.from('documents').update(docUpdate).eq('id', documentId).eq('user_id', userId);
  if (isMissingColumnError(upd.error)) {
    upd = await db.from('documents').update(withoutKeys(docUpdate, ['content_hash', 'stale'])).eq('id', documentId).eq('user_id', userId);
  }
  if (upd.error) throw new Error(`Approval recorded but document update failed: ${upd.error.message}`);

  if (approved && hasEdits) await markDescendantsStale(documentId, userId);

  const target = APPROVAL_CLUSTER_STATUS[doc['type'] as string];
  if (approved && target && doc['cluster_id']) await advanceClusterStatus(doc['cluster_id'] as string, target);

  // Learning loop: capture human corrections (never blocks the review).
  try {
    const { data: cluster } = await db.from('clusters').select('id, title, summary').eq('id', doc['cluster_id']).maybeSingle();
    await recordCorrection({
      userId,
      doc,
      cluster: (cluster as DbRow) ?? null,
      approvalId: String(approval['id']),
      approved,
      editedContent: hasEdits ? (editedContent as DbRow) : null,
      reason: reviewNotes ?? null,
    });
  } catch (err) {
    console.warn('⚠️  Correction capture failed:', err instanceof Error ? err.message : err);
  }

  console.info(`✅ Document ${documentId} ${approved ? 'approved' : 'rejected'} by ${userId} (hash ${finalHash.slice(0, 12)})`);
  return { ...approval, content_hash: approval['content_hash'] ?? (approved ? finalHash : currentHash), document_version: finalVersion };
}

// ─── Publish gate (all entry points) ─────────────────────────

/**
 * Throws PublishBlockedError unless the document's CURRENT content carries a
 * valid, most-recent approval by its owner. Returns the bound content hash.
 */
export async function assertApprovedForPublish(doc: DbRow, userId: string): Promise<string> {
  const db = getSupabaseClient();
  const docId = String(doc['id']);
  if (doc['user_id'] !== userId) throw new PublishBlockedError('Only the document owner can publish it.');
  if (doc['stale'] === true) throw new PublishBlockedError('A parent document changed after this was approved. Review and approve it again.');
  if (!['approved', 'published'].includes(String(doc['status']))) {
    throw new PublishBlockedError(`Only approved documents can be published. Current status: ${doc['status']}`);
  }

  const { data, error } = await db
    .from('approvals')
    .select('*')
    .eq('document_id', docId)
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`Failed to load approvals: ${error.message}`);
  const latest = ((data ?? []) as DbRow[])[0];
  if (!latest) throw new PublishBlockedError('No approval is recorded for this document.');
  if (latest['approved'] !== true) throw new PublishBlockedError('The latest review rejected this document.');
  if (String(latest['reviewed_by']) !== userId) throw new PublishBlockedError('The approval was not made by the document owner.');

  const currentHash = documentContentHash(doc);
  const approvedHash =
    (latest['content_hash'] as string | null) ??
    // Approvals recorded before migration 001: derive the approved content.
    documentContentHash({ title: doc['title'], content: latest['edited_content'] ?? latest['original_content'] });
  if (approvedHash !== currentHash) {
    throw new PublishBlockedError('The document changed after it was approved. Approve the current version before publishing.');
  }

  const problems = evidenceProblems(doc['content'], await clusterFeedbackIds(String(doc['cluster_id'])));
  if (problems.length > 0) throw new PublishBlockedError(`Evidence check failed: ${problems[0]}`);

  return currentHash;
}
