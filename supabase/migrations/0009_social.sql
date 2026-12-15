-- ClickSaver 0009: connected social accounts (Instagram first), encrypted tokens, publish log.
-- Safe to run more than once. Run after Part 12.
-- Tokens live in Supabase Vault (encrypted). Only the "social" Edge Function can read them.

create extension if not exists supabase_vault with schema vault;

create table if not exists public.social_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  platform text not null check (platform in ('instagram','facebook_page','x','linkedin_profile','linkedin_page')),
  route text not null default 'native' check (route in ('native','provider')),
  external_id text not null check (char_length(external_id) <= 100),
  handle text not null default '' check (char_length(handle) <= 100),
  display_name text not null default '' check (char_length(display_name) <= 120),
  avatar_url text check (avatar_url is null or char_length(avatar_url) <= 2000),
  account_type text check (account_type is null or char_length(account_type) <= 40),
  scopes text[] not null default '{}',
  status text not null default 'active' check (status in ('active','needs_reauth','revoked')),
  token_secret_id uuid,
  token_expires_at timestamptz,
  last_checked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 300),
  connected_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (brand_id, platform, external_id)
);
alter table public.social_connections add column if not exists queue_paused boolean not null default false;
create index if not exists social_connections_ws on public.social_connections(workspace_id);
alter table public.social_connections enable row level security;
drop policy if exists social_read on public.social_connections;
create policy social_read on public.social_connections for select to authenticated using (public.can_see_brand(brand_id));
revoke all on public.social_connections from anon, authenticated;
grant select (id, workspace_id, brand_id, platform, route, external_id, handle, display_name, avatar_url, account_type, scopes,
              status, queue_paused, token_expires_at, last_checked_at, last_error, connected_by, created_at, updated_at)
  on public.social_connections to authenticated;   -- token_secret_id stays hidden

-- sign-in attempts in progress (10 minutes), server-only
create table if not exists public.oauth_states (
  state text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  platform text not null,
  return_to text not null check (char_length(return_to) <= 500),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes'
);
alter table public.oauth_states enable row level security;
revoke all on public.oauth_states from anon, authenticated;

-- every publish attempt, for history and debugging
create table if not exists public.social_publishes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  brand_id uuid references public.brands(id) on delete set null,
  connection_id uuid references public.social_connections(id) on delete set null,
  platform text not null,
  status text not null,
  external_post_id text,
  permalink text,
  caption text check (caption is null or char_length(caption) <= 5000),
  image_path text,
  error text check (error is null or char_length(error) <= 300),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.social_publishes add column if not exists idempotency_key text;
alter table public.social_publishes add column if not exists post_id text;
alter table public.social_publishes add column if not exists target_id text;
alter table public.social_publishes add column if not exists updated_at timestamptz not null default now();
alter table public.social_publishes drop constraint if exists social_publishes_status_check;
alter table public.social_publishes add constraint social_publishes_status_check check (status in ('publishing','published','failed'));
create unique index if not exists social_publishes_once on public.social_publishes(idempotency_key) where idempotency_key is not null;
create index if not exists social_publishes_ws_time on public.social_publishes(workspace_id, created_at desc);
alter table public.social_publishes enable row level security;
drop policy if exists social_publishes_read on public.social_publishes;
create policy social_publishes_read on public.social_publishes for select to authenticated using (public.is_member(workspace_id));
revoke all on public.social_publishes from anon, authenticated;
grant select on public.social_publishes to authenticated;

-- token storage: only the server (service role) can call these
create or replace function public.social_save_token(p_conn uuid, p_token text, p_expires timestamptz) returns void
language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  select token_secret_id into sid from public.social_connections where id = p_conn;
  if sid is null then
    sid := vault.create_secret(p_token, 'social:' || p_conn::text, 'ClickSaver social token');
  else
    perform vault.update_secret(sid, p_token);
  end if;
  update public.social_connections
     set token_secret_id = sid, token_expires_at = p_expires, status = 'active', last_error = null, updated_at = now()
   where id = p_conn;
end $$;

create or replace function public.social_get_token(p_conn uuid) returns text
language sql stable security definer set search_path = public, vault as $$
  select s.decrypted_secret from public.social_connections c
  join vault.decrypted_secrets s on s.id = c.token_secret_id
  where c.id = p_conn and c.status <> 'revoked'
$$;

create or replace function public.social_forget_token(p_conn uuid) returns void
language plpgsql security definer set search_path = public, vault as $$
declare sid uuid;
begin
  select token_secret_id into sid from public.social_connections where id = p_conn;
  if sid is not null then delete from vault.secrets where id = sid; end if;
  update public.social_connections set token_secret_id = null, status = 'revoked', updated_at = now() where id = p_conn;
end $$;

revoke all on function public.social_save_token(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.social_get_token(uuid) from public, anon, authenticated;
revoke all on function public.social_forget_token(uuid) from public, anon, authenticated;
grant execute on function public.social_save_token(uuid, text, timestamptz) to service_role;
grant execute on function public.social_get_token(uuid) to service_role;
grant execute on function public.social_forget_token(uuid) to service_role;

-- deleting a connection row (e.g. with its brand) also deletes its token
create or replace function public.social_token_cleanup() returns trigger
language plpgsql security definer set search_path = public, vault as $$
begin
  if old.token_secret_id is not null then delete from vault.secrets where id = old.token_secret_id; end if;
  return old;
end $$;
drop trigger if exists t_social_token_cleanup on public.social_connections;
create trigger t_social_token_cleanup after delete on public.social_connections for each row execute function public.social_token_cleanup();

-- (post image upload rights are set in 0008_content)


-- pause or resume an account's queue (owners and admins)
create or replace function public.social_set_paused(p_conn uuid, p_paused boolean) returns void
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  select * into c from public.social_connections where id = p_conn;
  if c is null or not public.can_see_brand(c.brand_id) then raise exception 'That account isn''t connected.' using errcode = 'P0002'; end if;
  if not public.has_role(c.workspace_id, '{owner,admin}') then raise exception 'Only owners and admins can pause accounts.' using errcode = '42501'; end if;
  update public.social_connections set queue_paused = p_paused, updated_at = now() where id = p_conn;
end $$;
revoke all on function public.social_set_paused(uuid, boolean) from public, anon;
grant execute on function public.social_set_paused(uuid, boolean) to authenticated;
