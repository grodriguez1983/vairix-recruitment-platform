/**
 * GET /api/pipeline/state — admin-gated read for the pipeline page
 * + the header chip badge (ADR-038).
 *
 * Joins `pipeline_state` (lock + last-run snapshot) with on-the-fly
 * pending counts per stage. The aggregator is pure and exported so
 * the response shape is unit-tested without standing up a DB.
 */
import { createClient as createServiceClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { getAuthUser } from '@/lib/auth/require';
import { countPendingPerStage } from '@/lib/pipeline/pending';
import {
  CANONICAL_PIPELINE_STAGES,
  PIPELINE_STAGE_META,
  type PipelineStage,
} from '@/lib/pipeline/stages';

export interface PipelineRunStateRow {
  stage: string;
  last_run_status: string | null;
  last_run_started: string | null;
  last_run_finished: string | null;
  last_run_error: string | null;
  last_synced_at: string | null;
  records_processed: number;
}

export type PendingCountsInput = Record<PipelineStage, number>;

export interface PipelineStageView {
  stage: PipelineStage;
  pending: number;
  implemented: boolean;
  essential: boolean;
  costPerRecordUsd: number;
  totalCostUsd: number;
  last_run_status: string | null;
  last_run_started: string | null;
  last_run_finished: string | null;
  last_run_error: string | null;
  last_synced_at: string | null;
  records_processed: number;
}

export interface PipelineStateResponse {
  stages: PipelineStageView[];
  /** Sum of pending across stages that are BOTH essential AND
   *  implemented — the header chip uses this to decide whether to
   *  surface a "N pending → /admin/pipeline" link after a sync.
   *  Non-essential stages (embeddings) never contribute, even when
   *  their pending count is genuinely large, because the recruiter's
   *  matching workflow doesn't depend on them. */
  totalPendingEssential: number;
}

const CANONICAL_INDEX: ReadonlyMap<string, number> = new Map(
  CANONICAL_PIPELINE_STAGES.map((s, i) => [s, i] as const),
);

function isPipelineStage(v: string): v is PipelineStage {
  return CANONICAL_INDEX.has(v);
}

export function computePipelineStateResponse(
  rows: readonly PipelineRunStateRow[],
  counts: PendingCountsInput,
): PipelineStateResponse {
  const known = rows.filter((r) => isPipelineStage(r.stage));
  const ordered = [...known].sort(
    (a, b) => (CANONICAL_INDEX.get(a.stage) ?? 0) - (CANONICAL_INDEX.get(b.stage) ?? 0),
  );

  const stages: PipelineStageView[] = ordered.map((r) => {
    const stage = r.stage as PipelineStage;
    const meta = PIPELINE_STAGE_META[stage];
    const pending = counts[stage];
    return {
      stage,
      pending,
      implemented: meta.implemented,
      essential: meta.essential,
      costPerRecordUsd: meta.costPerRecordUsd,
      totalCostUsd: meta.costPerRecordUsd * pending,
      last_run_status: r.last_run_status,
      last_run_started: r.last_run_started,
      last_run_finished: r.last_run_finished,
      last_run_error: r.last_run_error,
      last_synced_at: r.last_synced_at,
      records_processed: r.records_processed,
    };
  });

  // RED stub: identical to the old totalPendingImplemented (counts
  // implemented stages regardless of essential). [GREEN] tightens to
  // essential AND implemented so embeddings stop padding the chip.
  const totalPendingEssential = stages.reduce((acc, s) => acc + (s.implemented ? s.pending : 0), 0);

  return { stages, totalPendingEssential };
}

function readEnvOrThrow(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) throw new Error(`missing required env var: ${name}`);
  return v;
}

export async function GET(): Promise<NextResponse> {
  const auth = await getAuthUser();
  if (!auth) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (auth.role !== 'admin') {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  // Service role: the pending counters hit tables under RLS, and we
  // also want to read pipeline_state which is admin-only. Using the
  // service client here keeps both paths uniform and avoids
  // proliferating per-table SECURITY DEFINER views.
  let db;
  try {
    db = createServiceClient(
      readEnvOrThrow('NEXT_PUBLIC_SUPABASE_URL'),
      readEnvOrThrow('SUPABASE_SECRET_KEY'),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: 'configuration_error', message }, { status: 500 });
  }

  const { data: stateRows, error: stateErr } = await db
    .from('pipeline_state')
    .select(
      'stage, last_run_status, last_run_started, last_run_finished, last_run_error, last_synced_at, records_processed',
    );
  if (stateErr) {
    return NextResponse.json(
      { error: 'pipeline_state_read_failed', message: stateErr.message },
      { status: 500 },
    );
  }

  let counts;
  try {
    counts = await countPendingPerStage(db);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: 'pending_count_failed', message }, { status: 500 });
  }

  return NextResponse.json(
    computePipelineStateResponse((stateRows ?? []) as PipelineRunStateRow[], counts),
    { status: 200, headers: { 'Cache-Control': 'no-store' } },
  );
}
