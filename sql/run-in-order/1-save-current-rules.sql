-- STEP 1 of 4: saves a copy of your current rules. Changes nothing. Paste ALL of this and press Run.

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
