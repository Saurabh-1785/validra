import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import settings from '../src/config';
import { setSupabaseClientForTests } from '../src/db/supabase';
import { ingestionRouter } from '../src/routes/ingestion';
import { feedbackRouter } from '../src/routes/feedback';
import { errorHandler } from '../src/middleware/errorHandler';
import { setBatchAnalyzerForTests } from '../src/services/ingestion/n8n';
import { createFakeDb, USER_A, USER_B, type FakeSupabase } from './helpers/fakeSupabase';

let server: Server;
let base = '';
let db: FakeSupabase;
let batches: string[] = [];

before(async () => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/ingestion', ingestionRouter);
  app.use('/feedback', feedbackRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setBatchAnalyzerForTests(async (userId) => { batches.push(userId); });
});
after(() => {
  server.close();
  setBatchAnalyzerForTests(null);
});
beforeEach(() => {
  db = createFakeDb({ tokens: { 'token-a': USER_A, 'token-b': USER_B } });
  setSupabaseClientForTests(db);
  settings.n8nEnabled = true;
  settings.n8nBatchThreshold = 1000;
  batches = [];
});

async function call(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? 'POST',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function credential(token: string): Promise<string> {
  const r = await call('/api/ingestion/n8n/credentials', { headers: { authorization: `Bearer ${token}` }, body: { name: 'Sheets' } });
  assert.equal(r.status, 201);
  assert.match(String(r.body['token']), /^vld_n8n_/);
  return String(r.body['token']);
}

const events = [
  { source: 'google_sheets', external_id: 'survey-2026-001:response-42', content: 'Order history loads slowly.', rating: 2, created_at: '2026-12-12T10:00:00Z' },
  { source: 'google_sheets', external_id: 'survey-2026-001:response-43', content: 'Search is great', rating: 5 },
];

test('credential token is shown once and stored only as a hash', async () => {
  const token = await credential('token-a');
  const row = db.data['integrations'][0];
  assert.equal(row['type'], 'n8n');
  assert.notEqual(row['api_key'], token);
  assert.match(String(row['api_key']), /^sha256:/);
});

test('missing / invalid credentials are rejected', async () => {
  assert.equal((await call('/api/ingestion/n8n/events', { body: events })).status, 401);
  assert.equal((await call('/api/ingestion/n8n/events', { body: events, headers: { 'x-validra-ingestion-key': 'vld_n8n_forgedforgedforgedforged' } })).status, 401);
  assert.equal((await call('/api/ingestion/n8n/credentials', { body: {} })).status, 401, 'creating credentials needs a signed-in user');
});

test('authenticated events import exactly once and belong to the credential owner', async () => {
  const token = await credential('token-a');
  const h = { 'x-validra-ingestion-key': token };
  const first = await call('/api/ingestion/n8n/events', { body: { events: events.map((e) => ({ ...e, user_id: USER_B, owner_id: USER_B })) }, headers: h });
  assert.equal(first.status, 200);
  assert.deepEqual([first.body['accepted'], first.body['duplicates']], [2, 0]);
  const replay = await call('/api/ingestion/n8n/events', { body: { events }, headers: h });
  assert.deepEqual([replay.body['accepted'], replay.body['duplicates']], [0, 2], 'replay does not duplicate');
  assert.equal(db.data['feedback'].length, 2);
  assert.ok(db.data['feedback'].every((f) => f['user_id'] === USER_A), 'body owner ids are ignored');
  assert.equal((db.data['feedback'][0]['metadata'] as Record<string, unknown>)['rating'], 2);

  // Visible in the normal inbox of the owner only.
  const inboxA = await call('/feedback/recent', { method: 'GET', headers: { authorization: 'Bearer token-a' } });
  const inboxB = await call('/feedback/recent', { method: 'GET', headers: { authorization: 'Bearer token-b' } });
  const count = (b: Record<string, unknown>) => (Array.isArray(b) ? b.length : ((b['feedbacks'] ?? []) as unknown[]).length);
  assert.equal(count(inboxA.body), 2);
  assert.equal(count(inboxB.body), 0);

  const status = await call('/api/ingestion/n8n/status', { method: 'GET', headers: { authorization: 'Bearer token-a' } });
  const cred = (status.body['credentials'] as Array<Record<string, unknown>>)[0];
  assert.equal(cred['total_accepted'], 2);
  assert.equal(cred['total_duplicates'], 2);
  assert.ok(cred['last_sync_at']);
  assert.equal(db.data['ingestion_syncs'].length, 2);
});

test('same external id from another workspace is a different record', async () => {
  const ta = await credential('token-a');
  const tb = await credential('token-b');
  await call('/api/ingestion/n8n/events', { body: events[0], headers: { 'x-validra-ingestion-key': ta } });
  const r = await call('/api/ingestion/n8n/events', { body: events[0], headers: { 'x-validra-ingestion-key': tb } });
  assert.equal(r.body['accepted'], 1);
  assert.deepEqual(db.data['feedback'].map((f) => f['user_id']).sort(), [USER_A, USER_B].sort());
});

test('invalid and oversized payloads are bounded', async () => {
  const token = await credential('token-a');
  const h = { 'x-validra-ingestion-key': token };
  const bad = await call('/api/ingestion/n8n/events', { body: [{ source: 'Google Sheets!', external_id: '', content: '' }], headers: h });
  assert.equal(bad.status, 422);
  const mixed = await call('/api/ingestion/n8n/events', { body: [events[0], { source: 'google_sheets', content: 'no id' }], headers: h });
  assert.equal(mixed.body['accepted'], 1);
  assert.equal((mixed.body['errors'] as unknown[]).length, 1);
  const tooMany = await call('/api/ingestion/n8n/events', { body: Array.from({ length: 201 }, (_, i) => ({ ...events[0], external_id: `x${i}` })), headers: h });
  assert.equal(tooMany.status, 413);
  const tooLong = await call('/api/ingestion/n8n/events', { body: { ...events[0], external_id: 'long', content: 'x'.repeat(10_001) }, headers: h });
  assert.equal(tooLong.status, 422);
});

test('batch analysis triggers once at the threshold, not per row', async () => {
  settings.n8nBatchThreshold = 3;
  const token = await credential('token-a');
  const h = { 'x-validra-ingestion-key': token };
  const r1 = await call('/api/ingestion/n8n/events', { body: events, headers: h });
  assert.equal(r1.body['batch_analysis'], 'not_triggered');
  const r2 = await call('/api/ingestion/n8n/events', { body: { ...events[0], external_id: 'r3' }, headers: h });
  assert.equal(r2.body['batch_analysis'], 'triggered');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(batches, [USER_A]);
  const r3 = await call('/api/ingestion/n8n/events', { body: { ...events[0], external_id: 'r4' }, headers: h });
  assert.equal(r3.body['batch_analysis'], 'not_triggered', 'counter reset after trigger');
});

test('n8n disabled → 503; legacy owner-less webhooks are disabled', async () => {
  settings.n8nEnabled = false;
  assert.equal((await call('/api/ingestion/n8n/events', { body: events, headers: { 'x-validra-ingestion-key': 'vld_n8n_whateverwhateverwhatever' } })).status, 503);
  const legacy = await call('/api/ingestion/webhooks/support', { body: { content: 'x', ticket_id: '1' } });
  assert.equal(legacy.status, 410);
  assert.equal(db.data['feedback'].length, 0);
});

test('manual ingestion keeps working with n8n disabled', async () => {
  settings.n8nEnabled = false;
  const r = await call('/feedback/manual', { headers: { authorization: 'Bearer token-a' }, body: { content: 'Manual feedback still works', source: 'manual' } });
  assert.ok(r.status === 200 || r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  assert.equal(db.data['feedback'].length, 1);
});
