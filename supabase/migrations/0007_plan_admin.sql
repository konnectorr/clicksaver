-- ClickSaver 0007: super admins edit plan prices and usage limits from the app (Super admin → Plans).
-- Safe to run more than once. Needs Part 8 (is_super_admin) first.

create or replace function public.admin_save_plan(p_id text, p_name text, p_price numeric, p_blurb text, p_limits jsonb)
returns public.plans
language plpgsql security definer set search_path = public as $$
declare
  k text; v jsonb; n numeric; result public.plans;
  counts constant text[] := array['brands','channels','posts','ai','images','seats','storage'];
begin
  if not public.is_super_admin() then
    raise exception 'Only super admins can change plans.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.plans where id = p_id) then
    raise exception 'That plan doesn''t exist.' using errcode = '22023';
  end if;
  if p_limits is null or jsonb_typeof(p_limits) <> 'object' then
    raise exception 'Limits are missing.' using errcode = '22023';
  end if;
  foreach k in array counts loop
    v := p_limits -> k;
    if v is null or jsonb_typeof(v) <> 'number' then
      raise exception 'Set a number for "%".', k using errcode = '22023';
    end if;
    n := (v #>> '{}')::numeric;
    if n < 0 or n <> trunc(n) or n > 1e15 then
      raise exception 'The "%" limit must be a whole number, 0 or more.', k using errcode = '22023';
    end if;
    if k in ('brands','seats') and n < 1 then
      raise exception 'Every plan needs at least 1 %.', case k when 'brands' then 'brand' else 'team seat' end using errcode = '22023';
    end if;
  end loop;
  if jsonb_typeof(p_limits -> 'white_label') is distinct from 'boolean' then
    raise exception 'White-label must be on or off.' using errcode = '22023';
  end if;
  if p_price is not null and (p_price < 0 or p_price > 100000) then
    raise exception 'Price must be between 0 and 100,000.' using errcode = '22023';
  end if;

  update public.plans set
    name   = coalesce(nullif(left(btrim(coalesce(p_name, '')), 40), ''), name),
    price  = round(p_price, 2),
    blurb  = coalesce(left(p_blurb, 200), blurb),
    limits = (select jsonb_object_agg(key, value) from jsonb_each(p_limits)
              where key = any(counts || array['white_label']))
  where id = p_id
  returning * into result;
  return result;
end $$;
revoke all on function public.admin_save_plan(text, text, numeric, text, jsonb) from public, anon;
grant execute on function public.admin_save_plan(text, text, numeric, text, jsonb) to authenticated;
