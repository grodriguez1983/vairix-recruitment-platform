-- RLS for pipeline_state — admin-only (ADR-003 §5 + ADR-038).
-- recruiter has zero visibility, mirroring sync_state.

alter table public.pipeline_state enable row level security;
alter table public.pipeline_state force row level security;

create policy "pipeline_state_admin_all"
  on public.pipeline_state for all
  to authenticated
  using (public.current_app_role() = 'admin')
  with check (public.current_app_role() = 'admin');
