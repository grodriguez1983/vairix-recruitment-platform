/**
 * Adversarial tests for the POST /api/sync/trigger request schema.
 *
 * Exercises the Zod boundary so the route handler can trust its
 * parsed `{ entity }` before touching the lock or Teamtailor.
 *
 * Route-integration concerns (auth, lock_busy, fatal sync errors)
 * are covered by the runtime helpers (`runIncremental`, `acquireLock`)
 * already tested in `src/lib/sync/`.
 */
import { describe, expect, it } from 'vitest';

import { CANONICAL_ENTITY_ORDER } from '@/lib/sync/orchestration';

import { syncTriggerRequestSchema } from './route';

describe('syncTriggerRequestSchema', () => {
  it('accepts every entity in the canonical order', () => {
    for (const entity of CANONICAL_ENTITY_ORDER) {
      const parsed = syncTriggerRequestSchema.parse({ entity });
      expect(parsed.entity).toBe(entity);
    }
  });

  it('rejects a missing entity', () => {
    expect(() => syncTriggerRequestSchema.parse({})).toThrow();
  });

  it('rejects an unknown entity', () => {
    expect(() => syncTriggerRequestSchema.parse({ entity: 'unknown' })).toThrow();
    expect(() => syncTriggerRequestSchema.parse({ entity: '' })).toThrow();
  });

  it('rejects "all" — the FE iterates entities one by one (ADR-037)', () => {
    // The trigger is single-entity by design: the FE orchestrates the
    // canonical iteration so each POST fits in the Vercel timeout.
    expect(() => syncTriggerRequestSchema.parse({ entity: 'all' })).toThrow();
  });

  it('rejects non-string entity', () => {
    expect(() => syncTriggerRequestSchema.parse({ entity: 42 })).toThrow();
    expect(() => syncTriggerRequestSchema.parse({ entity: null })).toThrow();
  });

  it('strips unknown top-level keys', () => {
    const parsed = syncTriggerRequestSchema.parse({
      entity: 'stages',
      maxRecords: 100,
    } as unknown);
    expect(parsed).not.toHaveProperty('maxRecords');
  });
});
