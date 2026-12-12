/**
 * Validra — Approved reference examples (example-based adaptation).
 *
 * Reference examples are human-approved, validated input/output pairs
 * (from reviewed corrections or an evaluated Adaption dataset). When
 * REFERENCE_EXAMPLES_ENABLED=true, up to three of the owner's approved
 * examples for the same task type are added to the prompt inside a
 * <reference_examples> block that the system prompt marks as style
 * guidance, never as evidence. This is not model retraining.
 */

import settings from '../../config';
import { getSupabaseClient } from '../../db/supabase';
import type { Operation } from '../ai/prompts';

export const MAX_REFERENCE_EXAMPLES = 3;
const MAX_EXAMPLE_CHARS = 2_000;

export async function getReferenceExamples(
  userId: string,
  op: Operation,
  opts: { force?: boolean } = {},
): Promise<Array<{ input: string; output: string }>> {
  if (!settings.referenceExamplesEnabled && !opts.force) return [];
  const { data, error } = await getSupabaseClient()
    .from('reference_examples')
    .select('input, output')
    .eq('user_id', userId)
    .eq('task_type', op)
    .eq('status', 'approved')
    .order('approved_at', { ascending: false })
    .limit(MAX_REFERENCE_EXAMPLES);
  if (error) return [];
  return ((data ?? []) as Array<{ input: string; output: string }>).map((e) => ({
    input: String(e.input).slice(0, MAX_EXAMPLE_CHARS),
    output: String(e.output).slice(0, MAX_EXAMPLE_CHARS),
  }));
}
