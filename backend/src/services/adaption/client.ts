/**
 * Validra — Minimal Adaption Labs (Adaptive Data) REST client.
 *
 * Endpoints follow the published API reference (docs.adaptionlabs.ai/api,
 * checked 2026-12-12). Base URL https://api.prod.adaptionlabs.ai,
 * `Authorization: Bearer <ADAPTION_API_KEY>`.
 *
 *   POST /api/v1/datasets/upload/initiate   { name, file_format }            → { upload_url, … }
 *   PUT  <upload_url>                         file bytes
 *   POST /api/v1/datasets/upload/complete   { s3_key, name, file_format, file_size_bytes } → { dataset_id, status }
 *   POST /api/v1/datasets/{id}/adapt        { column_mapping, job_specification, estimate } → { run_id, estimatedCreditsConsumed, … }
 *   GET  /api/v1/datasets/{id}/status                                         → { status, row_count, progress, error_data }
 *   GET  /api/v1/datasets/{id}/download?fileFormat=jsonl                      → file
 *
 * Documented gap: the initiate example response shows only `upload_url`
 * while complete requires `s3_key`. We use `s3_key` if the response has it,
 * else derive it from the pre-signed URL's object path. This assumption is
 * flagged in the README and must be confirmed in a live run.
 *
 * Nothing here runs unless ADAPTION_ENABLED, ADAPTION_API_KEY and
 * ADAPTION_ALLOW_EXTERNAL_UPLOAD are set AND an operator approved the
 * specific dataset version (enforced in jobs.ts).
 */

import settings from '../../config';

export class AdaptionError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'AdaptionError';
  }
}

type Json = Record<string, unknown>;

export interface AdaptionClientOptions {
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export class AdaptionClient {
  private readonly base: string;
  private readonly key: string;
  private readonly f: typeof fetch;

  constructor(opts: AdaptionClientOptions = {}) {
    this.base = (opts.baseUrl ?? settings.adaptionBaseUrl).replace(/\/+$/, '');
    const key = opts.apiKey ?? settings.adaptionApiKey;
    if (!key) throw new AdaptionError('ADAPTION_API_KEY is not configured');
    this.key = key;
    this.f = opts.fetchImpl ?? fetch;
  }

  private async req(method: string, path: string, body?: Json): Promise<Json> {
    const res = await this.f(`${this.base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new AdaptionError(`Adaption ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`, res.status);
    try {
      return text ? (JSON.parse(text) as Json) : {};
    } catch {
      throw new AdaptionError(`Adaption ${method} ${path} returned non-JSON`);
    }
  }

  /** Uploads a file through the documented three-step flow. Returns the new dataset id. */
  async uploadDataset(name: string, content: string, fileFormat: 'jsonl' | 'csv'): Promise<{ datasetId: string; status: string | null }> {
    const init = await this.req('POST', '/api/v1/datasets/upload/initiate', { name, file_format: fileFormat });
    const uploadUrl = String(init['upload_url'] ?? '');
    if (!uploadUrl) throw new AdaptionError('Adaption did not return an upload_url');
    const s3Key = typeof init['s3_key'] === 'string' ? (init['s3_key'] as string) : decodeURIComponent(new URL(uploadUrl).pathname.replace(/^\/+/, ''));

    const bytes = Buffer.from(content, 'utf8');
    const put = await this.f(uploadUrl, { method: 'PUT', body: bytes, signal: AbortSignal.timeout(60_000) });
    if (!put.ok) throw new AdaptionError(`Upload to pre-signed URL failed (${put.status})`, put.status);

    const done = await this.req('POST', '/api/v1/datasets/upload/complete', { s3_key: s3Key, name, file_format: fileFormat, file_size_bytes: bytes.length });
    const datasetId = String(done['dataset_id'] ?? '');
    if (!datasetId) throw new AdaptionError('Adaption did not return a dataset_id');
    return { datasetId, status: (done['status'] as string) ?? null };
  }

  private adaptBody(maxRows: number, estimate: boolean, idempotencyKey?: string): Json {
    return {
      column_mapping: { prompt: 'prompt', completion: 'completion' },
      job_specification: { max_rows: Math.max(1, maxRows), ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}) },
      brand_controls: { hallucination_mitigation: true },
      estimate,
    };
  }

  /** Validates the request and returns the estimated credit cost without starting a run. */
  async estimate(datasetId: string, maxRows: number): Promise<{ credits: number | null; minutes: number | null }> {
    const r = await this.req('POST', `/api/v1/datasets/${encodeURIComponent(datasetId)}/adapt`, this.adaptBody(maxRows, true));
    return {
      credits: typeof r['estimatedCreditsConsumed'] === 'number' ? (r['estimatedCreditsConsumed'] as number) : null,
      minutes: typeof r['estimatedMinutes'] === 'number' ? (r['estimatedMinutes'] as number) : null,
    };
  }

  /** Starts a credit-consuming adaptation run. Callers must have operator approval. */
  async adapt(datasetId: string, maxRows: number, idempotencyKey: string): Promise<{ runId: string | null }> {
    const r = await this.req('POST', `/api/v1/datasets/${encodeURIComponent(datasetId)}/adapt`, this.adaptBody(maxRows, false, idempotencyKey));
    return { runId: (r['run_id'] as string) ?? null };
  }

  async status(datasetId: string): Promise<{ status: string; rowCount: number | null; progress: unknown; error: string | null }> {
    const r = await this.req('GET', `/api/v1/datasets/${encodeURIComponent(datasetId)}/status`);
    const errData = r['error_data'] as Json | null | undefined;
    return {
      status: String(r['status'] ?? 'unknown'),
      rowCount: typeof r['row_count'] === 'number' ? (r['row_count'] as number) : null,
      progress: r['progress'] ?? null,
      error: errData ? String(errData['message'] ?? 'unknown error') : null,
    };
  }

  async download(datasetId: string): Promise<string> {
    const res = await this.f(`${this.base}/api/v1/datasets/${encodeURIComponent(datasetId)}/download?fileFormat=jsonl`, {
      headers: { Authorization: `Bearer ${this.key}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new AdaptionError(`Adaption download failed (${res.status})`, res.status);
    return res.text();
  }
}
