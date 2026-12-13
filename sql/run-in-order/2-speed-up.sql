-- STEP 2 of 4: makes the database do less work. Changes no data. Paste ALL of this and press Run.

-- WeldsWine: RLS performance fixes (Disk IO budget warning)
-- Date: 2026-12-13
--
-- What this does:
--   1. Adds indexes on every column your RLS policies filter or join on,
--      so Postgres can look rows up instead of scanning whole tables.
--   2. Rewrites auth.uid() as (select auth.uid()) in the policies that
--      still use the bare form, so it is worked out ONCE per query
--      instead of once per row.
--
-- What this does NOT do:
--   * It does not change who can see or edit what. Every policy keeps
--     exactly the same meaning; only the USING clause is rewritten.
--     WITH CHECK clauses are left untouched.
--   * It does not touch the helper functions (my_cellar_ids,
--     is_cellar_member, my_cellar_mate_ids) - send their definitions first.
--
-- Safe to run more than once (IF NOT EXISTS / ALTER POLICY).
-- Run in the Supabase SQL Editor. Plain CREATE INDEX briefly locks writes
-- on each table; at your table sizes that is a fraction of a second.

begin;

-- ---------------------------------------------------------------------
-- 1. Indexes for RLS lookups
-- ---------------------------------------------------------------------
create index if not exists idx_wines_user_id            on public.wines (user_id);
create index if not exists idx_wines_cellar_id          on public.wines (cellar_id);
create index if not exists idx_cellars_owner_id         on public.cellars (owner_id);
create index if not exists idx_cellar_members_user_cellar  on public.cellar_members (user_id, cellar_id);
create index if not exists idx_cellar_members_cellar_user  on public.cellar_members (cellar_id, user_id);
create index if not exists idx_wine_comments_cellar_id  on public.wine_comments (cellar_id);
create index if not exists idx_wine_comments_user_id    on public.wine_comments (user_id);
create index if not exists idx_events_cellar_id         on public.events (cellar_id);
create index if not exists idx_events_created_by        on public.events (created_by);
create index if not exists idx_event_wines_event_id     on public.event_wines (event_id);
create index if not exists idx_wine_enrichments_wine_id on public.wine_enrichments (wine_id);
create index if not exists idx_push_subscriptions_user_id on public.push_subscriptions (user_id);

-- ---------------------------------------------------------------------
-- 2. auth.uid() -> (select auth.uid())   (same meaning, evaluated once)
-- ---------------------------------------------------------------------

-- wines
alter policy wines_delete on public.wines
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1 from public.cellars c
      where c.id = wines.cellar_id
        and c.owner_id = (select auth.uid())
    )
  );

alter policy wines_update on public.wines
  using ((select auth.uid()) = user_id);

-- cellars
alter policy cellars_delete on public.cellars
  using (owner_id = (select auth.uid()));

alter policy cellars_select on public.cellars
  using (
    owner_id = (select auth.uid())
    or is_cellar_member(id)
    or invite_token is not null   -- see security note: to be replaced
  );

alter policy cellars_update on public.cellars
  using (owner_id = (select auth.uid()) or is_cellar_member(id));

-- cellar_members
alter policy cellar_members_delete on public.cellar_members
  using (
    (select auth.uid()) = user_id
    or exists (
      select 1 from public.cellars c
      where c.id = cellar_members.cellar_id
        and c.owner_id = (select auth.uid())
    )
  );

alter policy cellar_members_select on public.cellar_members
  using ((select auth.uid()) = user_id or is_cellar_member(cellar_id));

-- wine_comments
alter policy "author can delete own comment" on public.wine_comments
  using (user_id = (select auth.uid()));

alter policy comment_author_update on public.wine_comments
  using ((select auth.uid()) = user_id);

-- profiles
alter policy profiles_update on public.profiles
  using ((select auth.uid()) = id);

alter policy "users can update own profile" on public.profiles
  using (id = (select auth.uid()));

-- events
alter policy events_creator_delete on public.events
  using (created_by = (select auth.uid()));

alter policy events_creator_update on public.events
  using (created_by = (select auth.uid()));

-- push_subscriptions
alter policy own_sub on public.push_subscriptions
  using ((select auth.uid()) = user_id);

alter policy cellar_members_read_subs on public.push_subscriptions
  using (
    exists (
      select 1
      from public.cellar_members cm1
      join public.cellar_members cm2 on cm1.cellar_id = cm2.cellar_id
      where cm1.user_id = (select auth.uid())
        and cm2.user_id = push_subscriptions.user_id
    )
  );

commit;

-- Refresh planner statistics after adding indexes (runs outside the transaction)
analyze public.wines, public.cellars, public.cellar_members,
        public.wine_comments, public.events, public.event_wines,
        public.wine_enrichments, public.push_subscriptions, public.profiles;
