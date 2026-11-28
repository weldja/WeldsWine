-- Welds Wine Wisdoms — LAUNCH DAY for the Free plan and Shelf Passes
-- Run this ONCE, when you're ready to start charging, AFTER supabase-plans.sql.
-- Run it in: supabase.com → your project → SQL Editor → New query
--
-- Don't run it again later: step 2 would make everyone who joined since free too.
-- (If you do, remove the extra people with:
--    delete from public.free_members where reason = 'early' and created_at > '<launch date>';)

-- 1. The Free plan: monthly limits for everyone who isn't free for good
--    (label scans 100, shelf scans 2, Wine Intel 10; the shared deals check stays as it is).
--    Shelf Passes add shelf scans when the 2 run out.
insert into public.usage_limit_defaults (feature, monthly_limit) values
  ('label', 100), ('shelf', 2), ('research', 10)
on conflict (feature) do update set monthly_limit = excluded.monthly_limit;

-- 2. Thank you, early members: everyone with an account right now never pays.
--    (Free-trial visitors without an account aren't included.)
insert into public.free_members (user_id, reason, note)
select u.id, 'early', 'Had an account on launch day'
from auth.users u
where not coalesce(u.is_anonymous, false)
on conflict (user_id) do nothing;

-- 3. Check: how many people are free for good
select reason, count(*) as people from public.free_members group by reason order by reason;
