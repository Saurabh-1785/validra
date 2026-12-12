'use client';

import React, { useState } from 'react';
import { RotateCcw } from 'lucide-react';

interface TimeSavingCalculatorProps {
  workspaceManualMinutes?: number;
  workspaceValidraMinutes?: number;
}

export function TimeSavingCalculator({
  workspaceManualMinutes,
  workspaceValidraMinutes,
}: TimeSavingCalculatorProps) {
  const [manualInput, setManualInput] = useState<string>('180');
  const [validraInput, setValidraInput] = useState<string>('15');

  const manual = Math.max(0, Number(manualInput) || 0);
  const validra = Math.max(0.1, Number(validraInput) || 0);
  const timeSaved = Math.max(0, Math.round((manual - validra) * 10) / 10);
  const reduction = manual > 0 ? Math.max(0, Math.round(((manual - validra) / manual) * 1000) / 10) : 0;
  const speedup = manual > 0 && validra > 0 ? Math.round((manual / validra) * 10) / 10 : 0;

  const validraWidthPct = manual > 0 ? Math.max(4, Math.min(100, (validra / manual) * 100)) : 4;

  const hasWorkspaceData =
    typeof workspaceManualMinutes === 'number' &&
    workspaceManualMinutes > 0 &&
    typeof workspaceValidraMinutes === 'number' &&
    workspaceValidraMinutes > 0;

  const loadWorkspaceValues = () => {
    if (!hasWorkspaceData) return;
    setManualInput(String(Math.round(workspaceManualMinutes!)));
    setValidraInput(String(Math.max(1, Math.round(workspaceValidraMinutes!))));
  };

  const resetExampleValues = () => {
    setManualInput('180');
    setValidraInput('15');
  };

  return (
    <section aria-label="Time-saving calculator" className="card overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-line px-6 py-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-[16px] font-semibold text-ink">Time-saving calculator</h3>
          <p className="mt-0.5 text-[13px] text-ink-3">
            Example values — replace them with measured results from your controlled experiment.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {hasWorkspaceData && (
            <button type="button" onClick={loadWorkspaceValues} className="btn btn-secondary btn-sm">
              Use workspace estimate
            </button>
          )}
          <button type="button" onClick={resetExampleValues} className="btn btn-ghost btn-sm">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            Reset
          </button>
        </div>
      </div>

      <div className="space-y-6 p-6">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="calc-manual-mins" className="field-label">
              Manual workflow (minutes)
            </label>
            <input
              id="calc-manual-mins"
              type="number"
              min={1}
              step="1"
              value={manualInput}
              onChange={(e) => setManualInput(e.target.value)}
              className="field font-mono tabular-nums"
            />
          </div>
          <div>
            <label htmlFor="calc-validra-mins" className="field-label">
              Validra workflow (minutes)
            </label>
            <input
              id="calc-validra-mins"
              type="number"
              min={0.5}
              step="0.5"
              value={validraInput}
              onChange={(e) => setValidraInput(e.target.value)}
              className="field font-mono tabular-nums"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-4 border-y border-line py-5">
          <div>
            <p className="text-[12.5px] font-medium text-ink-3">Time saved</p>
            <p className="mt-1 font-display text-[32px] leading-none tabular-nums text-ink sm:text-[38px]">
              {timeSaved} <span className="font-sans text-[15px] font-medium text-ink-2">min</span>
            </p>
          </div>
          <div>
            <p className="text-[12.5px] font-medium text-ink-3">Reduction</p>
            <p className="mt-1 font-display text-[32px] leading-none tabular-nums text-success sm:text-[38px]">
              {reduction.toFixed(1)}%
            </p>
          </div>
          <div>
            <p className="text-[12.5px] font-medium text-ink-3">Speedup</p>
            <p className="mt-1 font-display text-[32px] leading-none tabular-nums text-ink sm:text-[38px]">
              {speedup.toFixed(1)}x
            </p>
          </div>
        </div>

        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[13px]">
              <span className="font-medium text-ink-2">Manual workflow</span>
              <span className="font-mono text-[12px] tabular-nums text-ink-3">{manual} min</span>
            </div>
            <div className="h-5 overflow-hidden rounded-lg bg-stone">
              <div className="h-full w-full rounded-lg bg-info/65 transition-all duration-300" />
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[13px]">
              <span className="font-medium text-ink-2">Validra workflow</span>
              <span className="font-mono text-[12px] tabular-nums text-ink-3">{validra} min</span>
            </div>
            <div className="h-5 overflow-hidden rounded-lg bg-stone">
              <div
                className="h-full rounded-lg bg-success transition-all duration-300"
                style={{ width: `${validraWidthPct}%` }}
              />
            </div>
          </div>
        </div>

        <p className="text-[13px] leading-relaxed text-ink-3">
          Include human review and correction time in the automated workflow measurement, and compare the quality of both outputs.
        </p>
      </div>
    </section>
  );
}
