-- Shelf Scanner picks log: the top 3 picks from every shelf scan.
-- Creates one new table and one function. Changes and deletes nothing else.
-- Paste ALL of this into the Supabase SQL Editor and press Run.
-- Safe to run more than once.
--
-- What it records (shelf-worker.js saves it, after the scan has been sent back):
--   * One row per successful shelf scan: the shop, what the person asked for
--     (best value, budget or treat; colour; loyalty card), how many wines were
--     found, the AI's one-line summary of the shelf, and the top 3 picks with
--     their prices, quality and value scores, confidence and reason.
--   * No photos, no names, no email addresses, no location. The row is linked
--     only to the scan's existing record in api_usage (by its id), so:
--       - the admin can join it to the scan's rating (thumbs up or down),
--       - when old scan records are tidied up (delete_old_scan_records),
--         the picks for those scans go with them automatically.
--
-- Why it is cheap on the free tier:
--   * One small insert per scan (about 1-2 KB), sent after the person already
--     has their results, so it adds no waiting and can never break a scan.
--   * The scan record's id is the primary key, so there is no extra id column
--     or extra index to keep up to date. Just one more index, for "by shop".
--   * 10,000 scans is roughly 15 MB, well inside the free 500 MB.

create table if not exists public.shelf_picks (
  scan_id       bigint primary key references public.api_usage(id) on delete cascade,
  scanned_at    timestamptz not null default now(),
  shop          text check (shop is null or length(shop) <= 60),
  shop_guessed  boolean not null default false,  -- true = the AI worked the shop out from the photos
  mode          text not null default 'value' check (mode in ('value', 'budget', 'treat')),
  want          text check (want is null or want in ('red', 'white', 'rose')),
  budget        numeric(6,2),
  loyalty_card  boolean not null default false,
  taste_used    boolean not null default false,  -- true = the person's own journal nudged close picks
  wine_count    smallint not null default 0,
  priced_count  smallint not null default 0,     -- wines with a readable price
  summary       text check (summary is null or length(summary) <= 400),
  -- Up to 3 picks, best first. Each one:
  -- {"rank":1,"key":"red:...","name":"...","producer":"...","style":"Red","grape":"...",
  --  "region":"...","country":"...","vintage":2021,"price":8.5,"loyalty_price":7.5,
  --  "quality_score":7,"value_score":8,"confidence":"high","from_memory":false,
  --  "note":"25% off, was £10","reason":"..."}
  -- "key" is the same key as wine_scores.key, so the two tables can be joined.
  picks         jsonb not null default '[]'::jsonb
                check (jsonb_typeof(picks) = 'array' and jsonb_array_length(picks) <= 3)
);

create index if not exists shelf_picks_shop_time_idx on public.shelf_picks (shop, scanned_at desc);

-- Only the shelf worker (service key) may read or write the table directly.
-- RLS on with no policies = no access for signed-in users or visitors.
alter table public.shelf_picks enable row level security;
revoke all on public.shelf_picks from anon, authenticated;


-- When someone corrects the shop on the results page, fix it here too.
-- Only for their OWN shelf scan from the last 7 days (the same rule as rate_scan).
-- Returns true if a row was changed.
create or replace function public.correct_scan_shop(p_scan bigint, p_shop text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_shop text := nullif(left(btrim(coalesce(p_shop, '')), 60), '');
begin
  if auth.uid() is null then return false; end if;
  -- Strip anything that isn't ordinary text (no control characters or angle brackets)
  v_shop := nullif(btrim(regexp_replace(coalesce(v_shop, ''), '[[:cntrl:]<>]', '', 'g')), '');

  if not exists (
    select 1 from public.api_usage
     where id = p_scan and user_id = auth.uid() and feature = 'shelf'
       and status = 'ok' and created_at > now() - interval '7 days'
  ) then
    return false;
  end if;

  update public.shelf_picks
     set shop = v_shop, shop_guessed = false
   where scan_id = p_scan
     and (shop is distinct from v_shop or shop_guessed);   -- no write if nothing changed
  return found;
end;
$$;

revoke all on function public.correct_scan_shop(bigint, text) from public, anon;
grant execute on function public.correct_scan_shop(bigint, text) to authenticated;


-- ── Handy queries for later (not run by this script) ───────────────
--
-- Most-picked wines by shop over the last 90 days, from scans nobody
-- rated thumbs-down, ignoring picks that were nudged by someone's own taste:
--
--   select p.shop, x->>'name' as wine, count(*) as times_picked,
--          round(avg((x->>'value_score')::numeric), 1) as avg_value,
--          round(avg(coalesce((x->>'loyalty_price')::numeric, (x->>'price')::numeric)), 2) as avg_price
--     from public.shelf_picks p
--     join public.api_usage u on u.id = p.scan_id
--     cross join lateral jsonb_array_elements(p.picks) x
--    where p.scanned_at > now() - interval '90 days'
--      and not p.taste_used
--      and coalesce(u.feedback, '') <> 'down'
--    group by p.shop, x->>'name'
--   having count(*) >= 2
--    order by p.shop, times_picked desc, avg_value desc;
--
-- The number-one pick from each of the latest 20 scans:
--
--   select scanned_at, shop, picks->0->>'name' as top_pick, picks->0->>'price' as price
--     from public.shelf_picks order by scanned_at desc limit 20;
