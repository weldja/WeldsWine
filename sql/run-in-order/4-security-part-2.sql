-- STEP 4 of 4: ONLY after the new app.html is live and an invite link has been tested. Paste ALL of this and press Run.

-- (only after the new app.html is live and tested)
-- =====================================================================
begin;

-- 3a. Members: anyone could add THEMSELVES to ANY cellar.
--     Now only the cellar owner can add rows directly (the app only does
--     this to re-attach an owner to their own cellar); everyone else joins
--     through join_cellar(), which checks the token first.
alter policy cellar_members_insert on public.cellar_members
  with check (
    exists (
      select 1 from public.cellars c
      where c.id = cellar_members.cellar_id
        and c.owner_id = (select auth.uid())
    )
  );

-- 3b. Cellars: stop exposing every cellar that has an invite token
--     (including the token itself) to every signed-in user.
alter policy cellars_select on public.cellars
  using (
    owner_id = (select auth.uid())
    or is_cellar_member(id)
  );

commit;
