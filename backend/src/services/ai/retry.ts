/**
 * Validra — Error classification and bounded retry for model calls.
 *
 * Transient faults (network, 5xx, rate limits) retry with exponential
 * backoff + full jitter, honouring provider retry hints. Quota exhaustion,
 * authorization, invalid input and gateway security/spend rejections never
 * retry.
 */

export type AiErrorKind =
  | 'transient'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'auth'
  | 'invalid_request'
  | 'security_rejected'
  | 'spend_limited'
  | 'gateway_unavailable'
  | 'invalid_output'
  | 'budget_exceeded'
  | 'unknown';

export class AiError extends Error {
  constructor(
    public readonly kind: AiErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'AiError';
  }

  get retryable(): boolean {
    return this.kind === 'transient' || this.kind === 'rate_limited';
  }
}

/** Prune Shield codes that must never be bypassed by retry or fallback. */
const PRUNE_SECURITY_CODES = new Set(['prompt_injection', 'canary_leak', 'ip_blocked', 'provider_blocked', 'model_blocked', 'tool_policy']);
const PRUNE_SPEND_CODES = new Set([
  'spend_cap', 'anomaly_spike', 'token_budget', 'customer_budget', 'run_budget', 'agent_step_budget', 'agent_loop', 'loop_detected',
]);
const PRUNE_QUOTA_CODES = new Set(['plan_limit', 'free_trial_ended']);
const PRUNE_UNAVAILABLE_CODES = new Set(['shield_unavailable', 'shield_preflight_timeout', 'shield_preflight_unavailable', 'check_failed']);

function readStatus(err: unknown): number | undefined {
  const e = err as Record<string, unknown> | null;
  if (!e) return undefined;
  for (const k of ['status', 'statusCode', 'code']) {
    const v = e[k];
    if (typeof v === 'number' && v >= 100 && v < 600) return v;
  }
  const resp = e['response'] as Record<string, unknown> | undefined;
  if (resp && typeof resp['status'] === 'number') return resp['status'] as number;
  const m = String(e['message'] ?? '').match(/\[(\d{3})[^\]]*\]|\((\d{3})\)|status(?: code)? (\d{3})|^(\d{3}) /i);
  if (m) return parseInt(m[1] ?? m[2] ?? m[3] ?? m[4], 10);
  return undefined;
}

function readHeader(err: unknown, name: string): string | undefined {
  const e = err as Record<string, unknown> | null;
  const headers = (e?.['headers'] ?? (e?.['response'] as Record<string, unknown> | undefined)?.['headers']) as unknown;
  if (!headers) return undefined;
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const rec = headers as Record<string, string>;
  const key = Object.keys(rec).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? rec[key] : undefined;
}

function parseRetryAfter(err: unknown): number | undefined {
  const h = readHeader(err, 'retry-after');
  if (h) {
    const secs = Number(h);
    if (Number.isFinite(secs)) return secs * 1000;
    const date = Date.parse(h);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  // Gemini puts RetryInfo in the error text, e.g. "retryDelay":"17s" / "Please retry in 17.2s".
  const msg = String((err as Error)?.message ?? '');
  const m = msg.match(/retry(?:Delay"?:\s*"?| in )(\d+(?:\.\d+)?)s/i);
  return m ? Math.ceil(parseFloat(m[1]) * 1000) : undefined;
}

export function classifyError(err: unknown): AiError {
  if (err instanceof AiError) return err;
  const message = String((err as Error)?.message ?? err);
  const status = readStatus(err);
  const shieldCode = readHeader(err, 'x-prune-shield-code') ?? (message.match(/"code"\s*:\s*"([a-z_]+)"/)?.[1]);

  if (shieldCode && PRUNE_SECURITY_CODES.has(shieldCode)) {
    return new AiError('security_rejected', `Gateway security policy rejected the request (${shieldCode}).`, status, undefined, shieldCode);
  }
  if (shieldCode && PRUNE_SPEND_CODES.has(shieldCode)) {
    return new AiError('spend_limited', `Gateway spend or run limit reached (${shieldCode}).`, status, undefined, shieldCode);
  }
  if (shieldCode && PRUNE_QUOTA_CODES.has(shieldCode)) {
    return new AiError('quota_exhausted', `Gateway plan quota exhausted (${shieldCode}).`, status, undefined, shieldCode);
  }
  if (shieldCode && PRUNE_UNAVAILABLE_CODES.has(shieldCode)) {
    return new AiError('gateway_unavailable', `Gateway temporarily unavailable (${shieldCode}).`, status, parseRetryAfter(err), shieldCode);
  }

  if (status === 401 || status === 403 || /API key not valid|PERMISSION_DENIED|unauthorized/i.test(message)) {
    return new AiError('auth', 'The AI provider rejected the credentials or permissions.', status);
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|rate limit|Too Many Requests/i.test(message)) {
    // Daily/plan quota is not worth retrying; per-minute limits are.
    if (/quota.*(per day|daily|PerDay)|exceeded your current quota|billing/i.test(message) && !/per minute|PerMinute/i.test(message)) {
      return new AiError('quota_exhausted', 'AI provider quota exhausted. Try again after the quota resets.', status);
    }
    return new AiError('rate_limited', 'AI provider rate limit reached.', status, parseRetryAfter(err));
  }
  if (status === 402) return new AiError('quota_exhausted', 'AI provider or gateway plan quota exhausted.', status);
  if (status === 400 || status === 404 || status === 422 || /INVALID_ARGUMENT|not found for API version|is not supported/i.test(message)) {
    return new AiError('invalid_request', `AI provider rejected the request: ${message.slice(0, 300)}`, status);
  }
  if ((status && status >= 500) || /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|fetch failed|socket hang up|network|timed? ?out|UNAVAILABLE|overloaded/i.test(message)) {
    return new AiError('transient', `Transient AI provider error: ${message.slice(0, 200)}`, status, parseRetryAfter(err));
  }
  return new AiError('unknown', message.slice(0, 300), status);
}

export interface RetryOptions {
  maxRetries: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (err: AiError, attempt: number, delayMs: number) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs fn with bounded retries for retryable AiErrors. Returns the result and attempts used. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<{ value: T; attempts: number }> {
  const { maxRetries, baseDelayMs = 800, maxDelayMs = 20_000, sleep = defaultSleep, random = Math.random } = opts;
  for (let attempt = 1; ; attempt++) {
    try {
      return { value: await fn(attempt), attempts: attempt };
    } catch (raw) {
      const err = classifyError(raw);
      if (!err.retryable || attempt > maxRetries) throw err;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jittered = Math.round(random() * backoff);
      const delay = Math.min(maxDelayMs * 3, Math.max(jittered, err.retryAfterMs ?? 0));
      opts.onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
}
