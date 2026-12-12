/**
 * Validra — Central LangChain AI service.
 *
 * Every generation and critic request goes through `generateStructured`:
 *   1. versioned LangChain prompt (prompts.ts) over a server-owned evidence snapshot;
 *   2. route: Prune gateway (enabled + model allow-listed) or direct Gemini;
 *   3. bounded retry for transient faults (retry.ts);
 *   4. JSON parse → Zod schema → evidence-label check;
 *   5. bounded correction turn(s) on invalid output, then a visible failure;
 *   6. a redacted invocation record (model, latency, tokens, receipt).
 *
 * Paid fallback is never enabled. A gateway outage/quota may fall back to
 * the direct free-tier route only when PRUNE_DIRECT_FALLBACK=true; security
 * and spend-limit rejections never fall back.
 */

import { z } from 'zod';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import settings from '../../config';
import { AiError, classifyError, withRetry } from './retry';
import { buildMessages, PROMPT_VERSIONS, type Operation, type PromptInput } from './prompts';
import { allowedRefs, renderEvidenceForPrompt, type EvidenceSnapshot } from './evidence';
import { describeZodError, findInvalidEvidenceRefs } from './schemas';
import { createPruneChatModel, isPruneUsable, minimizePruneMetadata, receiptVerificationStatus, type PruneCapture } from '../governance/prune';
import { newInvocationId, recordInvocation, type InvocationRecord } from '../governance/invocations';

export type ModelTier = 'primary' | 'fast';

/** Per-workflow-run request budget (AI_MAX_REQUESTS_PER_RUN). */
export class RequestBudget {
  constructor(public readonly max: number, public used = 0) {}
  consume(): void {
    if (this.used >= this.max) {
      throw new AiError('budget_exceeded', `AI request budget for this run is exhausted (${this.max} requests).`);
    }
    this.used++;
  }
}

export interface GenerationRequest<S extends z.ZodTypeAny> {
  operation: Operation;
  ownerId: string;
  workflowId?: string | null;
  node?: string;
  evidence: EvidenceSnapshot;
  schema: S;
  promptInput?: Omit<PromptInput, 'evidenceText'>;
  tier?: ModelTier;
  budget?: RequestBudget;
}

export interface GenerationMeta {
  invocation_id: string;
  provider: InvocationRecord['provider'];
  model: string;
  routed_model: string | null;
  prompt_version: string;
  evidence_version: string;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  attempts: number;
  correction_attempts: number;
  receipt_status: InvocationRecord['receipt_status'];
  fallback_used: boolean;
}

export interface GenerationResult<T> {
  data: T;
  meta: GenerationMeta;
}

// ─── Provider invocation (with a test seam) ───────────────────

export interface InvokeContext {
  model: string;
  ownerId: string;
  operation: string;
  runId?: string | null;
}

export interface InvokeOutcome {
  text: string;
  provider: InvocationRecord['provider'];
  inputTokens: number | null;
  outputTokens: number | null;
  routedModel: string | null;
  capture?: PruneCapture;
}

export type ModelInvoker = (messages: BaseMessage[], ctx: InvokeContext) => Promise<InvokeOutcome>;

let invokerOverride: ModelInvoker | null = null;
/** Tests only: replace provider calls with a deterministic fake. */
export function setModelInvokerForTests(fn: ModelInvoker | null): void {
  invokerOverride = fn;
}

/** Tests only: fake transport for the real Prune/LangChain path, and a fake direct route. */
export const providerTestHooks: { pruneFetch?: typeof fetch; direct?: ModelInvoker } = {};

function messageText(msg: AIMessage): string {
  const c = msg.content as unknown;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : (p as { text?: string })?.text ?? '')).join('');
  }
  return '';
}

function usageOf(msg: AIMessage): { input: number | null; output: number | null } {
  const u = (msg as AIMessage & { usage_metadata?: { input_tokens?: number; output_tokens?: number } }).usage_metadata;
  return { input: u?.input_tokens ?? null, output: u?.output_tokens ?? null };
}

async function invokeDirectGemini(messages: BaseMessage[], ctx: InvokeContext): Promise<InvokeOutcome> {
  if (providerTestHooks.direct) return providerTestHooks.direct(messages, ctx);
  if (!settings.googleApiKey) throw new AiError('auth', 'GOOGLE_API_KEY is not configured.');
  const model = new ChatGoogleGenerativeAI({
    model: ctx.model,
    apiKey: settings.googleApiKey,
    temperature: 0.2,
    json: true,
    maxRetries: 0,
  });
  const res = (await model.invoke(messages)) as AIMessage;
  const usage = usageOf(res);
  return { text: messageText(res), provider: 'gemini_direct', inputTokens: usage.input, outputTokens: usage.output, routedModel: null };
}

async function invokePrune(messages: BaseMessage[], ctx: InvokeContext): Promise<InvokeOutcome> {
  const capture: PruneCapture = { headers: {} };
  const model = createPruneChatModel({ model: ctx.model, ownerId: ctx.ownerId, operation: ctx.operation, runId: ctx.runId ?? undefined, capture, fetchImpl: providerTestHooks.pruneFetch });
  let res: AIMessage;
  try {
    res = (await model.invoke(messages)) as AIMessage;
  } catch (err) {
    // Surface Shield headers captured by the transport to the classifier.
    const e = err as Record<string, unknown>;
    if (capture.headers['x-prune-shield-code'] && e && typeof e === 'object') {
      e['headers'] = { 'x-prune-shield-code': capture.headers['x-prune-shield-code'], ...(e['headers'] as object) };
    }
    throw Object.assign(err as object, { pruneCapture: capture });
  }
  const routed = capture.headers['x-prune-routed-model'] ?? null;
  if (routed && !settings.pruneAllowedModels.includes(routed)) {
    throw new AiError('security_rejected', `Gateway routed the request to ${routed}, which is not in PRUNE_ALLOWED_MODELS; output discarded.`);
  }
  const usage = usageOf(res);
  return { text: messageText(res), provider: 'prune', inputTokens: usage.input, outputTokens: usage.output, routedModel: routed, capture };
}

const FALLBACK_KINDS = new Set(['gateway_unavailable', 'quota_exhausted']);

async function invokeRouted(messages: BaseMessage[], ctx: InvokeContext): Promise<InvokeOutcome & { fallbackUsed: boolean }> {
  if (invokerOverride) return { ...(await invokerOverride(messages, ctx)), fallbackUsed: false };
  if (!isPruneUsable(ctx.model)) return { ...(await invokeDirectGemini(messages, ctx)), fallbackUsed: false };
  try {
    return { ...(await invokePrune(messages, ctx)), fallbackUsed: false };
  } catch (raw) {
    const err = classifyError(raw);
    if (settings.pruneDirectFallback && FALLBACK_KINDS.has(err.kind)) {
      console.warn(`⚠️  Prune ${err.kind}; using the explicitly authorized direct Gemini route.`);
      return { ...(await invokeDirectGemini(messages, ctx)), fallbackUsed: true };
    }
    throw err;
  }
}

// ─── Output parsing ───────────────────────────────────────────

export function parseJsonLoose(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.search(/[[{]/);
    const end = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('Response is not valid JSON');
  }
}

export function validateOutput<S extends z.ZodTypeAny>(
  text: string,
  schema: S,
  allowed: Set<string>,
): { ok: true; data: z.infer<S> } | { ok: false; problems: string[] } {
  let raw: unknown;
  try {
    raw = parseJsonLoose(text);
  } catch {
    return { ok: false, problems: ['The response was not valid JSON. Return a single JSON object.'] };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, problems: describeZodError(parsed.error) };
  const invalid = findInvalidEvidenceRefs(parsed.data, allowed);
  if (invalid.length > 0) {
    return { ok: false, problems: [`evidence_refs contains labels that do not exist: ${invalid.join(', ')}. Use only the labels shown in <customer_feedback>.`] };
  }
  return { ok: true, data: parsed.data };
}

// ─── Public entry point ───────────────────────────────────────

export function modelFor(tier: ModelTier = 'primary'): string {
  return tier === 'fast' ? settings.geminiFastModel : settings.geminiPrimaryModel;
}

export async function generateStructured<S extends z.ZodTypeAny>(req: GenerationRequest<S>): Promise<GenerationResult<z.infer<S>>> {
  const model = modelFor(req.tier);
  const promptVersion = PROMPT_VERSIONS[req.operation];
  const { text: evidenceText, redactions } = renderEvidenceForPrompt(req.evidence);
  const messages = await buildMessages(req.operation, { ...(req.promptInput ?? {}), evidenceText });
  const allowed = allowedRefs(req.evidence);
  const ctx: InvokeContext = { model, ownerId: req.ownerId, operation: req.operation, runId: req.workflowId };

  const maxCorrections = settings.aiMaxCorrectionAttempts;
  let totalAttempts = 0;

  for (let correction = 0; correction <= maxCorrections; correction++) {
    req.budget?.consume();
    const started = Date.now();
    const base: Omit<InvocationRecord, 'status' | 'error_kind' | 'attempts' | 'latency_ms'> = {
      id: newInvocationId(),
      user_id: req.ownerId,
      workflow_run_id: req.workflowId ?? null,
      node: req.node ?? null,
      operation: req.operation,
      provider: isPruneUsable(model) ? 'prune' : 'gemini_direct',
      requested_model: model,
      routed_model: null,
      prompt_version: promptVersion,
      evidence_version: req.evidence.version,
      correction_attempts: correction,
      input_tokens: null,
      output_tokens: null,
      cache_status: null,
      security_result: null,
      fallback_used: false,
      redaction_counts: redactions,
      receipt: null,
      receipt_status: 'absent',
      created_at: new Date().toISOString(),
    };

    let outcome: InvokeOutcome & { fallbackUsed: boolean };
    let attempts = 0;
    try {
      const r = await withRetry(
        async (attempt) => {
          attempts = attempt;
          return invokeRouted(messages, ctx);
        },
        { maxRetries: settings.langgraphMaxRetries },
      );
      outcome = r.value;
      totalAttempts += r.attempts;
    } catch (raw) {
      const err = classifyError(raw);
      const capture = (raw as { pruneCapture?: PruneCapture })?.pruneCapture;
      await recordInvocation({
        ...base,
        status: err.kind === 'security_rejected' || err.kind === 'spend_limited' ? 'rejected' : 'error',
        error_kind: err.kind,
        attempts,
        latency_ms: Date.now() - started,
        security_result: capture?.headers['x-prune-shield-code'] ?? (err.kind === 'security_rejected' ? 'rejected' : null),
      });
      throw err;
    }

    const receipt = minimizePruneMetadata(outcome.capture?.metadata);
    const record: InvocationRecord = {
      ...base,
      provider: outcome.provider,
      routed_model: outcome.routedModel,
      input_tokens: outcome.inputTokens ?? (typeof receipt?.['input_tokens'] === 'number' ? (receipt['input_tokens'] as number) : null),
      output_tokens: outcome.outputTokens ?? (typeof receipt?.['output_tokens'] === 'number' ? (receipt['output_tokens'] as number) : null),
      cache_status: outcome.capture
        ? receipt?.['cache_hit'] === true || outcome.capture.headers['x-prune-cache-hit'] === 'true'
          ? 'hit'
          : 'miss_or_off'
        : null,
      security_result: outcome.capture ? outcome.capture.headers['x-prune-shield-action'] ?? 'pass' : null,
      fallback_used: outcome.fallbackUsed,
      receipt,
      receipt_status: receiptVerificationStatus(receipt),
      status: 'success',
      error_kind: null,
      attempts,
      latency_ms: Date.now() - started,
    };

    const checked = validateOutput(outcome.text, req.schema, allowed);
    if (checked.ok) {
      await recordInvocation(record);
      return {
        data: checked.data,
        meta: {
          invocation_id: record.id,
          provider: record.provider,
          model,
          routed_model: record.routed_model,
          prompt_version: promptVersion,
          evidence_version: req.evidence.version,
          latency_ms: record.latency_ms,
          input_tokens: record.input_tokens,
          output_tokens: record.output_tokens,
          attempts: totalAttempts,
          correction_attempts: correction,
          receipt_status: record.receipt_status,
          fallback_used: record.fallback_used,
        },
      };
    }

    await recordInvocation({ ...record, status: 'invalid_output', error_kind: 'invalid_output' });
    if (correction === maxCorrections) {
      throw new AiError('invalid_output', `AI output for ${req.operation} failed validation: ${checked.problems.join('; ')}`);
    }
    // Targeted correction turn: show the model its output and the exact problems.
    messages.push(new AIMessage(outcome.text.slice(0, 20_000)));
    messages.push(
      new HumanMessage(
        `Your previous response failed validation:\n- ${checked.problems.join('\n- ')}\nReturn the corrected JSON object only.`,
      ),
    );
  }
  throw new AiError('invalid_output', `AI output for ${req.operation} failed validation.`);
}
