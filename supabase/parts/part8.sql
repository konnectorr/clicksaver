-- ClickSaver 0004: Terms acceptance records, account self-deletion, support messages.
-- Safe to run more than once.

-- ---------------------------------------------------------------- helpers
create or replace function public.legal_version() returns text
language sql immutable as $$ select '2026-12-07'::text $$;   -- bump when Terms/Privacy change

create or replace function public.is_super_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_super_admin from public.profiles where id = auth.uid()), false)
$$;

-- ---------------------------------------------------------------- Terms acceptance
alter table public.profiles add column if not exists terms_version text;
alter table public.profiles add column if not exists terms_accepted_at timestamptz;
-- users still update only name and avatar_url (column grants from 0001); these two are written by functions below

create table if not exists public.legal_acceptances (
  id bigserial primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  terms_version text not null check (char_length(terms_version) <= 20),
  method text not null check (method in ('signup','google_signup','update')),
  accepted_at timestamptz not null default now()
);
create index if not exists legal_acceptances_user on public.legal_acceptances(user_id);
alter table public.legal_acceptances enable row level security;
drop policy if exists legal_read on public.legal_acceptances;
create policy legal_read on public.legal_acceptances for select to authenticated
  using (user_id = auth.uid() or public.is_super_admin());
revoke all on public.legal_acceptances from anon, authenticated;
grant select on public.legal_acceptances to authenticated;

-- sign-up with email: the app sends terms_version in the sign-up metadata after the box is ticked
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare v text := left(nullif(btrim(coalesce(new.raw_user_meta_data->>'terms_version','')), ''), 20);
begin
  insert into public.profiles (id, email, name, avatar_url)
  values (new.id, lower(new.email),
          left(coalesce(new.raw_user_meta_data->>'name', new.raw_user_meta_data->>'full_name', ''), 80),
          new.raw_user_meta_data->>'avatar_url')
  on conflict (id) do nothing;
  if v = public.legal_version() then
    update public.profiles set terms_version = v, terms_accepted_at = now() where id = new.id;
    insert into public.legal_acceptances (user_id, terms_version, method) values (new.id, v, 'signup');
  end if;
  return new;
end $$;

-- Google sign-up and later Terms updates
create or replace function public.accept_terms(p_version text, p_method text default 'update') returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '28000'; end if;
  if p_version is distinct from public.legal_version() then
    raise exception 'These Terms have been updated. Reload the page and review the latest version.' using errcode = '22023';
  end if;
  if p_method is null or p_method not in ('google_signup','update') then p_method := 'update'; end if;
  update public.profiles set terms_version = p_version, terms_accepted_at = now() where id = auth.uid();
  insert into public.legal_acceptances (user_id, terms_version, method) values (auth.uid(), p_version, p_method);
end $$;
revoke all on function public.accept_terms(text, text) from public, anon;
grant execute on function public.accept_terms(text, text) to authenticated;

-- ---------------------------------------------------------------- delete my account
create or replace function public.delete_my_account(p_confirm text) returns void
language plpgsql security definer set search_path = public, auth as $$
declare me uuid := auth.uid(); blocked text;
begin
  if me is null then raise exception 'Sign in first.' using errcode = '28000'; end if;
  if lower(btrim(coalesce(p_confirm, ''))) is distinct from (select email from public.profiles where id = me) then
    raise exception 'Type your email address exactly to confirm.' using errcode = '22023';
  end if;
  select string_agg(w.name, ', ' order by w.name) into blocked
  from public.workspace_members m join public.workspaces w on w.id = m.workspace_id
  where m.user_id = me and m.role = 'owner'
    and not exists (select 1 from public.workspace_members o where o.workspace_id = m.workspace_id and o.role = 'owner' and o.user_id <> me)
    and exists (select 1 from public.workspace_members x where x.workspace_id = m.workspace_id and x.user_id <> me);
  if blocked is not null then
    raise exception 'You’re the only owner of %. Make someone else an owner or delete the workspace first.', blocked using errcode = '42501';
  end if;
  -- workspaces where I am the only member go with me (their brands, profiles and content cascade)
  delete from public.workspaces w
  where exists (select 1 from public.workspace_members m where m.workspace_id = w.id and m.user_id = me)
    and not exists (select 1 from public.workspace_members x where x.workspace_id = w.id and x.user_id <> me);
  -- removing the auth user cascades to profiles, memberships and acceptances
  delete from auth.users where id = me;
end $$;
revoke all on function public.delete_my_account(text) from public, anon;
grant execute on function public.delete_my_account(text) to authenticated;

-- ---------------------------------------------------------------- support messages (the contact route in the policies)
create table if not exists public.contact_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  email text not null check (char_length(email) between 3 and 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$'),
  topic text not null check (topic in ('support','billing','privacy','deletion','legal','other')),
  message text not null check (char_length(message) between 10 and 5000),
  status text not null default 'new' check (status in ('new','done')),
  created_at timestamptz not null default now()
);
create index if not exists contact_messages_email_time on public.contact_messages(lower(email), created_at desc);
alter table public.contact_messages enable row level security;
drop policy if exists contact_admin_read on public.contact_messages;
create policy contact_admin_read on public.contact_messages for select to authenticated using (public.is_super_admin());
revoke all on public.contact_messages from anon, authenticated;
grant select on public.contact_messages to authenticated;

create or replace function public.submit_contact(p_name text, p_email text, p_topic text, p_message text) returns void
language plpgsql security definer set search_path = public as $$
begin
  p_email := lower(btrim(coalesce(p_email, '')));
  if (select count(*) from public.contact_messages where lower(email) = p_email and created_at > now() - interval '1 hour') >= 3 then
    raise exception 'You’ve sent several messages in the last hour. Please wait a little before sending another.' using errcode = '54000';
  end if;
  if (select count(*) from public.contact_messages where created_at > now() - interval '1 hour') >= 300 then
    raise exception 'Support is very busy right now. Please try again in an hour.' using errcode = '54000';
  end if;
  insert into public.contact_messages (user_id, name, email, topic, message)
  values (auth.uid(), btrim(coalesce(p_name, '')), p_email, coalesce(p_topic, 'other'), btrim(coalesce(p_message, '')));
end $$;
revoke all on function public.submit_contact(text, text, text, text) from public;
grant execute on function public.submit_contact(text, text, text, text) to anon, authenticated;

create or replace function public.set_contact_status(p_id uuid, p_status text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_super_admin() then raise exception 'Super admins only.' using errcode = '42501'; end if;
  if p_status not in ('new','done') then raise exception 'Unknown status.' using errcode = '22023'; end if;
  update public.contact_messages set status = p_status where id = p_id;
end $$;
revoke all on function public.set_contact_status(uuid, text) from public, anon;
grant execute on function public.set_contact_status(uuid, text) to authenticated;
