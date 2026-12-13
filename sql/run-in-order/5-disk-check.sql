-- Disk IO check: read-only, changes nothing. Paste ALL of this and press Run.
-- Shows the 15 queries that have read the most from disk, and how often each runs.

select left(regexp_replace(query, '\s+', ' ', 'g'), 200) as query,
       calls,
       shared_blks_read                                  as disk_reads,
       shared_blks_hit                                   as memory_reads,
       round(total_exec_time::numeric)                   as total_ms,
       round(mean_exec_time::numeric, 1)                 as avg_ms
from extensions.pg_stat_statements
order by shared_blks_read desc
limit 15;
