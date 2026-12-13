-- Shelf Scanner memory: one settled quality score per wine.
-- Creates a new table and one function. Changes and deletes nothing else.
-- Paste ALL of this into the Supabase SQL Editor and press Run.
--
-- How it is used (shelf-worker.js):
--   * After each shelf scan the worker saves the score the AI gave each wine.
--     quality_score is a running average (recent scans count the most once a
--     wine has been seen more than 20 times).
--   * Once a wine has been seen at least twice, later scans use the settled
--     score instead of that day's guess, so picks stay consistent.
--   * To correct a wine yourself: Table Editor -> wine_scores, set
--     quality_score to your figure and tick "locked". Scans then always use
--     your figure and never change it.

create table if not exists public.wine_scores (
  key           text primary key,           -- style + the words of producer and name, sorted
  name          text not null,
  producer      text,
  style         text,
  quality_score numeric(4,2) not null,      -- 1 to 10
  times_seen    integer not null default 1,
  locked        boolean not null default false,
  shops         text[] not null default '{}',
  first_seen    timestamptz not null default now(),
  last_seen     timestamptz not null default now()
);

-- Only the shelf worker (service key) may read or write it.
-- RLS on with no policies = no access for signed-in users or visitors.
alter table public.wine_scores enable row level security;
revoke all on public.wine_scores from anon, authenticated;

-- Save a scan's scores in one call. Locked rows keep their score.
create or replace function public.record_wine_scores(p_rows jsonb, p_shop text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  r      jsonb;
  v_shop text := nullif(left(btrim(coalesce(p_shop, '')), 60), '');
  v_q    numeric;
begin
  for r in select * from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) limit 80 loop
    v_q := (r->>'quality_score')::numeric;
    if coalesce(r->>'key', '') = '' or coalesce(r->>'name', '') = ''
       or v_q is null or v_q < 1 or v_q > 10 then
      continue;
    end if;

    insert into public.wine_scores as w (key, name, producer, style, quality_score, shops)
    values (left(r->>'key', 200), left(r->>'name', 120), left(r->>'producer', 80),
            left(r->>'style', 20), v_q,
            case when v_shop is null then '{}'::text[] else array[v_shop] end)
    on conflict (key) do update set
      quality_score = case when w.locked then w.quality_score
                      else round((w.quality_score * least(w.times_seen, 20) + excluded.quality_score)
                                 / (least(w.times_seen, 20) + 1), 2) end,
      times_seen    = w.times_seen + 1,
      last_seen     = now(),
      shops         = case when v_shop is null or v_shop = any(w.shops) then w.shops
                      else w.shops || v_shop end;
  end loop;
end;
$$;

revoke all on function public.record_wine_scores(jsonb, text) from public, anon, authenticated;
grant execute on function public.record_wine_scores(jsonb, text) to service_role;
