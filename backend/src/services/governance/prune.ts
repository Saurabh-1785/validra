/**
 * Validra — Prune gateway adapter (LangChain ChatOpenAI transport).
 *
 * Prune is an OpenAI-compatible gateway (https://api.withprune.com/v1,
 * `Authorization: Bearer prune_…`). It is used only inside the LangChain
 * generation adapter; it is not an orchestration layer.
 *
 * Policy applied on every request:
 *   - caching OFF for customer-specific generation (Prune caches per account,
 *     not per Validra tenant, so tenant isolation cannot be demonstrated);
 *   - gateway PII redaction + prompt-injection blocking as defense in depth
 *     (local redaction already ran);
 *   - no model policy header unless PRUNE_MODEL_POLICY is set (no automatic
 *     downgrades); a routed model outside PRUNE_ALLOWED_MODELS is rejected;
 *   - the customer id sent to Prune is a salted hash, never the user id.
 *
 * `prune_metadata` is read from the raw HTTP response through a capturing
 * fetch, because LangChain's message objects do not carry it.
 */

import crypto from 'crypto';
import { ChatOpenAI } from '@langchain/openai';
import settings from '../../config';

export interface PruneCapture {
  status?: number;
  metadata?: Record<string, unknown>;
  headers: Record<string, string>;
}

/** Signed/known `prune_metadata` fields we keep. Everything else is dropped (data minimization). */
const METADATA_ALLOWLIST = [
  'cache_hit', 'cache_type', 'tokens_saved', 'cost_saved', 'cost_without_prune_usd', 'cost_with_prune_usd',
  'optimizations_applied', 'shield_canary_injected', 'route_fallback_used', 'receipt_request_sha256',
  'input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens', 'total_tokens',
  'requested_model', 'routed_model', 'model', 'original_model',
];

export function minimizePruneMetadata(meta: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!meta || typeof meta !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    const keep = METADATA_ALLOWLIST.includes(k) || /receipt|signature|signed/i.test(k);
    if (!keep) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 512);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 20).map((x) => (typeof x === 'string' ? x.slice(0, 64) : x));
  }
  return out;
}

export function isPruneUsable(model: string): boolean {
  return Boolean(settings.pruneEnabled && settings.pruneApiKey && settings.pruneAllowedModels.includes(model));
}

export function hashedCustomerId(ownerId: string): string {
  const salt = settings.pruneApiKey ?? 'validra';
  return crypto.createHmac('sha256', salt).update(ownerId).digest('hex').slice(0, 24);
}

export function pruneRequestHeaders(params: { ownerId: string; operation: string; runId?: string; cacheable?: boolean }): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Prune-Cache': params.cacheable && settings.pruneCacheEnabled ? 'exact' : 'off',
    'X-Prune-PII-Mode': 'redact',
    'X-Prune-Injection': 'block',
    'X-Prune-Customer-Id': hashedCustomerId(params.ownerId),
    'X-Prune-Feature-Id': params.operation.slice(0, 64),
  };
  if (params.runId) headers['X-Prune-Run-Id'] = params.runId.slice(0, 64);
  if (settings.pruneModelPolicy) headers['X-Prune-Model-Policy'] = settings.pruneModelPolicy;
  return headers;
}

/** fetch wrapper that records X-Prune-* headers and body.prune_metadata without consuming the response. */
export function capturingFetch(capture: PruneCapture, base: typeof fetch = fetch): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const res = await base(input, init);
    capture.status = res.status;
    res.headers.forEach((value, key) => {
      if (key.toLowerCase().startsWith('x-prune-')) capture.headers[key.toLowerCase()] = value.slice(0, 256);
    });
    try {
      const body = (await res.clone().json()) as Record<string, unknown>;
      if (body && typeof body === 'object' && body['prune_metadata'] && typeof body['prune_metadata'] === 'object') {
        capture.metadata = body['prune_metadata'] as Record<string, unknown>;
      }
    } catch {
      /* non-JSON (stream or error text) — headers are still captured */
    }
    return res;
  }) as typeof fetch;
}

export function createPruneChatModel(params: {
  model: string;
  ownerId: string;
  operation: string;
  runId?: string;
  capture: PruneCapture;
  fetchImpl?: typeof fetch;
}): ChatOpenAI {
  if (!isPruneUsable(params.model)) throw new Error(`Model ${params.model} is not allowed through the Prune gateway`);
  return new ChatOpenAI({
    model: params.model,
    apiKey: settings.pruneApiKey,
    temperature: 0.2,
    maxRetries: 0, // Validra classifies and retries itself
    timeout: 60_000,
    modelKwargs: { response_format: { type: 'json_object' } },
    configuration: {
      baseURL: settings.pruneBaseUrl,
      defaultHeaders: pruneRequestHeaders(params),
      fetch: capturingFetch(params.capture, params.fetchImpl),
    },
  });
}

/**
 * Receipt verification status. Prune signs receipts with Ed25519 and offers
 * a Python verifier and a hosted endpoint, but does not document the
 * signed-payload canonicalization or public-key encoding needed to verify
 * in Node. Receipts are therefore stored as "unverified" — never labelled
 * verified without a real signature check.
 */
export function receiptVerificationStatus(meta: Record<string, unknown> | null): 'absent' | 'unverified' {
  return meta && Object.keys(meta).length > 0 ? 'unverified' : 'absent';
}
