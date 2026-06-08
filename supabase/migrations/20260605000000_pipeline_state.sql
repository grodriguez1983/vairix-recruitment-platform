-- Migration: pipeline_state — per-stage lock + last run snapshot for
-- the post-sync processing pipeline (ADR-038).
--
-- Mirrors the shape of `sync_state` (entity → stage) so the locking
-- primitives feel familiar, but lives in a distinct table to keep the
-- semantic boundary clean: sync_state tracks Teamtailor ingestion,
-- pipeline_state tracks CV parse / extract / embedding stages.

create table public.pipeline_state (
  id uuid primary key default gen_random_uuid(),
  stage text not null unique,
  last_run_status text check (last_run_status in ('idle','running','success','error')),
  last_run_started timestamptz,
  last_run_finished timestamptz,
  last_run_error text,
  last_synced_at timestamptz,
  records_processed integer not null default 0,
  stale_timeout_minutes integer not null default 60,
  updated_at timestamptz not null default now()
);

comment on table public.pipeline_state is
  'Per-stage lock + last-run snapshot for the post-sync processing pipeline (ADR-038). '
  'One row per stage. Locking via conditional UPDATE on (stage, last_run_status, last_run_started).';

-- Seed the 6 canonical stages. Order is informational (the actual
-- iteration order is owned by the FE / service registry); the only
-- DB-enforced contract is uniqueness on `stage`.
insert into public.pipeline_state (stage, last_run_status) values
  ('parse',             'idle'),
  ('extract',           'idle'),
  ('embed-cv',          'idle'),
  ('embed-profiles',    'idle'),
  ('embed-notes',       'idle'),
  ('embed-evaluations', 'idle');

create trigger pipeline_state_set_updated_at
  before update on public.pipeline_state
  for each row execute function public.set_updated_at();
