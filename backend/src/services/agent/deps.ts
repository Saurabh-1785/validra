/**
 * Validra — Production workflow dependencies.
 *
 * Each LangGraph node delegates to the existing services (generation,
 * critic, approval gate, publishing). Nothing here re-implements them.
 */

import settings from '../../config';
import { getSupabaseClient, fetchAllRows } from '../../db/supabase';
import {
  generateBrd,
  generatePrd,
  generateStories,
  generateTasks,
  loadClusterEvidence,
  summarizeCluster,
  type GenerationOptions,
} from '../../ai/generationService';
import { computeEvidenceBreakdown, runDevilsAdvocate } from '../decisionService';
import { publishDocument } from '../publishService';
import { assertApprovedForPublish, evidenceProblems } from '../approvalService';
import { getOwnedDocument } from '../ownership';
import { BrdSchema, PrdSchema, StorySchema, TaskSchema } from '../ai/schemas';
import { stripServerFields } from '../learning/corrections';
import type { ArtifactProblem, NodeContext, WorkflowDeps } from './graph';
import type { RequestBudget } from '../ai/modelService';

type DbRow = Record<string, unknown>;

const SCHEMA_BY_TYPE = { brd: BrdSchema, prd: PrdSchema, story: StorySchema, task: TaskSchema } as const;
const STAGE_BY_TYPE: Record<string, ArtifactProblem['stage']> = { brd: 'brd', prd: 'prd', story: 'stories', task: 'tasks' };

async function clusterFeedbackIds(clusterId: string): Promise<Set<string>> {
  const db = getSupabaseClient();
  const rows = await fetchAllRows<DbRow>((from, to) => db.from('cluster_feedback').select('feedback_id').eq('cluster_id', clusterId).range(from, to));
  return new Set(rows.map((r) => String(r['feedback_id'])));
}

async function loadDoc(id: string, userId: string): Promise<DbRow | null> {
  try {
    return await getOwnedDocument(id, userId);
  } catch {
    return null;
  }
}

/** True for an untouched AI draft (safe to delete and regenerate). */
function isDiscardable(doc: DbRow): boolean {
  const content = (doc['content'] ?? {}) as DbRow;
  return doc['status'] === 'draft' && Number(doc['version'] ?? 1) === 1 && Boolean(content['generation']);
}

export function createProductionDeps(opts: {
  budget: RequestBudget;
  onStep: (ctx: NodeContext, step: string) => Promise<void>;
}): WorkflowDeps {
  const gen = (ctx: NodeContext, node: string): GenerationOptions => ({ workflowId: ctx.runId, node, budget: opts.budget });

  return {
    evidenceThreshold: settings.evidenceThreshold,
    maxValidationRetries: settings.langgraphMaxRetries,
    maxRevisions: 3,
    onStep: opts.onStep,

    async loadEvidence(ctx) {
      const { cluster, items, snapshot } = await loadClusterEvidence(ctx.clusterId, ctx.userId);
      return {
        version: snapshot.version,
        score: computeEvidenceBreakdown(items).overall_score,
        feedbackCount: items.length,
        hasSummary: Boolean(cluster['summary']),
      };
    },
    async summarize(ctx) {
      await summarizeCluster(ctx.clusterId, ctx.userId, gen(ctx, 'summarize'));
    },
    async generateBrd(ctx) {
      return String((await generateBrd(ctx.clusterId, ctx.userId, gen(ctx, 'generate_brd')))['id']);
    },
    async generatePrd(ctx, brdId) {
      return String((await generatePrd(ctx.clusterId, brdId, ctx.userId, gen(ctx, 'generate_prd')))['id']);
    },
    async generateStories(ctx, prdId) {
      return (await generateStories(ctx.clusterId, prdId, ctx.userId, gen(ctx, 'generate_stories'))).map((d) => String(d['id']));
    },
    async generateTasks(ctx, storyId) {
      return String((await generateTasks(ctx.clusterId, storyId, ctx.userId, gen(ctx, 'generate_tasks')))['id']);
    },

    async validateArtifacts(ctx, ids) {
      const problems: ArtifactProblem[] = [];
      const feedback = await clusterFeedbackIds(ctx.clusterId);
      const all: Array<[string | null, ArtifactProblem['stage']]> = [
        [ids.brdId, 'brd'],
        [ids.prdId, 'prd'],
        ...ids.storyIds.map((id) => [id, 'stories'] as [string, ArtifactProblem['stage']]),
        ...ids.taskIds.map((id) => [id, 'tasks'] as [string, ArtifactProblem['stage']]),
      ];
      if (ids.storyIds.length === 0) problems.push({ documentId: '', stage: 'stories', problem: 'No user stories were generated' });
      for (const [id, stage] of all) {
        if (!id) {
          problems.push({ documentId: '', stage, problem: `${stage} document is missing` });
          continue;
        }
        const doc = await loadDoc(id, ctx.userId);
        if (!doc) {
          problems.push({ documentId: '', stage, problem: `${stage} document ${id} no longer exists` });
          continue;
        }
        const type = String(doc['type']) as keyof typeof SCHEMA_BY_TYPE;
        const schema = SCHEMA_BY_TYPE[type];
        const content = (doc['content'] ?? {}) as DbRow;
        if (!content['generation']) {
          problems.push({ documentId: id, stage: STAGE_BY_TYPE[type] ?? stage, problem: `${doc['title'] ?? type}: created outside the grounded workflow (no evidence references)` });
          continue;
        }
        if (schema) {
          const parsed = schema.safeParse(stripServerFields(content));
          if (!parsed.success) {
            problems.push({ documentId: id, stage, problem: `${doc['title'] ?? type}: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}` });
            continue;
          }
        }
        for (const p of evidenceProblems(content, feedback)) problems.push({ documentId: id, stage, problem: `${doc['title'] ?? type}: ${p}` });
      }
      return problems;
    },

    async discardDrafts(ctx, documentIds) {
      const db = getSupabaseClient();
      const removed: string[] = [];
      for (const id of documentIds) {
        const doc = await loadDoc(id, ctx.userId);
        if (!doc || doc['cluster_id'] !== ctx.clusterId || !isDiscardable(doc)) continue;
        // Deleting cascades to children: refuse if any descendant is human-touched.
        let frontier = [id];
        let safe = true;
        while (frontier.length && safe) {
          const { data } = await db.from('documents').select('*').eq('user_id', ctx.userId).in('parent_id', frontier);
          const kids = (data ?? []) as DbRow[];
          if (kids.some((k) => !isDiscardable(k))) safe = false;
          frontier = kids.map((k) => String(k['id']));
        }
        if (!safe) continue;
        const { error } = await db.from('documents').delete().eq('id', id).eq('user_id', ctx.userId).eq('status', 'draft');
        if (!error) removed.push(id);
      }
      return removed;
    },

    async critic(ctx) {
      const report = await runDevilsAdvocate(ctx.clusterId, ctx.userId, true, { workflowId: ctx.runId, budget: opts.budget });
      return String(report.id ?? '');
    },

    async checkPublishable(ctx, documentIds, integrationId) {
      const errors: string[] = [];
      const db = getSupabaseClient();
      let integration = integrationId;
      if (!integration) {
        const { data } = await db
          .from('integrations')
          .select('id')
          .eq('user_id', ctx.userId)
          .eq('type', 'jira')
          .eq('is_active', true)
          .order('created_at', { ascending: false })
          .limit(1);
        integration = ((data ?? []) as DbRow[])[0]?.['id'] as string | undefined ?? null;
      } else {
        const { data } = await db.from('integrations').select('id').eq('id', integration).eq('user_id', ctx.userId).maybeSingle();
        if (!data) errors.push('The selected integration was not found.');
      }
      if (!integration) errors.push('No active Jira integration is configured. Connect Jira on the Integrations page.');

      for (const id of documentIds) {
        const doc = await loadDoc(id, ctx.userId);
        if (!doc || doc['cluster_id'] !== ctx.clusterId) {
          errors.push(`Document ${id} is not part of this workflow.`);
          continue;
        }
        if (!['task', 'story'].includes(String(doc['type']))) {
          errors.push(`${doc['title'] ?? id}: only stories and tasks can be published.`);
          continue;
        }
        try {
          await assertApprovedForPublish(doc, ctx.userId);
        } catch (err) {
          errors.push(`${doc['title'] ?? id}: ${err instanceof Error ? err.message : err}`);
        }
      }
      return { errors, integrationId: integration };
    },

    async publish(ctx, documentId, integrationId) {
      try {
        const r = await publishDocument(documentId, integrationId, ctx.userId, { idempotent: true, workflowRunId: ctx.runId });
        return {
          documentId,
          ok: true,
          externalId: r['external_id'] as string | undefined,
          externalUrl: r['external_url'] as string | undefined,
          alreadyPublished: r['already_published'] === true,
        };
      } catch (err) {
        return { documentId, ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
