-- Officer pages: check "is this an officer?" once per query, not once per row.
--
-- Row policies called placement.authorized() (and erp.import_context_allowed())
-- for every row, so a read of 5,000 students looked the officer up 5,000 times
-- per scan (about 0.8 s of every officer page). Written as a scalar subquery,
-- (SELECT placement.authorized()), PostgreSQL evaluates it once per statement.
-- Both functions are STABLE and take no arguments, so the answer, and therefore
-- who can see or change what, is exactly the same.

DO $$
DECLARE
  p record; f text; bare text; using_sql text; check_sql text; statement text;
  path text := current_setting('search_path');
BEGIN
  -- Policy text is printed fully qualified while the search path is empty.
  PERFORM set_config('search_path', '', true);
  FOR p IN
    SELECT schemaname, tablename, policyname, qual, with_check FROM pg_catalog.pg_policies
    WHERE coalesce(qual, '') || coalesce(with_check, '') ~ '(placement\.authorized|erp\.import_context_allowed)\(\)'
  LOOP
    using_sql := p.qual; check_sql := p.with_check;
    FOREACH f IN ARRAY ARRAY['placement.authorized', 'erp.import_context_allowed'] LOOP
      -- Skip calls that already sit in a subquery, so running this again changes nothing.
      bare := '(?<!SELECT )' || replace(f, '.', '\.') || '\(\)';
      using_sql := regexp_replace(using_sql, bare, '(SELECT ' || f || '())', 'g');
      check_sql := regexp_replace(check_sql, bare, '(SELECT ' || f || '())', 'g');
    END LOOP;
    IF using_sql IS NOT DISTINCT FROM p.qual AND check_sql IS NOT DISTINCT FROM p.with_check THEN CONTINUE; END IF;
    statement := format('ALTER POLICY %I ON %I.%I', p.policyname, p.schemaname, p.tablename);
    IF using_sql IS NOT NULL THEN statement := statement || ' USING (' || using_sql || ')'; END IF;
    IF check_sql IS NOT NULL THEN statement := statement || ' WITH CHECK (' || check_sql || ')'; END IF;
    EXECUTE statement;
  END LOOP;
  PERFORM set_config('search_path', path, true);
END $$;

-- The companies list, company pages and ownership checks look drives up by company.
CREATE INDEX IF NOT EXISTS placement_drive_company ON placement.drives(company_id);
