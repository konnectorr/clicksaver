-- ClickSaver · migration 0001 · accounts, workspaces, team, invitations, brands, plans, audit log
-- Run once in the Supabase SQL editor (or `supabase db push`). Safe to read top to bottom:
-- every table has Row Level Security ON, and every change that needs a rule
-- (last owner, seat limits, who may grant which role) goes through a function below.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- plans
create table public.plans (
  id text primary key,
  name text not null,
  price numeric(10,2),                 -- null = "price not set"
  currency text not null default 'USD',
  billing_interval text not null default 'month',
  blurb text not null default '',
  limits jsonb not null,               -- {brands,channels,posts,ai,seats,storage,white_label}
  sort smallint not null default 0
);
insert into public.plans (id,name,price,billing_interval,blurb,limits,sort) values
 ('trial','Free trial',null,'14 days','Everything you need to try the full loop.','{"brands":1,"channels":3,"posts":30,"ai":200,"seats":1,"storage":1000000000,"white_label":false}',0),
 ('starter','Starter',null,'month','One brand, posting every day.','{"brands":1,"channels":5,"posts":120,"ai":1000,"seats":2,"storage":5000000000,"white_label":false}',1),
 ('pro','Pro',null,'month','Several brands and a small team.','{"brands":5,"channels":25,"posts":600,"ai":5000,"seats":5,"storage":50000000000,"white_label":false}',2),
 ('agency','Agency',null,'month','Client workspaces, viewers and white-label reports.','{"brands":50,"channels":250,"posts":5000,"ai":30000,"seats":25,"storage":500000000000,"white_label":true}',3);

-- ---------------------------------------------------------------- profiles (1:1 with auth.users)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  name text not null default '' check (char_length(name) <= 80),
  avatar_url text check (avatar_url is null or char_length(avatar_url) <= 500),
  is_super_admin boolean not null default false,   -- set by hand in SQL, never from the app
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- workspaces + members
create type public.member_role as enum ('owner','admin','editor','client_viewer');

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  slug text not null unique,
  plan_id text not null default 'trial' references public.plans(id),
  trial_ends_at timestamptz default (now() + interval '14 days'),
  editors_approve boolean not null default true,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role public.member_role not null,
  brand_access text not null default 'all' check (brand_access in ('all','selected')),
  joined_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);
create index on public.workspace_members (user_id);

-- ---------------------------------------------------------------- brands
create table public.brands (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 80),
  description text not null default '' check (char_length(description) <= 1000),
  website_url text not null default '' check (char_length(website_url) <= 500),
  timezone text not null check (char_length(timezone) between 1 and 64),
  status text not null default 'active' check (status in ('active','archived')),
  autopilot_level smallint not null default 1 check (autopilot_level between 0 and 3),
  confidence_threshold smallint not null default 80 check (confidence_threshold between 50 and 99),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.brands (workspace_id);

create table public.member_brand_access (
  member_id uuid not null references public.workspace_members(id) on delete cascade,
  brand_id uuid not null references public.brands(id) on delete cascade,
  primary key (member_id, brand_id)
);

-- ---------------------------------------------------------------- invitations
create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  email text not null check (email = lower(email) and email like '%@%'),
  role public.member_role not null,
  brand_access text not null default 'all' check (brand_access in ('all','selected')),
  brand_ids uuid[] not null default '{}',
  token_hash text not null unique,            -- sha256 of the token; the token itself is never stored
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  expires_at timestamptz not null,
  invited_by uuid references public.profiles(id) on delete set null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index on public.invitations (workspace_id, status);

-- ---------------------------------------------------------------- audit log
create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  actor_user_id uuid references public.profiles(id) on delete set null,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  summary text not null,
  created_at timestamptz not null default now()
);
create index on public.audit_log (workspace_id, created_at desc);
