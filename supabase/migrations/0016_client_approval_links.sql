-- 0016: client approval links that work for a client who isn't signed in.
-- The agency creates the link in the app (stored in content_items as kind 'approval_link').
-- These two functions let anyone holding a valid, unexpired token see that brand's posts awaiting approval
-- and approve them or request changes. Nothing else is readable or writable through them.

create or replace function public.approval_link_view(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare l public.content_items; b public.brands;
begin
  if p_token is null or length(p_token) < 16 or length(p_token) > 200 then return jsonb_build_object('error','invalid'); end if;
  select * into l from public.content_items where kind = 'approval_link' and data->>'token' = p_token limit 1;
  if not found then return jsonb_build_object('error','invalid'); end if;
  if coalesce((l.data->>'expires_at')::timestamptz, now() - interval '1 second') < now() then return jsonb_build_object('error','expired'); end if;
  select * into b from public.brands where id = l.brand_id and status = 'active';
  if not found then return jsonb_build_object('error','invalid'); end if;
  return jsonb_build_object(
    'link', jsonb_build_object('id', l.data->>'id', 'token', p_token, 'email', l.data->>'email', 'brand_id', b.id,
                               'workspace_id', b.workspace_id, 'expires_at', l.data->>'expires_at'),
    'brand', jsonb_build_object('id', b.id, 'workspace_id', b.workspace_id, 'name', b.name, 'timezone', b.timezone, 'status', b.status,
                                'autopilot_level', b.autopilot_level, 'confidence_threshold', b.confidence_threshold),
    'posts', coalesce((select jsonb_agg(c.data) from public.content_items c
                        where c.brand_id = b.id and c.kind = 'post' and c.status = 'needs_approval'), '[]'::jsonb),
    'channels', coalesce((select jsonb_agg(jsonb_build_object('id', sc.id, 'brand_id', sc.brand_id, 'platform', sc.platform,
                           'external_account_id', sc.external_id, 'handle', sc.handle, 'display_name', coalesce(sc.display_name, sc.handle, 'Account'),
                           'avatar_url', sc.avatar_url, 'queue_paused', sc.queue_paused, 'route', 'native', 'live', true,
                           'status', case when sc.status = 'needs_reauth' then 'needs_reauth' when sc.queue_paused then 'paused' else 'connected' end))
                          from public.social_connections sc where sc.brand_id = b.id and sc.status <> 'revoked'), '[]'::jsonb));
end $$;

create or replace function public.approval_link_decide(p_token text, p_post text, p_decision text, p_comment text default '')
returns jsonb language plpgsql volatile security definer set search_path = public as $$
declare l public.content_items; p public.content_items; v jsonb; sc public.social_connections; held boolean;
        st text; now_iso text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
        cmt text := left(btrim(coalesce(p_comment,'')), 2000);
begin
  if p_decision not in ('approved','changes_requested') then raise exception 'Unknown decision.' using errcode = '22023'; end if;
  if p_token is null or length(p_token) < 16 or length(p_token) > 200 then raise exception 'This approval link isn''t valid any more.' using errcode = 'P0002'; end if;
  select * into l from public.content_items where kind = 'approval_link' and data->>'token' = p_token limit 1;
  if not found or coalesce((l.data->>'expires_at')::timestamptz, now() - interval '1 second') < now() then
    raise exception 'This approval link isn''t valid any more.' using errcode = 'P0002'; end if;
  select * into p from public.content_items where kind = 'post' and id = p_post and brand_id = l.brand_id for update;
  if not found then raise exception 'Post not found.' using errcode = 'P0002'; end if;
  if p.status not in ('needs_approval','changes_requested') then raise exception 'This post is not waiting for approval.' using errcode = 'P0001'; end if;
  if p_decision <> 'approved' and cmt = '' then raise exception 'Add a comment so the writer knows what to change.' using errcode = '22023'; end if;

  insert into public.content_items (kind, id, workspace_id, brand_id, data) values ('approval', gen_random_uuid()::text, l.workspace_id, l.brand_id,
    jsonb_build_object('id', gen_random_uuid()::text, 'post_id', p.id, 'actor', null, 'actor_email', l.data->>'email', 'ip', null,
                       'decision', p_decision, 'comment', cmt, 'via', 'client_link', 'created_at', now_iso));
  if cmt <> '' then
    insert into public.content_items (kind, id, workspace_id, brand_id, data) values ('comment', gen_random_uuid()::text, l.workspace_id, l.brand_id,
      jsonb_build_object('id', gen_random_uuid()::text, 'post_id', p.id, 'user_id', null, 'author', l.data->>'email',
                         'body', case when p_decision = 'approved' then 'Approved: ' else 'Changes requested: ' end || cmt, 'created_at', now_iso));
  end if;

  if p_decision = 'approved' then
    if p.scheduled_at is not null and p.scheduled_at > now() then
      -- same as the app's scheduleTargets(): one target per channel, held if the channel is paused or disconnected
      delete from public.content_items where kind = 'target' and data->>'post_id' = p.id and coalesce(status,'') <> 'published';
      for v in select * from jsonb_array_elements(coalesce(p.data->'variants','[]'::jsonb)) loop
        continue when exists (select 1 from public.content_items t where t.kind = 'target' and t.data->>'post_id' = p.id
                                and t.data->>'channel_id' = v->>'channel_id' and t.status = 'published');
        sc := null;
        select * into sc from public.social_connections where id::text = v->>'channel_id' and brand_id = l.brand_id and status <> 'revoked';
        held := sc.id is null or coalesce(sc.queue_paused, false) or coalesce(sc.status,'') in ('needs_reauth','paused','disconnected');
        insert into public.content_items (kind, id, workspace_id, brand_id, data) values ('target', gen_random_uuid()::text, l.workspace_id, l.brand_id,
          jsonb_build_object('id', gen_random_uuid()::text, 'post_id', p.id, 'channel_id', v->>'channel_id',
            'status', case when held then 'held' else 'scheduled' end, 'held_reason', case when held then 'channel' end,
            'scheduled_at', p.data->>'scheduled_at', 'idempotency_key', p.id || ':' || (v->>'channel_id'), 'attempts', 0,
            'provider_post_id', null, 'published_url', null, 'error_code', null,
            'error_message', case when held then 'The channel is paused or needs reconnecting. The post waits and resumes when it is back.' end,
            'published_at', null, 'created_at', now_iso));
      end loop;
      st := 'scheduled';
    else
      st := 'approved';
    end if;
  else
    st := 'changes_requested';
  end if;
  update public.content_items set data = jsonb_set(jsonb_set(p.data, '{status}', to_jsonb(st)), '{updated_at}', to_jsonb(now_iso))
   where kind = 'post' and id = p.id;
  perform public.log(l.workspace_id, 'approval.' || p_decision, 'post', null,
    (l.data->>'email') || case when p_decision = 'approved' then ' approved “' else ' asked for changes to “' end
    || coalesce(nullif(p.data->>'title',''), left(p.data->>'body', 60), 'a post') || '” via the client link');
  return jsonb_build_object('status', st);
end $$;

revoke all on function public.approval_link_view(text) from public;
revoke all on function public.approval_link_decide(text, text, text, text) from public;
grant execute on function public.approval_link_view(text) to anon, authenticated;
grant execute on function public.approval_link_decide(text, text, text, text) to anon, authenticated;
