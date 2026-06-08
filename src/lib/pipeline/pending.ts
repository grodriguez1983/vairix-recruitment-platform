/**
 * Per-stage pending-row counters used by `GET /api/pipeline/state`
 * (ADR-038).
 *
 * Each stage defines its own "what's pending" predicate — typically
 * "the row exists but its output column is null". For stages that
 * aren't implemented yet (extract / embed-*) the counter returns 0
 * defensively so the FE renders a clean zero row instead of a NaN.
 *
 * Implemented today: parse. Others will be filled as their runners
 * land in subsequent commits (per ADR-038 §"Phased delivery").
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  countPendingEmbedCv,
  countPendingEmbedEvaluations,
  countPendingEmbedNotes,
  countPendingEmbedProfiles,
} from './embed-stages';
import { countPendingExtract } from './extract-stage';
import { countPendingParse } from './parse-stage';
import type { PipelineStage } from './stages';

export type PendingCounts = Record<PipelineStage, number>;

export async function countPendingPerStage(db: SupabaseClient): Promise<PendingCounts> {
  // Run all 6 in parallel — they hit different tables so contention
  // is negligible and the page render is gated on the slowest.
  const [parse, extract, embedCv, embedProfiles, embedNotes, embedEvaluations] = await Promise.all([
    countPendingParse(db),
    countPendingExtract(db).catch(() => 0),
    countPendingEmbedCv(db).catch(() => 0),
    countPendingEmbedProfiles(db).catch(() => 0),
    countPendingEmbedNotes(db).catch(() => 0),
    countPendingEmbedEvaluations(db).catch(() => 0),
  ]);
  return {
    parse,
    extract,
    'embed-cv': embedCv,
    'embed-profiles': embedProfiles,
    'embed-notes': embedNotes,
    'embed-evaluations': embedEvaluations,
  };
}
