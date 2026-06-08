/**
 * GET /api/sync/state — admin-gated read of `sync_state` for the
 * header chip and the FE orchestrator (ADR-037).
 *
 * Trust boundary:
 *   1. requireRole('admin') — sync_state RLS is admin-only (008b).
 *   2. SELECT under the user's JWT (RLS-scoped). The admin policy
 *      lets it pass; no service-role here — the secret key is only
 *      used by the trigger to run upserts under bypass.
 *
 * Response shape (consumed by `SyncStatus` in the header):
 *   {
 *     states: {
 *       entity: <canonical>,
 *       last_synced_at, last_run_status, last_run_started,
 *       last_run_finished, last_run_error,
 *     }[],         // ordered by CANONICAL_ENTITY_ORDER
 *     lastSyncedAtFloor: ISO string | null,
 *                  // min(last_synced_at) across entities;
 *                  // null if any entity has never synced.
 *   }
 *
 * The aggregator is exported pure so the response logic is
 * unit-tested without standing up a Supabase client.
 */
import { NextResponse } from 'next/server';

import { getAuthUser } from '@/lib/auth/require';
import { CANONICAL_ENTITY_ORDER } from '@/lib/sync/orchestration';
import { createClient } from '@/lib/supabase/server';

export interface SyncStateRow {
  entity: string;
  last_synced_at: string | null;
  last_run_status: string | null;
  last_run_started: string | null;
  last_run_finished: string | null;
  last_run_error: string | null;
}

export interface SyncStateResponse {
  states: SyncStateRow[];
  lastSyncedAtFloor: string | null;
}

const CANONICAL_INDEX: ReadonlyMap<string, number> = new Map(
  CANONICAL_ENTITY_ORDER.map((e, i) => [e, i] as const),
);

export function computeSyncStateResponse(rows: readonly SyncStateRow[]): SyncStateResponse {
  const known = rows.filter((r) => CANONICAL_INDEX.has(r.entity));
  const ordered = [...known].sort(
    (a, b) => (CANONICAL_INDEX.get(a.entity) ?? 0) - (CANONICAL_INDEX.get(b.entity) ?? 0),
  );

  let floor: string | null = null;
  let anyNull = false;
  for (const r of ordered) {
    if (r.last_synced_at === null) {
      anyNull = true;
      break;
    }
    if (floor === null || r.last_synced_at < floor) {
      floor = r.last_synced_at;
    }
  }

  return {
    states: ordered,
    lastSyncedAtFloor: anyNull || ordered.length === 0 ? null : floor,
  };
}

export async function GET(): Promise<NextResponse> {
  const auth = await getAuthUser();
  if (!auth) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (auth.role !== 'admin') {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const supabase = createClient();
  const { data, error } = await supabase
    .from('sync_state')
    .select(
      'entity, last_synced_at, last_run_status, last_run_started, last_run_finished, last_run_error',
    );
  if (error) {
    return NextResponse.json(
      { error: 'sync_state_read_failed', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json(computeSyncStateResponse((data ?? []) as SyncStateRow[]), {
    status: 200,
    headers: { 'Cache-Control': 'no-store' },
  });
}
