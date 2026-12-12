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
  created_at: string;
  updated_at: string;
}

export interface Integration {
  id: string;
  type: 'jira' | 'github' | 'linear' | 'notion';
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
}
