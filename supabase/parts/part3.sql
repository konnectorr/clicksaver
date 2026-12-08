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
