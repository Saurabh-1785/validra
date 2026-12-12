import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { MemorySaver } from '@langchain/langgraph';
import { setSupabaseClientForTests } from '../src/db/supabase';
import { createFakeDb, seedCluster, USER_A, USER_B, type FakeSupabase } from './helpers/fakeSupabase';
import { createFakeDeps, newFakeState, type FakeDepsState } from './helpers/fakeDeps';
import {
  claimNextRun,
  executeRun,
  getRun,
  resumeRun,
  retryRun,
  setCheckpointerForTests,
  setWorkflowDepsFactoryForTests,
  startRun,
} from '../src/services/agent/runService';

let db: FakeSupabase;
let clusterId: string;
let st: FakeDepsState;

beforeEach(() => {
  db = createFakeDb();
  setSupabaseClientForTests(db);
  ({ clusterId } = seedCluster(db, USER_A, ['a', 'b', 'c']));
  st = newFakeState();
  setCheckpointerForTests(new MemorySaver());
  setWorkflowDepsFactoryForTests((o) => createFakeDeps(st, o.onStep));
});
afterEach(() => {
  setWorkflowDepsFactoryForTests(null);
  setCheckpointerForTests(null);
});

const row = (id: string) => db.data['workflow_runs'].find((r) => r['id'] === id)!;

async function drain() {
  for (let i = 0; i < 10; i++) {
    const run = await claimNextRun('test-worker');
    if (!run) return;
    await executeRun(run, 'test-worker');
  }
}

test('start → worker → awaiting_review → authorized approve → completed', async () => {
  const { run, created } = await startRun(USER_A, clusterId);
  assert.equal(created, true);
  assert.equal(run['status'], 'queued');
  const again = await startRun(USER_A, clusterId);
  assert.equal(again.created, false, 'one active run per cluster');
  assert.equal(again.run['id'], run['id']);

  await drain();
  const view = await getRun(String(run['id']), USER_A);
  assert.equal(view['status'], 'awaiting_review');
  assert.equal((view['interrupt'] as Record<string, unknown>)['type'], 'review');
  assert.ok(row(String(run['id']))['review_requested_at']);

  await assert.rejects(resumeRun(String(run['id']), USER_B, { decision: 'approve' }), /not found/i, 'another user cannot resume');
  await assert.rejects(resumeRun(String(run['id']), USER_A, { decision: 'publish_everything' }), /decision/);
  await assert.rejects(resumeRun(String(run['id']), USER_A, { decision: 'approve', publish_document_ids: ['not-a-uuid'] }), /publish_document_ids/);

  const docId = '11111111-1111-4111-8111-111111111111';
  await resumeRun(String(run['id']), USER_A, { decision: 'approve', publish_document_ids: [docId] });
  await drain();
  const done = row(String(run['id']));
  assert.equal(done['status'], 'completed');
  assert.deepEqual(st.published, [docId]);
  assert.ok(done['completed_at']);
});

test('weak evidence → needs_evidence → acknowledge resumes', async () => {
  st.score = 5;
  const { run } = await startRun(USER_A, clusterId);
  await drain();
  assert.equal(row(String(run['id']))['status'], 'needs_evidence');
  await assert.rejects(resumeRun(String(run['id']), USER_A, { decision: 'approve' }), /action/);
  await resumeRun(String(run['id']), USER_A, { action: 'acknowledge' });
  assert.equal(row(String(run['id']))['low_evidence_acknowledged'], true);
  await drain();
  assert.equal(row(String(run['id']))['status'], 'awaiting_review');
});

test('a run whose worker died is reclaimed after lease expiry and continues from its checkpoint', async () => {
  st.failOnce.add('stories'); // first execution stops partway, leaving a checkpoint after PRD
  const { run } = await startRun(USER_A, clusterId);
  await drain();
  const id = String(run['id']);
  assert.equal(row(id)['status'], 'failed');
  assert.equal(row(id)['failed_step'], 'generate_stories');

  // Simulate a crash mid-execution: row says running, owner is gone, lease expired.
  Object.assign(row(id), { status: 'running', lease_owner: 'dead-worker', lease_expires_at: '2000-01-01T00:00:00.000Z', error: null });
  const claimed = await claimNextRun('new-process');
  assert.equal(claimed?.['id'], id, 'expired lease is reclaimed');
  await executeRun(claimed!, 'new-process');
  assert.equal(row(id)['status'], 'awaiting_review');
  assert.equal(st.calls['brd'], 1, 'earlier stages were not re-run');
  assert.equal(st.calls['prd'], 1);
});

test('a live lease is not stolen', async () => {
  const { run } = await startRun(USER_A, clusterId);
  Object.assign(row(String(run['id'])), { status: 'running', lease_owner: 'busy', lease_expires_at: '2999-01-01T00:00:00.000Z' });
  assert.equal(await claimNextRun('other'), null);
});

test('transient failures retry automatically with backoff; non-transient fail visibly and retry manually', async () => {
  st.failOnce.add('prd:transient');
  const { run } = await startRun(USER_A, clusterId);
  const id = String(run['id']);
  await drain();
  assert.equal(row(id)['status'], 'queued', 'transient error re-queued');
  assert.ok(Date.parse(String(row(id)['lease_expires_at'])) > Date.now(), 'not before backoff');
  row(id)['lease_expires_at'] = '2000-01-01T00:00:00.000Z';
  await drain();
  assert.equal(row(id)['status'], 'awaiting_review');
  assert.equal(st.calls['brd'], 1);

  const { clusterId: c2 } = seedCluster(db, USER_A, ['x']);
  st.failOnce.add('tasks');
  const r2 = await startRun(USER_A, c2);
  await drain();
  const id2 = String(r2.run['id']);
  assert.equal(row(id2)['status'], 'failed');
  assert.match(String(row(id2)['error']), /tasks failed/);
  await retryRun(id2, USER_A);
  await drain();
  assert.equal(row(id2)['status'], 'awaiting_review');
});

test('missing migration is reported clearly', async () => {
  db = createFakeDb({ tables: ['feedback', 'clusters', 'cluster_feedback', 'documents'] });
  setSupabaseClientForTests(db);
  ({ clusterId } = seedCluster(db, USER_A, ['a']));
  await assert.rejects(startRun(USER_A, clusterId), /001_agentic_integrations\.sql/);
});

test('a cluster owned by another user cannot be started', async () => {
  await assert.rejects(startRun(USER_B, clusterId), /not found/i);
});
