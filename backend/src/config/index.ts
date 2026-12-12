/**
 * Validra — Centralized Configuration
 *
 * Loads environment variables from the root .env file.
 * Only Supabase is required to start. Every optional integration
 * (Gemini, LangGraph Postgres checkpoints, n8n, Prune, Adaption) reports
 * itself as disabled or misconfigured instead of blocking startup.
 */

import path from 'path';
import dotenv from 'dotenv';

// Load from root .env (two levels above backend/)
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

const bool = (v: string | undefined, fallback = false): boolean =>
  v === undefined || v === '' ? fallback : ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
const int = (v: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const list = (v: string | undefined): string[] =>
  (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export interface Settings {
  supabaseUrl: string;
  supabaseKey: string;
  googleApiKey: string | undefined;
  appHost: string;
  appPort: number;
  appDebug: boolean;
  supabaseConfigured: boolean;
  googleConfigured: boolean;

  /** Gemini model ids (generation). Embedding model/dimension are fixed in geminiClient. */
  geminiPrimaryModel: string;
  geminiFastModel: string;

  /** LangGraph durable checkpoints (direct Postgres connection, server-side only). */
  langgraphDatabaseUrl: string | undefined;
  langgraphMaxRetries: number;
  aiMaxRequestsPerRun: number;
  aiMaxCorrectionAttempts: number;
  workflowWorkerEnabled: boolean;
  workflowLeaseSeconds: number;
  /** Minimum deterministic evidence score (0–100) before drafting without explicit acknowledgement. */
  evidenceThreshold: number;

  /** AES-256-GCM key (base64/hex, 32 bytes) for third-party credentials at rest. */
  integrationEncryptionKey: string | undefined;

  n8nEnabled: boolean;
  /** Feedback count since last analysis that triggers a batch analysis request. */
  n8nBatchThreshold: number;
  /** Re-enable the legacy, unauthenticated-owner webhooks (off by default). */
  legacyWebhooksEnabled: boolean;

  pruneEnabled: boolean;
  pruneApiKey: string | undefined;
  pruneBaseUrl: string;
  pruneAllowedModels: string[];
  pruneCacheEnabled: boolean;
  pruneModelPolicy: string | undefined;
  /** When the gateway is unavailable (outage/quota), allow the direct Gemini route. Never used for security/spend rejections. */
  pruneDirectFallback: boolean;

  adaptionEnabled: boolean;
  adaptionApiKey: string | undefined;
  adaptionBaseUrl: string;
  adaptionAllowExternalUpload: boolean;
  /** Use approved, evaluated reference examples as few-shot context in prompts. */
  referenceExamplesEnabled: boolean;
}

const settings: Settings = {
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  supabaseKey: process.env.SUPABASE_KEY ?? '',
  googleApiKey: process.env.GOOGLE_API_KEY || undefined,
  appHost: process.env.APP_HOST ?? '0.0.0.0',
  appPort: parseInt(process.env.APP_PORT ?? process.env.PORT ?? '8000', 10),
  appDebug: (process.env.APP_DEBUG ?? 'true') === 'true',
  get supabaseConfigured() {
    return Boolean(this.supabaseUrl && this.supabaseKey);
  },
  get googleConfigured() {
    return Boolean(this.googleApiKey);
  },

  // Defaults keep the model the app already used before this change.
  geminiPrimaryModel: process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite',
  geminiFastModel: process.env.GEMINI_FAST_MODEL || process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite',

  langgraphDatabaseUrl: process.env.LANGGRAPH_DATABASE_URL || undefined,
  langgraphMaxRetries: int(process.env.LANGGRAPH_MAX_RETRIES, 2, 0, 5),
  aiMaxRequestsPerRun: int(process.env.AI_MAX_REQUESTS_PER_RUN, 20, 1, 200),
  aiMaxCorrectionAttempts: int(process.env.AI_MAX_CORRECTION_ATTEMPTS, 1, 0, 3),
  workflowWorkerEnabled: bool(process.env.WORKFLOW_WORKER_ENABLED, true),
  workflowLeaseSeconds: int(process.env.WORKFLOW_LEASE_SECONDS, 300, 30, 3600),
  evidenceThreshold: int(process.env.EVIDENCE_THRESHOLD, 40, 0, 100),

  integrationEncryptionKey: process.env.INTEGRATION_ENCRYPTION_KEY || undefined,

  n8nEnabled: bool(process.env.N8N_ENABLED, false),
  n8nBatchThreshold: int(process.env.N8N_BATCH_THRESHOLD, 20, 1, 10_000),
  legacyWebhooksEnabled: bool(process.env.LEGACY_WEBHOOKS_ENABLED, false),

  pruneEnabled: bool(process.env.PRUNE_ENABLED, false),
  pruneApiKey: process.env.PRUNE_API_KEY || undefined,
  pruneBaseUrl: process.env.PRUNE_BASE_URL || 'https://api.withprune.com/v1',
  pruneAllowedModels: list(process.env.PRUNE_ALLOWED_MODELS),
  pruneCacheEnabled: bool(process.env.PRUNE_CACHE_ENABLED, false),
  pruneModelPolicy: process.env.PRUNE_MODEL_POLICY || undefined,
  pruneDirectFallback: bool(process.env.PRUNE_DIRECT_FALLBACK, false),

  adaptionEnabled: bool(process.env.ADAPTION_ENABLED, false),
  adaptionApiKey: process.env.ADAPTION_API_KEY || undefined,
  adaptionBaseUrl: process.env.ADAPTION_BASE_URL || 'https://api.prod.adaptionlabs.ai',
  adaptionAllowExternalUpload: bool(process.env.ADAPTION_ALLOW_EXTERNAL_UPLOAD, false),
  referenceExamplesEnabled: bool(process.env.REFERENCE_EXAMPLES_ENABLED, false),
};

export type IntegrationState = 'enabled' | 'disabled' | 'misconfigured';

/** Configuration report used at startup and by GET /system/integrations. Never includes secret values. */
export function integrationStatus(s: Settings = settings): Record<string, { state: IntegrationState; detail: string }> {
  const prune: { state: IntegrationState; detail: string } = !s.pruneEnabled
    ? { state: 'disabled', detail: 'PRUNE_ENABLED is false; generation uses the direct Gemini route.' }
    : !s.pruneApiKey
      ? { state: 'misconfigured', detail: 'PRUNE_ENABLED is true but PRUNE_API_KEY is missing.' }
      : s.pruneAllowedModels.length === 0
        ? { state: 'misconfigured', detail: 'PRUNE_ALLOWED_MODELS is empty; no model may be routed through the gateway.' }
        : { state: 'enabled', detail: `Gateway ${s.pruneBaseUrl}; allowed models: ${s.pruneAllowedModels.join(', ')}.` };

  const adaption: { state: IntegrationState; detail: string } = !s.adaptionEnabled
    ? { state: 'disabled', detail: 'ADAPTION_ENABLED is false; local dataset export still works.' }
    : !s.adaptionApiKey
      ? { state: 'misconfigured', detail: 'ADAPTION_ENABLED is true but ADAPTION_API_KEY is missing.' }
      : {
          state: 'enabled',
          detail: s.adaptionAllowExternalUpload
            ? 'External upload allowed after per-dataset operator approval.'
            : 'API key set, but ADAPTION_ALLOW_EXTERNAL_UPLOAD is false; uploads are blocked.',
        };

  return {
    gemini: s.googleConfigured
      ? { state: 'enabled', detail: `primary=${s.geminiPrimaryModel}, fast=${s.geminiFastModel}` }
      : { state: 'misconfigured', detail: 'GOOGLE_API_KEY is missing; embeddings and generation are unavailable.' },
    langgraph: s.langgraphDatabaseUrl
      ? { state: 'enabled', detail: 'Durable PostgreSQL checkpoints.' }
      : { state: 'enabled', detail: 'LANGGRAPH_DATABASE_URL is not set: in-memory checkpoints (not durable across restarts).' },
    n8n: s.n8nEnabled
      ? { state: 'enabled', detail: `Authenticated ingestion at /api/ingestion/n8n/*; batch threshold ${s.n8nBatchThreshold}.` }
      : { state: 'disabled', detail: 'N8N_ENABLED is false; manual and CSV ingestion remain available.' },
    prune,
    adaption,
    credential_encryption: s.integrationEncryptionKey
      ? { state: 'enabled', detail: 'Integration credentials are encrypted at rest (AES-256-GCM).' }
      : { state: 'misconfigured', detail: 'INTEGRATION_ENCRYPTION_KEY is not set; new Jira tokens are stored unencrypted.' },
  };
}

export default settings;
