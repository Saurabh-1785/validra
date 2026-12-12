'use client';

import React, { useEffect, useState } from 'react';
import { api } from '@/services/api';
import { GovernanceSummary } from '@/types/models';
import { ChevronDown, ShieldCheck } from 'lucide-react';

interface Props {
  /** Omit for the account-wide summary. */
  runId?: string;
  /** Change to refetch while open. */
  refreshKey?: string;
  defaultOpen?: boolean;
}

const RECEIPT_LABEL: Record<string, string> = {
  absent: 'No receipt',
  unverified: 'Receipt stored (signature not verified)',
  verified: 'Receipt verified',
};

export function GovernanceSummaryView({ summary }: { summary: GovernanceSummary }) {
  const providers = Object.entries(summary.by_provider);
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-[13px] sm:grid-cols-4">
        <Stat label="AI requests" value={summary.total_requests} />
        <Stat label="Providers" value={providers.length ? providers.map(([p, n]) => `${p} ${n}`).join(', ') : '—'} />
        <Stat label="Tokens in / out" value={`${summary.input_tokens} / ${summary.output_tokens}`} />
        <Stat label="Avg latency" value={summary.total_requests ? `${summary.avg_latency_ms} ms` : '—'} />
        <Stat label="Gateway cache hits" value={summary.cache.hits} />
        <Stat label="Security events" value={summary.security_events} />
        <Stat label="Fallbacks" value={summary.fallbacks} />
        <Stat label="PII redactions" value={summary.redactions} />
        <Stat
          label="Receipts"
          value={`${summary.receipts.verified} verified · ${summary.receipts.unverified} unverified · ${summary.receipts.absent} none`}
        />
        <Stat
          label="Est. list-price savings"
          value={
            summary.estimated_savings_usd_list_price === null
              ? 'Not reported'
              : `$${summary.estimated_savings_usd_list_price.toFixed(4)}`
          }
          hint="Gateway-reported estimate at list prices; not your billed cost."
        />
      </dl>
      {summary.source === 'memory' && (
        <p className="text-[12px] text-ink-3">
          Showing this server process&apos;s in-memory log: apply the database migration to keep invocation history.
        </p>
      )}
      {summary.recent.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12.5px]">
            <thead className="text-ink-3">
              <tr>
                <th className="py-1 pr-3 font-medium">Step</th>
                <th className="py-1 pr-3 font-medium">Provider · model</th>
                <th className="py-1 pr-3 font-medium">Status</th>
                <th className="py-1 pr-3 font-medium">Latency</th>
                <th className="py-1 pr-3 font-medium">Tokens</th>
                <th className="py-1 font-medium">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line font-mono text-ink-2">
              {summary.recent.map((r) => (
                <tr key={r.id}>
                  <td className="py-1.5 pr-3">{r.node ?? r.operation}</td>
                  <td className="py-1.5 pr-3">
                    {r.provider} · {r.routed_model ?? r.requested_model}
                    {r.fallback_used && <span className="ml-1 text-warning">(fallback)</span>}
                    {r.cache_status && r.cache_status !== 'off' && <span className="ml-1 text-ink-3">cache:{r.cache_status}</span>}
                  </td>
                  <td className={`py-1.5 pr-3 ${r.status === 'success' ? 'text-success' : 'text-danger'}`}>
                    {r.status}
                    {r.error_kind ? ` (${r.error_kind})` : ''}
                    {r.security_result ? ` · ${r.security_result}` : ''}
                  </td>
                  <td className="py-1.5 pr-3">{r.latency_ms} ms</td>
                  <td className="py-1.5 pr-3">
                    {r.input_tokens ?? '—'} / {r.output_tokens ?? '—'}
                  </td>
                  <td className="py-1.5">{RECEIPT_LABEL[r.receipt_status] ?? r.receipt_status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div title={hint}>
      <dt className="text-ink-3">{label}</dt>
      <dd className="font-mono text-ink">{value}</dd>
    </div>
  );
}

export function WorkflowGovernancePanel({ runId, refreshKey, defaultOpen = false }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const [summary, setSummary] = useState<GovernanceSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const req = runId ? api.getWorkflowGovernance(runId) : api.getGovernance();
    req.then((s) => {
      setSummary(s);
      setError(null);
    }).catch((err: any) => setError(err.message || 'Could not load AI usage.'));
  }, [open, runId, refreshKey]);

  return (
    <div className="rounded-xl border border-line">
      <button
        type="button"
        className="flex w-full items-center justify-between px-4 py-3 text-left text-[13.5px] font-semibold text-ink"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-ink-3" aria-hidden />
          AI usage &amp; governance
        </span>
        <ChevronDown className={`h-4 w-4 text-ink-3 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div className="border-t border-line px-4 py-4">
          {error && <p className="text-[13px] text-danger">{error}</p>}
          {!error && !summary && <p className="text-[13px] text-ink-3">Loading…</p>}
          {summary && <GovernanceSummaryView summary={summary} />}
        </div>
      )}
    </div>
  );
}
