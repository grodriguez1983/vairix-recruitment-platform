/**
 * Pipeline runners for the four embedding stages
 * (ADR-038 phase 2): cv, profiles, notes, evaluations.
 *
 * Each wraps one of the existing `runX Embeddings` workers. The
 * underlying worker iterates ALL candidates (paginated) and
 * regenerates embeddings whose `content_hash` no longer matches the
 * current content — i.e. one `runEmbedXBatch` call drains the queue
 * by design. The FE iteration model still works (one POST → done →
 * `remaining=0` after refresh), it just doesn't get intermediate
 * progress updates within a single embedding stage.
 *
 * Pending count is an APPROXIMATION:
 *   `active_candidates − distinct candidates with embedding for
 *    (source_type, current model)`.
 * Overestimates for stages where the source can be empty (a candidate
 * with no notes legitimately has no notes embedding). The number
 * stays "stuck" at the count of legitimately-empty candidates after
 * a successful drain — documented in the page UI via the cost line.
 * A future ADR can tighten this with handler-specific predicates if
 * the UX feels off.
 *
 * Embeddings table shape: one row per (candidate_id, source_type) with
 * `source_id IS NULL` (ADR-005). Model is recorded; an older-model row
 * is treated as missing for the current model purposes.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { runCvEmbeddings } from '../embeddings/cv-worker';
import { runEvaluationEmbeddings } from '../embeddings/evaluation-worker';
import { runNotesEmbeddings } from '../embeddings/notes-worker';
import { runProfileEmbeddings } from '../embeddings/profile-worker';
import { resolveEmbeddingProvider } from '../embeddings/provider-factory';

type EmbedSourceType = 'cv' | 'profile' | 'notes' | 'evaluation';

export interface RunEmbedBatchResult {
  processed: number;
  errored: number;
  remaining: number;
}

async function countActiveCandidates(db: SupabaseClient): Promise<number> {
  const { count, error } = await db
    .from('candidates')
    .select('id', { count: 'exact', head: true })
    .is('deleted_at', null);
  if (error) throw new Error(`countActiveCandidates failed: ${error.message}`);
  return count ?? 0;
}

async function countEmbedded(db: SupabaseClient, sourceType: EmbedSourceType): Promise<number> {
  // Intentionally NO `model` filter: the embedding worker
  // (`worker-runtime.ts:loadExistingHashes`) and the consumer RPC
  // (`semantic_search_embeddings`) both consider any embedding row with
  // matching `source_type` + `source_id IS NULL` as "existing". Dedup
  // across model bumps is done by `content_hash`, not by `model`. Adding
  // a model filter here made the counter overstate pending by an order
  // of magnitude — e.g. a DB with ~9000 candidates fully embedded under
  // `text-embedding-3-small` looked like ~8900 pending if my fallback
  // default didn't match what was actually stored. See chat 2026-06-05
  // for the diagnosis. Trade-off: content_hash mismatches (CV changed,
  // embedding stale) are NOT detected by this count — the run itself
  // still catches them correctly. If we ever need strict freshness
  // visibility, see option B in that thread.
  const { count, error } = await db
    .from('embeddings')
    .select('candidate_id', { count: 'exact', head: true })
    .eq('source_type', sourceType)
    .is('source_id', null);
  if (error) throw new Error(`countEmbedded(${sourceType}) failed: ${error.message}`);
  return count ?? 0;
}

async function pendingFor(db: SupabaseClient, sourceType: EmbedSourceType): Promise<number> {
  const [active, embedded] = await Promise.all([
    countActiveCandidates(db),
    countEmbedded(db, sourceType),
  ]);
  return Math.max(0, active - embedded);
}

export const countPendingEmbedCv = (db: SupabaseClient): Promise<number> => pendingFor(db, 'cv');
export const countPendingEmbedProfiles = (db: SupabaseClient): Promise<number> =>
  pendingFor(db, 'profile');
export const countPendingEmbedNotes = (db: SupabaseClient): Promise<number> =>
  pendingFor(db, 'notes');
export const countPendingEmbedEvaluations = (db: SupabaseClient): Promise<number> =>
  pendingFor(db, 'evaluation');

async function runEmbed(
  db: SupabaseClient,
  runner: (
    db: SupabaseClient,
    provider: ReturnType<typeof resolveEmbeddingProvider>,
  ) => Promise<{ processed: number; regenerated: number; reused: number; skipped: number }>,
  sourceType: EmbedSourceType,
): Promise<RunEmbedBatchResult> {
  const provider = resolveEmbeddingProvider();
  const stats = await runner(db, provider);
  const remaining = await pendingFor(db, sourceType);
  return { processed: stats.processed, errored: 0, remaining };
}

export const runEmbedCvBatch = (db: SupabaseClient): Promise<RunEmbedBatchResult> =>
  runEmbed(db, runCvEmbeddings, 'cv');
export const runEmbedProfilesBatch = (db: SupabaseClient): Promise<RunEmbedBatchResult> =>
  runEmbed(db, runProfileEmbeddings, 'profile');
export const runEmbedNotesBatch = (db: SupabaseClient): Promise<RunEmbedBatchResult> =>
  runEmbed(db, runNotesEmbeddings, 'notes');
export const runEmbedEvaluationsBatch = (db: SupabaseClient): Promise<RunEmbedBatchResult> =>
  runEmbed(db, runEvaluationEmbeddings, 'evaluation');
