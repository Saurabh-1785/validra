/**
 * Local harness for an end-to-end check with a real n8n instance:
 * serves Validra's real ingestion routes on an in-memory fake database, so
 * nothing touches Supabase. Prints an ingestion token for the n8n credential.
 *
 *   PORT=8012 npx tsx tests/helpers/n8nHarness.ts
 *   GET /__harness/feedback   → rows stored so far (for assertions)
 */
import express from 'express';
import settings from '../../src/config';
import { setSupabaseClientForTests } from '../../src/db/supabase';
import { ingestionRouter } from '../../src/routes/ingestion';
import { errorHandler } from '../../src/middleware/errorHandler';
import { setBatchAnalyzerForTests } from '../../src/services/ingestion/n8n';
import { createFakeDb, USER_A } from './fakeSupabase';

async function main() {
  const db = createFakeDb({ tokens: { 'token-a': USER_A } });
  setSupabaseClientForTests(db);
  settings.n8nEnabled = true;
  settings.n8nBatchThreshold = 3;
  const batches: string[] = [];
  setBatchAnalyzerForTests(async (userId) => {
    batches.push(userId);
  });

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/ingestion', ingestionRouter);
  app.get('/__harness/feedback', (_req, res) => {
    res.json({ feedback: db.data['feedback'] ?? [], syncs: db.data['ingestion_syncs'] ?? [], batches });
  });
  app.use(errorHandler);
  const port = Number(process.env.PORT ?? 8012);
  app.listen(port, '127.0.0.1', async () => {
    const r = await fetch(`http://127.0.0.1:${port}/api/ingestion/n8n/credentials`, {
      method: 'POST',
      headers: { authorization: 'Bearer token-a', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'n8n e2e' }),
    });
    const body = (await r.json()) as { token: string };
    console.log(`HARNESS_READY port=${port} token=${body.token}`);
  });
}

void main();
