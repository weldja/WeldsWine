-- WeldsWine: read-only diagnostics (Disk IO budget + RLS review)
-- Date: 2026-12-13
-- Every query here is a SELECT. Run them one at a time in the SQL Editor.


-- 1. Biggest tables, including TOAST (large text such as base64 photos).
--    If wines is tens/hundreds of MB, photos in rows are the Disk IO cause.
select c.relname                                        as table_name,
       pg_size_pretty(pg_total_relation_size(c.oid))    as total,
       pg_size_pretty(pg_relation_size(c.oid))          as heap,
       pg_size_pretty(pg_total_relation_size(c.oid) - pg_relation_size(c.oid)
                      - pg_indexes_size(c.oid))         as toast,
       c.reltuples::bigint                              as approx_rows
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by pg_total_relation_size(c.oid) desc
limit 15;


-- 2. How much of wines is photos
select count(*)                                                       as wines,
       count(*) filter (where photo_front like 'data:%')              as base64_fronts,
       pg_size_pretty(sum(coalesce(pg_column_size(photo_front), 0)
                        + coalesce(pg_column_size(photo_back), 0)))   as photo_bytes,
       pg_size_pretty(avg(coalesce(pg_column_size(photo_front), 0))::bigint) as avg_front
from public.wines;


-- 3. Queries that read the most from disk
--    (needs the pg_stat_statements extension, on by default in Supabase)
select left(regexp_replace(query, '\s+', ' ', 'g'), 160) as query,
       calls,
       shared_blks_read,
       shared_blks_hit,
       round(total_exec_time::numeric, 0)               as total_ms
from extensions.pg_stat_statements
order by shared_blks_read desc
limit 20;


-- 4. Tables read by whole-table scans
select relname, seq_scan, seq_tup_read, idx_scan, n_live_tup
from pg_stat_user_tables
order by seq_tup_read desc
limit 15;


-- 5. Helper functions used by RLS: should be STABLE (provolatile = 's'),
--    and SECURITY DEFINER ones should set search_path.
select proname, provolatile, prosecdef, proconfig, pg_get_functiondef(oid)
from pg_proc
where proname in ('my_cellar_ids', 'is_cellar_member', 'my_cellar_mate_ids');


-- 6. Every policy on the cellar tables, with both clauses.
--    Check: is there an UPDATE policy on cellar_members (a member could
--    change their own role to 'owner')? What is cellars_update's WITH CHECK?
select tablename, policyname, cmd, roles, qual as using_clause, with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('cellars', 'cellar_members', 'wines', 'profiles')
order by tablename, cmd, policyname;


-- 7. After running the fix files: confirm the new pieces exist
select proname from pg_proc where proname in ('join_cellar', 'cellars_guard_owner_fields');
select tgname from pg_trigger where tgname = 'cellars_guard_owner_fields';
