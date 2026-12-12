/**
 * Validra — LangGraph feedback-to-requirements workflow.
 *
 *   load_evidence → summarize → (evidence sufficient?) ─no→ needs_evidence ⟲ (interrupt)
 *                                   │yes
 *   generate_brd → generate_prd → generate_stories → generate_tasks → validate
 *        ↑                                                            │ invalid (bounded) / ok
 *        └──────────────── regenerate discarded drafts ───────────────┘
 *   validate → critic → human_review (interrupt) ─revise→ validate
 *                              │reject→ END (rejected)
 *                              │approve
 *   validate_approval ─problems→ human_review
 *        │ok
 *   publish (explicitly selected, approved docs; idempotent) → complete
 *
 * Nodes wrap existing services through `WorkflowDeps`, so the graph owns
 * control flow only. Each generation stage is its own node: with a
 * checkpointer, a failure in a later stage resumes there without re-running
 * earlier successful nodes. Consequential actions (publishing) are
 * idempotent, so checkpoint replay cannot repeat them.
 */

import { Annotation, END, START, StateGraph, interrupt, type BaseCheckpointSaver } from '@langchain/langgraph';

export interface NodeContext {
  runId: string;
  userId: string;
  clusterId: string;
}

export interface ArtifactProblem {
  documentId: string;
  stage: 'brd' | 'prd' | 'stories' | 'tasks';
  problem: string;
}

export interface PublishOutcome {
  documentId: string;
  ok: boolean;
  externalId?: string;
  externalUrl?: string;
  alreadyPublished?: boolean;
  error?: string;
}

export interface WorkflowDeps {
  loadEvidence(ctx: NodeContext): Promise<{ version: string; score: number; feedbackCount: number; hasSummary: boolean }>;
  summarize(ctx: NodeContext): Promise<void>;
  generateBrd(ctx: NodeContext): Promise<string>;
  generatePrd(ctx: NodeContext, brdId: string): Promise<string>;
  generateStories(ctx: NodeContext, prdId: string): Promise<string[]>;
  generateTasks(ctx: NodeContext, storyId: string): Promise<string>;
  /** Schema + evidence checks of stored drafts. Missing documents are problems too. */
  validateArtifacts(ctx: NodeContext, ids: { brdId: string | null; prdId: string | null; storyIds: string[]; taskIds: string[] }): Promise<ArtifactProblem[]>;
  /** Deletes unapproved drafts so idempotent generation produces fresh ones. Returns ids actually removed. */
  discardDrafts(ctx: NodeContext, documentIds: string[]): Promise<string[]>;
  critic(ctx: NodeContext): Promise<string>;
  /** Approval/ownership/integration checks for the explicitly selected documents. */
  checkPublishable(ctx: NodeContext, documentIds: string[], integrationId: string | null): Promise<{ errors: string[]; integrationId: string | null }>;
  publish(ctx: NodeContext, documentId: string, integrationId: string): Promise<PublishOutcome>;
  onStep(ctx: NodeContext, step: string): Promise<void>;
  evidenceThreshold: number;
  maxValidationRetries: number;
  maxRevisions: number;
}

export type EvidenceCommand = { action: 'recheck' | 'acknowledge' | 'cancel' };
export type ReviewCommand = {
  decision: 'approve' | 'revise' | 'reject';
  publish_document_ids?: string[];
  integration_id?: string | null;
  regenerate_document_ids?: string[];
  notes?: string;
};

export const WorkflowState = Annotation.Root({
  runId: Annotation<string>,
  userId: Annotation<string>,
  clusterId: Annotation<string>,
  evidenceVersion: Annotation<string | null>,
  evidenceScore: Annotation<number | null>,
  feedbackCount: Annotation<number>,
  lowEvidenceAcknowledged: Annotation<boolean>,
  brdId: Annotation<string | null>,
  prdId: Annotation<string | null>,
  storyIds: Annotation<string[]>,
  taskIds: Annotation<string[]>,
  criticId: Annotation<string | null>,
  validationRetries: Annotation<number>,
  validationProblems: Annotation<ArtifactProblem[]>,
  validationWarnings: Annotation<string[]>,
  revisions: Annotation<number>,
  reviewErrors: Annotation<string[]>,
  review: Annotation<ReviewCommand | null>,
  publishIntegrationId: Annotation<string | null>,
  publishResults: Annotation<PublishOutcome[]>,
  outcome: Annotation<'completed' | 'rejected' | 'cancelled' | null>,
});

export type WorkflowStateType = typeof WorkflowState.State;

export function initialState(ctx: NodeContext): Partial<WorkflowStateType> {
  return {
    runId: ctx.runId,
    userId: ctx.userId,
    clusterId: ctx.clusterId,
    evidenceVersion: null,
    evidenceScore: null,
    feedbackCount: 0,
    lowEvidenceAcknowledged: false,
    brdId: null,
    prdId: null,
    storyIds: [],
    taskIds: [],
    criticId: null,
    validationRetries: 0,
    validationProblems: [],
    validationWarnings: [],
    revisions: 0,
    reviewErrors: [],
    review: null,
    publishIntegrationId: null,
    publishResults: [],
    outcome: null,
  };
}

export class WorkflowFailure extends Error {
  constructor(message: string, public readonly kind = 'workflow') {
    super(message);
    this.name = 'WorkflowFailure';
  }
}

export function buildWorkflowGraph(deps: WorkflowDeps, checkpointer?: BaseCheckpointSaver) {
  const ctxOf = (s: WorkflowStateType): NodeContext => ({ runId: s.runId, userId: s.userId, clusterId: s.clusterId });
  const step = async (s: WorkflowStateType, name: string) => deps.onStep(ctxOf(s), name);

  const graph = new StateGraph(WorkflowState)
    .addNode('load_evidence', async (s) => {
      await step(s, 'load_evidence');
      const ev = await deps.loadEvidence(ctxOf(s));
      return { evidenceVersion: ev.version, evidenceScore: ev.score, feedbackCount: ev.feedbackCount };
    })
    .addNode('summarize', async (s) => {
      await step(s, 'summarize');
      const ev = await deps.loadEvidence(ctxOf(s));
      if (!ev.hasSummary) await deps.summarize(ctxOf(s));
      return {};
    })
    .addNode('needs_evidence', async (s) => {
      await step(s, 'needs_evidence');
      // Pause: weak evidence is surfaced, never silently turned into a confident draft.
      const cmd = interrupt<Record<string, unknown>, EvidenceCommand>({
        type: 'needs_evidence',
        evidence_score: s.evidenceScore,
        threshold: deps.evidenceThreshold,
        feedback_count: s.feedbackCount,
        message: 'Evidence is weak. Add more feedback and re-check, or acknowledge the uncertainty to draft anyway.',
      });
      if (cmd?.action === 'cancel') return { outcome: 'cancelled' as const };
      if (cmd?.action === 'acknowledge') return { lowEvidenceAcknowledged: true };
      return {};
    })
    .addNode('generate_brd', async (s) => {
      await step(s, 'generate_brd');
      return { brdId: await deps.generateBrd(ctxOf(s)) };
    })
    .addNode('generate_prd', async (s) => {
      await step(s, 'generate_prd');
      if (!s.brdId) throw new WorkflowFailure('BRD missing before PRD generation');
      return { prdId: await deps.generatePrd(ctxOf(s), s.brdId) };
    })
    .addNode('generate_stories', async (s) => {
      await step(s, 'generate_stories');
      if (!s.prdId) throw new WorkflowFailure('PRD missing before story generation');
      return { storyIds: await deps.generateStories(ctxOf(s), s.prdId) };
    })
    .addNode('generate_tasks', async (s) => {
      await step(s, 'generate_tasks');
      const taskIds: string[] = [];
      for (const storyId of s.storyIds) taskIds.push(await deps.generateTasks(ctxOf(s), storyId));
      return { taskIds };
    })
    .addNode('validate', async (s) => {
      await step(s, 'validate');
      const problems = await deps.validateArtifacts(ctxOf(s), { brdId: s.brdId, prdId: s.prdId, storyIds: s.storyIds, taskIds: s.taskIds });
      if (problems.length === 0) return { validationProblems: [], validationWarnings: [] };
      if (s.validationRetries >= deps.maxValidationRetries) {
        throw new WorkflowFailure(
          `Artifacts failed validation after ${s.validationRetries} regeneration attempt(s): ${problems.slice(0, 3).map((p) => p.problem).join('; ')}`,
          'invalid_output',
        );
      }
      // Only untouched AI drafts are discarded and regenerated. Human-edited,
      // approved or legacy documents are never deleted: their problems are
      // shown to the reviewer instead (the approval gate re-checks evidence).
      const removed = new Set(await deps.discardDrafts(ctxOf(s), [...new Set(problems.map((p) => p.documentId).filter(Boolean))]));
      const regenerable = problems.filter((p) => removed.has(p.documentId) || !p.documentId);
      const warnings = problems.filter((p) => p.documentId && !removed.has(p.documentId)).map((p) => p.problem);
      if (regenerable.length === 0) return { validationProblems: [], validationWarnings: warnings };
      return { validationProblems: regenerable, validationRetries: s.validationRetries + 1, validationWarnings: warnings };
    })
    .addNode('critic', async (s) => {
      await step(s, 'critic');
      return { criticId: await deps.critic(ctxOf(s)) };
    })
    .addNode('human_review', async (s) => {
      await step(s, 'human_review');
      const cmd = interrupt<Record<string, unknown>, ReviewCommand>({
        type: 'review',
        brd_id: s.brdId,
        prd_id: s.prdId,
        story_ids: s.storyIds,
        task_ids: s.taskIds,
        critic_id: s.criticId,
        errors: s.reviewErrors,
        validation_warnings: s.validationWarnings ?? [],
        message: 'Review the drafts and the critic report. Approve documents individually, then approve and choose which to publish, request a revision, or reject.',
      });
      if (cmd.decision === 'revise') {
        if (s.revisions >= deps.maxRevisions) {
          return { review: cmd, reviewErrors: [`Revision limit (${deps.maxRevisions}) reached. Approve or reject.`] };
        }
        const discard = cmd.regenerate_document_ids ?? [];
        if (discard.length) await deps.discardDrafts(ctxOf(s), discard);
        return { review: cmd, revisions: s.revisions + 1, validationRetries: 0, reviewErrors: [] };
      }
      return { review: cmd, reviewErrors: [] };
    })
    .addNode('validate_approval', async (s) => {
      await step(s, 'validate_approval');
      const ids = s.review?.publish_document_ids ?? [];
      if (ids.length === 0) return { reviewErrors: [], publishIntegrationId: null };
      const { errors, integrationId } = await deps.checkPublishable(ctxOf(s), ids, s.review?.integration_id ?? null);
      return { reviewErrors: errors, publishIntegrationId: integrationId };
    })
    .addNode('publish', async (s) => {
      await step(s, 'publish');
      const ids = s.review?.publish_document_ids ?? [];
      const done = new Map(s.publishResults.filter((r) => r.ok).map((r) => [r.documentId, r]));
      const results: PublishOutcome[] = [];
      for (const id of ids) {
        const prior = done.get(id);
        if (prior) {
          results.push(prior);
          continue;
        }
        results.push(await deps.publish(ctxOf(s), id, s.publishIntegrationId!));
      }
      const failed = results.filter((r) => !r.ok);
      if (failed.length) {
        // Keep successes in state (idempotent anyway) and fail visibly; retry resumes here.
        throw new WorkflowFailure(`Publishing failed for ${failed.length} document(s): ${failed.map((f) => f.error).join('; ')}`, 'publish');
      }
      return { publishResults: results };
    })
    .addNode('complete', async (s) => {
      await step(s, 'complete');
      return { outcome: 'completed' as const };
    })
    .addNode('rejected', async (s) => {
      await step(s, 'rejected');
      return { outcome: 'rejected' as const };
    })

    .addEdge(START, 'load_evidence')
    .addEdge('load_evidence', 'summarize')
    .addConditionalEdges(
      'summarize',
      (s) => ((s.evidenceScore ?? 0) >= deps.evidenceThreshold || s.lowEvidenceAcknowledged ? 'generate_brd' : 'needs_evidence'),
      ['generate_brd', 'needs_evidence'],
    )
    .addConditionalEdges('needs_evidence', (s) => (s.outcome === 'cancelled' ? END : 'load_evidence'), ['load_evidence', END])
    .addEdge('generate_brd', 'generate_prd')
    .addEdge('generate_prd', 'generate_stories')
    .addEdge('generate_stories', 'generate_tasks')
    .addEdge('generate_tasks', 'validate')
    .addConditionalEdges('validate', (s) => (s.validationProblems.length > 0 ? 'generate_brd' : 'critic'), ['generate_brd', 'critic'])
    .addEdge('critic', 'human_review')
    .addConditionalEdges(
      'human_review',
      (s) => {
        if (s.reviewErrors.length > 0) return 'human_review';
        if (s.review?.decision === 'reject') return 'rejected';
        if (s.review?.decision === 'revise') return 'validate';
        return 'validate_approval';
      },
      ['human_review', 'rejected', 'validate', 'validate_approval'],
    )
    .addConditionalEdges(
      'validate_approval',
      (s) => (s.reviewErrors.length > 0 ? 'human_review' : (s.review?.publish_document_ids ?? []).length > 0 ? 'publish' : 'complete'),
      ['human_review', 'publish', 'complete'],
    )
    .addEdge('publish', 'complete')
    .addEdge('complete', END)
    .addEdge('rejected', END);

  return graph.compile({ checkpointer });
}
