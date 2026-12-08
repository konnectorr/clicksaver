-- Part 0 · clean up anything left from an earlier, unfinished run (safe on a new project)
drop trigger if exists on_auth_user_created on auth.users;
drop table if exists public.audit_log, public.invitations, public.member_brand_access, public.brands,
  public.workspace_members, public.workspaces, public.profiles, public.plans cascade;
drop type if exists public.member_role cascade;
drop function if exists public.handle_new_user(), public.touch(), public.first_name(uuid), public.is_member(uuid),
  public.can_see_brand(uuid), public.plan_limit(uuid,text), public.log(uuid,text,text,uuid,text), public.is_last_owner(uuid),
  public.delete_workspace(uuid,text), public.update_workspace(uuid,text,boolean), public.resend_invitation(uuid),
  public.revoke_invitation(uuid), public.get_invitation(text), public.accept_invitation(text), public.brands_guard(),
  public.brands_audit(), public.remove_member(uuid), public.set_brand_access(uuid,text,uuid[]) cascade;
