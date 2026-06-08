/**
 * Pipeline runner for the `parse` stage (ADR-038).
 *
 * Thin adapter that wires the service-role Supabase client + the
 * `candidate-cvs` Storage bucket + the lazy-imported parsers into
 * `runCvParseWorker`. Lives in `src/lib/pipeline/` (not `src/lib/cv/`)
 * because its concern is "one bounded batch with lock + remaining
 * count for the FE", not the parser worker itself.
 *
 * Lazy-imports `pdf-parse` and `mammoth` so an API route that only
 * needs `/api/pipeline/state` doesn't pay the cold-start cost.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { BUCKET as CV_BUCKET } from '../cv/downloader';
import { runCvParseWorker } from '../cv/parse-worker';

export interface RunParseBatchResult {
  /** Rows the worker pulled in this batch. */
  processed: number;
  /** Rows whose `parse_error` got set (download fail or parser fail). */
  errored: number;
  /** Remaining `files` rows still pending (computed AFTER the batch). */
  remaining: number;
}

export interface RunParseBatchOptions {
  batchSize: number;
}

export async function countPendingParse(db: SupabaseClient): Promise<number> {
  const { count, error } = await db
    .from('files')
    .select('id', { count: 'exact', head: true })
    .is('deleted_at', null)
    .is('parsed_text', null)
    .is('parse_error', null);
  if (error) {
    throw new Error(`countPendingParse failed: ${error.message}`);
  }
  return count ?? 0;
}

export async function runParseBatch(
  db: SupabaseClient,
  options: RunParseBatchOptions,
): Promise<RunParseBatchResult> {
  const bucket = db.storage.from(CV_BUCKET);

  const [pdfParseMod, mammothMod] = await Promise.all([import('pdf-parse'), import('mammoth')]);
  const pdfParse = (pdfParseMod as { default: (buf: Buffer) => Promise<{ text: string }> }).default;
  const mammoth = mammothMod as {
    extractRawText: (args: { buffer: Buffer }) => Promise<{ value: string }>;
  };

  const result = await runCvParseWorker(
    {
      listPending: async (limit) => {
        const { data, error } = await db
          .from('files')
          .select('id, storage_path, file_type')
          .is('deleted_at', null)
          .is('parsed_text', null)
          .is('parse_error', null)
          .order('created_at', { ascending: true })
          .limit(limit);
        if (error) throw new Error(`listPending failed: ${error.message}`);
        return (data ?? []) as Array<{ id: string; storage_path: string; file_type: string }>;
      },
      download: async (path) => {
        const { data, error } = await bucket.download(path);
        if (error || !data) {
          throw new Error(`download failed for ${path}: ${error?.message ?? 'no data'}`);
        }
        return Buffer.from(await data.arrayBuffer());
      },
      update: async (id, patch) => {
        const { error } = await db.from('files').update(patch).eq('id', id);
        if (error) throw new Error(`update ${id} failed: ${error.message}`);
      },
      parser: {
        parsePdf: (buf) => pdfParse(buf),
        parseDocx: (buf) => mammoth.extractRawText({ buffer: buf }),
      },
    },
    { batchSize: options.batchSize },
  );

  const remaining = await countPendingParse(db);
  return { processed: result.processed, errored: result.errored, remaining };
}
