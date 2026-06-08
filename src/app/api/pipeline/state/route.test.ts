/**
 * Tests for the pure aggregator `computePipelineStateResponse` used
 * by GET /api/pipeline/state. Verifies canonical ordering, cost
 * computation, and the `implemented` flag passthrough.
 */
import { describe, expect, it } from 'vitest';

import { CANONICAL_PIPELINE_STAGES, PIPELINE_STAGE_META } from '@/lib/pipeline/stages';

import {
  computePipelineStateResponse,
  type PipelineRunStateRow,
  type PendingCountsInput,
} from './route';

function row(overrides: Partial<PipelineRunStateRow> & { stage: string }): PipelineRunStateRow {
  return {
    stage: overrides.stage,
    last_run_status: overrides.last_run_status ?? null,
    last_run_started: overrides.last_run_started ?? null,
    last_run_finished: overrides.last_run_finished ?? null,
    last_run_error: overrides.last_run_error ?? null,
    last_synced_at: overrides.last_synced_at ?? null,
    records_processed: overrides.records_processed ?? 0,
  };
}

const ZERO_COUNTS: PendingCountsInput = {
  parse: 0,
  extract: 0,
  'embed-cv': 0,
  'embed-profiles': 0,
  'embed-notes': 0,
  'embed-evaluations': 0,
};

describe('computePipelineStateResponse', () => {
  it('emits stages in canonical order regardless of input order', () => {
    const reversed = [...CANONICAL_PIPELINE_STAGES].reverse().map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(reversed, ZERO_COUNTS);
    expect(out.stages.map((s) => s.stage)).toEqual([...CANONICAL_PIPELINE_STAGES]);
  });

  it('joins pending counts onto each stage row', () => {
    const counts: PendingCountsInput = { ...ZERO_COUNTS, parse: 12, extract: 5 };
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, counts);
    const parse = out.stages.find((s) => s.stage === 'parse');
    const extract = out.stages.find((s) => s.stage === 'extract');
    expect(parse?.pending).toBe(12);
    expect(extract?.pending).toBe(5);
  });

  it('computes total cost = pending * costPerRecordUsd per stage', () => {
    // extract: 100 × $0.001 = $0.10
    const counts: PendingCountsInput = { ...ZERO_COUNTS, extract: 100 };
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, counts);
    const extract = out.stages.find((s) => s.stage === 'extract');
    expect(extract?.totalCostUsd).toBeCloseTo(0.1, 4);
  });

  it('reports cost 0 for parse regardless of pending count', () => {
    const counts: PendingCountsInput = { ...ZERO_COUNTS, parse: 5000 };
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, counts);
    expect(out.stages.find((s) => s.stage === 'parse')?.totalCostUsd).toBe(0);
  });

  it('exposes the `implemented` flag verbatim from the registry', () => {
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, ZERO_COUNTS);
    // Mirror the registry's truth so this test stays correct when
    // stages flip implemented true/false in future commits.
    for (const view of out.stages) {
      expect(view.implemented).toBe(PIPELINE_STAGE_META[view.stage].implemented);
    }
  });

  it('totalPendingEssential sums pending across essential AND implemented stages only', () => {
    // 10 pending in every stage; total should equal 10 × #essential-and-implemented
    // (which today = 2: parse + extract). Embed-* contribute 0 by
    // design — the recruiter's matching workflow never touches the
    // embeddings table, so their counts must not pad the header chip.
    const counts = Object.fromEntries(
      CANONICAL_PIPELINE_STAGES.map((s) => [s, 10] as const),
    ) as PendingCountsInput;
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, counts);
    const eligible = CANONICAL_PIPELINE_STAGES.filter(
      (s) => PIPELINE_STAGE_META[s].essential && PIPELINE_STAGE_META[s].implemented,
    ).length;
    expect(out.totalPendingEssential).toBe(10 * eligible);
  });

  it('exposes the `essential` flag verbatim from the registry on each view', () => {
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, ZERO_COUNTS);
    for (const view of out.stages) {
      expect(view.essential).toBe(PIPELINE_STAGE_META[view.stage].essential);
    }
  });

  it('non-essential stage pending NEVER contributes to totalPendingEssential', () => {
    // Pathological: pile pending only on embed-* (optional) — the
    // header chip should still report 0 so no one thinks there is
    // matching work pending.
    const counts: PendingCountsInput = {
      ...ZERO_COUNTS,
      'embed-cv': 8900,
      'embed-profiles': 8900,
      'embed-notes': 8900,
      'embed-evaluations': 8900,
    };
    const rows = CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s }));
    const out = computePipelineStateResponse(rows, counts);
    expect(out.totalPendingEssential).toBe(0);
  });

  it('drops stages not in the registry (defensive)', () => {
    const rows = [
      ...CANONICAL_PIPELINE_STAGES.map((s) => row({ stage: s })),
      row({ stage: 'mystery' }),
    ];
    const out = computePipelineStateResponse(rows, ZERO_COUNTS);
    expect(out.stages.map((s) => s.stage)).not.toContain('mystery');
  });
});
