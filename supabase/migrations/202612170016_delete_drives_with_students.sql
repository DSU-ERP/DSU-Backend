-- The officer who posted a drive, and the Chief, can delete it again even when
-- students are registered (decided 2026-12-18; replaces 202612170008's block).
-- The screens warn how many students' applications, round results and offers
-- are erased. Students with an open application are told the drive was removed
-- (in the app and by email) before their records go.

DROP TRIGGER drive_history_guard ON placement.drives;
DROP FUNCTION placement.drive_history_guard();

CREATE FUNCTION placement.drive_removed_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE company_name text; r record;
BEGIN
  SELECT name INTO company_name FROM placement.companies WHERE id = OLD.company_id;
  FOR r IN SELECT student_id FROM placement.registrations
            WHERE drive_id = OLD.id AND status IN ('registered','in-progress','selected','placed') LOOP
    PERFORM erp.notify_student(r.student_id,
      left('Drive removed: ' || coalesce(company_name, 'Campus drive') || ', ' || OLD.title, 200),
      'The placement office removed this drive, so your application to it no longer exists. Contact them if you have questions.',
      '/student/placement');
  END LOOP;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION placement.drive_removed_notice() FROM PUBLIC, anon, authenticated;
-- BEFORE, while the registrations still exist; a delete a guard refuses rolls the notices back too.
CREATE TRIGGER drive_removed_notice BEFORE DELETE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_removed_notice();

-- The drives list offers Delete to the poster and the Chief again.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$((d.submitted_by IS NOT DISTINCT FROM placement.actor() AND d.submitted_by IS NOT NULL) OR placement.is_chief(placement.actor()))
      AND NOT EXISTS (SELECT 1 FROM placement.registrations rg WHERE rg.drive_id = d.id) can_delete,$a$,
     $b$(d.submitted_by IS NOT DISTINCT FROM placement.actor() AND d.submitted_by IS NOT NULL) OR placement.is_chief(placement.actor()) can_delete,$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    edits[i][1] := replace(edits[i][1], chr(13), ''); edits[i][2] := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_read: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

CREATE OR REPLACE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%', 'Registered for %',
    'Round result corrected%', 'Application reinstated%', 'Offer restored%', 'Offer updated%',
    'Invited to apply%', 'Application withdrawn%', 'Drive removed%'])
$$;
