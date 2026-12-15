-- ClickSaver 0012: publish scheduled posts from the server every minute, even when nobody has the app open.
-- Safe to run more than once. Needs the "social" Edge Function deployed (Verify JWT off).
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- remove an older copy of the job, then schedule it again
select cron.unschedule(jobid) from cron.job where jobname = 'clicksaver-publish';
select cron.schedule(
  'clicksaver-publish',
  '* * * * *',
  $$ select net.http_post(
       url := 'https://edszexhtytbklehuvpfl.supabase.co/functions/v1/social',
       body := '{"action":"tick"}'::jsonb,
       headers := '{"Content-Type":"application/json"}'::jsonb,
       timeout_milliseconds := 55000) $$
);

-- the scheduler reads posts by their target's post_id
create index if not exists content_items_target_post on public.content_items ((data->>'post_id')) where kind = 'target';
