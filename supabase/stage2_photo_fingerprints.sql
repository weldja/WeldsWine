-- =====================================================================
-- Welds Wine Wisdoms: Stage 2 photo fingerprints
-- Run once in Supabase > SQL Editor, BEFORE deploying the new app.html
-- and worker.js (they also work without it, but save nothing until it's run).
--
-- Adds two small columns that Postgres fills in and keeps up to date by itself:
-- a short fingerprint (md5) of each label photo. It changes whenever a photo
-- changes, so the app and the worker can tell "is my saved copy still right?"
-- by reading 32 characters instead of the ~30 KB photo.
-- No existing data is changed. To undo, run stage2_rollback.sql.
-- =====================================================================
begin;

alter table public.wines
  add column if not exists photo_front_sig text generated always as (md5(photo_front)) stored,
  add column if not exists photo_back_sig  text generated always as (md5(photo_back))  stored;

comment on column public.wines.photo_front_sig is 'md5 of photo_front, maintained by Postgres; used to cache photos (not a security feature)';
comment on column public.wines.photo_back_sig  is 'md5 of photo_back, maintained by Postgres; used to cache photos (not a security feature)';

analyze public.wines;

commit;

-- Check: every wine with a photo should now have a fingerprint (expect two equal pairs)
select count(photo_front_sig) as front_fingerprints,
       count(*) filter (where photo_front is not null) as front_photos,
       count(photo_back_sig)  as back_fingerprints,
       count(*) filter (where photo_back is not null)  as back_photos
from public.wines;
