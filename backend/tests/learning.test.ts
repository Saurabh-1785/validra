import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import settings from '../src/config';
import { setSupabaseClientForTests } from '../src/db/supabase';
import { createFakeDb, USER_A, type FakeSupabase } from './helpers/fakeSupabase';
import { buildCorrectionRecord, splitForGroup } from '../src/services/learning/corrections';
import { createDatasetVersion, promoteCorrection, setConsent, buildExport, scanForLeaks } from '../src/services/learning/datasets';
import { getReferenceExamples } from '../src/services/learning/referenceExamples';
import { AdaptionClient } from '../src/services/adaption/client';
import { adaptedRowToCandidate, approveUpload, pollAdaptionJobs, startAdaptation, uploadAndEstimate } from '../src/services/adaption/jobs';

type Row = Record<string, unknown>;
let db: FakeSupabase;

function trainCluster(): string {
  for (let i = 0; i < 1000; i++) if (splitForGroup(`c-${i}`) === 'train') return `c-${i}`;
  throw new Error('no train group');
}
function heldoutCluster(): string {
  for (let i = 0; i < 1000; i++) if (splitForGroup(`c-${i}`) === 'heldout') return `c-${i}`;
  throw new Error('no heldout group');
}

function seedCorrection(over: Row = {}): Row {
  const rec = buildCorrectionRecord({
    userId: USER_A,
    doc: { id: 'd1', type: 'task', cluster_id: trainCluster(), content: { backend_tasks: ['Improve performance'], evidence: [{ feedback_id: 'x' }], generation: { prompt_version: 'tasks.v2', model: 'm' } } },
    cluster: { title: 'Slow orders', summary: 'Customer bob@example.com says orders load slowly' },
    approvalId: null,
    approved: true,
    editedContent: { backend_tasks: ['Paginate order history; p95 < 1s for 10k orders'] },
    reason: 'Original task lacked specificity',
  })!;
  return db.seed('correction_examples', [{ consent: false, withdrawn: false, ...rec, ...over }])[0];
}

beforeEach(() => {
  db = createFakeDb();
  setSupabaseClientForTests(db);
});
afterEach(() => {
  settings.adaptionEnabled = false;
  settings.adaptionApiKey = undefined;
  settings.adaptionAllowExternalUpload = false;
  settings.referenceExamplesEnabled = false;
});

test('correction records are sanitized and split by group', () => {
  const c = seedCorrection();
  assert.doesNotMatch(String(c['input_redacted']), /bob@example\.com/);
  assert.equal('evidence' in (c['original_output'] as Row), false);
  assert.equal(c['split'], 'train');
  assert.equal(splitForGroup('same-cluster'), splitForGroup('same-cluster'), 'deterministic per group');
});

test('export works without Adaption credentials and includes only consented, approved, train examples', async () => {
  const ok = seedCorrection();
  seedCorrection(); // not consented
  const withdrawn = seedCorrection();
  const heldout = seedCorrection({ split: 'heldout', cluster_id: heldoutCluster() });
  db.seed('correction_examples', [{ user_id: USER_A, task_type: 'tasks', input_redacted: 'x', original_output: {}, preferred_output: null, review_outcome: 'rejected', consent: true, withdrawn: false, split: 'train' }]);
  await setConsent(USER_A, [String(ok['id']), String(withdrawn['id']), String(heldout['id'])], true);
  await setConsent(USER_A, [String(withdrawn['id'])], false);

  const { version, content } = await createDatasetVersion(USER_A, 'jsonl');
  const lines = content.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['completion', 'correction_reason', 'prompt', 'rejected', 'review_status', 'task_type']);
  assert.match(lines[0].completion, /p95 < 1s/);
  assert.equal(version['record_count'], 1);
  assert.equal(version['heldout_count'], 1);
  assert.match(String(version['sha256']), /^[0-9a-f]{64}$/);
});

test('export re-redacts every field and the leak scanner catches leftovers', () => {
  const row = { consent: true, withdrawn: false, review_outcome: 'approved_with_edits', split: 'train', task_type: 'tasks', preferred_output: { note: 'call carol@example.com' }, original_output: { k: 'sk-live1234567890abcdef' }, input_redacted: 'safe', correction_reason: 'r' };
  const { content } = buildExport([row], 'csv');
  assert.doesNotMatch(content, /carol@example\.com|sk-live1234567890abcdef/);
  assert.deepEqual(scanForLeaks('contact dan@example.com'), ['@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}', 'unredacted PII']);
  assert.deepEqual(scanForLeaks('[REDACTED_EMAIL] p95 < 1s in v2.4.0'), []);
});

test('held-out examples cannot become reference examples; train examples can, after a human action', async () => {
  const h = seedCorrection({ split: 'heldout' });
  await assert.rejects(promoteCorrection(USER_A, String(h['id'])), /Held-out/);
  const t = seedCorrection();
  const ref = await promoteCorrection(USER_A, String(t['id']));
  assert.equal(ref['status'], 'approved');
  assert.deepEqual(await getReferenceExamples(USER_A, 'tasks'), [], 'disabled by default');
  settings.referenceExamplesEnabled = true;
  assert.equal((await getReferenceExamples(USER_A, 'tasks')).length, 1);
});

test('Adaption is gated: disabled, then operator approval required', async () => {
  const c = seedCorrection();
  await setConsent(USER_A, [String(c['id'])], true);
  const { version } = await createDatasetVersion(USER_A);
  await assert.rejects(uploadAndEstimate(USER_A, String(version['id'])), /disabled/);
  settings.adaptionEnabled = true;
  settings.adaptionApiKey = 'pt_live_test';
  await assert.rejects(uploadAndEstimate(USER_A, String(version['id'])), /ALLOW_EXTERNAL_UPLOAD/);
  settings.adaptionAllowExternalUpload = true;
  await assert.rejects(uploadAndEstimate(USER_A, String(version['id'])), /operator must approve/);
  await assert.rejects(approveUpload(USER_A, String(version['id']), 'yes'), /confirm: true/);
});

test('Adaption client follows the documented upload → estimate → adapt → status → download flow', async () => {
  settings.adaptionEnabled = true;
  settings.adaptionApiKey = 'pt_live_test';
  settings.adaptionAllowExternalUpload = true;
  const c = seedCorrection();
  await setConsent(USER_A, [String(c['id'])], true);
  const { version } = await createDatasetVersion(USER_A);
  const id = String(version['id']);
  await approveUpload(USER_A, id, true);

  const calls: string[] = [];
  let uploaded = '';
  const fake = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${u.replace('https://api.prod.adaptionlabs.ai', '')}`);
    if (method !== 'PUT') assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer pt_live_test');
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
    if (u.endsWith('/upload/initiate')) return json({ upload_url: 'https://s3.example/bucket/uploads/abc%20def.jsonl?X-Amz=1' });
    if (method === 'PUT') { uploaded = Buffer.from(init!.body as Buffer).toString(); return new Response('', { status: 200 }); }
    if (u.endsWith('/upload/complete')) {
      const b = JSON.parse(String(init!.body));
      assert.equal(b.s3_key, 'bucket/uploads/abc def.jsonl');
      assert.equal(b.file_format, 'jsonl');
      assert.equal(b.file_size_bytes, Buffer.byteLength(uploaded));
      return json({ dataset_id: 'ds-1', status: 'awaiting_preprocessing' });
    }
    if (u.endsWith('/adapt')) {
      const b = JSON.parse(String(init!.body));
      assert.deepEqual(b.column_mapping, { prompt: 'prompt', completion: 'completion' });
      return json(b.estimate ? { run_id: null, estimatedCreditsConsumed: 12, estimatedMinutes: 3, estimate: true } : { run_id: 'run-9', estimate: false });
    }
    if (u.endsWith('/status')) return json({ dataset_id: 'ds-1', status: 'succeeded', row_count: 2 });
    if (u.includes('/download')) {
      return new Response(
        [JSON.stringify({ prompt: 'Improve this task', completion: JSON.stringify({ backend_tasks: ['Paginate'] }), task_type: 'tasks' }),
         JSON.stringify({ prompt: 'x', completion: JSON.stringify({ evidence_refs: ['F1'] }), task_type: 'tasks' })].join('\n'),
        { status: 200 },
      );
    }
    throw new Error(`unexpected ${u}`);
  }) as typeof fetch;
  const client = new AdaptionClient({ fetchImpl: fake });

  const est = await uploadAndEstimate(USER_A, id, client);
  assert.equal(est['adaption_dataset_id'], 'ds-1');
  assert.equal(est['adaption_estimate_credits'], 12);
  assert.doesNotMatch(uploaded, /bob@example\.com/);
  await assert.rejects(startAdaptation(USER_A, id, 5, client), /Confirm the estimated credit cost/);
  const started = await startAdaptation(USER_A, id, 12, client);
  assert.equal(started['adaption_status'], 'running');

  await pollAdaptionJobs(client);
  const v = db.data['dataset_versions'].find((d) => d['id'] === id)!;
  assert.equal(v['adaption_status'], 'succeeded');
  assert.equal(v['adaption_result_rows'], 1, 'row carrying evidence references was dropped');
  const refs = db.data['reference_examples'].filter((r) => r['source'] === 'adaption');
  assert.equal(refs.length, 1);
  assert.equal(refs[0]['status'], 'candidate', 'adapted examples are not used until a human approves them');
  assert.deepEqual(calls.map((c) => c.split('?')[0]), [
    'POST /api/v1/datasets/upload/initiate',
    'PUT https://s3.example/bucket/uploads/abc%20def.jsonl',
    'POST /api/v1/datasets/upload/complete',
    'POST /api/v1/datasets/ds-1/adapt',
    'POST /api/v1/datasets/ds-1/adapt',
    'GET /api/v1/datasets/ds-1/status',
    'GET /api/v1/datasets/ds-1/download',
  ]);
});

test('adapted rows must stay structured and evidence-free', () => {
  assert.equal(adaptedRowToCandidate({ prompt: 'p', completion: 'plain text', task_type: 'tasks' }), null);
  assert.equal(adaptedRowToCandidate({ prompt: 'p', completion: '{"a":1}', task_type: 'unknown' }), null);
  assert.ok(adaptedRowToCandidate({ prompt: 'p', completion: '{"a":1}', task_type: 'brd' }));
});
