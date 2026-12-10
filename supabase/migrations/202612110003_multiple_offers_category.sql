-- Multiple-offer tracking: filter by offer category (regular, dream,
-- super-dream, mega). A student matches when they hold an active offer in that
-- category; their full offer history is still listed. Patches the current
-- public.dsu_placement_read in place (like 202612070007), so earlier in-place
-- edits are kept.
DO $$
DECLARE
  def text;
  old_text constant text := $a$GROUP BY student_id,usn,name,department HAVING count(*)>=2)$a$;
  new_text constant text := $b$GROUP BY student_id,usn,name,department HAVING count(*)>=2
    AND (nullif(q->>'package','') IS NULL OR bool_or(active AND placement.package_category(package_lpa)=q->>'package')))$b$;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure) INTO def;
  IF (length(def) - length(replace(def, old_text, ''))) / length(old_text) <> 1 THEN
    RAISE EXCEPTION 'dsu_placement_read multiple-offers grouping not found exactly once';
  END IF;
  EXECUTE replace(def, old_text, new_text);
END $$;
