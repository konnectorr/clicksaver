-- ClickSaver · migration 0001 · accounts, workspaces, team, invitations, brands, plans, audit log
-- Run once in the Supabase SQL editor (or `supabase db push`). Safe to read top to bottom:
-- every table has Row Level Security ON, and every change that needs a rule
-- (last owner, seat limits, who may grant which role) goes through a function below.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- plans
create table public.plans (
  id text primary key,
  name text not null,
  price numeric(10,2),                 -- null = "price not set"
  currency text not null default 'USD',
  billing_interval text not null default 'month',
  blurb text not null default '',
  limits jsonb not null,               -- {brands,channels,posts,ai,seats,storage,white_label}
  sort smallint not null default 0
);
insert into public.plans (id,name,price,billing_interval,blurb,limits,sort) values
 ('trial','Free trial',null,'14 days','Everything you need to try the full loop.','{"brands":1,"channels":3,"posts":30,"ai":200,"seats":1,"storage":1000000000,"white_label":false}',0),
 ('starter','Starter',null,'month','One brand, posting every day.','{"brands":1,"channels":5,"posts":120,"ai":1000,"seats":2,"storage":5000000000,"white_label":false}',1),
 ('pro','Pro',null,'month','Several brands and a small team.','{"brands":5,"channels":25,"posts":600,"ai":5000,"seats":5,"storage":50000000000,"white_label":false}',2),
 ('agency','Agency',null,'month','Client workspaces, viewers and white-label reports.','{"brands":50,"channels":250,"posts":5000,"ai":30000,"seats":25,"storage":500000000000,"white_label":true}',3);

-- ---------------------------------------------------------------- profiles (1:1 with auth.users)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  name text not null default '' check (char_length(name) <= 80),
  avatar_url text check (avatar_url is null or char_length(avatar_url) <= 500),
  is_super_admin boolean not null default false,   -- set by hand in SQL, never from the app
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- workspaces + members
create type public.member_role as enum ('owner','admin','editor','client_viewer');

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  slug text not null unique,
  plan_id text not null default 'trial' references public.plans(id),
  trial_ends_at timestamptz default (now() + interval '14 days'),
  editors_approve boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role public.member_role not null,
  brand_access text not null default 'all' check (brand_access in ('all','selected')),
  joined_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);
create index on public.workspace_members (user_id);

-- ---------------------------------------------------------------- brands
create table public.brands (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  description text not null default '' check (char_length(description) <= 1000),
  website_url text not null default '' check (char_length(website_url) <= 500),
  timezone text not null check (char_length(timezone) between 1 and 64),
  status text not null default 'active' check (status in ('active','archived')),
  autopilot_level smallint not null default 1 check (autopilot_level between 0 and 3),
  confidence_threshold smallint not null default 80 check (confidence_threshold between 50 and 99),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.brands (workspace_id);

create table public.member_brand_access (
  member_id uuid not null references public.workspace_members(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  primary key (member_id, brand_id)
);

-- ---------------------------------------------------------------- invitations
create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null check (email = lower(email) and email like '%@%'),
  role public.member_role not null,
  brand_access text not null default 'all' check (brand_access in ('all','selected')),
  brand_ids uuid[] not null default '{}',
  token_hash text not null unique,            -- sha256 of the token; the token itself is never stored
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  expires_at timestamptz not null,
  invited_by uuid references public.profiles(id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.invitations (workspace_id, status);

-- ---------------------------------------------------------------- audit log
create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  actor_user_id uuid references public.profiles(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  summary text not null,
  created_at timestamptz not null default now()
);
create index on public.audit_log (workspace_id, created_at desc);

-- ================================================================ helpers
create or replace function public.first_name(uid uuid) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(nullif(split_part(coalesce(nullif(name,''), email), ' ', 1), ''), 'Someone') from public.profiles where id = uid
$$;

create or replace function public.my_role(ws uuid) returns public.member_role
language sql stable security definer set search_path = public as $$
  select role from public.workspace_members where workspace_id = ws and user_id = auth.uid()
$$;

create or replace function public.is_member(ws uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.workspace_members where workspace_id = ws and user_id = auth.uid())
$$;

create or replace function public.has_role(ws uuid, roles public.member_role[]) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.my_role(ws) = any (roles), false)
$$;

create or replace function public.can_see_brand(b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.brands br
    join public.workspace_members m on m.workspace_id = br.workspace_id and m.user_id = auth.uid()
    where br.id = b and (m.role in ('owner','admin') or m.brand_access = 'all'
      or exists (select 1 from public.member_brand_access a where a.member_id = m.id and a.brand_id = b)))
$$;

create or replace function public.plan_limit(ws uuid, key text) returns bigint
language sql stable security definer set search_path = public as $$
  select (p.limits ->> key)::bigint from public.workspaces w join public.plans p on p.id = w.plan_id where w.id = ws
$$;

create or replace function public.log(ws uuid, act text, etype text, eid uuid, txt text) returns void
language sql security definer set search_path = public as $$
  insert into public.audit_log (workspace_id, actor_user_id, action, entity_type, entity_id, summary)
  values (ws, auth.uid(), act, etype, eid, txt)
$$;
revoke execute on function public.log(uuid,text,text,uuid,text) from public, anon, authenticated;

create or replace function public.touch() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;
create trigger t_profiles_touch before update on public.profiles for each row execute function public.touch();
create trigger t_workspaces_touch before update on public.workspaces for each row execute function public.touch();
create trigger t_brands_touch before update on public.brands for each row execute function public.touch();

-- new auth user -> profile (name from sign-up form or Google)
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, name, avatar_url)
  values (new.id, lower(new.email),
          left(coalesce(new.raw_user_meta_data->>'name', new.raw_user_meta_data->>'full_name', ''), 80),
          new.raw_user_meta_data->>'avatar_url')
  on conflict (id) do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ================================================================ RPCs (all checks live here)
create or replace function public.create_workspace(p_name text) returns public.workspaces
language plpgsql security definer set search_path = public as $$
declare w public.workspaces; base text; s text; i int := 2;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '28000'; end if;
  p_name := btrim(coalesce(p_name,''));
  if p_name = '' then raise exception 'Give the workspace a name.' using errcode = '22023'; end if;
  if char_length(p_name) > 80 then raise exception 'Keep it under 80 characters.' using errcode = '22023'; end if;
  base := coalesce(nullif(left(trim(both '-' from regexp_replace(lower(p_name), '[^a-z0-9]+', '-', 'g')), 60), ''), 'workspace');
  s := base;
  while exists (select 1 from public.workspaces where slug = s) loop s := base || '-' || i; i := i + 1; end loop;
  insert into public.workspaces (name, slug, created_by) values (p_name, s, auth.uid()) returning * into w;
  insert into public.workspace_members (workspace_id, user_id, role) values (w.id, auth.uid(), 'owner');
  perform public.log(w.id, 'workspace.create', 'workspace', w.id, public.first_name(auth.uid()) || ' created the workspace ' || p_name);
  return w;
end $$;

create or replace function public.update_workspace(p_ws uuid, p_name text default null, p_editors_approve boolean default null) returns void
language plpgsql security definer set search_path = public as $$
declare old text;
begin
  if not public.has_role(p_ws, '{owner,admin}') then raise exception 'Only owners and admins can change workspace settings.' using errcode = '42501'; end if;
  select name into old from public.workspaces where id = p_ws;
  if p_name is not null then
    p_name := btrim(p_name);
    if p_name = '' then raise exception 'Give the workspace a name.' using errcode = '22023'; end if;
    if char_length(p_name) > 80 then raise exception 'Keep it under 80 characters.' using errcode = '22023'; end if;
    update public.workspaces set name = p_name where id = p_ws;
    perform public.log(p_ws, 'workspace.rename', 'workspace', p_ws, public.first_name(auth.uid()) || ' renamed the workspace from ' || old || ' to ' || p_name);
  end if;
  if p_editors_approve is not null then
    update public.workspaces set editors_approve = p_editors_approve where id = p_ws;
    perform public.log(p_ws, 'workspace.update', 'workspace', p_ws, public.first_name(auth.uid()) || ' changed workspace settings');
  end if;
end $$;

create or replace function public.delete_workspace(p_ws uuid, p_confirm text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.has_role(p_ws, '{owner}') then raise exception 'Only an owner can delete the workspace.' using errcode = '42501'; end if;
  if p_confirm is distinct from (select name from public.workspaces where id = p_ws) then raise exception 'Type the exact workspace name to confirm.' using errcode = '22023'; end if;
  delete from public.workspaces where id = p_ws;
end $$;

create or replace function public.is_last_owner(p_member uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select m.role = 'owner' and (select count(*) from public.workspace_members x where x.workspace_id = m.workspace_id and x.role = 'owner') < 2
  from public.workspace_members m where m.id = p_member
$$;

create or replace function public.change_member_role(p_member uuid, p_role public.member_role) returns void
language plpgsql security definer set search_path = public as $$
declare m public.workspace_members; me public.member_role;
begin
  select * into m from public.workspace_members where id = p_member;
  if m.id is null then raise exception 'Member not found.' using errcode = 'P0002'; end if;
  me := public.my_role(m.workspace_id);
  if me is null or me not in ('owner','admin') then raise exception 'Only owners and admins change roles.' using errcode = '42501'; end if;
  if m.role = 'owner' and me <> 'owner' then raise exception 'Only owners can change or remove an owner.' using errcode = '42501'; end if;
  if p_role = 'owner' and me <> 'owner' then raise exception 'Only an owner can grant the owner role.' using errcode = '42501'; end if;
  if m.role = 'owner' and p_role <> 'owner' and public.is_last_owner(p_member) then raise exception 'A workspace needs at least one owner. Make someone else an owner first.' using errcode = 'P0001'; end if;
  update public.workspace_members set role = p_role where id = p_member;
  perform public.log(m.workspace_id, 'member.role', 'member', m.id, public.first_name(auth.uid()) || ' changed ' || public.first_name(m.user_id) || '''s role from ' || m.role || ' to ' || p_role);
end $$;

create or replace function public.remove_member(p_member uuid) returns void
language plpgsql security definer set search_path = public as $$
declare m public.workspace_members; me public.member_role; self boolean;
begin
  select * into m from public.workspace_members where id = p_member;
  if m.id is null then raise exception 'Member not found.' using errcode = 'P0002'; end if;
  me := public.my_role(m.workspace_id); self := m.user_id = auth.uid();
  if me is null then raise exception 'Member not found.' using errcode = 'P0002'; end if;
  if not self and me not in ('owner','admin') then raise exception 'Only owners and admins remove members.' using errcode = '42501'; end if;
  if not self and m.role = 'owner' and me <> 'owner' then raise exception 'Only owners can change or remove an owner.' using errcode = '42501'; end if;
  if public.is_last_owner(p_member) then raise exception 'A workspace needs at least one owner. Make someone else an owner first.' using errcode = 'P0001'; end if;
  delete from public.workspace_members where id = p_member;
  perform public.log(m.workspace_id, case when self then 'member.leave' else 'member.remove' end, 'member', m.id,
    case when self then public.first_name(auth.uid()) || ' left the workspace' else public.first_name(auth.uid()) || ' removed ' || public.first_name(m.user_id) end);
end $$;

create or replace function public.set_brand_access(p_member uuid, p_access text, p_brand_ids uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare m public.workspace_members;
begin
  select * into m from public.workspace_members where id = p_member;
  if m.id is null or not public.has_role(m.workspace_id, '{owner,admin}') then raise exception 'Only owners and admins change brand access.' using errcode = '42501'; end if;
  if p_access not in ('all','selected') then raise exception 'Unknown access level.' using errcode = '22023'; end if;
  update public.workspace_members set brand_access = p_access where id = p_member;
  delete from public.member_brand_access where member_id = p_member;
  if p_access = 'selected' then
    insert into public.member_brand_access (member_id, brand_id)
    select p_member, b.id from public.brands b where b.workspace_id = m.workspace_id and b.id = any (coalesce(p_brand_ids, '{}'));
  end if;
  perform public.log(m.workspace_id, 'member.access', 'member', m.id, public.first_name(auth.uid()) || ' changed ' || public.first_name(m.user_id) || '''s brand access');
end $$;

create or replace function public.create_invitation(p_ws uuid, p_email text, p_role public.member_role, p_access text default 'all', p_brand_ids uuid[] default '{}', p_days int default 7)
returns table (invitation_id uuid, token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare me public.member_role; t text; inv public.invitations; seats bigint;
begin
  me := public.my_role(p_ws);
  if me is null or me not in ('owner','admin') then raise exception 'Only owners and admins invite people.' using errcode = '42501'; end if;
  p_email := lower(btrim(coalesce(p_email,'')));
  if p_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then raise exception 'Enter a valid email address.' using errcode = '22023'; end if;
  if p_role = 'owner' and me <> 'owner' then raise exception 'Only an owner can grant the owner role.' using errcode = '42501'; end if;
  if exists (select 1 from public.workspace_members m join public.profiles p on p.id = m.user_id where m.workspace_id = p_ws and p.email = p_email)
    then raise exception 'That person is already a member of this workspace.' using errcode = '23505'; end if;
  if p_role <> 'client_viewer' then
    select count(*) into seats from public.workspace_members where workspace_id = p_ws and role <> 'client_viewer';
    if seats + 1 > public.plan_limit(p_ws, 'seats') then
      raise exception 'Your plan includes % team seats. Upgrade to add more.', public.plan_limit(p_ws, 'seats') using errcode = 'P0001';
    end if;
  end if;
  update public.invitations set status = 'revoked', revoked_at = now() where workspace_id = p_ws and email = p_email and status = 'pending';
  t := encode(gen_random_bytes(24), 'hex');
  insert into public.invitations (workspace_id, email, role, brand_access, brand_ids, token_hash, expires_at, invited_by)
  values (p_ws, p_email, p_role,
          case when p_role in ('editor','client_viewer') then coalesce(p_access,'all') else 'all' end,
          case when p_access = 'selected' then coalesce(p_brand_ids,'{}') else '{}' end,
          encode(digest(t, 'sha256'), 'hex'), now() + make_interval(days => greatest(1, least(30, p_days))), auth.uid())
  returning * into inv;
  perform public.log(p_ws, 'invitation.create', 'invitation', inv.id, public.first_name(auth.uid()) || ' invited ' || p_email || ' as ' || p_role);
  return query select inv.id, t, inv.expires_at;
end $$;

create or replace function public.resend_invitation(p_id uuid) returns table (token text, expires_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare inv public.invitations; t text;
begin
  select * into inv from public.invitations where id = p_id;
  if inv.id is null or not public.has_role(inv.workspace_id, '{owner,admin}') then raise exception 'Invitation not found.' using errcode = 'P0002'; end if;
  t := encode(gen_random_bytes(24), 'hex');
  update public.invitations set token_hash = encode(digest(t, 'sha256'), 'hex'), expires_at = now() + interval '7 days' where id = p_id returning * into inv;
  perform public.log(inv.workspace_id, 'invitation.resend', 'invitation', inv.id, public.first_name(auth.uid()) || ' made a new link for ' || inv.email);
  return query select t, inv.expires_at;
end $$;

create or replace function public.revoke_invitation(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare inv public.invitations;
begin
  select * into inv from public.invitations where id = p_id;
  if inv.id is null or not public.has_role(inv.workspace_id, '{owner,admin}') then raise exception 'Invitation not found.' using errcode = 'P0002'; end if;
  update public.invitations set status = 'revoked', revoked_at = now() where id = p_id;
  perform public.log(inv.workspace_id, 'invitation.revoke', 'invitation', inv.id, public.first_name(auth.uid()) || ' cancelled the invitation for ' || inv.email);
end $$;

-- readable without signing in: only what the invitation page needs
create or replace function public.get_invitation(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public, extensions as $$
declare inv public.invitations;
begin
  select * into inv from public.invitations where token_hash = encode(digest(coalesce(p_token,''), 'sha256'), 'hex');
  if inv.id is null then return jsonb_build_object('state','unknown'); end if;
  return jsonb_build_object(
    'state', case when inv.status = 'pending' and inv.expires_at < now() then 'expired' else inv.status end,
    'email', inv.email, 'role', inv.role, 'expires_at', inv.expires_at,
    'workspace', (select name from public.workspaces where id = inv.workspace_id),
    'inviter', public.first_name(inv.invited_by));
end $$;

create or replace function public.accept_invitation(p_token text) returns uuid
language plpgsql security definer set search_path = public, extensions as $$
declare inv public.invitations; me_email text; mid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '28000'; end if;
  select * into inv from public.invitations where token_hash = encode(digest(coalesce(p_token,''), 'sha256'), 'hex') for update;
  if inv.id is null then raise exception 'This invitation link isn''t valid.' using errcode = 'P0002'; end if;
  if inv.status = 'accepted' then raise exception 'This invitation has already been used.' using errcode = 'P0001'; end if;
  if inv.status = 'revoked' then raise exception 'This invitation was cancelled.' using errcode = 'P0001'; end if;
  if inv.expires_at < now() then raise exception 'This invitation has expired. Ask the person who invited you for a new link.' using errcode = 'P0001'; end if;
  select email into me_email from public.profiles where id = auth.uid();
  if me_email is distinct from inv.email then raise exception 'This invitation is for %.', inv.email using errcode = '42501'; end if;
  insert into public.workspace_members (workspace_id, user_id, role, brand_access)
  values (inv.workspace_id, auth.uid(), inv.role, inv.brand_access)
  on conflict (workspace_id, user_id) do update set role = excluded.role, brand_access = excluded.brand_access
  returning id into mid;
  delete from public.member_brand_access where member_id = mid;
  insert into public.member_brand_access (member_id, brand_id)
  select mid, b.id from public.brands b where b.workspace_id = inv.workspace_id and b.id = any (inv.brand_ids);
  update public.invitations set status = 'accepted', accepted_at = now() where id = inv.id;
  perform public.log(inv.workspace_id, 'invitation.accept', 'member', mid, public.first_name(auth.uid()) || ' joined as ' || inv.role);
  return inv.workspace_id;
end $$;

-- ================================================================ brand rules (direct table writes, checked here)
create or replace function public.brands_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare me public.member_role; n bigint;
begin
  me := public.my_role(coalesce(new.workspace_id, old.workspace_id));
  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and old.status = 'archived' and new.status = 'active') then
    select count(*) into n from public.brands where workspace_id = new.workspace_id and status = 'active' and id <> new.id;
    if n + 1 > public.plan_limit(new.workspace_id, 'brands') then
      raise exception 'Your plan includes % brands. Upgrade to add more.', public.plan_limit(new.workspace_id, 'brands') using errcode = 'P0001';
    end if;
  end if;
  if tg_op = 'UPDATE' then
    if new.workspace_id <> old.workspace_id then raise exception 'Brands can''t move between workspaces.' using errcode = '42501'; end if;
    if (new.autopilot_level, new.confidence_threshold) is distinct from (old.autopilot_level, old.confidence_threshold) and me not in ('owner','admin')
      then raise exception 'Only owners and admins change the autopilot level.' using errcode = '42501'; end if;
  end if;
  return new;
end $$;
create trigger t_brands_guard before insert or update on public.brands for each row execute function public.brands_guard();

create or replace function public.brands_audit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then perform public.log(new.workspace_id, 'brand.create', 'brand', new.id, public.first_name(auth.uid()) || ' added the brand ' || new.name);
  elsif tg_op = 'DELETE' then perform public.log(old.workspace_id, 'brand.delete', 'brand', old.id, public.first_name(auth.uid()) || ' deleted the brand ' || old.name);
  elsif new.status <> old.status then perform public.log(new.workspace_id, 'brand.' || case when new.status = 'archived' then 'archive' else 'restore' end, 'brand', new.id, public.first_name(auth.uid()) || ' ' || case when new.status = 'archived' then 'archived ' else 'restored ' end || new.name);
  else perform public.log(new.workspace_id, 'brand.update', 'brand', new.id, public.first_name(auth.uid()) || ' updated ' || new.name);
  end if;
  return coalesce(new, old);
end $$;
create trigger t_brands_audit after insert or update or delete on public.brands for each row execute function public.brands_audit();

-- ================================================================ Row Level Security
alter table public.plans enable row level security;
alter table public.profiles enable row level security;
alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.brands enable row level security;
alter table public.member_brand_access enable row level security;
alter table public.invitations enable row level security;
alter table public.audit_log enable row level security;

create policy plans_read on public.plans for select to anon, authenticated using (true);

create policy profiles_read on public.profiles for select to authenticated using (
  id = auth.uid() or exists (
    select 1 from public.workspace_members a join public.workspace_members b on a.workspace_id = b.workspace_id
    where a.user_id = auth.uid() and b.user_id = profiles.id));
create policy profiles_update_self on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

create policy workspaces_read on public.workspaces for select to authenticated using (public.is_member(id));
create policy members_read on public.workspace_members for select to authenticated using (public.is_member(workspace_id));
create policy mba_read on public.member_brand_access for select to authenticated using (
  exists (select 1 from public.workspace_members m where m.id = member_id and public.is_member(m.workspace_id)));
create policy invitations_read on public.invitations for select to authenticated using (public.has_role(workspace_id, '{owner,admin}'));
create policy audit_read on public.audit_log for select to authenticated using (public.is_member(workspace_id));

create policy brands_read on public.brands for select to authenticated using (public.can_see_brand(id));
create policy brands_insert on public.brands for insert to authenticated with check (public.has_role(workspace_id, '{owner,admin,editor}'));
create policy brands_update on public.brands for update to authenticated
  using (public.has_role(workspace_id, '{owner,admin,editor}') and public.can_see_brand(id))
  with check (public.has_role(workspace_id, '{owner,admin,editor}'));
create policy brands_delete on public.brands for delete to authenticated using (public.has_role(workspace_id, '{owner,admin}') and public.can_see_brand(id));

-- column-level: users may only edit their own name and avatar
revoke update on public.profiles from anon, authenticated;
grant update (name, avatar_url) on public.profiles to authenticated;
revoke insert, update, delete on public.workspaces, public.workspace_members, public.member_brand_access, public.invitations, public.audit_log, public.plans from anon, authenticated;
grant select on public.plans to anon;

grant execute on function public.get_invitation(text) to anon, authenticated;
revoke execute on function public.create_workspace(text), public.update_workspace(uuid,text,boolean), public.delete_workspace(uuid,text),
  public.change_member_role(uuid,public.member_role), public.remove_member(uuid), public.set_brand_access(uuid,text,uuid[]),
  public.create_invitation(uuid,text,public.member_role,text,uuid[],int), public.resend_invitation(uuid), public.revoke_invitation(uuid),
  public.accept_invitation(text) from anon;
