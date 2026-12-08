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
