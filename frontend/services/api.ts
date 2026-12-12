import {
  Cluster,
  Document,
  Integration,
  TicketLink,
  DuplicateTicket,
  PublishResult,
  FeedbackItem,
  FounderDashboardResponse,
  EvidenceBreakdown,
  EffortLevel,
  DevilsAdvocateReport,
  TimeSavingsSummary,
  WorkflowRun,
  GovernanceSummary,
  IntegrationState,
  N8nStatus,
  LearningSummary,
  CorrectionExample,
  DatasetVersion,
  ReferenceExample,
  EvaluationRun,
} from '../types/models';
import { supabase } from '../lib/supabase';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || '/api';

async function getAuthToken(): Promise<string | undefined> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token;
}

const SERVER_TROUBLE =
  "Something went wrong on our side, so that didn't go through. Try again in a moment. If it keeps happening, the Validra server may be down.";
const SERVER_UNREACHABLE = "We can't reach the Validra server right now. Try again in a moment.";

/** Plain-language fallback per status, used when the backend's own message isn't fit to show. */
const STATUS_MESSAGE: Record<number, string> = {
  401: 'Your session has ended. Sign in again to continue.',
  403: "You don't have access to that. Ask your workspace admin if you think you should.",
  404: "We couldn't find that. It may have been deleted, or the link is out of date.",
  413: 'That file is too large to upload. Choose a smaller file and try again.',
  429: 'Too many requests in a short time. Wait a moment, then try again.',
};

/**
 * Turns a failed response into an Error a person can act on.
 * 4xx: the backend's `detail` (validation messages written for users).
 * 5xx: a plain fallback — raw server errors are logged, never shown.
 */
async function toError(response: Response): Promise<Error> {
  const status = response.status;
  let detail: string | undefined;
  let aiError: string | undefined;
  let isJson = false;
  try {
    const data = await response.json();
    isJson = true;
    detail = data.detail || data.message;
    aiError = typeof data.ai_error === 'string' ? data.ai_error : undefined;
  } catch {
    // body was not JSON (e.g. the dev proxy couldn't reach the backend)
  }

  let message: string;
  if (status >= 500 && !isJson) {
    // The backend never answered: the /api proxy or a gateway replied instead.
    message = SERVER_UNREACHABLE;
    if (process.env.NODE_ENV === 'development') {
      message += ' (Dev only: is the backend running? Start it with `cd backend && npm run dev`.)';
    }
  } else if (status >= 500) {
    if (process.env.NODE_ENV !== 'production') console.warn(`[api] ${status}`, detail ?? '(no detail)');
    // 502 = a tracker (Jira) refused or failed; the backend writes those messages for users.
    // 503 is also used for missing migrations and an unavailable AI gateway; those messages are written for operators.
    const userFacing =
      (status === 502 && detail) ||
      (status === 503 &&
        (detail?.startsWith('Database unavailable') || detail?.includes('migrations/') || aiError === 'gateway_unavailable') &&
        detail);
    message = userFacing || SERVER_TROUBLE;
  } else if (STATUS_MESSAGE[status] && (status === 401 || !detail || detail === 'Not found')) {
    message = STATUS_MESSAGE[status];
  } else {
    message = detail || STATUS_MESSAGE[status] || "That request didn't go through. Check what you entered and try again.";
  }

  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { ...((options.headers as Record<string, string>) || {}) };

  // Only JSON bodies get a JSON content type (FormData sets its own boundary).
  if (options.body && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, { ...options, headers });
  } catch (cause) {
    // fetch only rejects when no response arrived at all (offline, DNS, CORS, server down)
    if (process.env.NODE_ENV !== 'production') console.warn('[api] network error', cause);
    throw new Error("We couldn't reach the Validra server. Check your internet connection, then try again.");
  }
  if (!response.ok) throw await toError(response);
  if (response.status === 204) return {} as T;
  return response.json() as Promise<T>;
}

const enc = encodeURIComponent;

export const api = {
  // --- INGESTION (Layer 1) ---
  ingestManualFeedback(content: string, author = 'anonymous'): Promise<any> {
    return request('/feedback/manual', { method: 'POST', body: JSON.stringify({ content, author }) });
  },

  ingestCSVFeedback(file: File): Promise<{ total_rows: number; saved: number; errors: Array<{ row: number; error: string }>; message: string }> {
    const formData = new FormData();
    formData.append('file', file);
    return request('/feedback/csv', { method: 'POST', body: formData });
  },

  getFeedbackStats(): Promise<{ total: number; by_source: Record<string, number> }> {
    return request('/feedback/stats');
  },

  getRecentFeedbacks(limit = 50): Promise<{ feedbacks: FeedbackItem[] }> {
    return request(`/feedback/recent?limit=${limit}`);
  },

  // --- MULTI-SOURCE INGESTION (Layer 1) ---
  simulateIngestion(source: string): Promise<any> {
    return request(`/api/ingestion/simulate/${enc(source)}`, { method: 'POST' });
  },

  getIngestionStatus(): Promise<any> {
    return request('/api/ingestion/status');
  },

  ingestAppStoreReviews(reviews: any[]): Promise<any> {
    return request('/api/ingestion/appstore', { method: 'POST', body: JSON.stringify(reviews) });
  },

  ingestRedditPosts(posts: any[]): Promise<any> {
    return request('/api/ingestion/reddit', { method: 'POST', body: JSON.stringify(posts) });
  },

  // --- CLUSTERS ---
  getClusters(params: { limit?: number; offset?: number; status?: string } = {}): Promise<{ clusters: Cluster[]; total: number }> {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.status) qs.set('status', params.status);
    const q = qs.toString();
    return request(`/clusters${q ? `?${q}` : ''}`);
  },

  getCluster(clusterId: string): Promise<Cluster> {
    return request(`/clusters/${enc(clusterId)}`);
  },

  getClusterDuplicates(clusterId: string, threshold = 0.8): Promise<{ duplicates: DuplicateTicket[]; count: number }> {
    return request(`/clusters/${enc(clusterId)}/duplicates?threshold=${threshold}`);
  },

  appendClusterToTicket(clusterId: string, targetDocumentId: string): Promise<any> {
    return request(`/clusters/${enc(clusterId)}/append`, {
      method: 'POST',
      body: JSON.stringify({ target_document_id: targetDocumentId }),
    });
  },

  // --- PIPELINE (Layer 3) ---
  triggerClustering(): Promise<any> {
    return request('/pipeline/cluster', { method: 'POST' });
  },

  getPipelineStatus(): Promise<any> {
    return request('/pipeline/status');
  },

  triggerSummarization(clusterId: string): Promise<any> {
    return request(`/pipeline/summarize/${enc(clusterId)}`, { method: 'POST' });
  },

  triggerBRD(clusterId: string): Promise<Document> {
    return request(`/pipeline/generate-brd/${enc(clusterId)}`, { method: 'POST' });
  },

  triggerPRD(clusterId: string, brdId: string): Promise<Document> {
    return request(`/pipeline/generate-prd/${enc(clusterId)}?brd_id=${enc(brdId)}`, { method: 'POST' });
  },

  triggerStories(clusterId: string, prdId: string): Promise<Document[]> {
    return request(`/pipeline/generate-stories/${enc(clusterId)}?prd_id=${enc(prdId)}`, { method: 'POST' });
  },

  triggerTasks(storyId: string, clusterId: string): Promise<Document> {
    return request(`/pipeline/generate-tasks/${enc(storyId)}?cluster_id=${enc(clusterId)}`, { method: 'POST' });
  },

  // --- DOCUMENTS (Human-in-the-Loop) ---
  getDocuments(clusterId?: string, type?: string): Promise<{ documents: Document[]; total: number }> {
    const params = new URLSearchParams({ limit: '500' });
    if (clusterId) params.append('cluster_id', clusterId);
    if (type) params.append('type', type);
    return request(`/documents?${params.toString()}`);
  },

  getDocument(documentId: string): Promise<Document> {
    return request(`/documents/${enc(documentId)}`);
  },

  updateDocument(documentId: string, payload: { title?: string; content?: any; status?: 'draft' | 'review' }): Promise<Document> {
    return request(`/documents/${enc(documentId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
  },

  /** Approve a document. Pass `editedContent` to approve with reviewer edits. Reviewer = signed-in user. */
  approveDocument(documentId: string, opts: { editedContent?: any; notes?: string; expectedContentHash?: string } = {}): Promise<any> {
    return request('/approvals', {
      method: 'POST',
      body: JSON.stringify({
        document_id: documentId,
        approved: true,
        review_notes: opts.notes ?? 'Approved via human review portal',
        edited_content: opts.editedContent,
        // Binds the approval to the exact version the reviewer saw.
        expected_content_hash: opts.expectedContentHash,
      }),
    });
  },

  rejectDocument(documentId: string, notes?: string, expectedContentHash?: string): Promise<any> {
    return request('/approvals', {
      method: 'POST',
      body: JSON.stringify({ document_id: documentId, approved: false, review_notes: notes || null, expected_content_hash: expectedContentHash }),
    });
  },

  // --- AGENT WORKFLOW (LangGraph) ---
  startWorkflow(clusterId: string): Promise<{ run: WorkflowRun; created: boolean }> {
    return request('/workflows', { method: 'POST', body: JSON.stringify({ cluster_id: clusterId }) });
  },
  listWorkflows(clusterId?: string): Promise<{ runs: WorkflowRun[] }> {
    return request(`/workflows${clusterId ? `?cluster_id=${enc(clusterId)}` : ''}`);
  },
  getWorkflow(runId: string): Promise<{ run: WorkflowRun }> {
    return request(`/workflows/${enc(runId)}`);
  },
  resumeWorkflow(runId: string, command: Record<string, unknown>): Promise<{ run: WorkflowRun }> {
    return request(`/workflows/${enc(runId)}/resume`, { method: 'POST', body: JSON.stringify(command) });
  },
  retryWorkflow(runId: string): Promise<{ run: WorkflowRun }> {
    return request(`/workflows/${enc(runId)}/retry`, { method: 'POST' });
  },
  cancelWorkflow(runId: string): Promise<{ run: WorkflowRun }> {
    return request(`/workflows/${enc(runId)}/cancel`, { method: 'POST' });
  },
  getWorkflowGovernance(runId: string): Promise<GovernanceSummary> {
    return request(`/workflows/${enc(runId)}/governance`);
  },
  getGovernance(): Promise<GovernanceSummary> {
    return request('/system/governance');
  },
  getSystemIntegrations(): Promise<{ integrations: Record<string, IntegrationState>; checkpoint_mode: string }> {
    return request('/system/integrations');
  },

  // --- n8n INGESTION ---
  getN8nStatus(): Promise<N8nStatus> {
    return request('/api/ingestion/n8n/status');
  },
  createN8nCredential(name?: string): Promise<{ token: string; notice: string }> {
    return request('/api/ingestion/n8n/credentials', { method: 'POST', body: JSON.stringify({ name }) });
  },
  triggerBatchAnalysis(): Promise<{ batch_analysis: string }> {
    return request('/api/ingestion/n8n/analyze', { method: 'POST' });
  },

  // --- LEARNING & EVALUATION ---
  getLearningSummary(): Promise<LearningSummary> {
    return request('/learning/summary');
  },
  listCorrections(): Promise<{ corrections: CorrectionExample[] }> {
    return request('/learning/corrections');
  },
  setCorrectionConsent(ids: string[], consent: boolean): Promise<{ updated: number }> {
    return request('/learning/corrections/consent', { method: 'POST', body: JSON.stringify({ ids, consent }) });
  },
  deleteCorrection(id: string): Promise<any> {
    return request(`/learning/corrections/${enc(id)}`, { method: 'DELETE' });
  },
  promoteCorrection(id: string): Promise<{ reference_example: ReferenceExample }> {
    return request(`/learning/corrections/${enc(id)}/promote`, { method: 'POST' });
  },
  createDataset(format: 'jsonl' | 'csv' = 'jsonl'): Promise<{ dataset: DatasetVersion; content: string }> {
    return request('/learning/datasets', { method: 'POST', body: JSON.stringify({ format }) });
  },
  /** Rebuilt server-side from records that are still consented; returns the file as a Blob. */
  async downloadDataset(id: string): Promise<{ blob: Blob; filename: string }> {
    const token = await getAuthToken();
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/learning/datasets/${enc(id)}/download`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    } catch {
      throw new Error("We couldn't reach the Validra server. Check your internet connection, then try again.");
    }
    if (!response.ok) throw await toError(response);
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    return { blob: await response.blob(), filename: match?.[1] || `dataset-${id}.jsonl` };
  },
  listDatasets(): Promise<{ datasets: DatasetVersion[] }> {
    return request('/learning/datasets');
  },
  approveDatasetUpload(id: string): Promise<{ dataset: DatasetVersion }> {
    return request(`/learning/datasets/${enc(id)}/approve-upload`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
  },
  estimateAdaption(id: string): Promise<{ dataset: DatasetVersion }> {
    return request(`/learning/datasets/${enc(id)}/adaption/estimate`, { method: 'POST' });
  },
  startAdaption(id: string, confirmCredits: number): Promise<{ dataset: DatasetVersion }> {
    return request(`/learning/datasets/${enc(id)}/adaption/start`, { method: 'POST', body: JSON.stringify({ confirm_credits: confirmCredits }) });
  },
  listReferenceExamples(): Promise<{ reference_examples: ReferenceExample[] }> {
    return request('/learning/reference-examples');
  },
  reviewReferenceExample(id: string, approve: boolean): Promise<any> {
    return request(`/learning/reference-examples/${enc(id)}/review`, { method: 'POST', body: JSON.stringify({ approve }) });
  },
  runEvaluation(): Promise<{ evaluations: EvaluationRun[] }> {
    return request('/learning/evaluations', { method: 'POST' });
  },
  listEvaluations(): Promise<{ evaluations: EvaluationRun[] }> {
    return request('/learning/evaluations');
  },
  scoreEvaluation(id: string, correctionId: string, score: number): Promise<any> {
    return request(`/learning/evaluations/${enc(id)}/score`, { method: 'POST', body: JSON.stringify({ correction_id: correctionId, score }) });
  },

  getTicketLinks(documentId: string): Promise<{ ticket_links: TicketLink[]; total: number }> {
    return request(`/ticket-links?document_id=${enc(documentId)}`);
  },

  // --- INTEGRATIONS & PUBLISHING (Layer 4) ---
  getIntegrations(): Promise<{ integrations: Integration[] }> {
    return request('/integrations');
  },

  createIntegration(payload: Partial<Integration>): Promise<Integration> {
    return request('/integrations', { method: 'POST', body: JSON.stringify(payload) });
  },

  deleteIntegration(integrationId: string): Promise<any> {
    return request(`/integrations/${enc(integrationId)}`, { method: 'DELETE' });
  },

  /** Jira is the only publisher implemented on the backend. */
  publishToJira(documentId: string, integrationId?: string): Promise<PublishResult> {
    const qs = integrationId ? `?integration_id=${enc(integrationId)}` : '';
    return request(`/publish/jira/${enc(documentId)}${qs}`, { method: 'POST' });
  },

  // --- FOUNDER INTELLIGENCE, EVIDENCE, DEVIL'S ADVOCATE & TIME SAVINGS ---
  getFounderDashboard(): Promise<FounderDashboardResponse> {
    return request('/intelligence/dashboard');
  },

  getClusterEvidence(clusterId: string): Promise<{ cluster_id: string; cluster_title: string; evidence: EvidenceBreakdown }> {
    return request(`/intelligence/clusters/${enc(clusterId)}/evidence`);
  },

  updateClusterRice(
    clusterId: string,
    payload: { effort_level?: EffortLevel; impact?: number },
  ): Promise<{ cluster_id: string; effort_level?: EffortLevel; impact?: number }> {
    return request(`/intelligence/clusters/${enc(clusterId)}/rice`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  getDevilsAdvocate(clusterId: string): Promise<{ report: DevilsAdvocateReport | null }> {
    return request(`/intelligence/clusters/${enc(clusterId)}/devils-advocate`);
  },

  runDevilsAdvocate(clusterId: string, refresh = false): Promise<DevilsAdvocateReport> {
    const qs = refresh ? '?refresh=true' : '';
    return request(`/intelligence/clusters/${enc(clusterId)}/devils-advocate${qs}`, { method: 'POST' });
  },

  getTimeSavings(): Promise<TimeSavingsSummary> {
    return request('/intelligence/time-savings');
  },

  calculateTimeSavings(manualMinutes: number, validraMinutes: number): Promise<{
    manual_minutes: number;
    validra_minutes: number;
    time_saved_minutes: number;
    reduction_percent: number;
    speedup_factor: number;
  }> {
    return request('/intelligence/time-savings/calculate', {
      method: 'POST',
      body: JSON.stringify({ manual_minutes: manualMinutes, validra_minutes: validraMinutes }),
    });
  },
};
