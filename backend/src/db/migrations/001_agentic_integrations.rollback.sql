-- =============================================================
-- Validra — Rollback for migration 001.
-- Drops ONLY objects added by 001_agentic_integrations.sql.
-- WARNING: this permanently deletes workflow run history, AI invocation
-- records, publish operation records, sync logs, human correction
-- datasets and evaluation results. Export anything you need first.
-- Existing feedback, clusters, documents, approvals, integrations and
-- ticket_links rows are kept (only the added columns are dropped).
-- =============================================================

DROP TABLE IF EXISTS evaluation_runs;
DROP TABLE IF EXISTS reference_examples;
DROP TABLE IF EXISTS dataset_versions;
DROP TABLE IF EXISTS correction_examples;
DROP TABLE IF EXISTS ingestion_syncs;
DROP TABLE IF EXISTS publish_operations;
DROP TABLE IF EXISTS ai_invocations;
DROP TABLE IF EXISTS workflow_runs;

ALTER TABLE approvals DROP COLUMN IF EXISTS document_version;
ALTER TABLE approvals DROP COLUMN IF EXISTS content_hash;
ALTER TABLE documents DROP COLUMN IF EXISTS stale;
ALTER TABLE documents DROP COLUMN IF EXISTS content_hash;

-- LangGraph checkpoint tables (only if you also want to discard checkpoints):
-- DROP TABLE IF EXISTS checkpoint_writes, checkpoint_blobs, checkpoints, checkpoint_migrations;

NOTIFY pgrst, 'reload schema';
