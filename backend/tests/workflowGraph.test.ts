import test from 'node:test';
import assert from 'node:assert/strict';
import { Command, MemorySaver } from '@langchain/langgraph';
import { buildWorkflowGraph, initialState } from '../src/services/agent/graph';
import { createFakeDeps, newFakeState } from './helpers/fakeDeps';

const ctx = { runId: 'run-1', userId: 'user-1', clusterId: 'cluster-1' };
const cfg = (t: string) => ({ configurable: { thread_id: t } });

async function interruptOf(graph: ReturnType<typeof buildWorkflowGraph>, thread: string) {
  const s = await graph.getState(cfg(thread));
  return (s.tasks.flatMap((t) => t.interrupts ?? [])[0]?.value ?? null) as Record<string, unknown> | null;
}

test('weak evidence pauses at needs_evidence; acknowledging drafts with the warning recorded', async () => {
  const st = newFakeState({ score: 10 });
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t1'));
  const intr = await interruptOf(g, 't1');
  assert.equal(intr?.['type'], 'needs_evidence');
  assert.equal(st.calls['brd'], undefined, 'no draft generated on weak evidence');

  await g.invoke(new Command({ resume: { action: 'recheck' } }), cfg('t1'));
  assert.equal((await interruptOf(g, 't1'))?.['type'], 'needs_evidence', 'recheck with unchanged evidence pauses again');

  await g.invoke(new Command({ resume: { action: 'acknowledge' } }), cfg('t1'));
  const review = await interruptOf(g, 't1');
  assert.equal(review?.['type'], 'review');
  assert.equal((await g.getState(cfg('t1'))).values.lowEvidenceAcknowledged, true);
});

test('sufficient evidence generates every stage, runs the critic and pauses for review', async () => {
  const st = newFakeState({ hasSummary: false });
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t2'));
  const intr = await interruptOf(g, 't2');
  assert.equal(intr?.['type'], 'review');
  assert.deepEqual(intr?.['task_ids'], ['task-of-story-1', 'task-of-story-2']);
  assert.equal(intr?.['critic_id'], 'critic-1');
  assert.deepEqual([st.calls['summarize'], st.calls['brd'], st.calls['prd'], st.calls['stories'], st.calls['tasks'], st.calls['critic']], [1, 1, 1, 1, 2, 1]);
  assert.equal(st.calls['publish'], undefined, 'nothing is published without a human decision');
});

test('invalid drafts are discarded and regenerated within the retry budget', async () => {
  const st = newFakeState({ discardable: new Set(['prd-1']) });
  st.validationProblemsQueue.push([{ documentId: 'prd-1', stage: 'prd', problem: 'bad schema' }]);
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t3'));
  assert.equal((await interruptOf(g, 't3'))?.['type'], 'review');
  assert.equal(st.calls['validate'], 2);
  assert.equal(st.calls['discard'], 1);
});

test('validation that never succeeds fails visibly after the budget', async () => {
  const st = newFakeState({ discardable: new Set(['brd-1']) });
  for (let i = 0; i < 5; i++) st.validationProblemsQueue.push([{ documentId: 'brd-1', stage: 'brd', problem: 'still invalid' }]);
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await assert.rejects(g.invoke(initialState(ctx), cfg('t4')), /failed validation after 2/);
});

test('human-edited drafts with problems are surfaced as warnings, never deleted', async () => {
  const st = newFakeState(); // nothing discardable
  st.validationProblemsQueue.push([{ documentId: 'brd-1', stage: 'brd', problem: 'BRD: created outside the grounded workflow' }]);
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t5'));
  const intr = await interruptOf(g, 't5');
  assert.deepEqual(intr?.['validation_warnings'], ['BRD: created outside the grounded workflow']);
  assert.equal(st.calls['brd'], 1);
});

test('a failed stage resumes from the checkpoint without re-running earlier stages', async () => {
  const saver = new MemorySaver();
  const st = newFakeState({ failOnce: new Set(['stories']) });
  await assert.rejects(buildWorkflowGraph(createFakeDeps(st), saver).invoke(initialState(ctx), cfg('t6')), /stories failed/);
  assert.deepEqual([st.calls['brd'], st.calls['prd'], st.calls['stories']], [1, 1, 1]);
  // A fresh graph instance (as after a restart) continues from the last checkpoint.
  const g2 = buildWorkflowGraph(createFakeDeps(st), saver);
  await g2.invoke(null, cfg('t6'));
  assert.equal((await interruptOf(g2, 't6'))?.['type'], 'review');
  assert.deepEqual([st.calls['brd'], st.calls['prd'], st.calls['stories']], [1, 1, 2], 'BRD/PRD were not regenerated');
});

test('reject stops without publishing', async () => {
  const st = newFakeState();
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t7'));
  await g.invoke(new Command({ resume: { decision: 'reject', publish_document_ids: ['task-of-story-1'] } }), cfg('t7'));
  const s = await g.getState(cfg('t7'));
  assert.equal(s.values.outcome, 'rejected');
  assert.equal(st.calls['publish'], undefined);
});

test('unapproved selection is bounced back to review; publish only after it passes', async () => {
  const st = newFakeState({ publishable: false });
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t8'));
  await g.invoke(new Command({ resume: { decision: 'approve', publish_document_ids: ['task-of-story-1'] } }), cfg('t8'));
  const intr = await interruptOf(g, 't8');
  assert.equal(intr?.['type'], 'review');
  assert.deepEqual(intr?.['errors'], ['task-of-story-1: not approved']);
  assert.equal(st.calls['publish'], undefined);

  st.publishable = true;
  await g.invoke(new Command({ resume: { decision: 'approve', publish_document_ids: ['task-of-story-1'] } }), cfg('t8'));
  const s = await g.getState(cfg('t8'));
  assert.equal(s.values.outcome, 'completed');
  assert.deepEqual(st.published, ['task-of-story-1'], 'only the explicitly selected document is published');

  // Replaying the finished thread does not repeat the external action.
  await g.invoke(null, cfg('t8'));
  assert.equal(st.calls['publish'], 1);
});

test('revise re-validates and re-runs the critic, bounded by the revision limit', async () => {
  const st = newFakeState({ discardable: new Set(['task-of-story-2']) });
  const g = buildWorkflowGraph(createFakeDeps(st), new MemorySaver());
  await g.invoke(initialState(ctx), cfg('t9'));
  await g.invoke(new Command({ resume: { decision: 'revise', regenerate_document_ids: ['task-of-story-2'] } }), cfg('t9'));
  assert.equal(st.calls['critic'], 2);
  await g.invoke(new Command({ resume: { decision: 'revise' } }), cfg('t9'));
  await g.invoke(new Command({ resume: { decision: 'revise' } }), cfg('t9'));
  const intr = await interruptOf(g, 't9');
  assert.match(String((intr?.['errors'] as string[])[0]), /Revision limit/);
  assert.equal(st.calls['critic'], 3, 'no endless generator/critic loop');
});
