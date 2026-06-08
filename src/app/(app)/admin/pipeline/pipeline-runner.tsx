/**
 * Client-side runner for `/admin/pipeline` (ADR-038).
 *
 * State machine per stage:
 *   idle → running (capture pending_at_start, loop POSTs until
 *     remaining === 0) → done | error | aborted
 *
 * Progress %:
 *   processed_in_run / pending_at_start * 100
 *
 * "Run all pending" iterates implemented stages in canonical order;
 * each is driven to remaining=0 before moving on. Skips stages where
 * `pending === 0` or `implemented === false`.
 *
 * Cost confirmation: stages with `costPerRecordUsd > 0` prompt a
 * `window.confirm` with the dollar estimate before kicking off. For
 * "Run all" we accumulate the implemented stages' costs and confirm
 * once at the top.
 */
'use client';

import { useCallback, useEffect, useState } from 'react';

import type { PipelineStateResponse, PipelineStageView } from '@/app/api/pipeline/state/route';

interface RunSuccess {
  stage: string;
  processed: number;
  errored: number;
  remaining: number;
}

interface PerStageRunState {
  /** Snapshot of `pending` when Run was clicked; used as the denominator. */
  startTotal: number;
  /** Cumulative processed across the batches of this run. */
  processed: number;
  /** Last error message, if any. */
  error: string | null;
}

export function PipelineRunner({
  initial,
}: {
  initial: PipelineStateResponse | null;
}): JSX.Element {
  const [state, setState] = useState<PipelineStateResponse | null>(initial);
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const [perStage, setPerStage] = useState<Record<string, PerStageRunState>>({});
  const [message, setMessage] = useState<string | null>(null);
  // Default-collapse optional stages (embed-*). Recruiters using the
  // matching workflow never touch embeddings, so showing 8900-pending
  // rows by default makes the page look like a bug. Toggle exposes
  // them when someone genuinely wants semantic-search coverage.
  const [showOptional, setShowOptional] = useState<boolean>(false);

  const refresh = useCallback(async (): Promise<PipelineStateResponse | null> => {
    try {
      const res = await fetch('/api/pipeline/state', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as PipelineStateResponse;
      setState(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (initial === null) void refresh();
  }, [initial, refresh]);

  /** Drive a single stage to remaining=0. Returns false on lock_busy
   *  or fatal error so a "Run all" caller can stop the chain. */
  const driveStage = useCallback(
    async (stage: PipelineStageView): Promise<boolean> => {
      if (!stage.implemented) return true; // skip silently
      if (stage.pending === 0) return true;

      setBusyStage(stage.stage);
      setPerStage((prev) => ({
        ...prev,
        [stage.stage]: { startTotal: stage.pending, processed: 0, error: null },
      }));

      for (;;) {
        let res: Response;
        try {
          res = await fetch('/api/pipeline/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stage: stage.stage }),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setPerStage((prev) => ({
            ...prev,
            [stage.stage]: {
              ...(prev[stage.stage] ?? { startTotal: 0, processed: 0 }),
              error: msg,
            },
          }));
          setMessage(`Network error on ${stage.stage}: ${msg}`);
          return false;
        }

        if (res.status === 409) {
          setMessage(`${stage.stage}: another run is already active`);
          await refresh();
          return false;
        }
        if (res.status === 501) {
          setMessage(`${stage.stage}: not implemented yet`);
          return true;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { message?: string };
          const msg = body.message ?? res.statusText;
          setPerStage((prev) => ({
            ...prev,
            [stage.stage]: {
              ...(prev[stage.stage] ?? { startTotal: 0, processed: 0 }),
              error: msg,
            },
          }));
          setMessage(`${stage.stage} failed: ${msg}`);
          await refresh();
          return false;
        }

        const ok = (await res.json()) as RunSuccess;
        setPerStage((prev) => {
          const current = prev[stage.stage] ?? { startTotal: 0, processed: 0, error: null };
          return {
            ...prev,
            [stage.stage]: {
              ...current,
              processed: current.processed + ok.processed,
            },
          };
        });

        if (ok.remaining === 0 || ok.processed === 0) {
          await refresh();
          return true;
        }
      }
    },
    [refresh],
  );

  const onRunStage = useCallback(
    async (stage: PipelineStageView): Promise<void> => {
      if (busyStage !== null) return;
      setMessage(null);
      if (stage.totalCostUsd > 0) {
        const ok = confirm(
          `Run ${stage.stage} on ${stage.pending} records?\nEstimated cost: ~$${stage.totalCostUsd.toFixed(4)}`,
        );
        if (!ok) return;
      }
      await driveStage(stage);
      setBusyStage(null);
    },
    [busyStage, driveStage],
  );

  const onRunAll = useCallback(async (): Promise<void> => {
    if (busyStage !== null) return;
    setMessage(null);
    const fresh = (await refresh()) ?? state;
    if (!fresh) return;

    // "Run all pending" never auto-fires optional (embed-*) stages —
    // they cost money and aren't needed for matching. The user has to
    // expand them and click Run per-stage to opt in.
    const runnable = fresh.stages.filter((s) => s.essential && s.implemented && s.pending > 0);
    if (runnable.length === 0) {
      setMessage('Nothing to do — every essential stage is at 0 pending.');
      return;
    }
    const totalCost = runnable.reduce((acc, s) => acc + s.totalCostUsd, 0);
    if (totalCost > 0) {
      const ok = confirm(
        `Run all pending across ${runnable.length} stage(s)?\nEstimated total cost: ~$${totalCost.toFixed(4)}`,
      );
      if (!ok) return;
    }
    for (const stage of runnable) {
      const succeeded = await driveStage(stage);
      if (!succeeded) break;
    }
    setBusyStage(null);
  }, [busyStage, driveStage, refresh, state]);

  if (state === null) {
    return <p className="text-sm text-text-muted">Loading pipeline state…</p>;
  }

  const visibleStages = state.stages.filter((s) => s.essential || showOptional);
  const optionalCount = state.stages.length - state.stages.filter((s) => s.essential).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <span className="text-sm text-text-muted">
          {state.totalPendingEssential} pending across essential stages
        </span>
        <div className="flex items-center gap-2">
          {optionalCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setShowOptional((v) => !v);
              }}
              className="rounded border border-border bg-bg px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-text-muted hover:bg-surface hover:text-text-primary"
              title={
                showOptional
                  ? 'Hide stages that only feed semantic search'
                  : 'Show stages that only feed semantic search'
              }
            >
              {showOptional
                ? `Hide optional (${optionalCount})`
                : `Show optional (${optionalCount})`}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              void onRunAll();
            }}
            disabled={busyStage !== null || state.totalPendingEssential === 0}
            className="rounded border border-border bg-bg px-3 py-1.5 font-mono text-xs uppercase tracking-wider text-text-primary hover:bg-surface disabled:opacity-50"
          >
            {busyStage !== null ? 'Running…' : 'Run all pending'}
          </button>
        </div>
      </div>

      <table className="w-full border border-border text-sm">
        <thead className="bg-surface text-left font-mono text-[10px] uppercase tracking-wider text-text-muted">
          <tr>
            <th className="px-3 py-2">Stage</th>
            <th className="px-3 py-2 text-right">Pending</th>
            <th className="px-3 py-2 text-right">Cost est.</th>
            <th className="px-3 py-2">Last run</th>
            <th className="px-3 py-2">Progress</th>
            <th className="px-3 py-2 text-right">Action</th>
          </tr>
        </thead>
        <tbody>
          {visibleStages.map((s) => {
            const run = perStage[s.stage];
            const isBusy = busyStage === s.stage;
            const pct =
              run && run.startTotal > 0
                ? Math.min(100, Math.round((run.processed / run.startTotal) * 100))
                : null;
            return (
              <tr key={s.stage} className="border-t border-border">
                <td className="px-3 py-2 font-mono text-xs">
                  {s.stage}
                  {!s.implemented && (
                    <span className="ml-2 rounded bg-surface px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-text-muted">
                      coming soon
                    </span>
                  )}
                  {!s.essential && (
                    <span
                      className="ml-2 rounded bg-surface px-1.5 py-0.5 text-[9px] uppercase tracking-wider text-text-muted"
                      title="Feeds semantic search only — not required for matching"
                    >
                      optional
                    </span>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">{s.pending}</td>
                <td className="px-3 py-2 text-right tabular-nums text-text-muted">
                  {s.totalCostUsd === 0 ? 'free' : `~$${s.totalCostUsd.toFixed(4)}`}
                </td>
                <td className="px-3 py-2 text-xs text-text-muted">
                  {s.last_run_status ?? '—'}
                  {s.last_synced_at && (
                    <span className="ml-1">· {new Date(s.last_synced_at).toLocaleString()}</span>
                  )}
                  {s.last_run_error && (
                    <span className="ml-1 text-danger">· {s.last_run_error}</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  {isBusy && pct !== null && run ? (
                    <div className="flex items-center gap-2">
                      <div className="h-2 w-32 overflow-hidden rounded bg-surface">
                        <div
                          className="h-full bg-accent transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-mono text-[10px] tabular-nums text-text-muted">
                        {pct}% · {run.processed}/{run.startTotal}
                      </span>
                    </div>
                  ) : run && run.processed > 0 ? (
                    <span className="font-mono text-[10px] text-text-muted">
                      done · {run.processed} processed
                    </span>
                  ) : (
                    <span className="text-text-muted">—</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right">
                  <button
                    type="button"
                    onClick={() => {
                      void onRunStage(s);
                    }}
                    disabled={!s.implemented || s.pending === 0 || busyStage !== null}
                    className="rounded border border-border bg-bg px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-text-muted hover:bg-surface hover:text-text-primary disabled:opacity-30"
                  >
                    {isBusy ? '…' : 'Run'}
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {message && (
        <p role="alert" aria-live="polite" className="font-mono text-xs text-danger">
          {message}
        </p>
      )}
    </div>
  );
}
