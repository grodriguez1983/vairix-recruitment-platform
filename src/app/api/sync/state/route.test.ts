/**
 * Tests for the pure aggregator `computeSyncStateResponse` used by
 * GET /api/sync/state. The aggregator computes the "last synced
 * floor" — the oldest `last_synced_at` across all entities — which
 * the FE chip uses as the user-facing freshness signal.
 *
 * Floor semantics matter: a system is "fresh up to T" only if every
 * entity reached T. If candidates synced 5 min ago but files synced
 * 2 hours ago, the platform is fresh as of 2 hours ago.
 */
import { describe, expect, it } from 'vitest';

import { CANONICAL_ENTITY_ORDER } from '@/lib/sync/orchestration';

import { computeSyncStateResponse, type SyncStateRow } from './route';

function row(overrides: Partial<SyncStateRow> & { entity: string }): SyncStateRow {
  return {
    entity: overrides.entity,
    last_synced_at: overrides.last_synced_at ?? null,
    last_run_status: overrides.last_run_status ?? null,
    last_run_started: overrides.last_run_started ?? null,
    last_run_finished: overrides.last_run_finished ?? null,
    last_run_error: overrides.last_run_error ?? null,
  };
}

describe('computeSyncStateResponse', () => {
  it('orders states by canonical entity order regardless of input order', () => {
    const reversed = [...CANONICAL_ENTITY_ORDER].reverse().map((e) => row({ entity: e }));
    const out = computeSyncStateResponse(reversed);
    expect(out.states.map((s) => s.entity)).toEqual([...CANONICAL_ENTITY_ORDER]);
  });

  it('returns the minimum (oldest) last_synced_at as the floor', () => {
    const rows = [
      row({ entity: 'stages', last_synced_at: '2026-06-05T10:00:00Z' }),
      row({ entity: 'candidates', last_synced_at: '2026-06-05T08:00:00Z' }),
      row({ entity: 'files', last_synced_at: '2026-06-05T12:00:00Z' }),
    ];
    expect(computeSyncStateResponse(rows).lastSyncedAtFloor).toBe('2026-06-05T08:00:00Z');
  });

  it('returns null floor when any entity has never synced', () => {
    // A never-synced entity defines the floor as "unknown / never" —
    // do not paper over by ignoring nulls; the chip should signal
    // "not fully synced yet" honestly.
    const rows = [
      row({ entity: 'stages', last_synced_at: '2026-06-05T10:00:00Z' }),
      row({ entity: 'candidates', last_synced_at: null }),
    ];
    expect(computeSyncStateResponse(rows).lastSyncedAtFloor).toBeNull();
  });

  it('returns null floor on empty input', () => {
    expect(computeSyncStateResponse([]).lastSyncedAtFloor).toBeNull();
  });

  it('drops entities not in the canonical order (defensive)', () => {
    const rows = [
      row({ entity: 'stages', last_synced_at: '2026-06-05T10:00:00Z' }),
      row({ entity: 'mystery', last_synced_at: '2026-06-05T08:00:00Z' }),
    ];
    const out = computeSyncStateResponse(rows);
    expect(out.states.map((s) => s.entity)).not.toContain('mystery');
    expect(out.lastSyncedAtFloor).toBe('2026-06-05T10:00:00Z');
  });

  it('exposes per-entity status fields verbatim', () => {
    const rows = [
      row({
        entity: 'candidates',
        last_synced_at: '2026-06-05T10:00:00Z',
        last_run_status: 'running',
        last_run_started: '2026-06-05T10:05:00Z',
        last_run_error: null,
      }),
    ];
    const out = computeSyncStateResponse(rows);
    const candidates = out.states.find((s) => s.entity === 'candidates');
    expect(candidates?.last_run_status).toBe('running');
    expect(candidates?.last_run_started).toBe('2026-06-05T10:05:00Z');
  });
});
