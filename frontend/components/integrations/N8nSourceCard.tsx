'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { api } from '@/services/api';
import { IntegrationState, N8nStatus } from '@/types/models';
import { useToast } from '@/components/ui/ToastProvider';
import { AlertTriangle, Copy, KeyRound, Loader2, Play, Workflow } from 'lucide-react';

const STATE_TONE: Record<IntegrationState['state'], string> = {
  enabled: 'border-success/30 bg-success/[0.07] text-success',
  disabled: 'border-line text-ink-3',
  misconfigured: 'border-warning/30 bg-warning/[0.07] text-warning',
};

const STATE_LABEL: Record<string, string> = {
  gemini: 'Gemini (direct)',
  langgraph: 'LangGraph checkpoints',
  n8n: 'n8n ingestion',
  prune: 'Prune gateway',
  adaption: 'Adaption Labs',
  credential_encryption: 'Credential encryption',
};

function formatTime(iso: string | null) {
  return iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never';
}

/** Server-side configuration state of each optional integration (no secrets are returned). */
export function SystemIntegrationsCard() {
  const [data, setData] = useState<{ integrations: Record<string, IntegrationState>; checkpoint_mode: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getSystemIntegrations().then(setData).catch((err: any) => setError(err.message || 'Could not load integration status.'));
  }, []);

  return (
    <section aria-labelledby="system-title" className="card overflow-hidden">
      <div className="border-b border-line px-6 py-4 md:px-8">
        <h2 id="system-title" className="text-[15px] font-semibold">
          AI &amp; automation services
        </h2>
        <p className="text-[13px] text-ink-3">Configured by the server operator through environment variables. Optional services can be off; the core workflow still runs.</p>
      </div>
      {error && <p className="px-6 py-4 text-[13px] text-danger md:px-8">{error}</p>}
      {data && (
        <ul className="divide-y divide-line">
          {Object.entries(data.integrations).map(([key, s]) => (
            <li key={key} className="flex flex-col gap-1 px-6 py-3 sm:flex-row sm:items-center sm:gap-4 md:px-8">
              <span className="w-48 shrink-0 text-[14px] font-medium text-ink">{STATE_LABEL[key] ?? key}</span>
              <span className={`w-fit shrink-0 rounded-md border px-2 py-0.5 text-[11.5px] font-semibold ${STATE_TONE[s.state]}`}>{s.state}</span>
              <span className="text-[12.5px] text-ink-3">{s.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function N8nSourceCard() {
  const { toast } = useToast();
  const [status, setStatus] = useState<N8nStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'create' | 'analyze' | null>(null);
  const [newToken, setNewToken] = useState<{ token: string; notice: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api.getN8nStatus());
      setError(null);
    } catch (err: any) {
      setError(err.message || 'Could not load n8n status.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const createCredential = async () => {
    if (status && status.credentials.some((c) => c.is_active)) {
      if (!confirm('Create another ingestion token? Existing tokens keep working until you remove them.')) return;
    }
    setBusy('create');
    try {
      const res = await api.createN8nCredential('n8n ingestion');
      setNewToken(res);
      await load();
    } catch (err: any) {
      toast(err.message || 'Could not create an ingestion token.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const analyze = async () => {
    setBusy('analyze');
    try {
      const res = await api.triggerBatchAnalysis();
      toast(res.batch_analysis === 'already_running' ? 'A batch analysis is already running.' : 'Batch analysis started.', 'info');
      await load();
    } catch (err: any) {
      toast(err.message || 'Could not start analysis.', 'error');
    } finally {
      setBusy(null);
    }
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied.', 'success');
    } catch {
      toast('Copy failed; select the text and copy it manually.', 'error');
    }
  };

  const active = status?.credentials.filter((c) => c.is_active) ?? [];
  const totals = active.reduce(
    (acc, c) => ({ accepted: acc.accepted + c.total_accepted, duplicates: acc.duplicates + c.total_duplicates, errors: acc.errors + c.total_errors }),
    { accepted: 0, duplicates: 0, errors: 0 },
  );
  const lastSync = active.map((c) => c.last_sync_at).filter(Boolean).sort().pop() ?? null;

  return (
    <section aria-labelledby="n8n-title" className="card overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-line px-6 py-5 sm:flex-row sm:items-center sm:justify-between md:px-8">
        <div className="flex items-start gap-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-stone">
            <Workflow className="h-5 w-5 text-ink-2" aria-hidden />
          </span>
          <div>
            <h2 id="n8n-title" className="text-[16px] font-semibold">
              n8n feedback sources
            </h2>
            <p className="text-[13px] text-ink-3">
              Self-hosted n8n pulls feedback from Google Sheets or a webhook and sends it here, deduplicated by source id.
            </p>
          </div>
        </div>
        {status?.enabled && (
          <div className="flex shrink-0 gap-2">
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} onClick={analyze}>
              {busy === 'analyze' ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Play className="h-3.5 w-3.5" aria-hidden />}
              Analyze new feedback
            </button>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy !== null} onClick={createCredential}>
              <KeyRound className="h-3.5 w-3.5" aria-hidden />
              {active.length ? 'New token' : 'Create token'}
            </button>
          </div>
        )}
      </div>

      <div className="space-y-5 px-6 py-5 md:px-8">
        {error && (
          <div role="alert" className="alert alert-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <p>{error}</p>
          </div>
        )}

        {status && !status.enabled && (
          <p className="text-[14px] text-ink-2">
            n8n ingestion is turned off on this server (<code className="font-mono text-[12.5px]">N8N_ENABLED=false</code>). Manual entry and CSV
            upload still work.
          </p>
        )}

        {newToken && (
          <div className="space-y-2 rounded-xl border border-warning/30 bg-warning/[0.07] p-4">
            <p className="text-[13.5px] font-semibold text-ink">{newToken.notice}</p>
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all rounded-md border border-line bg-card px-2 py-1.5 font-mono text-[12.5px]">{newToken.token}</code>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => copy(newToken.token)}>
                <Copy className="h-3.5 w-3.5" aria-hidden /> Copy
              </button>
            </div>
            <p className="text-[12.5px] text-ink-2">
              In n8n, create a <strong>Header Auth</strong> credential named <code>Validra ingestion key</code> with header name{' '}
              <code>X-Validra-Ingestion-Key</code> and this token as the value.
            </p>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNewToken(null)}>
              I&apos;ve stored it
            </button>
          </div>
        )}

        {status?.enabled && (
          <>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-4">
              <div>
                <dt className="text-ink-3">Active tokens</dt>
                <dd className="font-mono text-ink">{active.length}</dd>
              </div>
              <div>
                <dt className="text-ink-3">Last sync</dt>
                <dd className="font-mono text-ink">{formatTime(lastSync)}</dd>
              </div>
              <div>
                <dt className="text-ink-3">Accepted / duplicates / errors</dt>
                <dd className="font-mono text-ink">
                  {totals.accepted} / {totals.duplicates} / {totals.errors}
                </dd>
              </div>
              <div>
                <dt className="text-ink-3">Auto-analysis</dt>
                <dd className="font-mono text-ink">
                  {status.batch_running ? 'running' : `after ${status.batch_threshold} new items`}
                </dd>
              </div>
            </dl>

            {active.length > 0 && (
              <ul className="divide-y divide-line rounded-lg border border-line text-[13px]">
                {active.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                    <span className="font-medium text-ink">{c.name}</span>
                    <span className="font-mono text-ink-3">…{c.token_hint ?? '????'}</span>
                    <span className="text-ink-3">created {formatTime(c.created_at)}</span>
                    <span className="text-ink-3">{c.new_since_analysis} new since last analysis</span>
                    {c.last_error_at && <span className="text-danger">last error {formatTime(c.last_error_at)}</span>}
                  </li>
                ))}
              </ul>
            )}

            {status.recent_syncs.length > 0 && (
              <details className="text-[13px]">
                <summary className="cursor-pointer font-semibold text-ink-2">Recent syncs</summary>
                <ul className="mt-2 space-y-1 font-mono text-[12px] text-ink-2">
                  {status.recent_syncs.map((s) => (
                    <li key={s.id}>
                      {formatTime(s.created_at)} · +{s.accepted} new · {s.duplicates} dup · {s.errors} err
                      {s.batch_triggered ? ' · analysis triggered' : ''}
                    </li>
                  ))}
                </ul>
              </details>
            )}

            <details className="text-[13px] text-ink-2">
              <summary className="cursor-pointer font-semibold">Setup</summary>
              <ol className="mt-2 list-decimal space-y-1 pl-5">
                <li>
                  Start n8n with <code>docker compose -f integrations/n8n/docker-compose.yml up -d</code>.
                </li>
                <li>
                  Import <code>integrations/n8n/workflows/*.json</code> and attach the Header Auth credential above.
                </li>
                <li>
                  Set <code>VALIDRA_API_URL</code> in the n8n environment to this backend&apos;s URL (it posts to{' '}
                  <code>/api/ingestion/n8n/events</code>).
                </li>
                <li>Activate the workflow. Sync counts appear here after the first run.</li>
              </ol>
            </details>
          </>
        )}
      </div>
    </section>
  );
}
