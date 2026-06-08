/**
 * POST /api/sync/trigger — admin-gated single-entity incremental
 * sync (ADR-037).
 *
 * Trust boundary:
 *   1. requireRole('admin') — recruiter has zero visibility per RLS.
 *   2. Validate `{ entity }` against CANONICAL_ENTITY_ORDER (Zod).
 *   3. Build a service-role Supabase client (bypasses RLS — same as
 *      the CLI script) and the Teamtailor client from env.
 *   4. Call `runIncremental(syncer, deps)` for the requested entity.
 *      Each call covers exactly ONE entity; the FE orchestrates the
 *      canonical iteration so each request fits in the Vercel
 *      serverless timeout (incremental deltas are small in practice).
 *
 * Response shape:
 *   200 → { entity, recordsSynced, runStartedAt, rowErrors }
 *   400 → invalid request (Zod issues echoed)
 *   401 → unauthenticated (handled by requireRole redirect for
 *         server-rendered pages; route handlers see a 200 from the
 *         redirect target, so we also assert with getAuthUser)
 *   403 → role !== 'admin'
 *   409 → { error: 'lock_busy', lastRunStartedAt } — caller may
 *         poll /api/sync/state and retry once the lock releases
 *   500 → fatal sync error (TT down, upsert failure, etc.)
 */
import { createClient as createServiceClient } from '@supabase/supabase-js';
import { NextResponse, type NextRequest } from 'next/server';
import { z, ZodError } from 'zod';

import { getAuthUser } from '@/lib/auth/require';
import { buildSyncers, buildTeamtailorClient } from '@/lib/sync/cli';
import { LockBusyError, SyncError, UnknownEntityError } from '@/lib/sync/errors';
import { CANONICAL_ENTITY_ORDER } from '@/lib/sync/orchestration';
import { runIncremental } from '@/lib/sync/run';

export const syncTriggerRequestSchema = z
  .object({
    entity: z.enum(CANONICAL_ENTITY_ORDER as readonly [string, ...string[]]),
  })
  .strip();

export type SyncTriggerRequest = z.infer<typeof syncTriggerRequestSchema>;

function readEnvOrThrow(name: string): string {
  const v = process.env[name];
  if (!v || v.length === 0) {
    throw new Error(`missing required env var: ${name}`);
  }
  return v;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`invalid ${name}="${v}" (expected positive number)`);
  }
  return n;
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

  let parsed: SyncTriggerRequest;
  try {
    parsed = syncTriggerRequestSchema.parse(body);
  } catch (err) {
    if (err instanceof ZodError) {
      return NextResponse.json({ error: 'invalid_request', issues: err.issues }, { status: 400 });
    }
    throw err;
  }

  let db;
  let client;
  try {
    db = createServiceClient(
      readEnvOrThrow('NEXT_PUBLIC_SUPABASE_URL'),
      readEnvOrThrow('SUPABASE_SECRET_KEY'),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    client = buildTeamtailorClient({
      apiKey: readEnvOrThrow('TEAMTAILOR_API_TOKEN'),
      apiVersion: readEnvOrThrow('TEAMTAILOR_API_VERSION'),
      baseUrl: readEnvOrThrow('TEAMTAILOR_BASE_URL'),
      tokensPerSecond: readPositiveIntEnv('TEAMTAILOR_RATE_TOKENS_PER_SECOND', 4),
      burst: readPositiveIntEnv('TEAMTAILOR_RATE_BURST', 10),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: 'configuration_error', message }, { status: 500 });
  }

  const syncer = buildSyncers(db)[parsed.entity];
  if (!syncer) {
    return NextResponse.json({ error: 'unknown_entity' }, { status: 400 });
  }

  const tStart = Date.now();
  console.error(`[sync] POST /api/sync/trigger: start entity=${parsed.entity}`);
  try {
    const result = await runIncremental(syncer, { db, client });
    console.error(
      `[sync] POST /api/sync/trigger: ok ${Date.now() - tStart}ms entity=${result.entity} records=${result.recordsSynced} rowErrors=${result.rowErrors}`,
    );
    return NextResponse.json(result, { status: 200 });
  } catch (e) {
    if (e instanceof LockBusyError) {
      console.error(
        `[sync] POST /api/sync/trigger: lock_busy entity=${parsed.entity} since=${e.lastRunStartedAt}`,
      );
      return NextResponse.json(
        { error: 'lock_busy', entity: e.entity, lastRunStartedAt: e.lastRunStartedAt },
        { status: 409 },
      );
    }
    if (e instanceof UnknownEntityError) {
      return NextResponse.json(
        { error: 'sync_state_missing', entity: parsed.entity },
        { status: 500 },
      );
    }
    const message = e instanceof Error ? e.message : String(e);
    console.error(
      `[sync] POST /api/sync/trigger: FAILED ${Date.now() - tStart}ms message=${message}`,
    );
    if (e instanceof SyncError) {
      return NextResponse.json(
        { error: 'sync_failed', entity: parsed.entity, message },
        { status: 500 },
      );
    }
    return NextResponse.json({ error: 'internal_error', message }, { status: 500 });
  }
}
