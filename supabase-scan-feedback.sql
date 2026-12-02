-- Welds Wine Wisdoms — scan accuracy ratings and the growth funnel
-- Run AFTER supabase-usage-limits.sql, supabase-free-trial.sql and supabase-scan-activity.sql.
-- Run once in: supabase.com → your project → SQL Editor → New query. Safe to run again.
--
-- What it adds:
--   api_usage.feedback ...   how a scan was rated:
--                              shelf scans: 'up' or 'down' (the thumbs under the picks), plus an optional note
--                              label scans: 'kept' (saved as read) or 'edited' (changed before saving),
--                                           plus which fields were changed
--   rate_scan()               lets a signed-in person (or guest) rate their OWN recent scan
--   guest_starts              everyone who arrived as a guest, and whether they went on to create
--                             an account. Kept even after an old guest account is deleted, so the
--                             numbers stay right. Filled in by a trigger on auth.users.
--   growth_funnel()           the numbers for the admin Activity tab: guests → accounts → coming back,
--                             and how the scans were rated
--   delete_old_scan_records() tidy-up to match the privacy policy (scan records kept up to 2 years)
--
-- Nothing changes for the people scanning: rating is optional and never blocks anything.

-- 1. Ratings on scans
alter table public.api_usage add column if not exists feedback text;
alter table public.api_usage add column if not exists feedback_note text;
alter table public.api_usage add column if not exists feedback_fields text[];
alter table public.api_usage add column if not exists feedback_at timestamptz;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'api_usage_feedback_check') then
    alter table public.api_usage add constraint api_usage_feedback_check
      check (feedback is null or feedback in ('up', 'down', 'kept', 'edited'));
  end if;
end $$;
create index if not exists api_usage_feedback_time_idx on public.api_usage (created_at) where feedback is not null;

-- Rate one of your own scans from the last 7 days. Returns true if it was saved.
-- Shelf scans take 'up' or 'down'; label scans take 'kept' or 'edited'.
-- Rating again replaces the earlier rating (people change their minds).
create or replace function public.rate_scan(p_scan bigint, p_verdict text, p_note text default null, p_fields text[] default null)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_feature text;
begin
  if auth.uid() is null then return false; end if;
  select feature into v_feature from api_usage
   where id = p_scan and user_id = auth.uid() and status <> 'failed'
     and created_at > now() - interval '7 days';
  if not found then return false; end if;
  if not ((v_feature = 'shelf' and p_verdict in ('up', 'down'))
       or (v_feature = 'label' and p_verdict in ('kept', 'edited'))) then
    return false;
  end if;
  update api_usage set
    feedback        = p_verdict,
    feedback_note   = nullif(left(trim(coalesce(p_note, '')), 500), ''),
    -- Only the label fields the form fills in, each once
    feedback_fields = case when p_fields is null then null else (
      select array_agg(distinct f order by f) from unnest(p_fields[1:12]) f
       where f in ('name', 'winery', 'vintage', 'country', 'region', 'grape', 'style')) end,
    feedback_at     = now()
  where id = p_scan;
  return true;
end $$;

-- 2. Who arrived as a guest, and who went on to create an account
create table if not exists public.guest_starts (
  user_id      uuid primary key,          -- no foreign key on purpose: the row outlives a deleted guest
  started_at   timestamptz not null default now(),
  converted    boolean not null default false,
  converted_at timestamptz                -- null for accounts created before this was set up
);
-- Only the Workers (service key) read it: no policies on purpose
alter table public.guest_starts enable row level security;
create index if not exists guest_starts_started_idx on public.guest_starts (started_at);

create or replace function public.track_guest_start()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  begin
    if tg_op = 'INSERT' and coalesce(new.is_anonymous, false) then
      insert into guest_starts (user_id, started_at) values (new.id, coalesce(new.created_at, now()))
      on conflict (user_id) do nothing;
    elsif tg_op = 'UPDATE' and coalesce(old.is_anonymous, false) and not coalesce(new.is_anonymous, false) then
      insert into guest_starts (user_id, started_at, converted, converted_at)
      values (new.id, coalesce(new.created_at, now()), true, now())
      on conflict (user_id) do update set converted = true, converted_at = coalesce(guest_starts.converted_at, now());
    end if;
  exception when others then
    -- Never stop anyone signing up because of a counting problem
    raise warning 'track_guest_start: %', sqlerrm;
  end;
  return new;
end $$;

drop trigger if exists track_guest_start on auth.users;
create trigger track_guest_start
  after insert or update of is_anonymous on auth.users
  for each row execute function public.track_guest_start();

-- Fill in the people who were already here:
--   guests still on a guest account
insert into public.guest_starts (user_id, started_at)
  select u.id, u.created_at from auth.users u where u.is_anonymous
on conflict (user_id) do nothing;
--   accounts that started as guests (they made free-trial scans)
insert into public.guest_starts (user_id, started_at, converted)
  select u.id, u.created_at, true from auth.users u
   where not coalesce(u.is_anonymous, false)
     and exists (select 1 from public.api_usage a where a.user_id = u.id and a.trial)
on conflict (user_id) do nothing;

-- 3. The funnel for people who arrived between p_from and p_to (admins left out)
--   guests          arrived as a guest
--   guests_scanned  ... and finished at least one scan (old guests who were tidied away
--                   no longer count here, so keep the period under 30 days for this one)
--   converted       ... and went on to create an account
--   direct          created an account straight away, without trying as a guest first
--   members         direct + converted: the people the "coming back" numbers are about
--   came_back       did something (a scan or a saved wine) on a later day than they arrived
--   week_eligible / active_after_7d    arrived at least 7 days ago / and did something 7+ days after arriving
--   month_eligible / active_after_30d  the same for 30 days
--   journal_keepers  saved at least one wine; journal_returners  saved wines on 2 or more different days
-- plus "ratings": how the scans made in the period were rated.
create or replace function public.growth_funnel(p_from timestamptz, p_to timestamptz)
returns jsonb language sql stable security definer set search_path = public, auth as $$
  with admins as (
    select id from profiles where coalesce(is_admin, false)
  ), g as (
    select gs.* from guest_starts gs
     where gs.started_at >= p_from and gs.started_at < p_to
       and gs.user_id not in (select id from admins)
  ), direct as (
    select u.id as user_id, u.created_at as joined_at from auth.users u
     where u.created_at >= p_from and u.created_at < p_to
       and not coalesce(u.is_anonymous, false)
       and not exists (select 1 from guest_starts gs where gs.user_id = u.id)
       and u.id not in (select id from admins)
  ), m as (
    select user_id, joined_at from direct
    union all
    select user_id, started_at from g where converted
  ), act as (
    -- Things a person did: finished scans and saved wines
    select a.user_id, a.created_at from api_usage a
     where a.status = 'ok' and a.user_id in (select user_id from m)
    union all
    select w.user_id, w.created_at from wines w
     where w.user_id in (select user_id from m)
  ), per as (
    select m.user_id, m.joined_at,
      bool_or((act.created_at at time zone 'Europe/London')::date > (m.joined_at at time zone 'Europe/London')::date) as came_back,
      bool_or(act.created_at >= m.joined_at + interval '7 days')  as after7,
      bool_or(act.created_at >= m.joined_at + interval '30 days') as after30
    from m left join act on act.user_id = m.user_id
    group by m.user_id, m.joined_at
  ), wine_days as (
    select w.user_id, count(distinct (w.created_at at time zone 'Europe/London')::date) as days
      from wines w where w.user_id in (select user_id from m)
     group by w.user_id
  ), r as (
    select feature, feedback, feedback_fields, feedback_note, summary, created_at from api_usage
     where created_at >= p_from and created_at < p_to and status = 'ok' and feature in ('shelf', 'label')
       and (user_id is null or user_id not in (select id from admins))
  )
  select jsonb_build_object(
    'guests',          (select count(*) from g),
    'guests_scanned',  (select count(*) from g where exists (
                          select 1 from api_usage a where a.user_id = g.user_id and a.status = 'ok')),
    'converted',       (select count(*) from g where converted),
    'direct',          (select count(*) from direct),
    'members',         (select count(*) from m),
    'came_back',       (select count(*) from per where came_back),
    'week_eligible',   (select count(*) from per where joined_at <= now() - interval '7 days'),
    'active_after_7d', (select count(*) from per where joined_at <= now() - interval '7 days' and after7),
    'month_eligible',  (select count(*) from per where joined_at <= now() - interval '30 days'),
    'active_after_30d',(select count(*) from per where joined_at <= now() - interval '30 days' and after30),
    'journal_keepers', (select count(*) from wine_days),
    'journal_returners',(select count(*) from wine_days where days >= 2),
    'ratings', jsonb_build_object(
      'shelf_scans',  (select count(*) from r where feature = 'shelf'),
      'shelf_up',     (select count(*) from r where feature = 'shelf' and feedback = 'up'),
      'shelf_down',   (select count(*) from r where feature = 'shelf' and feedback = 'down'),
      'label_scans',  (select count(*) from r where feature = 'label'),
      'label_kept',   (select count(*) from r where feature = 'label' and feedback = 'kept'),
      'label_edited', (select count(*) from r where feature = 'label' and feedback = 'edited'),
      'edited_fields', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (
          select f as field, count(*) as n from r, unnest(r.feedback_fields) f
           where r.feature = 'label' and r.feedback = 'edited'
           group by f order by count(*) desc, f) t),
      'shelf_notes', (select coalesce(jsonb_agg(t), '[]'::jsonb) from (
          select feedback, feedback_note as note, summary, created_at from r
           where feature = 'shelf' and feedback_note is not null
           order by created_at desc limit 10) t)
    )
  )
$$;

-- 4. Tidy-up to match the privacy policy: scan records are kept for up to 2 years.
-- Run by hand when you like:  select public.delete_old_scan_records(24);
create or replace function public.delete_old_scan_records(p_months integer default 24)
returns integer language plpgsql security definer set search_path = public as $$
declare v_a integer; v_d integer;
begin
  delete from api_usage where created_at < now() - make_interval(months => greatest(p_months, 1));
  get diagnostics v_a = row_count;
  delete from usage_denials where created_at < now() - make_interval(months => greatest(p_months, 1));
  get diagnostics v_d = row_count;
  return v_a + v_d;
end $$;

-- Who may call what
revoke all on function public.rate_scan(bigint, text, text, text[]) from public, anon;
grant execute on function public.rate_scan(bigint, text, text, text[]) to authenticated;   -- guests are "authenticated" too
revoke all on function public.track_guest_start() from public, anon, authenticated;
revoke all on function public.growth_funnel(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.delete_old_scan_records(integer) from public, anon, authenticated;
grant execute on function public.growth_funnel(timestamptz, timestamptz) to service_role;
grant execute on function public.delete_old_scan_records(integer) to service_role;

notify pgrst, 'reload schema';
