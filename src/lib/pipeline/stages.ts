/**
 * Canonical pipeline stage registry (ADR-038).
 *
 * Adding a new stage = adding an entry here AND a `RunBatch` impl in
 * `run-stage.ts`. The FE iterates the canonical order on "Run all
 * pending"; per-stage runs hit one stage at a time.
 *
 * Cost estimates are rough order-of-magnitude figures used only for
 * the UI confirmation modal — the real billing comes from the LLM
 * provider invoices. Source: OpenAI pricing as of 2026-06 (gpt-4o-mini
 * ~$0.15/1M input tokens; text-embedding-3-small ~$0.02/1M tokens).
 * Bumping a model bumps the constant.
 */
export const CANONICAL_PIPELINE_STAGES = [
  'parse',
  'extract',
  'embed-cv',
  'embed-profiles',
  'embed-notes',
  'embed-evaluations',
] as const;

export type PipelineStage = (typeof CANONICAL_PIPELINE_STAGES)[number];

export interface PipelineStageMeta {
  /** Approx USD cost per processed record. 0 = no LLM call. */
  costPerRecordUsd: number;
  /** Default batch size — tuned to fit comfortably in the Vercel timeout. */
  defaultBatchSize: number;
  /** Whether the FE has a running implementation today (vs. roadmap stub). */
  implemented: boolean;
  /** Whether this stage is required for the matching pipeline (parse +
   *  extract feed `experience_skills`). Embeddings are optional —
   *  they only feed semantic search + FTS rescue (ADR-016), not the
   *  ranker itself. The pipeline page default-hides optional stages
   *  so a recruiter with 8900 candidates without embeddings doesn't
   *  see what looks like 8900 units of pending work. */
  essential: boolean;
}

// RED stub: all stages flagged optional so the parse/extract pin tests
// fail. [GREEN] flips parse + extract to essential: true.
export const PIPELINE_STAGE_META: Record<PipelineStage, PipelineStageMeta> = {
  parse: { costPerRecordUsd: 0, defaultBatchSize: 50, implemented: true, essential: false },
  extract: { costPerRecordUsd: 0.001, defaultBatchSize: 10, implemented: true, essential: false },
  'embed-cv': {
    costPerRecordUsd: 0.0001,
    defaultBatchSize: 30,
    implemented: true,
    essential: false,
  },
  'embed-profiles': {
    costPerRecordUsd: 0.0001,
    defaultBatchSize: 50,
    implemented: true,
    essential: false,
  },
  'embed-notes': {
    costPerRecordUsd: 0.0001,
    defaultBatchSize: 50,
    implemented: true,
    essential: false,
  },
  'embed-evaluations': {
    costPerRecordUsd: 0.0001,
    defaultBatchSize: 50,
    implemented: true,
    essential: false,
  },
};

export function isPipelineStage(v: unknown): v is PipelineStage {
  return typeof v === 'string' && (CANONICAL_PIPELINE_STAGES as readonly string[]).includes(v);
}
