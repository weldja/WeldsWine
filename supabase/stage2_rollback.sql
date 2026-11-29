-- =====================================================================
-- Welds Wine Wisdoms: UNDO Stage 2 (only if needed)
-- Removes the two fingerprint columns. Photos and wines are untouched.
-- Deploy the previous app.html and worker.js first, or straight after:
-- the new versions also cope without these columns (photos download as before).
-- =====================================================================
alter table public.wines
  drop column if exists photo_front_sig,
  drop column if exists photo_back_sig;
