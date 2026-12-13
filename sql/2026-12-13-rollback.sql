-- WeldsWine: snapshot + rollback for the 2026-12-13 RLS changes
--
-- The free tier has no backups, but none of the 2026-12-13 files change
-- any data. They only change policies, add indexes, a trigger and a
-- function. So the "backup" that matters is the current policy definitions.
--
-- =====================================================================
-- PART A  Run this FIRST, before any other 2026-12-13 file.
-- =====================================================================
-- It returns ONE cell holding a script that recreates every current
-- policy exactly as it is now. Copy that cell and paste it into PART C
-- below, then save this file (and commit it) before running anything else.

select 'begin;' || E'\n' ||
       string_agg(
         format('drop policy if exists %I on %I.%I;', policyname, schemaname, tablename) || E'\n' ||
         format('create policy %I on %I.%I as %s for %s to %s',
                policyname, schemaname, tablename, permissive, cmd,
                array_to_string(roles, ', '))
         || case when qual       is not null then E'\n  using (' || qual || ')'            else '' end
         || case when with_check is not null then E'\n  with check (' || with_check || ')' else '' end
         || ';',
         E'\n\n' order by tablename, policyname)
       || E'\ncommit;' as restore_script
from pg_policies
where schemaname = 'public';


-- =====================================================================
-- PART B  Undo: remove what the 2026-12-13 files added.
--         Only if something goes wrong. If you also undo join_cellar,
--         put the previous app.html back as well (git revert), or
--         invites will fail.
-- =====================================================================
-- begin;
-- drop trigger  if exists cellars_guard_owner_fields on public.cellars;
-- drop function if exists public.cellars_guard_owner_fields();
-- drop function if exists public.join_cellar(text, boolean);
-- commit;
--
-- The new indexes are harmless to keep. To remove them anyway:
-- drop index if exists public.idx_wines_user_id, public.idx_wines_cellar_id,
--   public.idx_cellars_owner_id, public.idx_cellar_members_user_cellar,
--   public.idx_cellar_members_cellar_user, public.idx_wine_comments_cellar_id,
--   public.idx_wine_comments_user_id, public.idx_events_cellar_id,
--   public.idx_events_created_by, public.idx_event_wines_event_id,
--   public.idx_wine_enrichments_wine_id, public.idx_push_subscriptions_user_id;


-- =====================================================================
-- PART C  Restore the original policies: PART A's output, saved 2026-12-13
--         before any change. Run this whole part to put every policy back.
-- =====================================================================
begin;
drop policy if exists anon_insert_access_requests on public.access_requests;
create policy anon_insert_access_requests on public.access_requests as PERMISSIVE for INSERT to anon
  with check (true);

drop policy if exists cellar_members_delete on public.cellar_members;
create policy cellar_members_delete on public.cellar_members as PERMISSIVE for DELETE to public
  using (((auth.uid() = user_id) OR (EXISTS ( SELECT 1
   FROM cellars
  WHERE ((cellars.id = cellar_members.cellar_id) AND (cellars.owner_id = auth.uid()))))));

drop policy if exists cellar_members_insert on public.cellar_members;
create policy cellar_members_insert on public.cellar_members as PERMISSIVE for INSERT to public
  with check ((auth.uid() = user_id));

drop policy if exists cellar_members_select on public.cellar_members;
create policy cellar_members_select on public.cellar_members as PERMISSIVE for SELECT to public
  using (((auth.uid() = user_id) OR is_cellar_member(cellar_id)));

drop policy if exists cellars_delete on public.cellars;
create policy cellars_delete on public.cellars as PERMISSIVE for DELETE to public
  using ((owner_id = auth.uid()));

drop policy if exists cellars_insert on public.cellars;
create policy cellars_insert on public.cellars as PERMISSIVE for INSERT to public
  with check ((owner_id = auth.uid()));

drop policy if exists cellars_select on public.cellars;
create policy cellars_select on public.cellars as PERMISSIVE for SELECT to public
  using (((owner_id = auth.uid()) OR is_cellar_member(id) OR (invite_token IS NOT NULL)));

drop policy if exists cellars_update on public.cellars;
create policy cellars_update on public.cellars as PERMISSIVE for UPDATE to public
  using (((owner_id = auth.uid()) OR is_cellar_member(id)))
  with check (((owner_id = auth.uid()) OR is_cellar_member(id)));

drop policy if exists event_wines_member_delete on public.event_wines;
create policy event_wines_member_delete on public.event_wines as PERMISSIVE for DELETE to public
  using ((EXISTS ( SELECT 1
   FROM events e
  WHERE ((e.id = event_wines.event_id) AND is_cellar_member(e.cellar_id)))));

drop policy if exists event_wines_member_insert on public.event_wines;
create policy event_wines_member_insert on public.event_wines as PERMISSIVE for INSERT to public
  with check ((EXISTS ( SELECT 1
   FROM events e
  WHERE ((e.id = event_wines.event_id) AND is_cellar_member(e.cellar_id)))));

drop policy if exists event_wines_member_select on public.event_wines;
create policy event_wines_member_select on public.event_wines as PERMISSIVE for SELECT to public
  using ((EXISTS ( SELECT 1
   FROM events e
  WHERE ((e.id = event_wines.event_id) AND is_cellar_member(e.cellar_id)))));

drop policy if exists events_creator_delete on public.events;
create policy events_creator_delete on public.events as PERMISSIVE for DELETE to public
  using ((created_by = auth.uid()));

drop policy if exists events_creator_update on public.events;
create policy events_creator_update on public.events as PERMISSIVE for UPDATE to public
  using ((created_by = auth.uid()))
  with check ((created_by = auth.uid()));

drop policy if exists events_member_insert on public.events;
create policy events_member_insert on public.events as PERMISSIVE for INSERT to public
  with check ((is_cellar_member(cellar_id) AND (created_by = auth.uid())));

drop policy if exists events_member_select on public.events;
create policy events_member_select on public.events as PERMISSIVE for SELECT to public
  using (is_cellar_member(cellar_id));

drop policy if exists "profiles are readable by authenticated users" on public.profiles;
create policy "profiles are readable by authenticated users" on public.profiles as PERMISSIVE for SELECT to public
  using ((auth.role() = 'authenticated'::text));

drop policy if exists profiles_insert on public.profiles;
create policy profiles_insert on public.profiles as PERMISSIVE for INSERT to public
  with check (true);

drop policy if exists profiles_select on public.profiles;
create policy profiles_select on public.profiles as PERMISSIVE for SELECT to public
  using (true);

drop policy if exists profiles_update on public.profiles;
create policy profiles_update on public.profiles as PERMISSIVE for UPDATE to public
  using ((auth.uid() = id));

drop policy if exists "users can update own profile" on public.profiles;
create policy "users can update own profile" on public.profiles as PERMISSIVE for UPDATE to public
  using ((id = auth.uid()));

drop policy if exists "users can upsert own profile" on public.profiles;
create policy "users can upsert own profile" on public.profiles as PERMISSIVE for INSERT to public
  with check ((id = auth.uid()));

drop policy if exists cellar_members_read_subs on public.push_subscriptions;
create policy cellar_members_read_subs on public.push_subscriptions as PERMISSIVE for SELECT to public
  using ((EXISTS ( SELECT 1
   FROM (cellar_members cm1
     JOIN cellar_members cm2 ON ((cm1.cellar_id = cm2.cellar_id)))
  WHERE ((cm1.user_id = auth.uid()) AND (cm2.user_id = push_subscriptions.user_id)))));

drop policy if exists own_sub on public.push_subscriptions;
create policy own_sub on public.push_subscriptions as PERMISSIVE for ALL to public
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));

drop policy if exists "public can read shared_wines" on public.shared_wines;
create policy "public can read shared_wines" on public.shared_wines as PERMISSIVE for SELECT to anon
  using (true);

drop policy if exists "users can insert shared_wines" on public.shared_wines;
create policy "users can insert shared_wines" on public.shared_wines as PERMISSIVE for INSERT to authenticated
  with check ((auth.uid() = user_id));

drop policy if exists "author can delete own comment" on public.wine_comments;
create policy "author can delete own comment" on public.wine_comments as PERMISSIVE for DELETE to public
  using ((user_id = auth.uid()));

drop policy if exists "cellar members can post comments" on public.wine_comments;
create policy "cellar members can post comments" on public.wine_comments as PERMISSIVE for INSERT to public
  with check (((user_id = ( SELECT auth.uid() AS uid)) AND (cellar_id IN ( SELECT my_cellar_ids() AS my_cellar_ids))));

drop policy if exists "cellar members can read comments" on public.wine_comments;
create policy "cellar members can read comments" on public.wine_comments as PERMISSIVE for SELECT to public
  using ((cellar_id IN ( SELECT my_cellar_ids() AS my_cellar_ids)));

drop policy if exists comment_author_update on public.wine_comments;
create policy comment_author_update on public.wine_comments as PERMISSIVE for UPDATE to public
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));

drop policy if exists "Cellar members can view enrichments for cellar wines" on public.wine_enrichments;
create policy "Cellar members can view enrichments for cellar wines" on public.wine_enrichments as PERMISSIVE for SELECT to public
  using ((wine_id IN ( SELECT w.id
   FROM wines w
  WHERE ((w.cellar_id IS NOT NULL) AND (w.cellar_id IN ( SELECT my_cellar_ids() AS my_cellar_ids))))));

drop policy if exists "Users can view enrichments for their own wines" on public.wine_enrichments;
create policy "Users can view enrichments for their own wines" on public.wine_enrichments as PERMISSIVE for SELECT to public
  using ((wine_id IN ( SELECT w.id
   FROM wines w
  WHERE (w.user_id = ( SELECT auth.uid() AS uid)))));

drop policy if exists wines_delete on public.wines;
create policy wines_delete on public.wines as PERMISSIVE for DELETE to public
  using (((auth.uid() = user_id) OR (EXISTS ( SELECT 1
   FROM cellars
  WHERE ((cellars.id = wines.cellar_id) AND (cellars.owner_id = auth.uid()))))));

drop policy if exists wines_insert on public.wines;
create policy wines_insert on public.wines as PERMISSIVE for INSERT to public
  with check ((auth.uid() = user_id));

drop policy if exists wines_select on public.wines;
create policy wines_select on public.wines as PERMISSIVE for SELECT to public
  using (((user_id = ( SELECT auth.uid() AS uid)) OR (cellar_id IN ( SELECT my_cellar_ids() AS my_cellar_ids)) OR (user_id IN ( SELECT my_cellar_mate_ids() AS my_cellar_mate_ids))));

drop policy if exists wines_update on public.wines;
create policy wines_update on public.wines as PERMISSIVE for UPDATE to public
  using ((auth.uid() = user_id));
commit;
