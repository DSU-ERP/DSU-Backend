-- The officer students list (and FRIDAY's find_students) filters by gender
-- through placement.cohort, but dsu_placement_read rejected the "gender" key
-- as an invalid filter before it got there. Allow the key and its three values.
DO $$
DECLARE
  def text;
  keys_old constant text := $k$'company','minimum') OR jsonb_typeof(e.value)<>'string')$k$;
  keys_new constant text := $k$'company','minimum','gender') OR jsonb_typeof(e.value)<>'string')
 OR (q ? 'gender' AND q->>'gender' NOT IN ('male','female','other'))$k$;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure) INTO def;
  IF (length(def) - length(replace(def, keys_old, ''))) / length(keys_old) <> 1 THEN
    RAISE EXCEPTION 'dsu_placement_read filter key list not found exactly once';
  END IF;
  EXECUTE replace(def, keys_old, keys_new);
END $$;
