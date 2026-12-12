/**
 * Validra — Typed output schemas for every generated artifact.
 *
 * Each schema is lenient about shape noise models commonly produce
 * (a single string where a list was asked for) but strict about required
 * content. `evidence_refs` hold short evidence labels (F1, F2, …) that are
 * validated against the server-owned evidence snapshot and then resolved to
 * feedback UUIDs + excerpts by the server, never by the model.
 */

import { z } from 'zod';

const str = z.string().trim().min(1);
const optStr = z.preprocess((v) => (v == null ? undefined : typeof v === 'string' ? v : String(v)), z.string().trim().optional());

/** A list of non-empty strings; a bare string becomes a one-item list, non-strings are dropped. */
const strList = z.preprocess(
  (v) => {
    if (v == null) return [];
    if (typeof v === 'string') return v.trim() ? [v] : [];
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x.trim());
    return v;
  },
  z.array(z.string().trim().min(1)),
);

/** Evidence labels like "F3". Accepts "[F3]" or lower case and normalizes. */
export const evidenceRefs = z.preprocess(
  (v) => {
    const arr = v == null ? [] : Array.isArray(v) ? v : [v];
    return arr
      .filter((x) => typeof x === 'string')
      .map((x) => (x as string).replace(/[[\]\s]/g, '').toUpperCase())
      .filter(Boolean);
  },
  z.array(z.string()),
);

export const SummarySchema = z.object({
  title: str.max(200),
  summary: str,
  theme: optStr,
  priority: optStr,
  key_points: strList,
  evidence_refs: evidenceRefs.pipe(z.array(z.string()).min(1, 'cite at least one evidence label')),
});

export const BrdSchema = z.object({
  title: str,
  problem_statement: str,
  business_impact: str,
  goals: strList.pipe(z.array(z.string()).min(1)),
  target_stakeholders: strList,
  success_metrics: strList,
  /** Business metrics or facts the evidence does not establish — must be labelled, never invented. */
  unknowns: strList,
  evidence_refs: evidenceRefs.pipe(z.array(z.string()).min(1, 'cite at least one evidence label')),
});

export const PrdSchema = z.object({
  title: str,
  user_flows: strList,
  functional_requirements: strList.pipe(z.array(z.string()).min(1)),
  non_functional_requirements: strList,
  technical_constraints: strList,
  milestones: strList,
  unknowns: strList,
  evidence_refs: evidenceRefs.pipe(z.array(z.string()).min(1, 'cite at least one evidence label')),
});

export const StorySchema = z.object({
  title: str,
  user_role: str,
  requirement: str,
  benefit: str,
  acceptance_criteria: strList.pipe(z.array(z.string()).min(1)),
  priority: optStr,
  evidence_refs: evidenceRefs.pipe(z.array(z.string()).min(1, 'cite at least one evidence label')),
});

export const StoriesSchema = z.preprocess(
  (v) => (Array.isArray(v) ? { stories: v } : v && typeof v === 'object' && 'title' in (v as object) && !('stories' in (v as object)) ? { stories: [v] } : v),
  z.object({ stories: z.array(StorySchema).min(1).max(8) }),
);

export const TaskSchema = z
  .object({
    story_title: optStr,
    frontend_tasks: strList,
    backend_tasks: strList,
    testing_tasks: strList,
    estimated_complexity: optStr,
    dependencies: strList,
    evidence_refs: evidenceRefs,
  })
  .refine((t) => t.frontend_tasks.length + t.backend_tasks.length + t.testing_tasks.length > 0, {
    message: 'at least one frontend, backend or testing task is required',
  });

const refClaim = z.object({ claim: str, evidence_refs: evidenceRefs });

export const CriticSchema = z.object({
  proposed_feature: str,
  supporting_evidence: z.preprocess(
    (v) => (typeof v === 'string' ? [{ claim: v, evidence_refs: [] }] : v),
    z.array(refClaim).min(1),
  ),
  unsupported_assumptions: strList,
  contradictory_evidence: z.preprocess((v) => (v == null ? [] : typeof v === 'string' ? [{ claim: v, evidence_refs: [] }] : v), z.array(refClaim)),
  alternatives: z.preprocess(
    (v) => (typeof v === 'string' ? [{ option: v, tradeoff: '' }] : v ?? []),
    z.array(z.object({ option: str, tradeoff: z.string().default('') })).min(1).max(3),
  ),
  risks: strList,
  founder_questions: strList.pipe(z.array(z.string()).min(1)),
  verdict: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.enum(['proceed_with_caution', 'validate_further', 'strong_case']).catch('validate_further'),
  ),
});

export type Summary = z.infer<typeof SummarySchema>;
export type Brd = z.infer<typeof BrdSchema>;
export type Prd = z.infer<typeof PrdSchema>;
export type Story = z.infer<typeof StorySchema>;
export type Task = z.infer<typeof TaskSchema>;
export type Critic = z.infer<typeof CriticSchema>;

/** Collects every evidence label used anywhere in a value. */
export function collectEvidenceRefs(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const v of value) collectEvidenceRefs(v, out);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'evidence_refs' && Array.isArray(v)) {
        for (const r of v) if (typeof r === 'string') out.add(r);
      } else {
        collectEvidenceRefs(v, out);
      }
    }
  }
  return out;
}

/** Labels used in a value that are not in the allowed set. */
export function findInvalidEvidenceRefs(value: unknown, allowed: Set<string>): string[] {
  return [...collectEvidenceRefs(value)].filter((r) => !allowed.has(r));
}

/** Formats zod issues into short lines the model can act on in a correction turn. */
export function describeZodError(err: z.ZodError): string[] {
  return err.issues.slice(0, 12).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}
