/**
 * Validra — Held-out evaluation: baseline prompt vs prompt + approved
 * reference examples, on the SAME held-out corrections.
 *
 * Measured automatically per variant:
 *   - first_pass_valid: schema-valid and evidence-valid with no correction turn
 *   - valid: valid after the bounded correction budget
 *   - grounded: at least one evidence reference resolved to the cluster's feedback
 * Human rubric (specificity / acceptance-criteria quality, 1–5) is recorded
 * per output afterwards via scoreEvaluation. Nothing is written to documents.
 * Reported numbers are exactly what was measured, with the sample size.
 */

import { getSupabaseClient, isMissingTableError } from '../../db/supabase';
import { BadRequestError, NotFoundError } from '../../utils/errors';
import { generateStructured, RequestBudget } from '../ai/modelService';
import { buildEvidenceSnapshot, resolveEvidence } from '../ai/evidence';
import { BrdSchema, PrdSchema, StoriesSchema, TaskSchema, collectEvidenceRefs } from '../ai/schemas';
import { getCluster } from '../clusterService';
import { getReferenceExamples } from './referenceExamples';
import { stripServerFields } from './corrections';
import { LearningMigrationRequired } from './datasets';
import type { Operation } from '../ai/prompts';

type DbRow = Record<string, unknown>;

const SCHEMAS = { brd: BrdSchema, prd: PrdSchema, stories: StoriesSchema, tasks: TaskSchema } as const;
export const MAX_EVAL_EXAMPLES = 10;

async function parentFor(doc: DbRow | null, cluster: DbRow): Promise<unknown> {
  if (!doc?.['parent_id']) return { cluster_title: cluster['title'], cluster_summary: cluster['summary'] };
  const { data } = await getSupabaseClient().from('documents').select('content').eq('id', doc['parent_id']).maybeSingle();
  return stripServerFields((data as DbRow | null)?.['content']);
}

export async function runEvaluation(userId: string, limit = MAX_EVAL_EXAMPLES): Promise<DbRow[]> {
  const db = getSupabaseClient();
  const { data, error } = await db
    .from('correction_examples')
    .select('*')
    .eq('user_id', userId)
    .eq('split', 'heldout')
    .eq('review_outcome', 'approved_with_edits')
    .eq('withdrawn', false)
    .limit(Math.min(limit, MAX_EVAL_EXAMPLES));
  if (error) {
    if (isMissingTableError(error)) throw new LearningMigrationRequired();
    throw new Error(error.message);
  }
  const heldout = (data ?? []) as DbRow[];
  if (heldout.length === 0) throw new BadRequestError('No held-out corrections yet. Evaluation needs human-approved corrections in the held-out split.');

  const budget = new RequestBudget(heldout.length * 2 * 3);
  const variants: Array<'baseline' | 'with_reference_examples'> = ['baseline', 'with_reference_examples'];
  const results: Record<string, DbRow[]> = { baseline: [], with_reference_examples: [] };

  for (const ex of heldout) {
    const op = String(ex['task_type']) as keyof typeof SCHEMAS;
    const schema = SCHEMAS[op];
    if (!schema || !ex['cluster_id']) continue;
    let cluster: DbRow;
    try {
      cluster = await getCluster(String(ex['cluster_id']), true, userId);
    } catch {
      continue; // cluster deleted
    }
    const snapshot = buildEvidenceSnapshot((cluster['feedback_items'] ?? []) as DbRow[]);
    if (snapshot.records.length === 0) continue;
    const { data: doc } = await db.from('documents').select('*').eq('id', ex['document_id']).maybeSingle();
    const parent = await parentFor(doc as DbRow | null, cluster);

    for (const variant of variants) {
      const refs = variant === 'baseline' ? [] : await getReferenceExamples(userId, op as Operation, { force: true });
      const started = Date.now();
      try {
        const { data: out, meta } = await generateStructured({
          operation: op as Operation,
          ownerId: userId,
          node: `evaluation:${variant}`,
          evidence: snapshot,
          schema,
          promptInput: { parent, parentLabel: 'Parent artifact', referenceExamples: refs },
          budget,
        });
        const grounded = resolveEvidence(collectEvidenceRefs(out), snapshot).length > 0;
        results[variant].push({ correction_id: ex['id'], task_type: op, valid: true, first_pass_valid: meta.correction_attempts === 0, grounded, latency_ms: Date.now() - started, output: out, reference_examples_used: refs.length });
      } catch (err) {
        results[variant].push({ correction_id: ex['id'], task_type: op, valid: false, first_pass_valid: false, grounded: false, latency_ms: Date.now() - started, error: err instanceof Error ? err.message : String(err), reference_examples_used: refs.length });
      }
    }
  }

  const rows: DbRow[] = [];
  for (const variant of variants) {
    const r = results[variant];
    const { data: saved, error: insErr } = await db
      .from('evaluation_runs')
      .insert({
        user_id: userId,
        variant,
        sample_size: r.length,
        schema_valid: r.filter((x) => x['valid']).length,
        grounded: r.filter((x) => x['grounded']).length,
        results: r,
        notes: `first_pass_valid=${r.filter((x) => x['first_pass_valid']).length}/${r.length}; reference examples used: ${variant === 'baseline' ? 0 : r[0]?.['reference_examples_used'] ?? 0}`,
      })
      .select()
      .single();
    if (insErr) throw new Error(`Failed to save evaluation: ${insErr.message}`);
    rows.push(saved as DbRow);
  }
  return rows;
}

export async function listEvaluations(userId: string): Promise<DbRow[]> {
  const { data, error } = await getSupabaseClient().from('evaluation_runs').select('*').eq('user_id', userId).order('created_at', { ascending: false }).limit(50);
  if (error) {
    if (isMissingTableError(error)) throw new LearningMigrationRequired();
    throw new Error(error.message);
  }
  return (data ?? []) as DbRow[];
}

/** Records a human rubric score (1–5) for one output of an evaluation run. */
export async function scoreEvaluation(userId: string, evaluationId: string, correctionId: string, score: unknown, note?: unknown): Promise<DbRow> {
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 5) throw new BadRequestError("'score' must be an integer 1–5");
  const db = getSupabaseClient();
  const { data, error } = await db.from('evaluation_runs').select('*').eq('user_id', userId).eq('id', evaluationId).maybeSingle();
  if (error || !data) throw new NotFoundError('Evaluation not found');
  const scores = ((data as DbRow)['human_scores'] as DbRow[] | null) ?? [];
  const next = [...scores.filter((s) => s['correction_id'] !== correctionId), { correction_id: correctionId, score, note: typeof note === 'string' ? note.slice(0, 500) : null, scored_by: userId, scored_at: new Date().toISOString() }];
  const { data: upd, error: updErr } = await db.from('evaluation_runs').update({ human_scores: next }).eq('id', evaluationId).eq('user_id', userId).select().single();
  if (updErr) throw new Error(updErr.message);
  return upd as DbRow;
}
