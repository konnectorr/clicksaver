-- ClickSaver 0014: allow a published post to be recorded as deleted (Facebook edit/delete). Safe to run more than once.
alter table public.social_publishes drop constraint if exists social_publishes_status_check;
alter table public.social_publishes add constraint social_publishes_status_check
  check (status in ('publishing','published','failed','deleted'));
