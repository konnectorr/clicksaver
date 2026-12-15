-- ClickSaver 0008: save posts, calendars, media and everything else in the workspace to the database.
-- Safe to run more than once. Run after Parts 0–11.

-- 1. one table holds every piece of brand content (posts, schedules, approvals, comments, media details, channels...)
create table if not exists public.content_items (
  kind         text not null check (kind ~ '^[a-z_]{2,30}$'),
  id           text not null check (length(id) between 1 and 80),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  brand_id     uuid not null references public.brands(id) on delete cascade,
  data         jsonb not null,
  status       text,
  scheduled_at timestamptz,
  updated_at   timestamptz not null default now(),
  updated_by   uuid references auth.users(id) on delete set null,
  primary key (kind, id),
  constraint content_items_size check (octet_length(data::text) < 300000)
);
create index if not exists content_items_brand on public.content_items (brand_id, kind);
create index if not exists content_items_due on public.content_items (kind, status, scheduled_at) where scheduled_at is not null;

-- 2. who may change content: owners, admins and editors of a brand they can see;
--    client viewers may only approve, comment on and update the status of posts
create or replace function public.can_write_content(b uuid, k text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.can_see_brand(b) and exists (
    select 1 from public.brands br
    join public.workspace_members m on m.workspace_id = br.workspace_id and m.user_id = auth.uid()
    where br.id = b and (m.role in ('owner','admin','editor')
      or (m.role = 'client_viewer' and k in ('approval','comment','post'))))
$$;

-- 3. the server fills in workspace, time, author and the fields the scheduler needs
create or replace function public.content_items_fill() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  select workspace_id into new.workspace_id from public.brands where id = new.brand_id;
  if new.workspace_id is null then raise exception 'Brand not found' using errcode = 'P0002'; end if;
  new.updated_at := now();
  new.updated_by := auth.uid();
  if new.kind in ('post','target') then
    new.status := left(new.data->>'status', 30);
    new.scheduled_at := case when coalesce(new.data->>'scheduled_at','') = '' then null
                             else (new.data->>'scheduled_at')::timestamptz end;
  else
    new.status := null; new.scheduled_at := null;
  end if;
  return new;
end $$;
drop trigger if exists t_content_items_fill on public.content_items;
create trigger t_content_items_fill before insert or update on public.content_items
  for each row execute function public.content_items_fill();

alter table public.content_items enable row level security;
drop policy if exists content_read on public.content_items;
drop policy if exists content_insert on public.content_items;
drop policy if exists content_update on public.content_items;
drop policy if exists content_delete on public.content_items;
create policy content_read   on public.content_items for select to authenticated using (public.can_see_brand(brand_id));
create policy content_insert on public.content_items for insert to authenticated with check (public.can_write_content(brand_id, kind));
create policy content_update on public.content_items for update to authenticated
  using (public.can_write_content(brand_id, kind)) with check (public.can_write_content(brand_id, kind));
create policy content_delete on public.content_items for delete to authenticated using (public.can_write_content(brand_id, kind));
grant select, insert, update, delete on public.content_items to authenticated;

-- 4. media files: stored in the private post-images bucket at {workspace}/{brand}/media/{file}
update storage.buckets
   set file_size_limit = 52428800,
       allowed_mime_types = array['image/jpeg','image/png','image/webp','image/gif','video/mp4','video/quicktime','video/webm']
 where id = 'post-images';

drop policy if exists post_images_upload on storage.objects;
create policy post_images_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'post-images'
              and (storage.foldername(name))[1] ~ '^[0-9a-f-]{36}$'
              and (storage.foldername(name))[2] ~ '^[0-9a-f-]{36}$'
              and public.can_write_content(((storage.foldername(name))[2])::uuid, 'media')
              and exists (select 1 from public.brands b where b.id = ((storage.foldername(name))[2])::uuid
                          and b.workspace_id = ((storage.foldername(name))[1])::uuid));
drop policy if exists post_images_update on storage.objects;
create policy post_images_update on storage.objects for update to authenticated
  using (bucket_id = 'post-images' and (storage.foldername(name))[2] ~ '^[0-9a-f-]{36}$'
         and public.can_write_content(((storage.foldername(name))[2])::uuid, 'media'));
drop policy if exists post_images_delete on storage.objects;
create policy post_images_delete on storage.objects for delete to authenticated
  using (bucket_id = 'post-images' and (storage.foldername(name))[2] ~ '^[0-9a-f-]{36}$'
         and public.can_write_content(((storage.foldername(name))[2])::uuid, 'media'));
