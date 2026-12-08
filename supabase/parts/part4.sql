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
