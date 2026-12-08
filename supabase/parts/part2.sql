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
