import type { WorkflowDeps, ArtifactProblem, NodeContext, PublishOutcome } from '../../src/services/agent/graph';

export interface FakeDepsState {
  calls: Record<string, number>;
  score: number;
  hasSummary: boolean;
  /** Stage that throws once (simulates a transient/provider failure). */
  failOnce: Set<string>;
  /** Stage that crashes the process (child-process restart test). */
  crashAt?: string;
  validationProblemsQueue: ArtifactProblem[][];
  discardable: Set<string>;
  publishable: boolean;
  published: string[];
  steps: string[];
}

export function newFakeState(partial: Partial<FakeDepsState> = {}): FakeDepsState {
  return {
    calls: {},
    score: 80,
    hasSummary: true,
    failOnce: new Set(),
    validationProblemsQueue: [],
    discardable: new Set(),
    publishable: true,
    published: [],
    steps: [],
    ...partial,
  };
}

export function createFakeDeps(st: FakeDepsState, onStepExtra?: (ctx: NodeContext, step: string) => Promise<void>): WorkflowDeps {
  const hit = (name: string) => {
    st.calls[name] = (st.calls[name] ?? 0) + 1;
    if (st.crashAt === name) {
      // eslint-disable-next-line no-process-exit
      process.exit(42);
    }
    if (st.failOnce.has(name)) {
      st.failOnce.delete(name);
      throw Object.assign(new Error(`${name} failed (simulated invalid request)`), { status: 400 });
    }
    if (st.failOnce.has(`${name}:transient`)) {
      st.failOnce.delete(`${name}:transient`);
      throw Object.assign(new Error(`${name} failed (simulated 503)`), { status: 503 });
    }
  };
  return {
    evidenceThreshold: 40,
    maxValidationRetries: 2,
    maxRevisions: 2,
    onStep: async (ctx, step) => {
      st.steps.push(step);
      if (onStepExtra) await onStepExtra(ctx, step);
    },
    loadEvidence: async () => ({ version: 'v1', score: st.score, feedbackCount: 5, hasSummary: st.hasSummary }),
    summarize: async () => { hit('summarize'); st.hasSummary = true; },
    generateBrd: async () => { hit('brd'); return 'brd-1'; },
    generatePrd: async () => { hit('prd'); return 'prd-1'; },
    generateStories: async () => { hit('stories'); return ['story-1', 'story-2']; },
    generateTasks: async (_c, storyId) => { hit('tasks'); return `task-of-${storyId}`; },
    validateArtifacts: async () => { hit('validate'); return st.validationProblemsQueue.shift() ?? []; },
    discardDrafts: async (_c, ids) => { hit('discard'); return ids.filter((i) => st.discardable.has(i)); },
    critic: async () => {
      hit('critic');
      // Even a "malicious" critic/model output has no path to publishing.
      return 'critic-1';
    },
    checkPublishable: async (_c, ids) => ({ errors: st.publishable ? [] : ids.map((i) => `${i}: not approved`), integrationId: 'jira-1' }),
    publish: async (_c, id): Promise<PublishOutcome> => { hit('publish'); st.published.push(id); return { documentId: id, ok: true, externalId: `APE-${st.published.length}` }; },
  };
}
