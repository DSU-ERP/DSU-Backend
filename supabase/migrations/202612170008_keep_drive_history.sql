-- A drive with any registration cannot be deleted by anyone, the Chief
-- included: deleting it would erase every application, round result and offer
-- on it. Officers cancel such a drive instead. Drives with no registrations can
-- still be deleted as before. This covers every path: the drive page, the
-- drives list, and deleting a company (which removes its drives).
-- System work with no signed-in officer (maintenance scripts) is unaffected.

CREATE FUNCTION placement.drive_history_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n integer;
BEGIN
  IF placement.actor() IS NULL THEN RETURN OLD; END IF;
  SELECT count(*) INTO n FROM placement.registrations WHERE drive_id = OLD.id;
  IF n = 0 THEN RETURN OLD; END IF;
  RAISE SQLSTATE 'PT409' USING
    MESSAGE = '"' || OLD.title || '" has ' || n || CASE WHEN n = 1 THEN ' registered student' ELSE ' registered students' END
      || '. Cancel the drive instead: deleting it would erase their applications, round results and offers.',
    HINT = 'HAS_REGISTRATIONS';
END $$;
CREATE TRIGGER drive_history_guard BEFORE DELETE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_history_guard();

-- The drives list offers Delete only where it can succeed.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$(d.submitted_by IS NOT DISTINCT FROM placement.actor() AND d.submitted_by IS NOT NULL) OR placement.is_chief(placement.actor()) can_delete,$a$,
     $b$((d.submitted_by IS NOT DISTINCT FROM placement.actor() AND d.submitted_by IS NOT NULL) OR placement.is_chief(placement.actor()))
      AND NOT EXISTS (SELECT 1 FROM placement.registrations rg WHERE rg.drive_id = d.id) can_delete,$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_read: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;
