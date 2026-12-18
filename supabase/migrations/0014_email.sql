-- ClickSaver 0014: ClickSaver's own emails (welcome, plan) are sent by the "notify" edge function.
-- Safe to run more than once.
create extension if not exists pg_net;

-- One row per email sent, so each email goes out once. Only the service role reads or writes it.
create table if not exists public.email_log (
  id bigserial primary key,
  kind text not null,
  ref text not null,
  meta jsonb not null default '{}',
  sent_at timestamptz not null default now(),
  unique (kind, ref)
);
alter table public.email_log enable row level security;
revoke all on public.email_log from anon, authenticated;
create index if not exists email_log_ws on public.email_log ((meta->>'workspace_id'), sent_at desc) where kind = 'plan';

-- Asks the notify function to send. Never blocks or fails the change that triggered it.
create or replace function public.notify_email(payload jsonb) returns void
language plpgsql security definer set search_path = public, extensions as $$
begin
  perform net.http_post(
    url := 'https://edszexhtytbklehuvpfl.supabase.co/functions/v1/notify',
    body := payload,
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 5000);
exception when others then
  raise warning 'notify_email: %', sqlerrm;
end $$;
revoke all on function public.notify_email(jsonb) from public, anon, authenticated;

-- Welcome email: when an email address is confirmed (Google sign-ups are confirmed on creation).
create or replace function public.email_on_user_confirmed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email_confirmed_at is not null and (tg_op = 'INSERT' or old.email_confirmed_at is null) then
    perform public.notify_email(jsonb_build_object('type', 'welcome', 'user_id', new.id));
  end if;
  return new;
end $$;
drop trigger if exists clicksaver_welcome_email on auth.users;
create trigger clicksaver_welcome_email after insert or update of email_confirmed_at on auth.users
  for each row execute function public.email_on_user_confirmed();

-- Plan email: when a workspace moves to a paid plan (Stripe will update plan_id; Super admin can too).
create or replace function public.email_on_plan_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.plan_id is distinct from old.plan_id and new.plan_id <> 'trial' then
    perform public.notify_email(jsonb_build_object('type', 'plan', 'workspace_id', new.id));
  end if;
  return new;
end $$;
drop trigger if exists clicksaver_plan_email on public.workspaces;
create trigger clicksaver_plan_email after update of plan_id on public.workspaces
  for each row execute function public.email_on_plan_change();

select 'email setup ready' as status;
