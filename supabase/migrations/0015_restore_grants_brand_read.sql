-- 0015: restore signed-in users' table access, and let a new brand be returned to its creator.
-- Applied by hand in the SQL editor on 2026-12-22.

-- 1. Table grants that had gone missing for the authenticated role (row-level security still decides which rows).
grant select on public.profiles, public.workspaces, public.workspace_members, public.member_brand_access,
  public.invitations, public.audit_log, public.plans to authenticated;
grant update (name, avatar_url) on public.profiles to authenticated;
grant select, insert, update, delete on public.brands to authenticated;
grant select, insert, update on public.brand_profiles, public.agenda_requests to authenticated;
grant select (id, workspace_id, brand_id, platform, route, external_id, handle, display_name, avatar_url, account_type, scopes,
              status, queue_paused, token_expires_at, last_checked_at, last_error, connected_by, created_at, updated_at)
  on public.social_connections to authenticated;   -- token_secret_id stays hidden

-- 2. brands_read used can_see_brand(id), which looks the brand up in the table. During INSERT ... RETURNING the new
--    row isn't visible to that lookup, so creating a brand failed with "permission denied". Check the row itself instead.
create or replace function public.can_see_brand_row(ws uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.workspace_members m
    where m.workspace_id = ws and m.user_id = auth.uid()
      and (m.role in ('owner','admin') or m.brand_access = 'all'
           or exists (select 1 from public.member_brand_access a where a.member_id = m.id and a.brand_id = b)))
$$;
revoke all on function public.can_see_brand_row(uuid, uuid) from public, anon;
grant execute on function public.can_see_brand_row(uuid, uuid) to authenticated;
alter policy brands_read on public.brands using (public.can_see_brand_row(workspace_id, id));
