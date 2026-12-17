-- The drive page's figures open the students list filtered to exactly the
-- students each figure counts. Three filters are added to match:
--   all-eligible: every eligible student, registered or not (the Eligible figure)
--   notified:     students sent the drive's notice (the Notified figure)
--   placed:       registrations placed on this drive (the Placed figure)
-- Existing filters keep their meaning.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$CASE q->>'pool' WHEN 'eligible' THEN$a$,
     $b$CASE q->>'pool' WHEN 'all-eligible' THEN c.eligible IS TRUE
      WHEN 'placed' THEN r.status='placed'
      WHEN 'notified' THEN EXISTS(SELECT 1 FROM placement.drive_notices dn WHERE dn.drive_id=target AND dn.student_id=c.student_id)
      WHEN 'eligible' THEN$b$]];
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
