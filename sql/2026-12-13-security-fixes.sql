-- WeldsWine: RLS security fixes
-- Date: 2026-12-13
--
-- Run in THREE steps, in order. Do not run step 3 until the new app.html
-- (which calls join_cellar) is live, or invites will stop working.
--
--   STEP 1  Safe now  - closes wine/profile/cellar holes, adds join_cellar()
--   STEP 2  Deploy    - app.html calls join_cellar() (not SQL)
--   STEP 3  Lock down - stop self-joining any cellar, hide invite tokens
--
-- The worker uses the service role key, which bypasses RLS, so none of
-- this changes what worker.js can do.


-- =====================================================================
-- STEP 1  (safe to run now - nothing in the app depends on these holes)
-- =====================================================================
begin;

-- 1a. Wines: you could insert a wine into ANY cellar id.
--     Now the cellar must be empty (personal), one you belong to, or one
--     you own. Uses cellar_members directly so it does not depend on the
--     return type of my_cellar_ids().
alter policy wines_insert on public.wines
  with check (
    user_id = (select auth.uid())
    and (
      cellar_id is null
      or exists (
        select 1 from public.cellar_members m
        where m.cellar_id = wines.cellar_id
          and m.user_id = (select auth.uid())
      )
      or exists (
        select 1 from public.cellars c
        where c.id = wines.cellar_id
          and c.owner_id = (select auth.uid())
      )
    )
  );

-- 1b. Wines: the same hole via UPDATE. wines_update had no WITH CHECK, so
--     you could move one of your own wines into anybody's cellar.
--     The app's saves use upsert, which needs this to match 1a.
alter policy wines_update on public.wines
  with check (
    user_id = (select auth.uid())
    and (
      cellar_id is null
      or exists (
        select 1 from public.cellar_members m
        where m.cellar_id = wines.cellar_id
          and m.user_id = (select auth.uid())
      )
      or exists (
        select 1 from public.cellars c
        where c.id = wines.cellar_id
          and c.owner_id = (select auth.uid())
      )
    )
  );

-- 1c. Profiles: profiles_insert was WITH CHECK (true), so anyone could
--     create a profile row for any id. "users can upsert own profile"
--     already covers the app's own upsert. Tighten it and drop the open one.
alter policy "users can upsert own profile" on public.profiles
  with check (id = (select auth.uid()));

drop policy if exists profiles_insert on public.profiles;

-- 1d. Cellars: cellars_update lets every MEMBER update the cellar (needed
--     for the motto), which also let a member set owner_id to themselves
--     or change the invite token. Only the owner may change those two.
--     Service-role calls (the worker, the SQL editor) have no auth.uid()
--     and are let through.
create or replace function public.cellars_guard_owner_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is not null
     and v_uid is distinct from old.owner_id
     and (new.owner_id     is distinct from old.owner_id
       or new.invite_token is distinct from old.invite_token) then
    raise exception 'Only the cellar owner can change this'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists cellars_guard_owner_fields on public.cellars;
create trigger cellars_guard_owner_fields
  before update on public.cellars
  for each row execute function public.cellars_guard_owner_fields();

-- 1e. Server-side invite join. Checks the token in the database and does
--     the whole move (leave the old cellar, join the new one) in one
--     transaction, so a failure part-way can never leave someone with no
--     cellar. The browser no longer reads invite tokens or inserts members.
--
--     Returns JSON: { status, cellar_id?, role? }
--       invalid        the token matches no cellar
--       already        already a member (cellar_id, role)
--       needs_confirm  in a different cellar and p_leave_current = false
--       joined         now a member (cellar_id, role)
create or replace function public.join_cellar(
  p_token         text,
  p_leave_current boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid    uuid := auth.uid();
  v_token  text := btrim(coalesce(p_token, ''));
  v_cellar uuid;
  v_role   text;
begin
  if v_uid is null then
    raise exception 'Not signed in' using errcode = '42501';
  end if;

  if length(v_token) < 16 or length(v_token) > 128 then
    return jsonb_build_object('status', 'invalid');
  end if;

  select c.id into v_cellar
  from public.cellars c
  where c.invite_token::text = v_token
  limit 1;

  if v_cellar is null then
    return jsonb_build_object('status', 'invalid');
  end if;

  select m.role::text into v_role
  from public.cellar_members m
  where m.cellar_id = v_cellar and m.user_id = v_uid;

  if found then
    return jsonb_build_object('status', 'already', 'cellar_id', v_cellar, 'role', v_role);
  end if;

  if not p_leave_current and exists (
    select 1 from public.cellar_members m where m.user_id = v_uid
  ) then
    return jsonb_build_object('status', 'needs_confirm');
  end if;

  -- Single-cellar rule: leave any current cellar, then join this one
  delete from public.cellar_members where user_id = v_uid;

  insert into public.cellar_members (cellar_id, user_id, role)
  values (v_cellar, v_uid, 'member')
  on conflict (cellar_id, user_id) do nothing;

  return jsonb_build_object('status', 'joined', 'cellar_id', v_cellar, 'role', 'member');
end;
$$;

-- Only signed-in users may call it
revoke all on function public.join_cellar(text, boolean) from public;
revoke all on function public.join_cellar(text, boolean) from anon;
grant execute on function public.join_cellar(text, boolean) to authenticated;

commit;


-- =====================================================================
-- STEP 2  (not SQL) - deploy the app.html that calls join_cellar():
--   git push, wait for the site to update, then test an invite link
--   end to end (signed-out person, and someone already in a cellar).
-- =====================================================================


-- =====================================================================
-- STEP 3  (only after step 2 is live and tested)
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
