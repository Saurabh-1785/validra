export type ClusterStatus =
  | 'new'
  | 'clustered'
  | 'brd_generated'
  | 'prd_generated'
  | 'stories_generated'
  | 'tasks_generated'
  | 'approved'
  | 'tickets_created'
  | 'archived';

export interface FeedbackItem {
  id: string;
  content: string;
  source: string;
  author: string;
  timestamp: string;
  external_id?: string | null;
  metadata?: Record<string, unknown>;
  similarity_score?: number | null;
  created_at?: string;
}

export interface Cluster {
  id: string;
  title: string;
  summary: string | null;
  status: ClusterStatus | string;
  feedback_count?: number;
  confidence_score?: number;
  created_at: string;
  updated_at: string;
  feedback_items?: FeedbackItem[];
}

export type DocumentType = 'brd' | 'prd' | 'epic' | 'story' | 'task' | 'sprint_plan';
export type DocumentStatus = 'draft' | 'review' | 'approved' | 'rejected' | 'published';

export interface Document {
  id: string;
  cluster_id: string;
  type: DocumentType;
  title: string | null;
  content: any;
  version: number;
  parent_id: string | null;
  status: DocumentStatus;
  /** True when a parent changed after this was approved; it needs re-approval. */
  stale?: boolean;
  /** Hash of title + content; approvals are bound to it. */
  content_hash?: string;
  created_at: string;
  updated_at: string;
}

export interface Integration {
  id: string;
  type: 'jira' | 'github' | 'linear' | 'notion' | 'n8n';
  name: string;
  api_key?: string;
  project_id: string | null;
  api_url: string | null;
  config: any;
  is_active: boolean;
  created_at: string;
}

export interface TicketLink {
  id: string;
  document_id: string;
  integration_id: string;
  external_id: string;
  external_url: string | null;
  external_status: string | null;
  created_at?: string;
  synced_at?: string;
}

export interface DuplicateTicket {
  ticket_link_id: string;
  document_id: string;
  external_id: string;
  external_url: string | null;
  external_status: string | null;
  document_title: string | null;
  document_type: string | null;
  cluster_id: string;
  similarity: number;
}

export interface PublishResult {
  success: boolean;
  external_id: string;
  external_url: string;
  ticket_link: TicketLink | null;
  warning?: string;
}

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

export interface FounderPriorityItem {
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

export interface FounderDashboardResponse {
  summary: {
    total_feedback: number;
    total_problems: number;
    high_priority_count: number;
    avg_evidence_score: number;
    challenged_count: number;
  };
  priorities: FounderPriorityItem[];
  time_savings: TimeSavingsSummary;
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
  supporting_claims?: Array<{ claim: string; evidence_refs: string[] }>;
  unsupported_assumptions?: string[];
  contradictory_evidence?: Array<{ claim: string; evidence_refs: string[] }>;
  alternatives?: Array<{ option: string; tradeoff: string }>;
  risks?: string[];
  evidence?: EvidenceRef[];
  generation?: Record<string, unknown>;
  advisory_notice?: string;
}

// ─── Agentic workflow, governance, learning ──────────────────

export interface EvidenceRef {
  ref: string;
  feedback_id: string;
  source: string;
  excerpt: string;
}

export type WorkflowStatus = 'queued' | 'running' | 'needs_evidence' | 'awaiting_review' | 'failed' | 'rejected' | 'completed' | 'cancelled';

export interface WorkflowRun {
  id: string;
  cluster_id: string;
  status: WorkflowStatus;
  current_step: string | null;
  failed_step: string | null;
  error: string | null;
  error_kind: string | null;
  evidence_score: number | null;
  evidence_version: string | null;
  low_evidence_acknowledged: boolean;
  ai_requests_used: number;
  durability: string;
  trigger: string;
  retry_counts: Record<string, number>;
  artifact_ids: {
    brd_id?: string | null;
    prd_id?: string | null;
    story_ids?: string[];
    task_ids?: string[];
    critic_id?: string | null;
    publish_results?: Array<{ documentId: string; ok: boolean; externalId?: string; externalUrl?: string; error?: string }>;
    validation_warnings?: string[];
  };
  interrupt: null | {
    type: 'needs_evidence' | 'review';
    message?: string;
    evidence_score?: number;
    threshold?: number;
    feedback_count?: number;
    errors?: string[];
    validation_warnings?: string[];
    task_ids?: string[];
    story_ids?: string[];
  };
  started_at: string | null;
  review_requested_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InvocationRecord {
  id: string;
  node: string | null;
  operation: string;
  provider: string;
  requested_model: string;
  routed_model: string | null;
  status: string;
  error_kind: string | null;
  latency_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_status: string | null;
  security_result: string | null;
  fallback_used: boolean;
  receipt_status: 'absent' | 'unverified' | 'verified';
  receipt: Record<string, unknown> | null;
  created_at: string;
}

export interface GovernanceSummary {
  source: 'database' | 'memory';
  total_requests: number;
  by_provider: Record<string, number>;
  by_status: Record<string, number>;
  input_tokens: number;
  output_tokens: number;
  avg_latency_ms: number;
  cache: { hits: number; misses_or_off: number };
  security_events: number;
  fallbacks: number;
  redactions: number;
  receipts: { unverified: number; verified: number; absent: number };
  estimated_savings_usd_list_price: number | null;
  recent: InvocationRecord[];
}

export interface IntegrationState {
  state: 'enabled' | 'disabled' | 'misconfigured';
  detail: string;
}

export interface N8nCredentialStatus {
  id: string;
  name: string;
  is_active: boolean;
  token_hint: string | null;
  last_sync_at: string | null;
  last_sync: { accepted: number; duplicates: number; errors: number } | null;
  last_error_at: string | null;
  total_accepted: number;
  total_duplicates: number;
  total_errors: number;
  new_since_analysis: number;
  created_at: string;
}

export interface N8nStatus {
  enabled: boolean;
  batch_threshold: number;
  max_runs_per_batch: number;
  credentials: N8nCredentialStatus[];
  recent_syncs: Array<{ id: string; accepted: number; duplicates: number; errors: number; batch_triggered: boolean; created_at: string }>;
  batch_running: boolean;
}

export interface CorrectionExample {
  id: string;
  document_id: string | null;
  cluster_id: string | null;
  task_type: string;
  original_output: Record<string, unknown>;
  preferred_output: Record<string, unknown> | null;
  correction_reason: string | null;
  review_outcome: 'approved_with_edits' | 'rejected';
  consent: boolean;
  withdrawn: boolean;
  split: 'train' | 'heldout';
  created_at: string;
}

export interface DatasetVersion {
  id: string;
  label: string;
  format: 'jsonl' | 'csv';
  record_count: number;
  heldout_count: number;
  sha256: string;
  operator_approved_at: string | null;
  adaption_dataset_id: string | null;
  adaption_status: string | null;
  adaption_estimate_credits: number | null;
  adaption_error: string | null;
  adaption_result_rows: number | null;
  created_at: string;
}

export interface ReferenceExample {
  id: string;
  task_type: string;
  input: string;
  output: string;
  source: 'correction' | 'adaption';
  status: 'candidate' | 'approved' | 'rejected';
  created_at: string;
}

export interface EvaluationRun {
  id: string;
  variant: 'baseline' | 'with_reference_examples';
  sample_size: number;
  schema_valid: number;
  grounded: number;
  human_scores: Array<{ correction_id: string; score: number; note: string | null }>;
  results: Array<{ correction_id: string; task_type: string; valid: boolean; first_pass_valid: boolean; grounded: boolean; latency_ms: number; output?: unknown; error?: string }>;
  notes: string | null;
  created_at: string;
}

export interface LearningSummary {
  corrections: { total: number; approved_with_edits: number; rejected: number; consented: number; exportable: number; heldout: number };
  datasets: number;
  reference_examples: { approved: number; candidates: number };
  reference_examples_in_prompts: boolean;
  evaluations: number;
  adaption: IntegrationState;
}
