/**
 * `/admin/pipeline` — operator view for the post-sync processing
 * pipeline (ADR-038).
 *
 * Admin-only. Server component renders the shell + initial state
 * fetched server-side; the client component owns the run loop and
 * progress bars.
 *
 * Phase 1: only `parse` has a runner. Other stages render as
 * "coming soon" rows (greyed out) so the layout is final and adding
 * a stage in a follow-up commit is just plugging a runner.
 */
import { headers } from 'next/headers';

import { requireRole } from '@/lib/auth/require';

import { PipelineRunner } from './pipeline-runner';

import type { PipelineStateResponse } from '@/app/api/pipeline/state/route';

export const metadata = {
  title: 'Pipeline — Admin',
};

export const dynamic = 'force-dynamic';

async function loadInitialState(): Promise<PipelineStateResponse | null> {
  // Server-side fetch to our own route so we get the same auth +
  // aggregation path. Pull the host from request headers; cookies are
  // forwarded automatically by Next 14 for same-origin fetches.
  const h = headers();
  const host = h.get('host');
  const proto = h.get('x-forwarded-proto') ?? 'http';
  if (!host) return null;
  const cookie = h.get('cookie') ?? '';
  const res = await fetch(`${proto}://${host}/api/pipeline/state`, {
    cache: 'no-store',
    headers: { cookie },
  });
  if (!res.ok) return null;
  return (await res.json()) as PipelineStateResponse;
}

export default async function PipelinePage(): Promise<JSX.Element> {
  await requireRole('admin');
  const initial = await loadInitialState();

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-lg font-semibold text-text-primary">Pipeline</h1>
        <p className="text-sm text-text-muted">
          Post-sync processing: parse CVs, extract structured data, generate embeddings. Each stage
          runs one batch per request; the page chains batches until the queue is drained.
        </p>
      </header>
      <PipelineRunner initial={initial} />
    </div>
  );
}
