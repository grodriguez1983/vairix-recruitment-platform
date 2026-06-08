/**
 * Header chip + trigger button for the Teamtailor incremental sync
 * (ADR-037). Renders for admins only (the server gates this via
 * conditional mount in `header.tsx`; the API also enforces 403).
 *
 * UX contract:
 *   - On mount, GET /api/sync/state. Render "Última sync: hace 12m"
 *     using the floor (oldest entity timestamp).
 *   - "Sincronizar" iterates CANONICAL_ENTITY_ORDER and POSTs each
 *     entity in series. One entity per request keeps each call
 *     inside the Vercel serverless timeout.
 *   - While a run is active OR we're driving the iteration, poll
 *     the state every POLL_MS so the chip updates live.
 *   - On lock_busy, stop and surface "otra corrida activa". On a
 *     fatal error from any entity, stop and surface the message.
 */
'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

const POLL_MS = 5000;

interface SyncStateRow {
  entity: string;
  last_synced_at: string | null;
  last_run_status: string | null;
  last_run_started: string | null;
  last_run_finished: string | null;
  last_run_error: string | null;
}

interface SyncStateResponse {
  states: SyncStateRow[];
  lastSyncedAtFloor: string | null;
}

interface TriggerSuccess {
  entity: string;
  recordsSynced: number;
  runStartedAt: string;
  rowErrors: number;
}

export function formatRelativeTime(iso: string | null, now: Date): string {
  if (iso === null) return 'never';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return 'unknown';
  const diffSec = Math.max(0, Math.round((now.getTime() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min} min ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} h ago`;
  const days = Math.floor(hr / 24);
  return `${days} d ago`;
}

function anyRunning(states: readonly SyncStateRow[]): boolean {
  return states.some((s) => s.last_run_status === 'running');
}

interface PipelineBadge {
  totalPendingImplemented: number;
}

export function SyncStatus(): JSX.Element {
  const [state, setState] = useState<SyncStateResponse | null>(null);
  const [pipeline, setPipeline] = useState<PipelineBadge | null>(null);
  const [busyEntity, setBusyEntity] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [now, setNow] = useState<Date>(() => new Date());
  // Ref so the iterator can read fresh values without re-binding.
  const isMountedRef = useRef(true);

  useEffect(() => {
    // Set true on (re)mount; React 18 Strict Mode mounts → unmounts →
    // remounts in dev, and `useRef` persists across that cycle, so the
    // first cleanup flips this to `false` before the real mount happens.
    // Without the explicit reset the iterator inside `onSync` short-
    // circuits on every entity and the user sees no feedback.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<SyncStateResponse | null> => {
    try {
      const res = await fetch('/api/sync/state', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as SyncStateResponse;
      if (isMountedRef.current) setState(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  const refreshPipeline = useCallback(async (): Promise<void> => {
    // Best-effort — failures here must not break sync UX. ADR-038
    // §"Integration with header" specifies the badge appears only when
    // both endpoint resolves AND there is implemented work to surface.
    try {
      const res = await fetch('/api/pipeline/state', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as PipelineBadge;
      if (isMountedRef.current) setPipeline(data);
    } catch {
      /* ignore — pipeline badge is opportunistic */
    }
  }, []);

  // Initial load + ticking clock.
  useEffect(() => {
    void refresh();
    void refreshPipeline();
    const tick = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(tick);
  }, [refresh, refreshPipeline]);

  // Polling while a run is active or while we're driving the
  // iteration.
  useEffect(() => {
    const running = busyEntity !== null || (state !== null && anyRunning(state.states));
    if (!running) return undefined;
    const id = setInterval(() => {
      void refresh();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [busyEntity, state, refresh]);

  const onSync = useCallback(async (): Promise<void> => {
    if (busyEntity !== null) return;
    setMessage(null);
    const initial = (await refresh()) ?? state;
    const entities = initial?.states.map((s) => s.entity) ?? [];
    if (entities.length === 0) {
      setMessage('No entities configured');
      return;
    }
    for (const entity of entities) {
      if (!isMountedRef.current) return;
      setBusyEntity(entity);
      try {
        const res = await fetch('/api/sync/trigger', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entity }),
        });
        if (res.status === 409) {
          setMessage('Another run is already active');
          await refresh();
          break;
        }
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { message?: string };
          setMessage(`${entity} failed: ${body.message ?? res.statusText}`);
          await refresh();
          break;
        }
        const ok = (await res.json()) as TriggerSuccess;
        if (ok.rowErrors > 0) {
          setMessage(`${entity}: ${ok.recordsSynced} ok, ${ok.rowErrors} with errors`);
        }
        await refresh();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setMessage(`Network error on ${entity}: ${msg}`);
        break;
      }
    }
    if (isMountedRef.current) {
      setBusyEntity(null);
      setNow(new Date());
    }
    // After the sync chain finishes the pipeline pending counts may
    // have grown — refresh the badge so the admin sees the follow-up
    // work without having to navigate first.
    await refreshPipeline();
  }, [busyEntity, refresh, refreshPipeline, state]);

  const floorLabel = formatRelativeTime(state?.lastSyncedAtFloor ?? null, now);
  const running = busyEntity !== null || (state !== null && anyRunning(state.states));
  const errorEntity = state?.states.find((s) => s.last_run_status === 'error');

  let dotClass = 'bg-text-muted';
  if (running) dotClass = 'bg-warning animate-pulse';
  else if (errorEntity) dotClass = 'bg-danger';
  else if (state?.lastSyncedAtFloor) dotClass = 'bg-success';

  return (
    <div className="flex items-center gap-3">
      <div
        className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-text-muted"
        title={
          state?.states
            .map(
              (s) =>
                `${s.entity}: ${s.last_run_status ?? 'idle'} (last_synced_at=${s.last_synced_at ?? 'never'})`,
            )
            .join('\n') ?? ''
        }
      >
        <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden />
        <span>
          {running && busyEntity
            ? `Syncing ${busyEntity}…`
            : running
              ? 'Syncing…'
              : `Last sync: ${floorLabel}`}
        </span>
      </div>
      <button
        type="button"
        onClick={() => {
          void onSync();
        }}
        disabled={running}
        className="rounded border border-border bg-bg px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-text-muted hover:bg-surface hover:text-text-primary disabled:opacity-50"
      >
        {running ? '…' : 'Sync'}
      </button>
      {pipeline && pipeline.totalPendingImplemented > 0 && (
        <Link
          href="/admin/pipeline"
          className="rounded border border-warning/40 bg-warning/10 px-2 py-1 font-mono text-[10px] uppercase tracking-wider text-warning hover:bg-warning/20"
          title="Pending post-sync processing — open /admin/pipeline"
        >
          {pipeline.totalPendingImplemented} pending →
        </Link>
      )}
      {message && (
        <span role="alert" className="font-mono text-[10px] text-danger" aria-live="polite">
          {message}
        </span>
      )}
    </div>
  );
}
