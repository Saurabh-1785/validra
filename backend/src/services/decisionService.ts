/**
 * Validra — Founder Decision, Critical Thinking, Evidence & ROI Service
 *
 * Implements:
 *   Feature 1: Founder Decision Dashboard (modified RICE prioritization)
 *   Feature 2: AI Devil's Advocate (Decision Challenger)
 *   Feature 3: Explainable AI & Evidence Traceability
 *   Feature 4: Time-Saving Analytics
 */

import { getSupabaseClient, fetchAllRows, chunk } from '../db/supabase';
import { getCluster } from './clusterService';
import { createDocument, listDocuments } from './documentService';
import { getOwnedCluster } from './ownership';
import { DEVILS_ADVOCATE_PROMPT, formatPrompt } from '../ai/prompts';
import { geminiClient } from '../ai/geminiClient';
import settings from '../config';
import { BadRequestError, UpstreamError } from '../utils/errors';

type DbRow = Record<string, unknown>;

export type EffortLevel = 'Low' | 'Medium' | 'High';
export type PriorityTier = 'high' | 'medium' | 'low';

export interface SupportingFeedbackRef {
  id: string;
  ref_label: string;
  source: string;
  author: string;
  content: string;
  timestamp: string;
  similarity_score: number | null;
}

export interface EvidenceBreakdown {
  overall_score: number;
  feedback_volume: number;
  semantic_agreement: number;
  feedback_specificity: number;
  disclaimer: string;
  supporting_feedback: SupportingFeedbackRef[];
}

export interface RiceBreakdown {
  reach: number;
  impact: number;
  confidence: number;
  effort_level: EffortLevel;
  effort_weight: number;
  rice_score: number;
  priority_tier: PriorityTier;
  is_overridden: boolean;
}

export interface DevilsAdvocateReport {
  id?: string;
  cluster_id: string;
  proposed_feature: string;
  supporting_evidence: string;
  counterargument: string;
  alternative_recommendation: string;
  founder_questions: string[];
  verdict: 'proceed_with_caution' | 'validate_further' | 'strong_case';
  generated_at: string;
  source_mode: 'ai' | 'heuristic';
}

export interface TimeSavingsBreakdownRow {
  stage: string;
  items_count: number;
  manual_minutes: number;
  validra_minutes: number;
  saved_minutes: number;
}

export interface TimeSavingsSummary {
  manual_minutes: number;
  validra_minutes: number;
  time_saved_minutes: number;
  reduction_percent: number;
  speedup_factor: number;
  breakdown: TimeSavingsBreakdownRow[];
}

const SPECIFICITY_SIGNAL_RE =
  /\b(step|steps|screen|checkout|payment|login|otp|error|crash|slow|ms|sec|minutes?|ios|android|chrome|safari|csv|export|v?\d+\.\d+|api|500|404)\b/i;

const HIGH_IMPACT_RE =
  /\b(payment|checkout|billing|refund|crash|freeze|data loss|security|login|auth|otp|broken|unable|cannot|can't|cancel|churn|blocker|outage)\b/i;

const MEDIUM_IMPACT_RE =
  /\b(slow|loading|onboarding|confusing|export|search|filter|notification|sync|mobile)\b/i;

const HIGH_EFFORT_RE =
  /\b(architecture|migration|performance|sync|sso|oauth|billing engine|refactor|offline|real-?time)\b/i;

const LOW_EFFORT_RE =
  /\b(dark mode|copy|label|tooltip|csv|export|filter|sort|validation|onboarding hint|badge|toggle)\b/i;

const EFFORT_WEIGHT: Record<EffortLevel, number> = {
  Low: 1,
  Medium: 2,
  High: 3,
};

function clampScore(n: number, min = 0, max = 100): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}

function asStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}

function formatSourceLabel(source: unknown): string {
  const s = String(source ?? 'feedback').replace(/_/g, ' ').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Feedback';
}

/**
 * Feature 3: Computes explainable evidence strength breakdown and maps every
 * linked feedback item to an explicit traceable reference.
 */
export function computeEvidenceBreakdown(items: DbRow[]): EvidenceBreakdown {
  const n = items.length;
  const supporting_feedback: SupportingFeedbackRef[] = items.map((item, idx) => ({
    id: String(item['id'] ?? ''),
    ref_label: `${formatSourceLabel(item['source'])} · Feedback #${String(idx + 1).padStart(3, '0')}`,
    source: String(item['source'] ?? 'unknown'),
    author: String(item['author'] ?? 'anonymous'),
    content: String(item['content'] ?? '').trim(),
    timestamp: String(item['timestamp'] ?? item['created_at'] ?? ''),
    similarity_score:
      typeof item['similarity_score'] === 'number' && Number.isFinite(item['similarity_score'])
        ? Math.round((item['similarity_score'] as number) * 1000) / 1000
        : null,
  }));

  if (n === 0) {
    return {
      overall_score: 0,
      feedback_volume: 0,
      semantic_agreement: 0,
      feedback_specificity: 0,
      disclaimer: 'Evidence strength score — not a calibrated probability of correctness',
      supporting_feedback,
    };
  }

  // Volume: logarithmic saturation around 20 items.
  const volumeRatio = Math.min(1, Math.log2(n + 1) / Math.log2(21));
  const feedback_volume = clampScore(volumeRatio * 100);

  // Semantic agreement: mean pgvector similarity across linked feedback items.
  const sims = items
    .map((i) => i['similarity_score'])
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  const cohesion = sims.length > 0 ? Math.min(1, sims.reduce((a, b) => a + b, 0) / sims.length) : 0.75;
  const semantic_agreement = clampScore(cohesion * 100);

  // Specificity: depth (character length) + concrete symptom/context signals.
  const avgLen = items.reduce((a, i) => a + String(i['content'] ?? '').length, 0) / n;
  const depthPart = Math.min(1, avgLen / 160);
  const concreteHits = items.filter((i) => {
    const txt = String(i['content'] ?? '');
    return SPECIFICITY_SIGNAL_RE.test(txt) || txt.length >= 80;
  }).length;
  const specificityRatio = 0.55 * depthPart + 0.45 * (concreteHits / n);
  const feedback_specificity = clampScore(specificityRatio * 100);

  const overallRaw = 0.5 * feedback_volume + 0.35 * semantic_agreement + 0.15 * feedback_specificity;
  const overall_score = Math.round(overallRaw * 10) / 10;

  return {
    overall_score,
    feedback_volume,
    semantic_agreement,
    feedback_specificity,
    disclaimer: 'Evidence strength score — not a calibrated probability of correctness',
    supporting_feedback,
  };
}

function inferEffortLevel(text: string, taskCount: number): EffortLevel {
  if (HIGH_EFFORT_RE.test(text) || taskCount >= 18) return 'High';
  if (LOW_EFFORT_RE.test(text) && taskCount < 10) return 'Low';
  if (taskCount > 0 && taskCount <= 6) return 'Low';
  return 'Medium';
}

function inferImpactScore(text: string, items: DbRow[]): number {
  let score = 52;
  if (HIGH_IMPACT_RE.test(text)) score += 34;
  else if (MEDIUM_IMPACT_RE.test(text)) score += 18;

  const highSignals = items.filter((i) => HIGH_IMPACT_RE.test(String(i['content'] ?? ''))).length;
  if (items.length > 0) {
    score += Math.round((highSignals / items.length) * 14);
  }
  return clampScore(score, 20, 100);
}

/**
 * Feature 1: Modified RICE scoring (Reach, Impact, Confidence, Effort).
 */
export function computeRiceScore(params: {
  title: string;
  summary: string;
  items: DbRow[];
  evidenceScore: number;
  maxMentions: number;
  taskCount?: number;
  override?: { effort_level?: EffortLevel; impact?: number };
}): RiceBreakdown {
  const { title, summary, items, evidenceScore, maxMentions, taskCount = 0, override } = params;
  const mentions = items.length;
  const uniqueSources = new Set(items.map((i) => String(i['source'] ?? 'unknown'))).size;

  const reachNorm =
    mentions === 0
      ? 0
      : Math.min(100, (Math.log2(mentions + 1) / Math.log2(Math.max(8, maxMentions + 1))) * 76 + Math.min(24, uniqueSources * 8));
  const reach = clampScore(reachNorm);

  const combinedText = `${title} ${summary} ${items.map((i) => String(i['content'] ?? '')).join(' ')}`;
  const impact =
    typeof override?.impact === 'number' && Number.isFinite(override.impact)
      ? clampScore(override.impact, 10, 100)
      : inferImpactScore(combinedText, items);

  const confidence = clampScore(evidenceScore);

  const effort_level: EffortLevel =
    override?.effort_level && ['Low', 'Medium', 'High'].includes(override.effort_level)
      ? override.effort_level
      : inferEffortLevel(combinedText, taskCount);
  const effort_weight = EFFORT_WEIGHT[effort_level];

  // Modified RICE index normalized to 0-100 scale.
  const rawRice = (reach * (impact / 100) * (confidence / 100)) / effort_weight;
  const rice_score = clampScore(rawRice * 1.25);

  const priority_tier: PriorityTier = rice_score >= 50 ? 'high' : rice_score >= 25 ? 'medium' : 'low';

  return {
    reach,
    impact,
    confidence,
    effort_level,
    effort_weight,
    rice_score,
    priority_tier,
    is_overridden: Boolean(override?.effort_level || override?.impact !== undefined),
  };
}

/**
 * Feature 4: Computes time-saving metrics from manual vs automated workflow minutes.
 */
export function calculateTimeSavings(manualMinutes: number, validraMinutes: number): {
  manual_minutes: number;
  validra_minutes: number;
  time_saved_minutes: number;
  reduction_percent: number;
  speedup_factor: number;
} {
  const manual = Math.max(0, Number.isFinite(manualMinutes) ? manualMinutes : 0);
  const validra = Math.max(0.1, Number.isFinite(validraMinutes) ? validraMinutes : 1);
  const saved = Math.max(0, Math.round((manual - validra) * 10) / 10);
  const reduction = manual > 0 ? Math.max(0, Math.round(((manual - validra) / manual) * 1000) / 10) : 0;
  const speedup = manual > 0 ? Math.round((manual / validra) * 10) / 10 : 0;

  return {
    manual_minutes: Math.round(manual * 10) / 10,
    validra_minutes: Math.round(validra * 10) / 10,
    time_saved_minutes: saved,
    reduction_percent: reduction,
    speedup_factor: speedup,
  };
}

async function fetchFeedbackByCluster(clusterIds: string[]): Promise<Map<string, DbRow[]>> {
  const db = getSupabaseClient();
  const byCluster = new Map<string, DbRow[]>();
  if (clusterIds.length === 0) return byCluster;

  const links: DbRow[] = [];
  for (const part of chunk(clusterIds)) {
    const rows = await fetchAllRows<DbRow>((from, to) =>
      db
        .from('cluster_feedback')
        .select('cluster_id, feedback_id, similarity_score')
        .in('cluster_id', part)
        .range(from, to),
    );
    links.push(...rows);
  }

  const feedbackIds = [...new Set(links.map((l) => String(l['feedback_id'] ?? '')).filter(Boolean))];
  const feedbackMap = new Map<string, DbRow>();
  for (const part of chunk(feedbackIds)) {
    const { data, error } = await db.from('feedback').select('*').in('id', part);
    if (error) throw new Error(`Failed to load cluster feedback: ${error.message}`);
    for (const row of (data ?? []) as DbRow[]) {
      feedbackMap.set(String(row['id']), row);
    }
  }

  for (const link of links) {
    const cid = String(link['cluster_id']);
    const fb = feedbackMap.get(String(link['feedback_id']));
    if (!fb) continue;
    const list = byCluster.get(cid) ?? [];
    list.push({ ...fb, similarity_score: link['similarity_score'] ?? null });
    byCluster.set(cid, list);
  }

  return byCluster;
}

export async function getClusterEvidence(clusterId: string, userId: string): Promise<{
  cluster_id: string;
  cluster_title: string;
  evidence: EvidenceBreakdown;
}> {
  const cluster = await getCluster(clusterId, true, userId);
  const items = (cluster['feedback_items'] ?? []) as DbRow[];
  return {
    cluster_id: clusterId,
    cluster_title: String(cluster['title'] ?? 'Untitled cluster'),
    evidence: computeEvidenceBreakdown(items),
  };
}

export async function updateClusterRiceOverride(
  clusterId: string,
  userId: string,
  override: { effort_level?: EffortLevel; impact?: number },
): Promise<{ cluster_id: string; effort_level?: EffortLevel; impact?: number }> {
  await getOwnedCluster(clusterId, userId);

  if (override.effort_level !== undefined && !['Low', 'Medium', 'High'].includes(override.effort_level)) {
    throw new BadRequestError("effort_level must be 'Low', 'Medium', or 'High'");
  }
  if (
    override.impact !== undefined &&
    (typeof override.impact !== 'number' || !Number.isFinite(override.impact) || override.impact < 10 || override.impact > 100)
  ) {
    throw new BadRequestError('impact must be a number between 10 and 100');
  }

  const db = getSupabaseClient();
  const existing = await listDocuments({
    userId,
    clusterId,
    docType: 'decision_override',
    limit: 5,
  });

  const mergedContent = {
    ...(existing.documents[0]?.['content'] as DbRow | undefined),
    ...(override.effort_level !== undefined ? { effort_level: override.effort_level } : {}),
    ...(override.impact !== undefined ? { impact: Math.round(override.impact) } : {}),
    updated_at: new Date().toISOString(),
  };

  if (existing.documents.length > 0) {
    const docId = String(existing.documents[0]['id']);
    const { error } = await db
      .from('documents')
      .update({ content: mergedContent })
      .eq('id', docId)
      .eq('user_id', userId);
    if (error) throw new Error(`Failed to save priority override: ${error.message}`);
  } else {
    await createDocument({
      clusterId,
      userId,
      docType: 'decision_override',
      title: 'RICE Priority Override',
      content: mergedContent,
    });
  }

  return {
    cluster_id: clusterId,
    effort_level: mergedContent['effort_level'] as EffortLevel | undefined,
    impact: mergedContent['impact'] as number | undefined,
  };
}

export async function getDevilsAdvocate(clusterId: string, userId: string): Promise<DevilsAdvocateReport | null> {
  await getOwnedCluster(clusterId, userId);
  const res = await listDocuments({
    userId,
    clusterId,
    docType: 'devils_advocate',
    limit: 1,
  });
  if (res.documents.length === 0) return null;
  const doc = res.documents[0];
  const content = (doc['content'] ?? {}) as DbRow;
  return {
    id: String(doc['id']),
    cluster_id: clusterId,
    proposed_feature: String(content['proposed_feature'] ?? ''),
    supporting_evidence: String(content['supporting_evidence'] ?? ''),
    counterargument: String(content['counterargument'] ?? ''),
    alternative_recommendation: String(content['alternative_recommendation'] ?? ''),
    founder_questions: asStringArray(content['founder_questions']),
    verdict: (['proceed_with_caution', 'validate_further', 'strong_case'].includes(String(content['verdict']))
      ? content['verdict']
      : 'proceed_with_caution') as DevilsAdvocateReport['verdict'],
    generated_at: String(content['generated_at'] ?? doc['updated_at'] ?? ''),
    source_mode: content['source_mode'] === 'heuristic' ? 'heuristic' : 'ai',
  };
}

function buildHeuristicChallenge(cluster: DbRow, items: DbRow[]): Omit<DevilsAdvocateReport, 'id' | 'cluster_id'> {
  const title = String(cluster['title'] ?? 'Proposed initiative');
  const count = items.length;
  const sources = [...new Set(items.map((i) => formatSourceLabel(i['source'])))];
  const sourceList = sources.length > 0 ? sources.join(', ') : 'customer feedback';

  return {
    proposed_feature: `Address "${title}" with a dedicated product or engineering change.`,
    supporting_evidence: `${count} customer feedback ${count === 1 ? 'entry' : 'entries'} across ${sourceList} highlight friction related to ${title.toLowerCase()}.`,
    counterargument:
      count < 5
        ? `Only ${count} feedback items support this cluster so far. Customers described symptoms, but have not validated whether a full feature build is needed.`
        : `While ${count} customers raised this issue, feedback reflects symptoms rather than explicit validation of the proposed implementation scope.`,
    alternative_recommendation:
      'Audit existing workflows, copy, or support triage steps first to see if a low-effort fix or configuration change resolves the core pain before committing sprint capacity.',
    founder_questions: [
      'Is the proposed solution addressing the actual root problem?',
      'Is there sufficient evidence of demand across high-impact customer segments?',
      'Could a cheaper or non-engineering alternative achieve the same outcome?',
    ],
    verdict: count >= 8 ? 'proceed_with_caution' : 'validate_further',
    generated_at: new Date().toISOString(),
    source_mode: 'heuristic',
  };
}

/**
 * Feature 2: Runs an independent AI Devil's Advocate challenge on a cluster
 * before founder approval.
 */
export async function runDevilsAdvocate(
  clusterId: string,
  userId: string,
  forceRefresh = false,
): Promise<DevilsAdvocateReport> {
  if (!forceRefresh) {
    const existing = await getDevilsAdvocate(clusterId, userId);
    if (existing) return existing;
  }

  const cluster = await getCluster(clusterId, true, userId);
  const items = (cluster['feedback_items'] ?? []) as DbRow[];
  if (items.length === 0) {
    throw new BadRequestError('Cluster has no feedback items to challenge');
  }

  let reportData: Omit<DevilsAdvocateReport, 'id' | 'cluster_id'>;

  if (!settings.googleConfigured) {
    reportData = buildHeuristicChallenge(cluster, items);
  } else {
    const clusterSummary = [
      `Title: ${cluster['title'] ?? 'Untitled'}`,
      `Summary: ${cluster['summary'] ?? 'No summary generated yet.'}`,
    ].join('\n');

    let feedbackText = '';
    for (const f of items) {
      const line = `- [${formatSourceLabel(f['source'])}] ${String(f['content'] ?? '').replace(/\s+/g, ' ').trim()}\n`;
      if (feedbackText.length + line.length > 24_000) break;
      feedbackText += line;
    }

    const prompt = formatPrompt(DEVILS_ADVOCATE_PROMPT, {
      cluster_summary: clusterSummary,
      feedback_count: String(items.length),
      feedback_text: feedbackText,
    });

    const model = geminiClient.getModel('pro', true);
    let rawText: string;
    try {
      const response = await model.generateContent(prompt);
      rawText = response.response.text();
    } catch (err) {
      throw new UpstreamError(`AI Decision Challenger failed: ${err instanceof Error ? err.message : err}`);
    }

    const cleaned = rawText
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '');
    let parsed: DbRow;
    try {
      const obj = JSON.parse(cleaned);
      if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
        throw new Error('Not a JSON object');
      }
      parsed = obj as DbRow;
    } catch {
      throw new UpstreamError("AI Decision Challenger returned invalid JSON. Please retry.");
    }

    const questions = asStringArray(parsed['founder_questions']);
    reportData = {
      proposed_feature: String(parsed['proposed_feature'] ?? cluster['title'] ?? 'Proposed initiative').trim(),
      supporting_evidence: String(
        parsed['supporting_evidence'] ?? `${items.length} customer feedback items point to this issue.`,
      ).trim(),
      counterargument: String(
        parsed['counterargument'] ?? 'Verify that customers want this specific implementation rather than a workflow fix.',
      ).trim(),
      alternative_recommendation: String(
        parsed['alternative_recommendation'] ?? 'Test a lightweight workaround or process improvement before full engineering build.',
      ).trim(),
      founder_questions:
        questions.length > 0
          ? questions
          : [
              'Is the proposed solution addressing the actual problem?',
              'Is there sufficient evidence of demand?',
              'Could a cheaper alternative achieve the same outcome?',
            ],
      verdict: (['proceed_with_caution', 'validate_further', 'strong_case'].includes(String(parsed['verdict']))
        ? parsed['verdict']
        : 'proceed_with_caution') as DevilsAdvocateReport['verdict'],
      generated_at: new Date().toISOString(),
      source_mode: 'ai',
    };
  }

  const db = getSupabaseClient();
  const existingDocs = await listDocuments({
    userId,
    clusterId,
    docType: 'devils_advocate',
    limit: 1,
  });

  let docId: string;
  if (existingDocs.documents.length > 0) {
    docId = String(existingDocs.documents[0]['id']);
    const { error } = await db
      .from('documents')
      .update({
        title: `AI Decision Challenger: ${String(cluster['title'] ?? 'Cluster')}`,
        content: reportData as unknown as DbRow,
        version: ((existingDocs.documents[0]['version'] as number) ?? 1) + 1,
      })
      .eq('id', docId)
      .eq('user_id', userId);
    if (error) throw new Error(`Failed to update Decision Challenger: ${error.message}`);
  } else {
    const created = await createDocument({
      clusterId,
      userId,
      docType: 'devils_advocate',
      title: `AI Decision Challenger: ${String(cluster['title'] ?? 'Cluster')}`,
      content: reportData as unknown as DbRow,
    });
    docId = String(created['id']);
  }

  return {
    id: docId,
    cluster_id: clusterId,
    ...reportData,
  };
}

export async function computeWorkspaceTimeSavings(userId: string): Promise<TimeSavingsSummary> {
  const db = getSupabaseClient();

  const { count: feedbackCount } = await db
    .from('feedback')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId);

  const clusters = await fetchAllRows<DbRow>((from, to) =>
    db.from('clusters').select('id, status').eq('user_id', userId).range(from, to),
  );

  const docs = await fetchAllRows<DbRow>((from, to) =>
    db.from('documents').select('type').eq('user_id', userId).range(from, to),
  );

  const totalFeedback = feedbackCount ?? 0;
  const activeClusters = clusters.filter((c) => c['status'] !== 'archived').length;
  const countsByType: Record<string, number> = {};
  for (const d of docs) {
    const t = String(d['type'] ?? '');
    countsByType[t] = (countsByType[t] ?? 0) + 1;
  }

  const brdCount = countsByType['brd'] ?? 0;
  const prdCount = countsByType['prd'] ?? 0;
  const storyCount = countsByType['story'] ?? 0;
  const taskCount = countsByType['task'] ?? 0;

  const stages: Array<{ stage: string; count: number; manualPerUnit: number; validraPerUnit: number }> = [
    { stage: 'Feedback triage & tagging', count: totalFeedback, manualPerUnit: 2.0, validraPerUnit: 0.15 },
    { stage: 'Semantic clustering & synthesis', count: activeClusters, manualPerUnit: 18, validraPerUnit: 1.5 },
    { stage: 'Business requirements (BRDs)', count: brdCount, manualPerUnit: 45, validraPerUnit: 6 },
    { stage: 'Product requirements (PRDs)', count: prdCount, manualPerUnit: 75, validraPerUnit: 10 },
    { stage: 'User stories & criteria', count: storyCount, manualPerUnit: 20, validraPerUnit: 3 },
    { stage: 'Technical task breakdowns', count: taskCount, manualPerUnit: 25, validraPerUnit: 4 },
  ];

  const breakdown: TimeSavingsBreakdownRow[] = stages.map((s) => {
    const manual_minutes = Math.round(s.count * s.manualPerUnit * 10) / 10;
    const validra_minutes = Math.round(s.count * s.validraPerUnit * 10) / 10;
    return {
      stage: s.stage,
      items_count: s.count,
      manual_minutes,
      validra_minutes,
      saved_minutes: Math.max(0, Math.round((manual_minutes - validra_minutes) * 10) / 10),
    };
  });

  const totalManual = breakdown.reduce((a, b) => a + b.manual_minutes, 0);
  const totalValidra = breakdown.reduce((a, b) => a + b.validra_minutes, 0);

  const metrics =
    totalManual === 0
      ? { manual_minutes: 0, validra_minutes: 0, time_saved_minutes: 0, reduction_percent: 0, speedup_factor: 0 }
      : calculateTimeSavings(totalManual, totalValidra);

  return {
    ...metrics,
    breakdown,
  };
}

export async function getFounderDashboard(userId: string): Promise<{
  summary: {
    total_feedback: number;
    total_problems: number;
    high_priority_count: number;
    avg_evidence_score: number;
    challenged_count: number;
  };
  priorities: Array<{
    cluster_id: string;
    title: string;
    summary: string | null;
    status: string;
    mentions: number;
    evidence_score: number;
    evidence_breakdown: Omit<EvidenceBreakdown, 'supporting_feedback'>;
    supporting_feedback: SupportingFeedbackRef[];
    rice: RiceBreakdown;
    has_devils_advocate: boolean;
    devils_advocate_verdict: string | null;
    created_at: string;
  }>;
  time_savings: TimeSavingsSummary;
}> {
  const db = getSupabaseClient();

  const { count: totalFeedbackCount } = await db
    .from('feedback')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId);

  const clusters = (await fetchAllRows<DbRow>((from, to) =>
    db.from('clusters').select('*').eq('user_id', userId).order('created_at', { ascending: false }).range(from, to),
  )).filter((c) => c['status'] !== 'archived');

  const clusterIds = clusters.map((c) => String(c['id']));
  const feedbackByCluster = await fetchFeedbackByCluster(clusterIds);

  const allDocs = await fetchAllRows<DbRow>((from, to) =>
    db.from('documents').select('id, cluster_id, type, content').eq('user_id', userId).range(from, to),
  );

  const taskCountByCluster = new Map<string, number>();
  const overrideByCluster = new Map<string, { effort_level?: EffortLevel; impact?: number }>();
  const challengeByCluster = new Map<string, DbRow>();

  for (const d of allDocs) {
    const cid = String(d['cluster_id'] ?? '');
    const dtype = String(d['type'] ?? '');
    if (dtype === 'task') {
      taskCountByCluster.set(cid, (taskCountByCluster.get(cid) ?? 0) + 1);
    } else if (dtype === 'decision_override') {
      const content = (d['content'] ?? {}) as DbRow;
      overrideByCluster.set(cid, {
        effort_level: content['effort_level'] as EffortLevel | undefined,
        impact: typeof content['impact'] === 'number' ? (content['impact'] as number) : undefined,
      });
    } else if (dtype === 'devils_advocate') {
      challengeByCluster.set(cid, (d['content'] ?? {}) as DbRow);
    }
  }

  const maxMentions = Math.max(
    1,
    ...clusters.map((c) => (feedbackByCluster.get(String(c['id'])) ?? []).length || Number(c['feedback_count'] ?? 0)),
  );

  const priorities = clusters.map((c) => {
    const cid = String(c['id']);
    const items = feedbackByCluster.get(cid) ?? [];
    const evidence = computeEvidenceBreakdown(items);
    const storedConfidence = typeof c['confidence_score'] === 'number' ? (c['confidence_score'] as number) : 0;
    const evidenceScore = items.length > 0 ? evidence.overall_score : storedConfidence;

    const rice = computeRiceScore({
      title: String(c['title'] ?? ''),
      summary: String(c['summary'] ?? ''),
      items,
      evidenceScore,
      maxMentions,
      taskCount: taskCountByCluster.get(cid) ?? 0,
      override: overrideByCluster.get(cid),
    });

    const challenge = challengeByCluster.get(cid);
    const { supporting_feedback, ...evidenceBreakdownOnly } = evidence;

    return {
      cluster_id: cid,
      title: String(c['title'] ?? 'Untitled problem'),
      summary: (c['summary'] as string | null) ?? null,
      status: String(c['status'] ?? 'new'),
      mentions: items.length > 0 ? items.length : Number(c['feedback_count'] ?? 0),
      evidence_score: Math.round(evidenceScore),
      evidence_breakdown: evidenceBreakdownOnly,
      supporting_feedback: supporting_feedback.slice(0, 5),
      rice,
      has_devils_advocate: Boolean(challenge),
      devils_advocate_verdict: challenge ? String(challenge['verdict'] ?? 'proceed_with_caution') : null,
      created_at: String(c['created_at'] ?? ''),
    };
  });

  priorities.sort((a, b) => b.rice.rice_score - a.rice.rice_score || b.evidence_score - a.evidence_score);

  const highPriorityCount = priorities.filter((p) => p.rice.priority_tier === 'high').length;
  const avgEvidence =
    priorities.length > 0
      ? Math.round(priorities.reduce((sum, p) => sum + p.evidence_score, 0) / priorities.length)
      : 0;

  const timeSavings = await computeWorkspaceTimeSavings(userId);

  return {
    summary: {
      total_feedback: totalFeedbackCount ?? 0,
      total_problems: priorities.length,
      high_priority_count: highPriorityCount,
      avg_evidence_score: avgEvidence,
      challenged_count: priorities.filter((p) => p.has_devils_advocate).length,
    },
    priorities,
    time_savings: timeSavings,
  };
}
