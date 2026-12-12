-- =============================================================
-- Validra — Migration 001: agentic workflow, governance, ingestion
-- and learning-loop state.
--
-- Non-destructive and idempotent: only CREATE ... IF NOT EXISTS and
-- ADD COLUMN IF NOT EXISTS. Existing rows and columns are untouched.
-- Rollback: 001_agentic_integrations.rollback.sql (drops only what this
-- file adds).
--
-- Run after schema.sql: Supabase Dashboard → SQL Editor → paste → Run.
--
-- LangGraph's own checkpoint tables (checkpoints, checkpoint_blobs,
-- checkpoint_writes, checkpoint_migrations) are created by the backend at
-- startup via PostgresSaver.setup() when LANGGRAPH_DATABASE_URL is set.
-- =============================================================

-- ─── documents: content hash + stale flag ────────────────────
ALTER TABLE documents ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS stale boolean NOT NULL DEFAULT false;

-- ─── approvals: bind each decision to an exact artifact version ─
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS content_hash text;
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS document_version integer;

-- ─── workflow_runs (LangGraph run records) ───────────────────
CREATE TABLE IF NOT EXISTS workflow_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  cluster_id         uuid NOT NULL REFERENCES clusters (id) ON DELETE CASCADE,
  thread_id          text NOT NULL UNIQUE,
  status             text NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','running','needs_evidence','awaiting_review','failed','rejected','completed','cancelled')),
  current_step       text,
  failed_step        text,
  error              text,
  error_kind         text,
  evidence_version   text,
  evidence_score     double precision,
  low_evidence_acknowledged boolean NOT NULL DEFAULT false,
  artifact_ids       jsonb NOT NULL DEFAULT '{}'::jsonb,
  retry_counts       jsonb NOT NULL DEFAULT '{}'::jsonb,
  ai_requests_used   integer NOT NULL DEFAULT 0,
  pending_command    jsonb,
  trigger            text NOT NULL DEFAULT 'manual',
  durability         text NOT NULL DEFAULT 'memory',
  lease_owner        text,
  lease_expires_at   timestamptz,
  started_at         timestamptz,
  review_requested_at timestamptz,
  completed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_runs_user_idx ON workflow_runs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS workflow_runs_status_idx ON workflow_runs (status, lease_expires_at);
-- One active run per cluster (serializes concurrent runs).
CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_active_cluster_uniq ON workflow_runs (cluster_id)
  WHERE status IN ('queued','running','needs_evidence','awaiting_review');

-- ─── ai_invocations (usage, latency, gateway receipts — redacted) ─
CREATE TABLE IF NOT EXISTS ai_invocations (
  id                  uuid PRIMARY KEY,
  user_id             uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  workflow_run_id     uuid REFERENCES workflow_runs (id) ON DELETE SET NULL,
  node                text,
  operation           text NOT NULL,
  provider            text NOT NULL,
  requested_model     text NOT NULL,
  routed_model        text,
  prompt_version      text NOT NULL,
  evidence_version    text,
  status              text NOT NULL,
  error_kind          text,
  attempts            integer NOT NULL DEFAULT 1,
  correction_attempts integer NOT NULL DEFAULT 0,
  latency_ms          integer NOT NULL DEFAULT 0,
  input_tokens        integer,
  output_tokens       integer,
  cache_status        text,
  security_result     text,
  fallback_used       boolean NOT NULL DEFAULT false,
  redaction_counts    jsonb NOT NULL DEFAULT '{}'::jsonb,
  receipt             jsonb,
  receipt_status      text NOT NULL DEFAULT 'absent',
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_invocations_user_idx ON ai_invocations (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_invocations_run_idx ON ai_invocations (workflow_run_id);

-- ─── publish_operations (durable, idempotent external writes) ─
CREATE TABLE IF NOT EXISTS publish_operations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id   text NOT NULL UNIQUE,
  user_id        uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  document_id    uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  integration_id uuid NOT NULL REFERENCES integrations (id) ON DELETE CASCADE,
  content_hash   text NOT NULL,
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','uncertain')),
  external_id    text,
  external_url   text,
  attempts       integer NOT NULL DEFAULT 0,
  last_error     text,
  workflow_run_id uuid REFERENCES workflow_runs (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS publish_operations_doc_idx ON publish_operations (document_id);

-- ─── ingestion_syncs (n8n / connector sync log; counts only) ─
CREATE TABLE IF NOT EXISTS ingestion_syncs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  integration_id uuid REFERENCES integrations (id) ON DELETE SET NULL,
  source         text NOT NULL,
  accepted       integer NOT NULL DEFAULT 0,
  duplicates     integer NOT NULL DEFAULT 0,
  errors         integer NOT NULL DEFAULT 0,
  batch_triggered boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ingestion_syncs_user_idx ON ingestion_syncs (user_id, created_at DESC);

-- ─── correction_examples (human corrections; learning dataset) ─
CREATE TABLE IF NOT EXISTS correction_examples (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  document_id        uuid REFERENCES documents (id) ON DELETE SET NULL,
  approval_id        uuid REFERENCES approvals (id) ON DELETE SET NULL,
  cluster_id         uuid,
  task_type          text NOT NULL,
  input_redacted     text NOT NULL,
  original_output    jsonb NOT NULL,
  preferred_output   jsonb,
  correction_reason  text,
  review_outcome     text NOT NULL CHECK (review_outcome IN ('approved_with_edits','rejected')),
  prompt_version     text,
  model              text,
  evidence_version   text,
  consent            boolean NOT NULL DEFAULT false,
  consented_at       timestamptz,
  withdrawn          boolean NOT NULL DEFAULT false,
  withdrawn_at       timestamptz,
  split              text NOT NULL DEFAULT 'train' CHECK (split IN ('train','heldout')),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS correction_examples_user_idx ON correction_examples (user_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS correction_examples_approval_uniq ON correction_examples (approval_id) WHERE approval_id IS NOT NULL;

-- ─── dataset_versions (exports + optional Adaption jobs) ─────
CREATE TABLE IF NOT EXISTS dataset_versions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id               uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  label                 text NOT NULL,
  format                text NOT NULL,
  record_count          integer NOT NULL,
  heldout_count         integer NOT NULL DEFAULT 0,
  sha256                text NOT NULL,
  example_ids           jsonb NOT NULL DEFAULT '[]'::jsonb,
  operator_approved_at  timestamptz,
  adaption_dataset_id   text,
  adaption_status       text,
  adaption_estimate_credits double precision,
  adaption_error        text,
  adaption_result_rows  integer,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dataset_versions_user_idx ON dataset_versions (user_id, created_at DESC);

-- ─── reference_examples (approved few-shot examples) ─────────
CREATE TABLE IF NOT EXISTS reference_examples (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  task_type          text NOT NULL,
  input              text NOT NULL,
  output             text NOT NULL,
  source             text NOT NULL CHECK (source IN ('correction','adaption')),
  dataset_version_id uuid REFERENCES dataset_versions (id) ON DELETE SET NULL,
  correction_id      uuid REFERENCES correction_examples (id) ON DELETE CASCADE,
  status             text NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate','approved','rejected')),
  approved_by        uuid,
  approved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS reference_examples_lookup_idx ON reference_examples (user_id, task_type, status);

-- ─── evaluation_runs (baseline vs reference-augmented prompts) ─
CREATE TABLE IF NOT EXISTS evaluation_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  variant            text NOT NULL CHECK (variant IN ('baseline','with_reference_examples')),
  sample_size        integer NOT NULL,
  schema_valid       integer NOT NULL,
  grounded           integer NOT NULL,
  human_scores       jsonb NOT NULL DEFAULT '[]'::jsonb,
  results            jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evaluation_runs_user_idx ON evaluation_runs (user_id, created_at DESC);

-- ─── updated_at triggers for new tables ──────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflow_runs', 'publish_operations', 'dataset_versions'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_set_updated_at ON %I', t, t);
    EXECUTE format(
      'CREATE TRIGGER %I_set_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t, t
    );
  END LOOP;
END;
$$;

-- ─── Grants + RLS (backend-only, like the other app tables) ──
GRANT ALL ON workflow_runs, ai_invocations, publish_operations, ingestion_syncs,
  correction_examples, dataset_versions, reference_examples, evaluation_runs TO service_role;

ALTER TABLE workflow_runs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE ai_invocations      ENABLE ROW LEVEL SECURITY;
ALTER TABLE publish_operations  ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingestion_syncs     ENABLE ROW LEVEL SECURITY;
ALTER TABLE correction_examples ENABLE ROW LEVEL SECURITY;
ALTER TABLE dataset_versions    ENABLE ROW LEVEL SECURITY;
ALTER TABLE reference_examples  ENABLE ROW LEVEL SECURITY;
ALTER TABLE evaluation_runs     ENABLE ROW LEVEL SECURITY;

-- Refresh PostgREST's schema cache so the API sees the new tables immediately.
NOTIFY pgrst, 'reload schema';
