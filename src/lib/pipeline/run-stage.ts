/**
 * Generic per-stage runner (ADR-038).
 *
 * Acquires the per-stage lock, dispatches to the right `runBatch`
 * implementation, releases the lock with the right outcome.
 *
 * Phase 1 (this commit): only `parse` has a real implementation.
 * Other stages throw a typed `NotImplementedYet` so the route handler
 * can map it to 501 and the FE can grey them out without crashing.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  runEmbedCvBatch,
  runEmbedEvaluationsBatch,
  runEmbedNotesBatch,
  runEmbedProfilesBatch,
  type RunEmbedBatchResult,
} from './embed-stages';
import { PipelineError } from './errors';
import { runExtractBatch, type RunExtractBatchResult } from './extract-stage';
import { acquirePipelineLock, releasePipelineLock } from './lock';
import { runParseBatch, type RunParseBatchResult } from './parse-stage';
import { PIPELINE_STAGE_META, type PipelineStage } from './stages';

export class NotImplementedYet extends PipelineError {
  constructor(stage: string) {
    super(`pipeline stage "${stage}" has no runner yet`, { stage });
    this.name = 'NotImplementedYet';
  }
}

export interface RunStageResult {
  stage: PipelineStage;
  processed: number;
  errored: number;
  /** Pending rows AFTER the batch (so the FE knows whether to loop). */
  remaining: number;
}

type BatchResult = RunParseBatchResult | RunExtractBatchResult | RunEmbedBatchResult;

async function dispatch(
  stage: PipelineStage,
  db: SupabaseClient,
  batchSize: number,
): Promise<BatchResult> {
  switch (stage) {
    case 'parse':
      return runParseBatch(db, { batchSize });
    case 'extract':
      return runExtractBatch(db, { batchSize });
    case 'embed-cv':
      return runEmbedCvBatch(db);
    case 'embed-profiles':
      return runEmbedProfilesBatch(db);
    case 'embed-notes':
      return runEmbedNotesBatch(db);
    case 'embed-evaluations':
      return runEmbedEvaluationsBatch(db);
  }
}

export async function runPipelineStage(
  db: SupabaseClient,
  stage: PipelineStage,
  options?: { batchSize?: number },
): Promise<RunStageResult> {
  const batchSize = options?.batchSize ?? PIPELINE_STAGE_META[stage].defaultBatchSize;

  await acquirePipelineLock(db, stage);
  try {
    const out = await dispatch(stage, db, batchSize);
    await releasePipelineLock(db, stage, {
      status: 'success',
      recordsProcessed: out.processed,
    });
    return {
      stage,
      processed: out.processed,
      errored: out.errored,
      remaining: out.remaining,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await releasePipelineLock(db, stage, { status: 'error', error: msg });
    throw e;
  }
}
