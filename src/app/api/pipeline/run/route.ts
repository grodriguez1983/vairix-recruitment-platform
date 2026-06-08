/**
 * POST /api/pipeline/run — admin-gated single-stage batched runner
 * (ADR-038).
 *
 * Body: `{ stage, batchSize? }`. Runs ONE batch of `stage`, returns
 * `{ stage, processed, errored, remaining }`. The FE iterates with
 * subsequent POSTs until `remaining === 0` (and chains stages on
 * "Run all pending"). Single-batch-per-request keeps the work inside
 * the Vercel serverless timeout.
 *
 * Response shape:
 *   200 → { stage, processed, errored, remaining }
 *   400 → invalid request (Zod issues echoed)
 *   401 → unauthenticated
 *   403 → role !== 'admin'
 *   409 → { error: 'lock_busy', lastRunStartedAt }
 *   500 → fatal worker error
 *   501 → { error: 'not_implemented', stage } — stage exists in the
 *         registry but its runner ships in a later commit (ADR-038
 *         §"Phased delivery")
 */
import { createClient as createServiceClient } from '@supabase/supabase-js';
import { NextResponse, type NextRequest } from 'next/server';
import { z, ZodError } from 'zod';

import { getAuthUser } from '@/lib/auth/require';
import { PipelineLockBusyError, UnknownStageError } from '@/lib/pipeline/errors';
import { NotImplementedYet, runPipelineStage } from '@/lib/pipeline/run-stage';
import { CANONICAL_PIPELINE_STAGES } from '@/lib/pipeline/stages';

export const pipelineRunRequestSchema = z
  .object({
    stage: z.enum(CANONICAL_PIPELINE_STAGES as readonly [string, ...string[]]),
    batchSize: z.number().int().positive().max(200).optional(),
  })
  .strip();

export type PipelineRunRequest = z.infer<typeof pipelineRunRequestSchema>;

function readEnvOrThrow(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) throw new Error(`missing required env var: ${name}`);
  return v;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await getAuthUser();
  if (!auth) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (auth.role !== 'admin') {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  let parsed: PipelineRunRequest;
  try {
    parsed = pipelineRunRequestSchema.parse(body);
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json({ error: 'invalid_request', issues: err.issues }, { status: 400 });
    }
    throw err;
  }

  let db;
  try {
    db = createServiceClient(
      readEnvOrThrow('NEXT_PUBLIC_SUPABASE_URL'),
      readEnvOrThrow('SUPABASE_SECRET_KEY'),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: 'configuration_error', message }, { status: 500 });
  }

  const stage = parsed.stage as (typeof CANONICAL_PIPELINE_STAGES)[number];
  const tStart = Date.now();
  console.error(
    `[pipeline] POST /api/pipeline/run: start stage=${stage} batchSize=${parsed.batchSize ?? 'default'}`,
  );
  try {
    const result = await runPipelineStage(db, stage, {
      ...(parsed.batchSize !== undefined ? { batchSize: parsed.batchSize } : {}),
    });
    console.error(
      `[pipeline] POST /api/pipeline/run: ok ${Date.now() - tStart}ms stage=${result.stage} processed=${result.processed} errored=${result.errored} remaining=${result.remaining}`,
    );
    return NextResponse.json(result, { status: 200 });
  } catch (e) {
    if (e instanceof NotImplementedYet) {
      return NextResponse.json({ error: 'not_implemented', stage }, { status: 501 });
    }
    if (e instanceof PipelineLockBusyError) {
      console.error(
        `[pipeline] POST /api/pipeline/run: lock_busy stage=${stage} since=${e.lastRunStartedAt}`,
      );
      return NextResponse.json(
        { error: 'lock_busy', stage: e.stage, lastRunStartedAt: e.lastRunStartedAt },
        { status: 409 },
      );
    }
    if (e instanceof UnknownStageError) {
      return NextResponse.json({ error: 'stage_state_missing', stage }, { status: 500 });
    }
    const message = e instanceof Error ? e.message : String(e);
    console.error(
      `[pipeline] POST /api/pipeline/run: FAILED ${Date.now() - tStart}ms stage=${stage} message=${message}`,
    );
    return NextResponse.json({ error: 'pipeline_failed', stage, message }, { status: 500 });
  }
}
