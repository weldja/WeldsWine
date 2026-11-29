-- =====================================================================
-- Welds Wine Wisdoms: UNDO Stage 1 (only if something misbehaves)
-- Puts every policy, index and function back exactly as it was.
-- No data is changed or deleted.
-- =====================================================================
begin;

alter policy wines_select on public.wines
  using ((auth.uid() = user_id) OR is_cellar_member(cellar_id) OR shares_cellar_with(user_id));

alter policy "cellar members can read comments" on public.wine_comments
  using (EXISTS ( SELECT 1 FROM cellar_members cm
                  WHERE ((cm.cellar_id = wine_comments.cellar_id) AND (cm.user_id = auth.uid()))));

alter policy "cellar members can post comments" on public.wine_comments
  with check ((user_id = auth.uid()) AND (EXISTS ( SELECT 1 FROM cellar_members cm
                  WHERE ((cm.cellar_id = wine_comments.cellar_id) AND (cm.user_id = auth.uid())))));

alter policy "Cellar members can view enrichments for cellar wines" on public.wine_enrichments
  using (EXISTS ( SELECT 1 FROM wines
                  WHERE ((wines.id = wine_enrichments.wine_id) AND (wines.cellar_id IS NOT NULL)
                         AND is_cellar_member(wines.cellar_id))));

alter policy "Users can view enrichments for their own wines" on public.wine_enrichments
  using (EXISTS ( SELECT 1 FROM wines
                  WHERE ((wines.id = wine_enrichments.wine_id) AND (wines.user_id = auth.uid()))));

drop function if exists public.my_cellar_ids();
drop function if exists public.my_cellar_mate_ids();

alter function public.is_cellar_member(uuid)   reset search_path;
alter function public.shares_cellar_with(uuid) reset search_path;

drop index if exists public.wines_cellar_id_idx;
drop index if exists public.wine_comments_wine_id_idx;
drop index if exists public.wine_comments_cellar_id_idx;
create index if not exists idx_wine_enrichments_wine_id on public.wine_enrichments using btree (wine_id);

commit;
