import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setSupabaseClientForTests } from '../src/db/supabase';
import { createFakeDb, seedCluster, USER_A, USER_B, type FakeSupabase } from './helpers/fakeSupabase';
import { reviewDocument, assertApprovedForPublish } from '../src/services/approvalService';
import { updateDocument } from '../src/services/documentService';
import { publishDocument } from '../src/services/publishService';
import { documentContentHash } from '../src/services/ai/evidence';
import { encryptSecret, decryptSecret } from '../src/services/governance/secrets';
import settings from '../src/config';

type Row = Record<string, unknown>;
let db: FakeSupabase;
let clusterId: string;
let fids: string[];
const realFetch = globalThis.fetch;

function taskContent(feedbackId: string, extra: Row = {}): Row {
  return {
    story_title: 'Paginate order history',
    frontend_tasks: ['Add infinite scroll'],
    backend_tasks: ['Add cursor pagination to GET /orders'],
    testing_tasks: ['Load test 10k orders < 1s'],
    estimated_complexity: 'Medium',
    dependencies: [],
    evidence_refs: ['F1'],
    evidence: [{ ref: 'F1', feedback_id: feedbackId, source: 'synthetic', excerpt: 'slow' }],
    generation: { prompt_version: 'tasks.v2', model: 'm', evidence_version: 'v1' },
    ...extra,
  };
}

function seedDocs() {
  const [story] = db.seed('documents', [{ cluster_id: clusterId, user_id: USER_A, type: 'story', title: 'Story', content: { title: 'Story', evidence: [], generation: {} }, version: 1, status: 'draft', parent_id: null }]);
  const [task] = db.seed('documents', [{ cluster_id: clusterId, user_id: USER_A, type: 'task', title: 'Technical Tasks: Story', content: taskContent(fids[0]), version: 1, status: 'draft', parent_id: story['id'] }]);
  return { storyId: String(story['id']), taskId: String(task['id']) };
}

function jiraIntegration(dryRun: boolean): string {
  const [i] = db.seed('integrations', [{ user_id: USER_A, type: 'jira', name: 'Jira', api_key: 'tok', api_url: 'https://acme.atlassian.net', project_id: 'APE', config: { email: 'pm@acme.test', dry_run: dryRun }, is_active: true }]);
  return String(i['id']);
}

beforeEach(() => {
  db = createFakeDb();
  setSupabaseClientForTests(db);
  ({ clusterId, feedbackIds: fids } = seedCluster(db, USER_A, ['Order history takes 12 seconds', 'Scrolling orders freezes']));
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('approve → publish → replay is idempotent (no duplicate ticket)', async () => {
  const { taskId } = seedDocs();
  const integ = jiraIntegration(true);
  const approval = await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  const doc = db.data['documents'].find((d) => d['id'] === taskId)!;
  assert.equal(approval['content_hash'], documentContentHash(doc));
  const first = await publishDocument(taskId, integ, USER_A, { idempotent: true });
  assert.equal(first['external_id'], 'APE-DRYRUN');
  const second = await publishDocument(taskId, integ, USER_A, { idempotent: true });
  assert.equal(second['already_published'], true);
  assert.equal(db.data['ticket_links'].length, 1);
  assert.equal(db.data['publish_operations'].length, 1);
  assert.equal(db.data['publish_operations'][0]['status'], 'succeeded');
  await assert.rejects(publishDocument(taskId, integ, USER_A), /already been published/, 'legacy route still answers 409');
});

test('editing after approval invalidates it (status reset and hash binding)', async () => {
  const { taskId } = seedDocs();
  const integ = jiraIntegration(true);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  await updateDocument(taskId, USER_A, { content: taskContent(fids[0], { backend_tasks: ['Changed'] }) });
  await assert.rejects(publishDocument(taskId, integ, USER_A), /Only approved documents/);

  // Even if some other path changed content while leaving status 'approved', the hash blocks it.
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  const row = db.data['documents'].find((d) => d['id'] === taskId)!;
  (row['content'] as Row)['backend_tasks'] = ['Sneaky change'];
  await assert.rejects(publishDocument(taskId, integ, USER_A), /changed after it was approved/);
  assert.equal(db.data['ticket_links'].length, 0);
});

test('rejected documents and approvals by another user cannot publish', async () => {
  const { taskId } = seedDocs();
  const integ = jiraIntegration(true);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: false, reviewNotes: 'too vague' });
  await assert.rejects(publishDocument(taskId, integ, USER_A), /Only approved/);

  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  db.seed('approvals', [{ document_id: taskId, approved: true, reviewed_by: USER_B, content_hash: documentContentHash(db.data['documents'].find((d) => d['id'] === taskId)!), created_at: '2099-01-01T00:00:00Z' }]);
  const doc = db.data['documents'].find((d) => d['id'] === taskId)!;
  await assert.rejects(assertApprovedForPublish(doc, USER_A), /not made by the document owner/);
  // USER_B cannot even see USER_A's document or integration.
  await assert.rejects(publishDocument(taskId, integ, USER_B), /not found/i);
});

test('an invented evidence id cannot enter an approved artifact', async () => {
  const { taskId } = seedDocs();
  const forged = taskContent('99999999-9999-4999-8999-999999999999');
  await assert.rejects(reviewDocument({ documentId: taskId, userId: USER_A, approved: true, editedContent: forged }), /not part of this cluster/);
  const badRef = taskContent(fids[0], { evidence_refs: ['F7'] });
  await assert.rejects(reviewDocument({ documentId: taskId, userId: USER_A, approved: true, editedContent: badRef }), /F7/);
  assert.equal(db.data['documents'].find((d) => d['id'] === taskId)!['status'], 'draft');
});

test('stale reviewer view is refused (expected content hash)', async () => {
  const { taskId } = seedDocs();
  await assert.rejects(reviewDocument({ documentId: taskId, userId: USER_A, approved: true, expectedContentHash: 'stale' }), /changed after you opened it/);
});

test('editing a parent marks dependents stale and requires re-approval', async () => {
  const { storyId, taskId } = seedDocs();
  const integ = jiraIntegration(true);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  await updateDocument(storyId, USER_A, { content: { title: 'Story v2' } });
  const task = db.data['documents'].find((d) => d['id'] === taskId)!;
  assert.equal(task['stale'], true);
  assert.equal(task['status'], 'draft');
  await assert.rejects(publishDocument(taskId, integ, USER_A), /approved|parent/i);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  assert.equal(db.data['documents'].find((d) => d['id'] === taskId)!['stale'], false);
  const ok = await publishDocument(taskId, integ, USER_A);
  assert.equal(ok['success'], true);
});

test('works on a pre-migration schema (no new columns / tables)', async () => {
  db = createFakeDb({
    tables: ['feedback', 'clusters', 'cluster_feedback', 'documents', 'approvals', 'integrations', 'ticket_links'],
    columns: {
      approvals: ['document_id', 'approved', 'reviewed_by', 'review_notes', 'original_content', 'edited_content'],
      documents: ['cluster_id', 'user_id', 'type', 'title', 'content', 'version', 'parent_id', 'status'],
    },
  });
  setSupabaseClientForTests(db);
  ({ clusterId, feedbackIds: fids } = seedCluster(db, USER_A, ['slow orders']));
  const { taskId } = seedDocs();
  const integ = jiraIntegration(true);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true, editedContent: taskContent(fids[0], { testing_tasks: ['p95 < 1s'] }) });
  const r = await publishDocument(taskId, integ, USER_A);
  assert.equal(r['success'], true);
});

test('uncertain Jira write is reconciled before retry (no duplicate)', async () => {
  const { taskId } = seedDocs();
  const integ = jiraIntegration(false);
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  let creates = 0;
  let searches = 0;
  let createdLabel = '';
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/rest/api/3/project/')) return new Response(JSON.stringify({ name: 'APE', issueTypes: [{ name: 'Task' }] }), { status: 200 });
    if (u.endsWith('/rest/api/3/issue') && init?.method === 'POST') {
      creates++;
      createdLabel = (JSON.parse(String(init.body)) as { fields: { labels: string[] } }).fields.labels.find((l) => l.startsWith('validra-op-'))!;
      throw new TypeError('fetch failed'); // request sent, response lost
    }
    if (u.includes('/rest/api/3/search/jql')) {
      searches++;
      assert.match(decodeURIComponent(u), new RegExp(createdLabel));
      return new Response(JSON.stringify({ issues: [{ key: 'APE-7', fields: { status: { name: 'To Do' } } }] }), { status: 200 });
    }
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;

  await assert.rejects(publishDocument(taskId, integ, USER_A, { idempotent: true }));
  assert.equal(db.data['publish_operations'][0]['status'], 'uncertain');
  const r = await publishDocument(taskId, integ, USER_A, { idempotent: true });
  assert.equal(r['external_id'], 'APE-7');
  assert.equal(r['reconciled'], true);
  assert.equal(creates, 1, 'the retry did not create a second ticket');
  assert.equal(searches, 1);
});

test('human corrections are captured on edit-approval and rejection only', async () => {
  const { taskId } = seedDocs();
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true });
  assert.equal(db.data['correction_examples'].length, 0, 'plain approval is not a correction');
  db.data['documents'].find((d) => d['id'] === taskId)!['status'] = 'draft';
  await reviewDocument({ documentId: taskId, userId: USER_A, approved: true, reviewNotes: 'Needs measurable criteria; mail ops@acme.test', editedContent: taskContent(fids[0], { testing_tasks: ['p95 page load < 1s with 10k orders'] }) });
  const [c] = db.data['correction_examples'];
  assert.equal(c['review_outcome'], 'approved_with_edits');
  assert.equal(c['consent'], undefined, 'consent defaults to false in the database');
  assert.doesNotMatch(String(c['correction_reason']), /ops@acme\.test/);
  assert.equal('evidence' in (c['preferred_output'] as Row), false, 'customer evidence kept out of the dataset');
});

test('integration credentials are encrypted at rest when a key is configured', () => {
  settings.integrationEncryptionKey = Buffer.alloc(32, 7).toString('base64');
  const enc = encryptSecret('jira-token-123');
  assert.match(enc, /^enc:v1:/);
  assert.doesNotMatch(enc, /jira-token-123/);
  assert.equal(decryptSecret(enc), 'jira-token-123');
  assert.equal(decryptSecret('legacy-plain'), 'legacy-plain');
  settings.integrationEncryptionKey = undefined;
});
