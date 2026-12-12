/**
 * Child process for the durable-restart test. Phases:
 *   crash   — start the graph; the process exits (code 42) inside generate_stories
 *   resume  — new process continues the same thread from Postgres checkpoints
 *   approve — new process resumes the review interrupt with an approval
 * Every dependency call is appended to a log file so the parent can prove
 * which stages ran in which process.
 */
import fs from 'fs';
import { Command } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import pg from 'pg';
import { buildWorkflowGraph, initialState } from '../../src/services/agent/graph';
import { createFakeDeps, newFakeState } from './fakeDeps';

const [phase, threadId, conn, logFile] = process.argv.slice(2);

async function main() {
  const pool = new pg.Pool({ connectionString: conn });
  const saver = new PostgresSaver(pool);
  await saver.setup();
  const st = newFakeState({ crashAt: phase === 'crash' ? 'stories' : undefined });
  const deps = createFakeDeps(st);
  for (const key of ['generateBrd', 'generatePrd', 'generateStories', 'generateTasks', 'critic', 'publish'] as const) {
    const orig = deps[key] as (...a: unknown[]) => Promise<unknown>;
    (deps as unknown as Record<string, unknown>)[key] = async (...a: unknown[]) => {
      fs.appendFileSync(logFile, `${phase}:${key}\n`);
      return orig(...a);
    };
  }
  const graph = buildWorkflowGraph(deps, saver);
  const cfg = { configurable: { thread_id: threadId }, durability: (process.env.DURABILITY ?? 'sync') as 'sync' | 'async' };
  if (phase === 'crash') await graph.invoke(initialState({ runId: threadId, userId: 'u', clusterId: 'c' }), cfg);
  else if (phase === 'resume') await graph.invoke(null, cfg);
  else if (phase === 'approve') await graph.invoke(new Command({ resume: { decision: 'approve', publish_document_ids: ['task-of-story-1'] } }), cfg);
  const s = await graph.getState(cfg);
  const intr = s.tasks.flatMap((t) => t.interrupts ?? [])[0]?.value as Record<string, unknown> | undefined;
  console.log(JSON.stringify({ interrupt: intr?.['type'] ?? null, outcome: s.values.outcome ?? null, next: s.next }));
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
