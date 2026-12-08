-- ClickSaver 0006: AI images for Instagram (Claude writes the prompt, OpenAI draws it). Safe to run more than once.

-- private bucket; only the AI function writes, workspace members can read their own images
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('post-images', 'post-images', false, 10485760, array['image/jpeg','image/png','image/webp'])
on conflict (id) do nothing;

drop policy if exists post_images_read on storage.objects;
create policy post_images_read on storage.objects for select to authenticated
  using (bucket_id = 'post-images'
         and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
         and public.is_member(((storage.foldername(name))[1])::uuid));

-- monthly image allowance per plan (change in Super admin → Plans, or here)
update public.plans set limits = limits || '{"images":20}'::jsonb   where id = 'trial'   and not (limits ? 'images');
update public.plans set limits = limits || '{"images":90}'::jsonb   where id = 'starter' and not (limits ? 'images');
update public.plans set limits = limits || '{"images":400}'::jsonb  where id = 'pro'     and not (limits ? 'images');
update public.plans set limits = limits || '{"images":3000}'::jsonb where id = 'agency'  and not (limits ? 'images');

-- images have their own allowance, so they don't use AI writing credits
create or replace function public.ai_used_this_month(p_ws uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select count(*) from public.ai_usage
  where workspace_id = p_ws and success and task <> 'image'
    and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
    and (auth.uid() is null or public.is_member(p_ws))
$$;

create or replace function public.images_used_this_month(p_ws uuid) returns bigint
language sql stable security definer set search_path = public as $$
  select count(*) from public.ai_usage
  where workspace_id = p_ws and success and task = 'image'
    and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'
    and (auth.uid() is null or public.is_member(p_ws))
$$;
revoke all on function public.images_used_this_month(uuid) from public, anon;
grant execute on function public.images_used_this_month(uuid) to authenticated;
