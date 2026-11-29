-- =====================================================================
-- Welds Wine Wisdoms: Stage 1 database performance + security tidy-up
-- Run once in Supabase > SQL Editor. Everything is in one transaction,
-- so either all of it applies or none of it does.
-- No data is changed or deleted. To undo, run stage1_rollback.sql.
-- =====================================================================
begin;

-- ---------------------------------------------------------------------
-- 1. Helper functions that work out "my cellar(s)" and "my cellar-mates"
--    ONCE per query, instead of once for every wine row.
--    security definer = they can read cellar_members on your behalf.
--    search_path = '' and fully qualified names = can't be hijacked.
-- ---------------------------------------------------------------------
create or replace function public.my_cellar_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select cm.cellar_id
  from public.cellar_members cm
  where cm.user_id = auth.uid()
$$;

create or replace function public.my_cellar_mate_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select cm2.user_id
  from public.cellar_members cm1
  join public.cellar_members cm2 on cm2.cellar_id = cm1.cellar_id
  where cm1.user_id = auth.uid()
$$;

-- ---------------------------------------------------------------------
-- 2. Security fix: lock the search_path on the two existing helpers.
--    (Their behaviour is unchanged; this just stops them being tricked
--    into using a look-alike table from another schema.)
-- ---------------------------------------------------------------------
alter function public.is_cellar_member(uuid)   set search_path = public;
alter function public.shares_cellar_with(uuid) set search_path = public;

-- ---------------------------------------------------------------------
-- 3. Faster security policies. Same rules as before, worded so Postgres
--    evaluates them once per query rather than once per row.
-- ---------------------------------------------------------------------

-- Wines: you see your own wines, wines in your cellar, and wines added
-- by people who share your cellar (exactly as before).
alter policy wines_select on public.wines
  using (
    user_id = (select auth.uid())
    or cellar_id in (select public.my_cellar_ids())
    or user_id   in (select public.my_cellar_mate_ids())
  );

-- Comments: cellar members can read comments in their cellar.
alter policy "cellar members can read comments" on public.wine_comments
  using (
    cellar_id in (select public.my_cellar_ids())
  );

-- Comments: cellar members can post, as themselves, in their cellar.
alter policy "cellar members can post comments" on public.wine_comments
  with check (
    user_id = (select auth.uid())
    and cellar_id in (select public.my_cellar_ids())
  );

-- Enrichments (flavour notes etc.) for wines in your cellar.
alter policy "Cellar members can view enrichments for cellar wines" on public.wine_enrichments
  using (
    wine_id in (
      select w.id from public.wines w
      where w.cellar_id is not null
        and w.cellar_id in (select public.my_cellar_ids())
    )
  );

-- Enrichments for your own wines.
alter policy "Users can view enrichments for their own wines" on public.wine_enrichments
  using (
    wine_id in (
      select w.id from public.wines w
      where w.user_id = (select auth.uid())
    )
  );

-- ---------------------------------------------------------------------
-- 4. Indexes
-- ---------------------------------------------------------------------
create index if not exists wines_cellar_id_idx         on public.wines (cellar_id);
create index if not exists wine_comments_wine_id_idx   on public.wine_comments (wine_id);
create index if not exists wine_comments_cellar_id_idx on public.wine_comments (cellar_id);

-- Duplicate: wine_enrichments_wine_id_key (unique) already covers wine_id.
drop index if exists public.idx_wine_enrichments_wine_id;

-- Refresh Postgres's statistics so it uses the new indexes straight away.
analyze public.wines;
analyze public.wine_comments;
analyze public.wine_enrichments;

commit;
