-- ClickSaver 0005: AI usage log for the server-side AI function. Safe to run more than once.
-- Only the "ai" Edge Function writes here (with the service key). People can read their workspace's usage.

create table if not exists public.ai_usage (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  brand_id uuid references public.brands(id) on delete set null,
  user_id uuid references public.profiles(id) on delete set null,
  task text not null check (char_length(task) <= 40),
  model text not null default '' check (char_length(model) <= 80),
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cost_usd numeric(12,6),
  latency_ms integer not null default 0,
  success boolean not null default false,
  failure_kind text check (failure_kind is null or char_length(failure_kind) <= 40),
  failure_summary text check (failure_summary is null or char_length(failure_summary) <= 300),
  created_at timestamptz not null default now()
);
create index if not exists ai_usage_ws_time on public.ai_usage(workspace_id, created_at desc);
create index if not exists ai_usage_user_time on public.ai_usage(user_id, created_at desc);

alter table public.ai_usage enable row level security;
drop policy if exists ai_usage_read on public.ai_usage;
create policy ai_usage_read on public.ai_usage for select to authenticated
  using (user_id = auth.uid() or public.has_role(workspace_id, '{owner,admin}') or public.is_super_admin());
revoke all on public.ai_usage from anon, authenticated;
grant select on public.ai_usage to authenticated;

-- successful AI calls this calendar month (UTC) for a workspace; used by the AI function and the usage meter
create or replace function public.ai_used_this_month(p_ws uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select count(*) from public.ai_usage
  where workspace_id = p_ws and success and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
    and (auth.uid() is null or public.is_member(p_ws))   -- the server (no user) or a member
$$;
revoke all on function public.ai_used_this_month(uuid) from public, anon;
grant execute on function public.ai_used_this_month(uuid) to authenticated;
