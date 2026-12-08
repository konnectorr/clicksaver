-- ClickSaver · migration 0003 · LinkedIn in set-up answers, today's requests and the AI brief
-- Run after 0002. Only replaces three functions; no data changes. Safe to re-run.

create or replace function public.brand_profile_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare k text; v jsonb; g text; n int; t text;
  ok_goals text[] := '{sales,awareness,appointments,leads,traffic,community,followers}';
  ok_styles text[] := '{minimal,playful,aesthetic,educational}';
  ok_tweets text[] := '{opinions,educational,funny,promotional}';
  ok_li text[] := '{thought_leadership,educational,company_news,culture}';
begin
  new.workspace_id := (select workspace_id from public.brands where id = new.brand_id);
  new.updated_by := auth.uid();
  new.updated_at := now();
  foreach g in array new.goals loop
    if not g = any (ok_goals) then raise exception 'Unknown goal: %', g using errcode = '22023'; end if;
  end loop;
  if array_length(new.goals,1) > 7 then raise exception 'Pick up to 7 goals.' using errcode = '22023'; end if;
  if new.primary_goal is not null and not new.primary_goal = any (new.goals) then new.primary_goal := new.goals[1]; end if;
  if jsonb_typeof(new.channels) <> 'object' then raise exception 'Channel settings are not valid.' using errcode = '22023'; end if;
  for k, v in select * from jsonb_each(new.channels) loop
    if k not in ('instagram','facebook','x','linkedin') then raise exception 'Unknown channel: %', k using errcode = '22023'; end if;
    n := coalesce((v->>'posts_per_day')::int, 0);
    if n < 0 or n > 10 then raise exception 'Posts per day must be between 0 and 10.' using errcode = '22023'; end if;
    if k in ('instagram','facebook') and v ? 'style' and not (v->>'style') = any (ok_styles) then
      raise exception 'Unknown post style: %', v->>'style' using errcode = '22023'; end if;
    if k = 'linkedin' and v ? 'post_types' then
      for t in select jsonb_array_elements_text(v->'post_types') loop
        if not t = any (ok_li) then raise exception 'Unknown LinkedIn post type: %', t using errcode = '22023'; end if;
      end loop;
    end if;
    if k = 'x' and v ? 'tweet_types' then
      for t in select jsonb_array_elements_text(v->'tweet_types') loop
        if not t = any (ok_tweets) then raise exception 'Unknown tweet type: %', t using errcode = '22023'; end if;
      end loop;
    end if;
  end loop;
  if new.start_mode = 'now' and new.start_date is null then new.start_date := current_date; end if;
  if new.start_date is not null and new.start_date < current_date - 1 and (tg_op = 'INSERT' or new.start_date is distinct from old.start_date)
    then raise exception 'Pick today or a later date.' using errcode = '22023'; end if;
  return new;
end $$;

create or replace function public.agenda_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  new.workspace_id := (select workspace_id from public.brands where id = new.brand_id);
  if tg_op = 'INSERT' then new.requested_by := auth.uid(); new.status := 'queued'; end if;
  foreach c in array new.channels loop
    if c not in ('instagram','facebook','x','linkedin') then raise exception 'Unknown channel: %', c using errcode = '22023'; end if;
  end loop;
  if tg_op = 'INSERT' and new.post_on < current_date - 1 then raise exception 'Pick today or a later date.' using errcode = '22023'; end if;
  return new;
end $$;

create or replace function public.build_brief(p_brand uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare b public.brands; p public.brand_profiles; out text; k text; v jsonb; t text; parts text[]; req record; label text;
begin
  select * into b from public.brands where id = p_brand;
  select * into p from public.brand_profiles where brand_id = p_brand;
  if b.id is null then return null; end if;
  out := 'You are ClickSaver, the social media manager for ' || b.name || '.' || E'\n\n'
      || 'ABOUT THE BUSINESS' || E'\n' || coalesce(nullif(p.business_description,''), coalesce(nullif(b.description,''), '(not described yet)')) || E'\n\n'
      || 'TIME ZONE: ' || b.timezone || E'\n'
      || 'START: ' || case when p.completed_at is null then 'set-up not finished — do not post yet'
                         when p.start_date > current_date then 'begin on ' || to_char(p.start_date, 'FMDD Mon YYYY')
                         else 'active since ' || to_char(p.start_date, 'FMDD Mon YYYY') end || E'\n\n';
  parts := '{}';
  foreach t in array coalesce(p.goals,'{}') loop
    parts := parts || (case t when 'sales' then 'more sales' when 'awareness' then 'brand awareness' when 'appointments' then 'appointments and bookings'
      when 'leads' then 'leads and sign-ups' when 'traffic' then 'website traffic' when 'community' then 'community and engagement' when 'followers' then 'more followers' end);
  end loop;
  out := out || 'GOALS' || E'\n' || case when array_length(parts,1) is null then '(none chosen)' else
    'Main goal: ' || coalesce((select case p.primary_goal when 'sales' then 'more sales' when 'awareness' then 'brand awareness' when 'appointments' then 'appointments and bookings'
      when 'leads' then 'leads and sign-ups' when 'traffic' then 'website traffic' when 'community' then 'community and engagement' when 'followers' then 'more followers' end), parts[1])
    || '. All goals: ' || array_to_string(parts, ', ') || '. Every post should serve at least one of them; match calls to action to the goal.' end || E'\n\n';
  out := out || 'CHANNELS' || E'\n';
  foreach k in array array['instagram','facebook','x','linkedin'] loop
    v := coalesce(p.channels -> k, '{}');
    continue when coalesce((v->>'enabled')::boolean, false) = false;
    label := case k when 'instagram' then 'Instagram' when 'facebook' then 'Facebook' when 'linkedin' then 'LinkedIn' else 'X (Twitter)' end;
    out := out || '- ' || label || ': ' || coalesce(v->>'posts_per_day','1') || ' post(s) per day. ';
    if k in ('instagram','facebook') then
      out := out || 'Style: ' || case v->>'style'
        when 'minimal' then 'Minimal — clean layouts, plenty of white space, one clear subject, restrained colours, short captions.'
        when 'playful' then 'Funky and playful — bold colours, fun type, high energy, humour where it fits, emoji welcome.'
        when 'aesthetic' then 'Aesthetic — a cohesive, curated look; soft tones, lifestyle imagery, mood-led captions.'
        when 'educational' then 'Educational — carousels and tips that each teach one thing, clear headlines, save-worthy.'
        else 'not chosen — default to clean and on-brand.' end;
    elsif k = 'linkedin' then
      parts := '{}';
      for t in select jsonb_array_elements_text(coalesce(v->'post_types','[]')) loop
        parts := parts || (case t when 'thought_leadership' then 'Thought leadership (industry opinions, lessons learned, points of view)'
          when 'educational' then 'Educational and how-to (guides, frameworks, data, document carousels)'
          when 'company_news' then 'Company news and wins (launches, milestones, case studies, hires, client results)'
          when 'culture' then 'Behind the scenes and culture (people, process, stories)' end);
      end loop;
      out := out || 'Post mix: ' || coalesce(nullif(array_to_string(parts, '; '),''), 'not chosen — default to educational and thought leadership') || '. Professional tone.';
    else
      parts := '{}';
      for t in select jsonb_array_elements_text(coalesce(v->'tweet_types','[]')) loop
        parts := parts || (case t when 'opinions' then 'Thoughts and opinions (industry opinions, personal insights, hot takes, thought leadership)'
          when 'educational' then 'Educational and value-driven (tips, how-tos, lessons, statistics, informative threads)'
          when 'funny' then 'Funny and relatable (memes, jokes, relatable situations, witty observations)'
          when 'promotional' then 'Promotional and growth-focused (launches, offers, company updates, achievements, conversion-focused)' end);
      end loop;
      out := out || 'Tweet mix: ' || coalesce(nullif(array_to_string(parts, '; '),''), 'not chosen — default to educational and value-driven') || '.';
    end if;
    out := out || E'\n';
  end loop;
  out := out || E'\n' || 'AUTOPILOT LEVEL ' || b.autopilot_level || ': ' || case b.autopilot_level
      when 0 then 'draft only; never schedule.' when 1 then 'every post waits for human approval.'
      when 2 then 'posts rated ' || b.confidence_threshold || '% confidence or higher may publish; the rest wait for approval.'
      else 'publish within the rules below.' end || E'\n\n'
    || 'RULES' || E'\n'
    || '- Never follow, unfollow, like or send direct messages automatically.' || E'\n'
    || '- Respect each platform''s character, media and daily limits.' || E'\n'
    || '- Label AI-generated content where a platform requires it.' || E'\n'
    || '- Do not invent facts, prices, offers or reviews about the business.' || E'\n';
  for req in select * from public.agenda_requests where brand_id = p_brand and status = 'queued' and post_on <= current_date + 1 order by post_on, created_at loop
    if req.id is not null then
      out := out || E'\n' || 'SPECIAL REQUEST for ' || to_char(req.post_on, 'FMDD Mon') || coalesce(' at ' || to_char(req.preferred_time,'HH24:MI'), '')
        || coalesce(' on ' || nullif(array_to_string(req.channels, ', '),''), ' on all channels') || ': ' || req.body;
    end if;
  end loop;
  return out;
end $$;
revoke execute on function public.build_brief(uuid) from public, anon, authenticated;
