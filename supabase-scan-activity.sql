-- Welds Wine Wisdoms — scan activity feed, daily summary and admin alerts
-- Run AFTER supabase-usage-limits.sql and supabase-free-trial.sql.
-- Run once in: supabase.com → your project → SQL Editor → New query. Safe to run again.
--
-- What it adds:
--   api_usage.summary / city / country   what a scan found, and roughly where from
--                                        (city and country from Cloudflare; no IP addresses)
--   api_usage.notified                   whether the alerts job has looked at the row yet
--   usage_denials                        scans turned away by a limit (these used to leave no trace)
--   admin_alert_settings                 each admin's choices: daily summary, instant alerts
--   scan_activity_summary / _day         the numbers for the daily summary and the Activity tab
--   scan_user_kinds                      names and guest/member for the Activity tab
--   take_scan_events                     hands new scans to the alerts job once each
--   take_due_digests                     which admins are due today's summary (once a day each)
--
-- Nothing changes for the people scanning. The worker fills the new columns in from
-- now on; older scans keep what they had.

-- 1. More detail on each scan
alter table public.api_usage add column if not exists summary text;
alter table public.api_usage add column if not exists city text;
alter table public.api_usage add column if not exists country text;
-- Existing rows count as already seen (so turning alerts on doesn't send a flood
-- about old scans); new rows start unseen.
alter table public.api_usage add column if not exists notified boolean not null default true;
alter table public.api_usage alter column notified set default false;
create index if not exists api_usage_unnotified_idx on public.api_usage (id) where not notified;

-- 2. Scans turned away by a limit
create table if not exists public.usage_denials (
  id         bigserial primary key,
  user_id    uuid references auth.users(id) on delete set null,
  feature    text not null,
  reason     text not null default 'limit',   -- 'limit' or 'trial_busy' (the daily cap for all guests)
  trial      boolean not null default false,
  used       integer,
  "limit"    integer,
  city       text,
  country    text,
  notified   boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists usage_denials_time_idx on public.usage_denials (created_at);
create index if not exists usage_denials_unnotified_idx on public.usage_denials (id) where not notified;
-- Only the Workers (service key) read or write it: no policies on purpose
alter table public.usage_denials enable row level security;

-- 3. Each admin's alert choices (an admin with no row gets the defaults)
create table if not exists public.admin_alert_settings (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  digest           text not null default 'email' check (digest in ('off', 'email', 'push', 'both')),
  alert_new_guest  boolean not null default true,    -- a guest's first scan
  alert_limit      boolean not null default true,    -- someone runs out of scans (or the daily guest cap is hit)
  alert_failed     boolean not null default false,   -- a scan fails
  alert_every_scan boolean not null default false,   -- every scan
  last_digest      date,
  updated_at       timestamptz not null default now()
);
alter table public.admin_alert_settings enable row level security;

-- 4. The numbers for one period
create or replace function public.scan_activity_summary(p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path = public as $$
  with u as (
    select * from api_usage
     where created_at >= p_from and created_at < p_to and feature in ('label', 'shelf', 'research')
  ), d as (
    select * from usage_denials where created_at >= p_from and created_at < p_to
  ), g as (
    select user_id, min(created_at) as first_in_period from u where trial and user_id is not null group by user_id
  )
  select jsonb_build_object(
    'scans', (select count(*) from u where status <> 'failed'),
    'by_feature', coalesce((select jsonb_object_agg(feature, x) from (
        select feature, jsonb_build_object(
          'guest',  count(*) filter (where trial and status <> 'failed'),
          'member', count(*) filter (where not trial and status <> 'failed'),
          'failed', count(*) filter (where status = 'failed'),
          'cost',   coalesce(sum(cost_usd), 0)) as x
        from u group by feature) s), '{}'::jsonb),
    'guests',  (select count(*) from g),
    'members', (select count(distinct user_id) from u where not trial),
    'new_guests', (select count(*) from g
                    where not exists (select 1 from api_usage o where o.user_id = g.user_id and o.created_at < p_from)),
    'returning_guests', (select count(*) from g
                    where exists (select 1 from api_usage o where o.user_id = g.user_id and o.created_at < p_from)),
    'failed',  (select count(*) from u where status = 'failed'),
    'denied',  (select count(*) from d),
    'denied_guests', (select count(*) from d where trial),
    'guest_cap_hit', (select count(*) from d where reason = 'trial_busy'),
    -- Every AI call in the period, including re-picks and deals checks
    'cost', (select coalesce(sum(cost_usd), 0) from api_usage where created_at >= p_from and created_at < p_to),
    'top_wines', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (
        select summary as wine, count(*) as n from u
         where feature = 'label' and status = 'ok' and summary is not null
         group by summary order by count(*) desc, summary limit 5) t),
    'places', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (
        select concat_ws(', ', city, country) as place, count(*) as n from u
         where country is not null
         group by city, country order by count(*) desc limit 5) t)
  )
$$;

-- The same for one UK calendar day
create or replace function public.scan_activity_summary_day(p_day date)
returns jsonb language sql stable security definer set search_path = public as $$
  select scan_activity_summary(p_day::timestamp at time zone 'Europe/London',
                               (p_day + 1)::timestamp at time zone 'Europe/London')
$$;

-- 5. Names, and guest or member, for a list of people
create or replace function public.scan_user_kinds(p_ids uuid[])
returns jsonb language sql stable security definer set search_path = public, auth as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', u.id,
           'name', p.display_name,
           'email', u.email,
           'guest', coalesce(u.is_anonymous, false),
           'admin', coalesce(p.is_admin, false))), '[]'::jsonb)
    from auth.users u left join public.profiles p on p.id = u.id
   where u.id = any(p_ids)
$$;

-- 6. New scans and turned-away scans for the alerts job, each handed out once.
-- A scan still 'pending' after 15 minutes is handed out anyway (it never finished).
create or replace function public.take_scan_events(p_limit integer default 200)
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_scans jsonb;
  v_denials jsonb;
begin
  with picked as (
    select id from api_usage
     where not notified and (status <> 'pending' or created_at < now() - interval '15 minutes')
     order by id limit p_limit
     for update skip locked
  ), marked as (
    update api_usage a set notified = true from picked where a.id = picked.id
    returning a.id, a.user_id, a.feature, a.status, a.trial, a.summary, a.city, a.country, a.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'user_id', m.user_id, 'feature', m.feature, 'status', m.status, 'trial', m.trial,
           'summary', m.summary, 'city', m.city, 'country', m.country, 'created_at', m.created_at,
           'first_guest_scan', m.trial and not exists (select 1 from api_usage o where o.user_id = m.user_id and o.id < m.id),
           'name', p.display_name, 'guest', coalesce(au.is_anonymous, false), 'admin', coalesce(p.is_admin, false))
           order by m.id), '[]'::jsonb)
    into v_scans
    from marked m
    left join public.profiles p on p.id = m.user_id
    left join auth.users au on au.id = m.user_id
   where m.feature in ('label', 'shelf', 'research');

  with picked as (
    select id from usage_denials where not notified order by id limit p_limit for update skip locked
  ), marked as (
    update usage_denials d set notified = true from picked where d.id = picked.id
    returning d.id, d.user_id, d.feature, d.reason, d.trial, d.used, d."limit", d.city, d.country, d.created_at
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'user_id', m.user_id, 'feature', m.feature, 'reason', m.reason, 'trial', m.trial,
           'used', m.used, 'limit', m."limit", 'city', m.city, 'country', m.country, 'created_at', m.created_at,
           -- Already turned away for this in the last day? Then don't alert again.
           'repeat', exists (select 1 from usage_denials o where o.user_id is not distinct from m.user_id
                              and o.feature = m.feature and o.reason = m.reason and o.id < m.id
                              and o.created_at > m.created_at - interval '24 hours'),
           'name', p.display_name, 'guest', coalesce(au.is_anonymous, false), 'admin', coalesce(p.is_admin, false))
           order by m.id), '[]'::jsonb)
    into v_denials
    from marked m
    left join public.profiles p on p.id = m.user_id
    left join auth.users au on au.id = m.user_id;

  return jsonb_build_object('scans', v_scans, 'denials', v_denials);
end $$;

-- 7. Admins due today's summary. Marks them as sent, so each gets it once a day.
create or replace function public.take_due_digests(p_today date)
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v jsonb;
begin
  insert into admin_alert_settings (user_id)
    select pr.id from profiles pr where pr.is_admin
  on conflict do nothing;
  with due as (
    update admin_alert_settings s set last_digest = p_today
      from profiles pr
     where pr.id = s.user_id and pr.is_admin and s.digest <> 'off'
       and (s.last_digest is null or s.last_digest < p_today)
    returning s.user_id, s.digest
  )
  select coalesce(jsonb_agg(jsonb_build_object('user_id', due.user_id, 'digest', due.digest, 'email', au.email)), '[]'::jsonb)
    into v
    from due left join auth.users au on au.id = due.user_id;
  return v;
end $$;

-- Only the Workers (service key) may call these
revoke all on function public.scan_activity_summary(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.scan_activity_summary_day(date) from public, anon, authenticated;
revoke all on function public.scan_user_kinds(uuid[]) from public, anon, authenticated;
revoke all on function public.take_scan_events(integer) from public, anon, authenticated;
revoke all on function public.take_due_digests(date) from public, anon, authenticated;
grant execute on function public.scan_activity_summary(timestamptz, timestamptz) to service_role;
grant execute on function public.scan_activity_summary_day(date) to service_role;
grant execute on function public.scan_user_kinds(uuid[]) to service_role;
grant execute on function public.take_scan_events(integer) to service_role;
grant execute on function public.take_due_digests(date) to service_role;

notify pgrst, 'reload schema';
