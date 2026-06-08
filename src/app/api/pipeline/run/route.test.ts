/**
 * Schema tests for POST /api/pipeline/run (ADR-038).
 *
 * Pins the request boundary so the route handler can trust `{ stage,
 * batchSize? }` before acquiring the lock or touching the worker.
 */
import { describe, expect, it } from 'vitest';

import { CANONICAL_PIPELINE_STAGES } from '@/lib/pipeline/stages';

import { pipelineRunRequestSchema } from './route';

describe('pipelineRunRequestSchema', () => {
  it('accepts every canonical stage', () => {
    for (const stage of CANONICAL_PIPELINE_STAGES) {
      const parsed = pipelineRunRequestSchema.parse({ stage });
      expect(parsed.stage).toBe(stage);
    }
  });

  it('accepts an optional batchSize override', () => {
    const parsed = pipelineRunRequestSchema.parse({ stage: 'parse', batchSize: 10 });
    expect(parsed.batchSize).toBe(10);
  });

  it('rejects missing stage', () => {
    expect(() => pipelineRunRequestSchema.parse({})).toThrow();
  });

  it('rejects unknown stage', () => {
    expect(() => pipelineRunRequestSchema.parse({ stage: 'mystery' })).toThrow();
  });

  it('rejects "all" — the FE iterates stages one by one (ADR-038)', () => {
    expect(() => pipelineRunRequestSchema.parse({ stage: 'all' })).toThrow();
  });

  it('rejects non-positive batchSize', () => {
    expect(() => pipelineRunRequestSchema.parse({ stage: 'parse', batchSize: 0 })).toThrow();
    expect(() => pipelineRunRequestSchema.parse({ stage: 'parse', batchSize: -5 })).toThrow();
  });

  it('rejects batchSize > 200 (defensive cap)', () => {
    expect(() => pipelineRunRequestSchema.parse({ stage: 'parse', batchSize: 201 })).toThrow();
  });

  it('strips unknown top-level keys', () => {
    const parsed = pipelineRunRequestSchema.parse({
      stage: 'parse',
      mode: 'turbo',
    } as unknown);
    expect(parsed).not.toHaveProperty('mode');
  });
});
