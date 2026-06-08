/**
 * Per-stage lock over `pipeline_state` (ADR-038).
 *
 * Mirrors `src/lib/sync/lock.ts` semantics verbatim — conditional
 * UPDATE that flips status→'running' iff the row is not in an active
 * run or the active run is stale. Kept as a separate file so the two
 * concerns don't cross-import; if drift becomes a maintenance burden
 * we'd parameterize a generic lock by table name.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { PipelineError, PipelineLockBusyError, UnknownStageError } from './errors';

export interface PipelineStateRow {
  stage: string;
  lastRunStatus: 'idle' | 'running' | 'success' | 'error' | null;
  lastRunStartedAt: string | null;
  lastRunFinishedAt: string | null;
  lastSyncedAt: string | null;
  recordsProcessed: number;
  staleTimeoutMinutes: number;
}

interface DbRow {
  stage: string;
  last_run_status: string | null;
  last_run_started: string | null;
  last_run_finished: string | null;
  last_synced_at: string | null;
  records_processed: number;
  stale_timeout_minutes: number;
}

function toRow(r: DbRow): PipelineStateRow {
  return {
    stage: r.stage,
    lastRunStatus: (r.last_run_status as PipelineStateRow['lastRunStatus']) ?? null,
    lastRunStartedAt: r.last_run_started,
    lastRunFinishedAt: r.last_run_finished,
    lastSyncedAt: r.last_synced_at,
    recordsProcessed: r.records_processed,
    staleTimeoutMinutes: r.stale_timeout_minutes,
  };
}

export async function acquirePipelineLock(
  db: SupabaseClient,
  stage: string,
  opts?: { now?: () => number },
): Promise<PipelineStateRow> {
  const nowMs = (opts?.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();

  const { data: existing, error: readErr } = await db
    .from('pipeline_state')
    .select('stale_timeout_minutes, last_run_status, last_run_started')
    .eq('stage', stage)
    .maybeSingle();

  if (readErr) {
    throw new PipelineError('failed to read pipeline_state', { stage, cause: readErr.message });
  }
  if (!existing) throw new UnknownStageError(stage);

  const staleMinutes = existing.stale_timeout_minutes ?? 60;
  const staleIso = new Date(nowMs - staleMinutes * 60_000).toISOString();

  const { data: updated, error: updErr } = await db
    .from('pipeline_state')
    .update({
      last_run_status: 'running',
      last_run_started: nowIso,
      last_run_finished: null,
      last_run_error: null,
    })
    .eq('stage', stage)
    .or(`last_run_status.neq.running,last_run_started.lt.${staleIso}`)
    .select(
      'stage, last_run_status, last_run_started, last_run_finished, last_synced_at, records_processed, stale_timeout_minutes',
    )
    .maybeSingle();

  if (updErr) {
    throw new PipelineError('failed to acquire pipeline lock', {
      stage,
      cause: updErr.message,
    });
  }
  if (!updated) {
    throw new PipelineLockBusyError(stage, existing.last_run_started ?? 'unknown', {
      staleTimeoutMinutes: staleMinutes,
    });
  }
  return toRow(updated as DbRow);
}

export type PipelineReleaseOutcome =
  | { status: 'success'; recordsProcessed: number }
  | { status: 'error'; error: string };

export async function releasePipelineLock(
  db: SupabaseClient,
  stage: string,
  outcome: PipelineReleaseOutcome,
  opts?: { now?: () => number },
): Promise<void> {
  const nowMs = (opts?.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();

  const patch: Record<string, unknown> = {
    last_run_finished: nowIso,
    last_run_status: outcome.status,
  };
  if (outcome.status === 'success') {
    patch.last_synced_at = nowIso;
    patch.records_processed = outcome.recordsProcessed;
    patch.last_run_error = null;
  } else {
    patch.last_run_error = outcome.error;
  }

  const { error } = await db.from('pipeline_state').update(patch).eq('stage', stage);
  if (error) {
    throw new PipelineError('failed to release pipeline lock', { stage, cause: error.message });
  }
}
