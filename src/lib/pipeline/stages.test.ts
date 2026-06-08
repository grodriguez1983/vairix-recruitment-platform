/**
 * Pins for the pipeline stage registry (ADR-038).
 *
 * The `essential` flag distinguishes stages required for the matching
 * pipeline (parse + extract feed `experience_skills` which the ranker
 * reads) from "optional" stages whose pending counts are real but
 * irrelevant to the recruiter's day-to-day (embeddings serve semantic
 * search + FTS rescue only — see Chronicle mem_f976203b). The page
 * uses this to default-hide the optional ones so the UI doesn't look
 * like it's screaming "8900 pending" at a user who only cares about
 * matching.
 */
import { describe, expect, it } from 'vitest';

import { CANONICAL_PIPELINE_STAGES, PIPELINE_STAGE_META, type PipelineStage } from './stages';

const ESSENTIAL: ReadonlySet<PipelineStage> = new Set(['parse', 'extract']);

describe('PIPELINE_STAGE_META.essential', () => {
  it('marks parse and extract as essential (matching pipeline)', () => {
    expect(PIPELINE_STAGE_META.parse.essential).toBe(true);
    expect(PIPELINE_STAGE_META.extract.essential).toBe(true);
  });

  it('marks all embed-* stages as optional (semantic search only)', () => {
    expect(PIPELINE_STAGE_META['embed-cv'].essential).toBe(false);
    expect(PIPELINE_STAGE_META['embed-profiles'].essential).toBe(false);
    expect(PIPELINE_STAGE_META['embed-notes'].essential).toBe(false);
    expect(PIPELINE_STAGE_META['embed-evaluations'].essential).toBe(false);
  });

  it('exposes essential for every canonical stage (no implicit defaults)', () => {
    for (const stage of CANONICAL_PIPELINE_STAGES) {
      const meta = PIPELINE_STAGE_META[stage];
      expect(typeof meta.essential).toBe('boolean');
      // Cross-check against the pin so a flip in either direction
      // (essential→optional or vice versa) trips the suite.
      expect(meta.essential).toBe(ESSENTIAL.has(stage));
    }
  });
});
