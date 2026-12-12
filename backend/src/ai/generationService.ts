/**
 * Validra — Generation Service
 *
 * BRD → PRD → stories → tasks, generated through the shared LangChain AI
 * service (services/ai/modelService.ts). Used by both the legacy
 * /pipeline/generate-* routes and the LangGraph workflow nodes, so there is
 * one mutating pipeline.
 *
 * - Every model response is parsed, schema-validated and evidence-checked
 *   before it is stored; evidence labels are resolved server-side to
 *   feedback ids + excerpts (`content.evidence`).
 * - Generation is idempotent: if the document for a step already exists
 *   (same cluster + parent), it is returned instead of creating a duplicate.
 * - Cluster status only moves forward (see advanceClusterStatus).
 */

import { getCluster, updateCluster } from '../services/clusterService';
import { createDocument } from '../services/documentService';
import { getSupabaseClient } from '../db/supabase';
import { advanceClusterStatus, getOwnedCluster, getOwnedDocument } from '../services/ownership';
import { computeEvidenceBreakdown } from '../services/decisionService';
import { BadRequestError } from '../utils/errors';
import { generateStructured, type GenerationMeta, type RequestBudget } from '../services/ai/modelService';
import { buildEvidenceSnapshot, resolveEvidence, type EvidenceSnapshot } from '../services/ai/evidence';
import { BrdSchema, PrdSchema, StoriesSchema, SummarySchema, TaskSchema, collectEvidenceRefs } from '../services/ai/schemas';
import type { Operation } from '../services/ai/prompts';
import { getReferenceExamples } from '../services/learning/referenceExamples';

type DbRow = Record<string, unknown>;

/** Options passed by the LangGraph workflow (absent for direct API calls). */
export interface GenerationOptions {
  workflowId?: string | null;
  node?: string;
  budget?: RequestBudget;
}

// ─── Lookup helpers ───────────────────────────────────────────

async function findDocuments(clusterId: string, type: string, parentId?: string): Promise<DbRow[]> {
  const db = getSupabaseClient();
  let q = db
    .from('documents')
    .select('*')
    .eq('cluster_id', clusterId)
    .eq('type', type)
    .order('created_at', { ascending: true });
  if (parentId) q = q.eq('parent_id', parentId);
  const { data, error } = await q;
  if (error) throw new Error(`Failed to look up ${type} documents: ${error.message}`);
  return (data ?? []) as DbRow[];
}

async function getParentDocument(
  documentId: string,
  expectedType: string,
  clusterId: string,
  userId: string,
): Promise<DbRow> {
  const doc = await getOwnedDocument(documentId, userId);
  if (doc['type'] !== expectedType) {
    throw new BadRequestError(`Document ${documentId} is a ${doc['type']}, expected ${expectedType}`);
  }
  if (doc['cluster_id'] !== clusterId) {
    throw new BadRequestError(`Document ${documentId} does not belong to cluster ${clusterId}`);
  }
  return doc;
}

/** Loads the owner's cluster feedback and builds the versioned evidence snapshot. */
export async function loadClusterEvidence(
  clusterId: string,
  userId: string,
): Promise<{ cluster: DbRow; items: DbRow[]; snapshot: EvidenceSnapshot }> {
  const cluster = await getCluster(clusterId, true, userId);
  const items = (cluster['feedback_items'] ?? []) as DbRow[];
  if (items.length === 0) throw new BadRequestError('No feedback items found in cluster');
  return { cluster, items, snapshot: buildEvidenceSnapshot(items) };
}

/** Strips server-owned fields before an artifact is shown to the model as a parent. */
function forPrompt(content: unknown): unknown {
  if (!content || typeof content !== 'object') return content;
  const { evidence: _e, generation: _g, ...rest } = content as DbRow;
  return rest;
}

function generationRecord(meta: GenerationMeta): DbRow {
  return {
    invocation_id: meta.invocation_id,
    provider: meta.provider,
    model: meta.model,
    routed_model: meta.routed_model,
    prompt_version: meta.prompt_version,
    evidence_version: meta.evidence_version,
    latency_ms: meta.latency_ms,
    correction_attempts: meta.correction_attempts,
    generated_at: new Date().toISOString(),
  };
}

/** Adds server-resolved evidence (feedback ids + excerpts) and generation metadata to content. */
function withEvidence(data: DbRow, snapshot: EvidenceSnapshot, meta: GenerationMeta): DbRow {
  return {
    ...data,
    evidence: resolveEvidence(collectEvidenceRefs(data), snapshot),
    generation: generationRecord(meta),
  };
}

async function refExamples(userId: string, op: Operation) {
  try {
    return await getReferenceExamples(userId, op);
  } catch {
    return [];
  }
}

// ─── Confidence scoring ───────────────────────────────────────

/**
 * 0–100 deterministic evidence strength from volume, semantic agreement
 * and specificity (decisionService.computeEvidenceBreakdown).
 */
export function computeConfidence(items: DbRow[]): number {
  return computeEvidenceBreakdown(items).overall_score;
}

// ─── Pipeline steps ───────────────────────────────────────────

export async function summarizeCluster(clusterId: string, userId: string, opts: GenerationOptions = {}): Promise<DbRow> {
  const { items, snapshot } = await loadClusterEvidence(clusterId, userId);

  const { data, meta } = await generateStructured({
    operation: 'summary',
    ownerId: userId,
    workflowId: opts.workflowId,
    node: opts.node ?? 'summarize',
    evidence: snapshot,
    schema: SummarySchema,
    tier: 'fast',
    budget: opts.budget,
  });

  await updateCluster(clusterId, {
    title: data.title.slice(0, 200),
    summary: data.summary,
    confidenceScore: computeConfidence(items),
  });
  await advanceClusterStatus(clusterId, 'clustered');

  return { ...data, evidence: resolveEvidence(data.evidence_refs, snapshot), generation: generationRecord(meta) };
}

export async function generateBrd(clusterId: string, userId: string, opts: GenerationOptions = {}): Promise<DbRow> {
  const cluster = await getOwnedCluster(clusterId, userId);
  const summary = cluster['summary'] as string | undefined;
  if (!summary) throw new BadRequestError('Cluster must be summarized before generating BRD');

  const existing = await findDocuments(clusterId, 'brd');
  if (existing.length > 0) return existing[0];

  const { snapshot } = await loadClusterEvidence(clusterId, userId);
  const { data, meta } = await generateStructured({
    operation: 'brd',
    ownerId: userId,
    workflowId: opts.workflowId,
    node: opts.node ?? 'generate_brd',
    evidence: snapshot,
    schema: BrdSchema,
    promptInput: {
      parent: { cluster_title: cluster['title'], cluster_summary: summary },
      parentLabel: 'Cluster summary',
      referenceExamples: await refExamples(userId, 'brd'),
    },
    budget: opts.budget,
  });

  const doc = await createDocument({
    clusterId,
    userId,
    docType: 'brd',
    title: data.title,
    content: withEvidence(data as unknown as DbRow, snapshot, meta),
  });

  await advanceClusterStatus(clusterId, 'brd_generated');
  return doc;
}

export async function generatePrd(clusterId: string, brdId: string, userId: string, opts: GenerationOptions = {}): Promise<DbRow> {
  const brd = await getParentDocument(brdId, 'brd', clusterId, userId);

  const existing = await findDocuments(clusterId, 'prd', brdId);
  if (existing.length > 0) return existing[0];

  const { snapshot } = await loadClusterEvidence(clusterId, userId);
  const { data, meta } = await generateStructured({
    operation: 'prd',
    ownerId: userId,
    workflowId: opts.workflowId,
    node: opts.node ?? 'generate_prd',
    evidence: snapshot,
    schema: PrdSchema,
    promptInput: { parent: forPrompt(brd['content']), parentLabel: 'Parent BRD', referenceExamples: await refExamples(userId, 'prd') },
    budget: opts.budget,
  });

  const doc = await createDocument({
    clusterId,
    userId,
    docType: 'prd',
    title: data.title,
    content: withEvidence(data as unknown as DbRow, snapshot, meta),
    parentId: brdId,
  });

  await advanceClusterStatus(clusterId, 'prd_generated');
  return doc;
}

export async function generateStories(clusterId: string, prdId: string, userId: string, opts: GenerationOptions = {}): Promise<DbRow[]> {
  const prd = await getParentDocument(prdId, 'prd', clusterId, userId);

  const existing = await findDocuments(clusterId, 'story', prdId);
  if (existing.length > 0) return existing;

  const { snapshot } = await loadClusterEvidence(clusterId, userId);
  const { data, meta } = await generateStructured({
    operation: 'stories',
    ownerId: userId,
    workflowId: opts.workflowId,
    node: opts.node ?? 'generate_stories',
    evidence: snapshot,
    schema: StoriesSchema,
    promptInput: { parent: forPrompt(prd['content']), parentLabel: 'Parent PRD', referenceExamples: await refExamples(userId, 'stories') },
    budget: opts.budget,
  });

  const created: DbRow[] = [];
  for (const story of data.stories) {
    created.push(
      await createDocument({
        clusterId,
        userId,
        docType: 'story',
        title: story.title,
        content: withEvidence(story as unknown as DbRow, snapshot, meta),
        parentId: prdId,
      }),
    );
  }

  await advanceClusterStatus(clusterId, 'stories_generated');
  return created;
}

export async function generateTasks(clusterId: string, storyId: string, userId: string, opts: GenerationOptions = {}): Promise<DbRow> {
  const story = await getParentDocument(storyId, 'story', clusterId, userId);

  const existing = await findDocuments(clusterId, 'task', storyId);
  if (existing.length > 0) return existing[0];

  const { snapshot } = await loadClusterEvidence(clusterId, userId);
  const { data, meta } = await generateStructured({
    operation: 'tasks',
    ownerId: userId,
    workflowId: opts.workflowId,
    node: opts.node ?? 'generate_tasks',
    evidence: snapshot,
    schema: TaskSchema,
    tier: 'fast',
    promptInput: { parent: forPrompt(story['content']), parentLabel: 'Parent user story', referenceExamples: await refExamples(userId, 'tasks') },
    budget: opts.budget,
  });

  const content = withEvidence(
    { ...data, story_title: data.story_title || (story['title'] as string), estimated_complexity: data.estimated_complexity || 'Medium (estimate)' } as unknown as DbRow,
    snapshot,
    meta,
  );

  const doc = await createDocument({
    clusterId,
    userId,
    docType: 'task',
    title: `Technical Tasks: ${story['title']}`,
    content,
    parentId: storyId,
  });

  // Advance once every story in the cluster has its task breakdown.
  const stories = await findDocuments(clusterId, 'story');
  const tasks = await findDocuments(clusterId, 'task');
  const covered = new Set(tasks.map((t) => t['parent_id']));
  if (stories.every((s) => covered.has(s['id']))) {
    await advanceClusterStatus(clusterId, 'tasks_generated');
  }

  return doc;
}

/** Lists documents of a type for a cluster (used by workflow nodes). */
export async function listClusterDocuments(clusterId: string, type: string, parentId?: string): Promise<DbRow[]> {
  return findDocuments(clusterId, type, parentId);
}
