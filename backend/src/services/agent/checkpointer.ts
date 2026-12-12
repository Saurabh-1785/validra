/**
 * Validra — LangGraph checkpointer selection.
 *
 * LANGGRAPH_DATABASE_URL set   → PostgresSaver (durable across restarts).
 * LANGGRAPH_DATABASE_URL unset → MemorySaver (dev only, NOT durable); runs are
 *                                marked durability='memory' so the UI can say so.
 *
 * Supabase note: Supabase's REST URL is not a Postgres connection. Use the
 * project's direct connection or the *session* pooler (port 5432). The
 * transaction pooler (port 6543) does not support the session features the
 * checkpointer's pg.Pool relies on. The URL is server-side only.
 */

import { MemorySaver, type BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import pg from 'pg';
import settings from '../../config';

let saver: BaseCheckpointSaver | null = null;
let pool: pg.Pool | null = null;
let mode: 'postgres' | 'memory' = 'memory';

export function checkpointMode(): 'postgres' | 'memory' {
  return mode;
}

export async function getCheckpointer(connString = settings.langgraphDatabaseUrl): Promise<BaseCheckpointSaver> {
  if (saver) return saver;
  if (connString) {
    if (/:6543\b/.test(connString)) {
      console.warn('⚠️  LANGGRAPH_DATABASE_URL points at a transaction pooler (6543); use the session pooler (5432) or a direct connection.');
    }
    pool = new pg.Pool({
      connectionString: connString,
      max: 5,
      ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(connString) ? undefined : { rejectUnauthorized: false },
    });
    const pgSaver = new PostgresSaver(pool);
    await pgSaver.setup();
    saver = pgSaver;
    mode = 'postgres';
    console.info('✅ LangGraph checkpoints: PostgreSQL (durable)');
  } else {
    saver = new MemorySaver();
    mode = 'memory';
    console.warn('⚠️  LangGraph checkpoints: in-memory (set LANGGRAPH_DATABASE_URL for durable runs)');
  }
  return saver;
}

export async function closeCheckpointer(): Promise<void> {
  if (pool) await pool.end();
  pool = null;
  saver = null;
}
