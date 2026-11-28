-- Welds Wine Wisdoms — the Free plan, Shelf Passes, and free members
-- Run AFTER supabase-usage-limits.sql and supabase-free-trial.sql.
-- Run this once in: supabase.com → your project → SQL Editor → New query
-- Safe to run again (it only creates what is missing and replaces the functions).
-- On its own it only makes your cellar members unlimited; everyone else keeps today's
-- limits. The Free plan's limits (and free-for-good for existing accounts) start when
-- you run supabase-plans-launch.sql on launch day.
--
-- Who gets what, worked out for each person (user_plan below):
--   trial         a visitor trying it without an account (the free-trial allowance)
--   admin         you: unlimited
--   free_forever  never pays, unlimited:
--                   - anyone in a cellar owned by an admin (your cellar members)
--                   - anyone in free_members: friends you've switched to free in the
--                     admin panel, friends who signed up through a friend link,
--                     and everyone who had an account on launch day
--   free          everyone else: the Free limits (usage_limit_defaults). When their
--                 monthly shelf scans run out, they can buy a Shelf Pass (10 more scans,
--                 never expire), paid through Stripe (worker.js "SHELF PASSES").
-- A limit you set for one person in the admin panel (usage_limits) always wins.
--
-- What it adds:
--   free_members            people who never pay, and why
--   friend_links            the private sign-up links that make a friend free
--   billing_customers       each person's Stripe customer (made the first time they buy)
--   shelf_credit_purchases  Shelf Passes bought (each one adds shelf scans)
--   api_usage.paid_credit   marks a shelf scan paid for with a Shelf Pass scan
--   user_plan(), shelf_credits_left(), plan_status(), redeem_friend_link()
--   effective_usage_limit() and claim_usage() now know about free members and Shelf Passes
--
-- None of these tables can be read or changed from the app directly: only the
-- Workers (service key) can. That stops anyone making themselves free or adding scans.

-- 1. People who never pay
create table if not exists public.free_members (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  reason     text not null default 'friend' check (reason in ('early', 'friend', 'admin')),
  note       text,
  created_at timestamptz not null default now()
);
alter table public.free_members enable row level security;

-- 2. Friend links: weldswine.co.uk/?friend=<code>
create table if not exists public.friend_links (
  code       text primary key,
  label      text,
  uses       integer not null default 0,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
alter table public.friend_links enable row level security;

-- 3. Each person's Stripe customer, one row per person
create table if not exists public.billing_customers (
  user_id            uuid primary key references auth.users(id) on delete cascade,
  stripe_customer_id text,
  last_notice        text,                     -- e.g. 'refused_country' (not a UK address, refunded)
  updated_at         timestamptz not null default now()
);
create index if not exists billing_customers_customer_idx on public.billing_customers (stripe_customer_id);
alter table public.billing_customers enable row level security;

-- 4. Shelf Passes bought. stripe_session_id stops one payment being counted twice.
--    To take back the scans from a pass you refund by hand in Stripe, delete its row here.
create table if not exists public.shelf_credit_purchases (
  id                bigserial primary key,
  user_id           uuid not null references auth.users(id) on delete cascade,
  credits           integer not null check (credits > 0),
  stripe_session_id text unique,
  note              text,
  created_at        timestamptz not null default now()
);
create index if not exists shelf_credit_purchases_user_idx on public.shelf_credit_purchases (user_id);
alter table public.shelf_credit_purchases enable row level security;

-- A shelf scan paid for with a Shelf Pass scan (doesn't count towards the monthly limit)
alter table public.api_usage add column if not exists paid_credit boolean not null default false;

-- 5. Which plan someone is on: { "plan": ..., "reason": ... }
create or replace function public.user_plan(p_user uuid)
returns jsonb language plpgsql stable security definer set search_path = public, auth as $$
declare
  v_reason text;
begin
  if is_trial_user(p_user) then return jsonb_build_object('plan', 'trial'); end if;
  if exists (select 1 from profiles where id = p_user and coalesce(is_admin, false)) then
    return jsonb_build_object('plan', 'admin');
  end if;
  select reason into v_reason from free_members where user_id = p_user;
  if found then return jsonb_build_object('plan', 'free_forever', 'reason', v_reason); end if;
  -- In a cellar owned by an admin: your cellar members are always free
  if exists (
    select 1 from cellar_members m
    join cellars c on c.id = m.cellar_id
    join profiles o on o.id = c.owner_id
    where m.user_id = p_user and coalesce(o.is_admin, false)
  ) then
    return jsonb_build_object('plan', 'free_forever', 'reason', 'cellar');
  end if;
  return jsonb_build_object('plan', 'free');
end $$;

-- Shelf Pass scans left: bought, minus used (a scan that failed gives its scan back)
create or replace function public.shelf_credits_left(p_user uuid)
returns integer language sql stable security definer set search_path = public as $$
  select greatest(
    coalesce((select sum(credits) from shelf_credit_purchases where user_id = p_user), 0)
    - (select count(*) from api_usage where user_id = p_user and paid_credit and status <> 'failed'),
    0)::integer
$$;

-- 6. The limit that applies to one person for one feature: { "limit": n or null, "source": ... }
create or replace function public.effective_usage_limit(p_user uuid, p_feature text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_limit integer;
  v_plan  text;
begin
  select monthly_limit into v_limit from usage_limits where user_id = p_user and feature = p_feature;
  if found then return jsonb_build_object('limit', v_limit, 'source', 'user'); end if;
  v_plan := user_plan(p_user) ->> 'plan';
  if v_plan = 'trial' then
    select per_user into v_limit from usage_trial_settings where feature = p_feature;
    if not found then v_limit := 0; end if;
    return jsonb_build_object('limit', v_limit, 'source', 'trial');
  end if;
  if v_plan = 'admin' then return jsonb_build_object('limit', null, 'source', 'admin'); end if;
  if v_plan = 'free_forever' then return jsonb_build_object('limit', null, 'source', 'free_forever'); end if;
  select monthly_limit into v_limit from usage_limit_defaults where feature = p_feature;
  return jsonb_build_object('limit', v_limit, 'source', 'default');
end $$;

-- 7. Check the limit and, if there's room, record the call as 'pending'.
-- Returns { allowed, id, used, limit, resets_at, trial, reason, plan, source, credit, credits_left }
--   reason (when not allowed): 'limit' = this person's limit, 'trial_busy' = the daily trial cap
--   credit: this shelf scan used a Shelf Pass scan
create or replace function public.claim_usage(p_user uuid, p_feature text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_trial   boolean := is_trial_user(p_user);
  v_start   timestamptz := usage_month_start();
  v_lim     jsonb;
  v_limit   integer;
  v_plan    text;
  v_used    integer;
  v_cap     integer;
  v_today   integer;
  v_credits integer;
  v_id      bigint;
  v_reset   timestamptz := ((date_trunc('month', now() at time zone 'Europe/London') + interval '1 month') at time zone 'Europe/London');
begin
  -- One claim at a time per person and feature, so two quick taps can't both squeeze in
  perform pg_advisory_xact_lock(hashtext(p_user::text || ':' || p_feature));
  v_lim   := effective_usage_limit(p_user, p_feature);
  v_limit := (v_lim ->> 'limit')::integer;
  v_plan  := user_plan(p_user) ->> 'plan';

  if v_trial then
    -- Trial: counted over all time, and never resets
    select count(*) into v_used from api_usage
      where user_id = p_user and feature = p_feature and status <> 'failed';
    if v_limit is not null and v_used >= v_limit then
      return jsonb_build_object('allowed', false, 'used', v_used, 'limit', v_limit, 'resets_at', null, 'trial', true, 'reason', 'limit', 'plan', v_plan);
    end if;
    -- Safety valve: all trial visitors together, over the last 24 hours
    perform pg_advisory_xact_lock(hashtext('trial-cap:' || p_feature));
    select daily_total into v_cap from usage_trial_settings where feature = p_feature;
    if v_cap is not null then
      select count(*) into v_today from api_usage
        where trial and feature = p_feature and status <> 'failed' and created_at > now() - interval '24 hours';
      if v_today >= v_cap then
        return jsonb_build_object('allowed', false, 'used', v_used, 'limit', v_limit, 'resets_at', null, 'trial', true, 'reason', 'trial_busy', 'plan', v_plan);
      end if;
    end if;
    insert into api_usage (user_id, feature, trial) values (p_user, p_feature, true) returning id into v_id;
    return jsonb_build_object('allowed', true, 'id', v_id, 'used', v_used + 1, 'limit', v_limit, 'resets_at', null, 'trial', true, 'plan', v_plan);
  end if;

  -- Members: per calendar month. Free-trial use and Shelf Pass scans don't count.
  select count(*) into v_used from api_usage
    where user_id = p_user and feature = p_feature and status <> 'failed'
      and not trial and not paid_credit and created_at >= v_start;
  if v_limit is not null and v_used >= v_limit then
    -- Out of monthly shelf scans: use a Shelf Pass scan if they have one
    if p_feature = 'shelf' then
      perform pg_advisory_xact_lock(hashtext(p_user::text || ':shelf-credits'));
      v_credits := shelf_credits_left(p_user);
      if v_credits > 0 then
        insert into api_usage (user_id, feature, paid_credit) values (p_user, p_feature, true) returning id into v_id;
        return jsonb_build_object('allowed', true, 'id', v_id, 'used', v_used, 'limit', v_limit, 'resets_at', v_reset,
          'trial', false, 'plan', v_plan, 'credit', true, 'credits_left', v_credits - 1);
      end if;
    end if;
    return jsonb_build_object('allowed', false, 'used', v_used, 'limit', v_limit, 'resets_at', v_reset, 'trial', false,
      'reason', 'limit', 'plan', v_plan, 'source', v_lim ->> 'source',
      'credits_left', case when p_feature = 'shelf' then 0 else null end);
  end if;
  insert into api_usage (user_id, feature) values (p_user, p_feature) returning id into v_id;
  return jsonb_build_object('allowed', true, 'id', v_id, 'used', v_used + 1, 'limit', v_limit, 'resets_at', v_reset, 'trial', false, 'plan', v_plan);
end $$;

-- 8. Everything the "Your plan" screen needs, in one call
create or replace function public.plan_status(p_user uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_trial    boolean := is_trial_user(p_user);
  v_start    timestamptz := usage_month_start();
  v_features jsonb := '{}'::jsonb;
  v_f        text;
  v_lim      jsonb;
  v_used     integer;
  v_notice   text;
begin
  foreach v_f in array array['label', 'shelf', 'research'] loop
    v_lim := effective_usage_limit(p_user, v_f);
    if v_trial then
      select count(*) into v_used from api_usage where user_id = p_user and feature = v_f and status <> 'failed';
    else
      select count(*) into v_used from api_usage
        where user_id = p_user and feature = v_f and status <> 'failed'
          and not trial and not paid_credit and created_at >= v_start;
    end if;
    v_features := v_features || jsonb_build_object(v_f, jsonb_build_object(
      'limit', (v_lim ->> 'limit')::integer, 'source', v_lim ->> 'source', 'used', v_used));
  end loop;
  select last_notice into v_notice from billing_customers where user_id = p_user;
  return jsonb_build_object(
    'plan', user_plan(p_user),
    'features', v_features,
    'credits_left', shelf_credits_left(p_user),
    'resets_at', case when v_trial then null
      else ((date_trunc('month', now() at time zone 'Europe/London') + interval '1 month') at time zone 'Europe/London') end,
    'last_notice', v_notice);
end $$;

-- 9. Someone signed up through a friend link: make them free for good.
-- Returns { ok, already } or { ok: false, error: 'INVALID_LINK' | 'SIGN_UP_FIRST' }
create or replace function public.redeem_friend_link(p_user uuid, p_code text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text;
  v_rows integer;
begin
  if is_trial_user(p_user) then return jsonb_build_object('ok', false, 'error', 'SIGN_UP_FIRST'); end if;
  select code into v_code from friend_links where code = p_code and revoked_at is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'INVALID_LINK'); end if;
  insert into free_members (user_id, reason, note) values (p_user, 'friend', 'Friend link ' || v_code)
    on conflict (user_id) do nothing;
  get diagnostics v_rows = row_count;
  if v_rows > 0 then update friend_links set uses = uses + 1 where code = v_code; end if;
  return jsonb_build_object('ok', true, 'already', v_rows = 0);
end $$;

-- Only the Workers (service key) may call these
revoke all on function public.user_plan(uuid) from public, anon, authenticated;
revoke all on function public.shelf_credits_left(uuid) from public, anon, authenticated;
revoke all on function public.effective_usage_limit(uuid, text) from public, anon, authenticated;
revoke all on function public.claim_usage(uuid, text) from public, anon, authenticated;
revoke all on function public.plan_status(uuid) from public, anon, authenticated;
revoke all on function public.redeem_friend_link(uuid, text) from public, anon, authenticated;
grant execute on function public.user_plan(uuid) to service_role;
grant execute on function public.shelf_credits_left(uuid) to service_role;
grant execute on function public.effective_usage_limit(uuid, text) to service_role;
grant execute on function public.claim_usage(uuid, text) to service_role;
grant execute on function public.plan_status(uuid) to service_role;
grant execute on function public.redeem_friend_link(uuid, text) to service_role;

-- Let the API see the new tables and functions straight away
notify pgrst, 'reload schema';
