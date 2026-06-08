/**
 * Pipeline runner for the `extract` stage (ADR-038 phase 2).
 *
 * Wraps `runCvExtractions` with the same wiring the CLI
 * (`src/scripts/extract-cvs.ts`) does: OpenAI provider, skills
 * catalog snapshot, derivation deps for experiences + languages. The
 * deps factory mirrors the CLI verbatim so behavior is identical —
 * any future refactor should hoist it into a shared helper.
 *
 * Pending count: uses `listPendingExtractions` (already filters by
 * `(model, prompt_version)` + dedupes by content_hash). Counts via
 * `.length` on a high-limit fetch — fine for the current DB size
 * (<10k pending). If pending grows past ~5k a `select count(*)`
 * variant should be added.
 *
 * Cost: ~$0.001 per CV with gpt-4o-mini (rough, ADR-038).
 *
 * Each call to `runExtractBatch` processes up to `batchSize` rows
 * and returns; the FE iterates until `remaining=0`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { deriveExperiences, type DeriveExperiencesDeps } from '../cv/extraction/derive-experiences';
import { deriveLanguages, type DeriveLanguagesDeps } from '../cv/extraction/derive-languages';
import { listPendingExtractions } from '../cv/extraction/list-pending';
import { createOpenAiExtractionProvider } from '../cv/extraction/providers/openai-extractor';
import type { ExtractionProvider } from '../cv/extraction/provider';
import type { ExtractionResult, SourceVariant } from '../cv/extraction/types';
import { runCvExtractions, type CvExtractionWorkerDeps } from '../cv/extraction/worker';
import { loadCatalogSnapshot } from '../skills/catalog-loader';

export interface RunExtractBatchResult {
  processed: number;
  errored: number;
  remaining: number;
}

function buildDeriveLanguagesDeps(db: SupabaseClient): DeriveLanguagesDeps {
  return {
    loadExtraction: async (id) => {
      const { data, error } = await db
        .from('candidate_extractions')
        .select('candidate_id, raw_output')
        .eq('id', id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (data === null) return null;
      return {
        candidate_id: data.candidate_id as string,
        raw_output: data.raw_output as ExtractionResult,
      };
    },
    hasExistingLanguages: async (extractionId) => {
      const { data, error } = await db
        .from('candidate_languages')
        .select('id')
        .eq('extraction_id', extractionId)
        .limit(1);
      if (error) throw new Error(error.message);
      return (data ?? []).length > 0;
    },
    insertLanguages: async (rows) => {
      if (rows.length === 0) return 0;
      const { data, error } = await db
        .from('candidate_languages')
        .insert(
          rows.map((r) => ({
            candidate_id: r.candidate_id,
            extraction_id: r.extraction_id,
            name: r.name,
            level: r.level,
          })),
        )
        .select('id');
      if (error) throw new Error(error.message);
      return (data ?? []).length;
    },
  };
}

function buildDeriveDeps(db: SupabaseClient): DeriveExperiencesDeps {
  return {
    loadExtraction: async (id) => {
      const { data, error } = await db
        .from('candidate_extractions')
        .select('candidate_id, source_variant, raw_output')
        .eq('id', id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (data === null) return null;
      return {
        candidate_id: data.candidate_id as string,
        source_variant: data.source_variant as SourceVariant,
        raw_output: data.raw_output as ExtractionResult,
      };
    },
    loadCatalog: () => loadCatalogSnapshot(db),
    hasExistingExperiences: async (extractionId) => {
      const { data, error } = await db
        .from('candidate_experiences')
        .select('id')
        .eq('extraction_id', extractionId)
        .limit(1);
      if (error) throw new Error(error.message);
      return (data ?? []).length > 0;
    },
    insertExperiences: async (rows) => {
      if (rows.length === 0) return [];
      const payload = rows.map((r) => ({
        candidate_id: r.candidate_id,
        extraction_id: r.extraction_id,
        source_variant: r.source_variant,
        kind: r.kind,
        company: r.company,
        title: r.title,
        start_date: r.start_date,
        end_date: r.end_date,
        description: r.description,
      }));
      const { data, error } = await db
        .from('candidate_experiences')
        .insert(payload)
        .select('id, extraction_id, company, kind, start_date');
      if (error || !data) throw new Error(error?.message ?? 'insertExperiences returned no rows');
      if (data.length !== rows.length) {
        throw new Error(`insertExperiences: expected ${rows.length} rows, got ${data.length}`);
      }
      return data.map((d, i) => ({ temp_key: rows[i]!.temp_key, id: d.id as string }));
    },
    insertExperienceSkills: async (rows) => {
      if (rows.length === 0) return;
      const payload = rows.map((r) => ({
        experience_id: r.experience_id,
        skill_raw: r.skill_raw,
        skill_id: r.skill_id,
        resolved_at: r.resolved_at,
      }));
      const { error } = await db.from('experience_skills').insert(payload);
      if (error) throw new Error(error.message);
    },
  };
}

function buildExtractionDeps(
  db: SupabaseClient,
  provider: ExtractionProvider,
): CvExtractionWorkerDeps {
  return {
    listPending: (limit) =>
      listPendingExtractions(db, {
        model: provider.model,
        promptVersion: provider.promptVersion,
        limit,
      }),
    extractionExistsByHash: async (hash) => {
      const { data, error } = await db
        .from('candidate_extractions')
        .select('id')
        .eq('content_hash', hash)
        .maybeSingle();
      if (error && error.code !== 'PGRST116') throw new Error(error.message);
      return data !== null;
    },
    insertExtraction: async (row) => {
      const { data, error } = await db
        .from('candidate_extractions')
        .insert({
          candidate_id: row.candidate_id,
          file_id: row.file_id,
          source_variant: row.source_variant,
          model: row.model,
          prompt_version: row.prompt_version,
          content_hash: row.content_hash,
          raw_output: row.raw_output,
        })
        .select('id')
        .single();
      if (error || !data) throw new Error(error?.message ?? 'insertExtraction returned no row');
      return { id: data.id as string };
    },
    logRowError: async (input) => {
      const { error } = await db.from('sync_errors').insert({
        entity: input.entity,
        teamtailor_id: input.entity_id,
        error_message: input.message,
        run_started_at: new Date().toISOString(),
      });
      if (error) throw new Error(error.message);
    },
    deriveExperiences: (extractionId) => deriveExperiences(extractionId, buildDeriveDeps(db)),
    deriveLanguages: (extractionId) => deriveLanguages(extractionId, buildDeriveLanguagesDeps(db)),
    deleteStaleSiblings: async ({ file_id, model: m, prompt_version, current_hash }) => {
      const { data, error } = await db
        .from('candidate_extractions')
        .delete()
        .eq('file_id', file_id)
        .eq('model', m)
        .eq('prompt_version', prompt_version)
        .neq('content_hash', current_hash)
        .select('id');
      if (error) throw new Error(error.message);
      return { deleted: (data ?? []).length };
    },
    provider,
  };
}

function getProvider(): ExtractionProvider {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey.length === 0) {
    throw new Error('OPENAI_API_KEY missing');
  }
  const model = process.env.OPENAI_EXTRACTION_MODEL ?? 'gpt-4o-mini';
  return createOpenAiExtractionProvider({ apiKey, model });
}

export async function countPendingExtract(db: SupabaseClient): Promise<number> {
  // Cheap approximation: `files with parsed_text` minus `distinct
  // file_id in candidate_extractions for (current model, prompt
  // version)`. Doesn't catch stale-hash extractions (those still
  // count as "extracted" here even though the worker would
  // re-extract them when the content changed). Trade-off accepted to
  // avoid bottle-necking the state endpoint on a 10k-row fetch — the
  // real run is still correct because the worker re-evaluates per row.
  const provider = getProvider();
  const [parsedRes, extractedRes] = await Promise.all([
    db
      .from('files')
      .select('id', { count: 'exact', head: true })
      .is('deleted_at', null)
      .not('parsed_text', 'is', null),
    db
      .from('candidate_extractions')
      .select('file_id', { count: 'exact', head: true })
      .eq('model', provider.model)
      .eq('prompt_version', provider.promptVersion),
  ]);
  if (parsedRes.error) throw new Error(`countPendingExtract files: ${parsedRes.error.message}`);
  if (extractedRes.error) {
    throw new Error(`countPendingExtract extractions: ${extractedRes.error.message}`);
  }
  return Math.max(0, (parsedRes.count ?? 0) - (extractedRes.count ?? 0));
}

export async function runExtractBatch(
  db: SupabaseClient,
  options: { batchSize: number },
): Promise<RunExtractBatchResult> {
  const provider = getProvider();
  const stats = await runCvExtractions(buildExtractionDeps(db, provider), {
    batchSize: options.batchSize,
  });
  const remaining = await countPendingExtract(db);
  return {
    processed: stats.processed,
    errored: stats.errored + stats.derivationErrored,
    remaining,
  };
}
