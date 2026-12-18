-- Remove any student from a drive, not only those who applied.
--
-- A removed student is listed in placement.drive_exclusions: they drop out of
-- the drive's candidate list (so no notices, no round 1 auto-registration, no
-- "you are eligible" message), cannot see or apply to the drive, and anything
-- they had on it (application, round results, offer, interest, calendar) is
-- erased. Registering them again with "Add student" (registration.add) lifts
-- the removal. Only the officer who posted the drive, or the Chief, may remove.

CREATE TABLE IF NOT EXISTS placement.drive_exclusions (
  drive_id uuid NOT NULL REFERENCES placement.drives(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES erp.students(id) ON DELETE CASCADE,
  removed_by uuid,
  removed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (drive_id, student_id)
);
ALTER TABLE placement.drive_exclusions ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON placement.drive_exclusions TO dsu_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON placement.drive_exclusions TO dsu_placement;
DROP POLICY IF EXISTS drive_exclusions_officer ON placement.drive_exclusions;
CREATE POLICY drive_exclusions_officer ON placement.drive_exclusions FOR ALL TO dsu_placement USING (true) WITH CHECK (true);

-- Exact-text edits to a live function: every expected text must occur exactly once.
CREATE OR REPLACE FUNCTION pg_temp.patch(fn regprocedure, edits text[][]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition text := replace(pg_get_functiondef(fn), chr(13), ''); a text; b text;
BEGIN
  FOR i IN 1..array_length(edits, 1) LOOP
    a := replace(edits[i][1], chr(13), ''); b := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, a, ''))) / length(a) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in %: %', fn, a;
    END IF;
    definition := replace(definition, a, b);
  END LOOP;
  EXECUTE definition;
END $$;

-- Removed students leave the candidate list (a registration always shows).
SELECT pg_temp.patch('placement.candidates(uuid)', ARRAY[
  [$a$ LEFT JOIN placement.registrations r ON r.drive_id=d.id AND r.student_id=s.id$a$,
   $b$ LEFT JOIN placement.registrations r ON r.drive_id=d.id AND r.student_id=s.id
 LEFT JOIN placement.drive_exclusions x ON x.drive_id=d.id AND x.student_id=s.id$b$],
  [$a$ WHERE d.id=drive AND (NOT d.audience_mode OR aud.student_id IS NOT NULL OR r.id IS NOT NULL)$a$,
   $b$ WHERE d.id=drive AND (NOT d.audience_mode OR aud.student_id IS NOT NULL OR r.id IS NOT NULL)
   AND (x.student_id IS NULL OR r.id IS NOT NULL)$b$]]);

-- ...and can no longer see the drive.
SELECT pg_temp.patch('placement.student_sees_drive(uuid,uuid)', ARRAY[
  [$a$WHERE d.id=target AND d.published AND viewer IS NOT NULL AND CASE$a$,
   $b$WHERE d.id=target AND d.published AND viewer IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM placement.drive_exclusions x WHERE x.drive_id=d.id AND x.student_id=viewer)
    AND CASE$b$]]);

-- Registering a removed student again ("Add student") lifts the removal.
SELECT pg_temp.patch('public.dsu_placement_mutate(text,jsonb,uuid)', ARRAY[
  [$a$   eligible_ids:=ARRAY(SELECT student_id FROM placement.candidates(drive.id) WHERE eligible IS TRUE);$a$,
   $b$   IF action='registration.add' THEN
     DELETE FROM placement.drive_exclusions x WHERE x.drive_id=drive.id
       AND x.student_id::text IN (SELECT jsonb_array_elements_text(coalesce(p->'student_ids','[]'::jsonb)));
   END IF;
   eligible_ids:=ARRAY(SELECT student_id FROM placement.candidates(drive.id) WHERE eligible IS TRUE);$b$]]);

CREATE OR REPLACE FUNCTION placement.remove_student(target_drive uuid, target_student uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := placement.assert_officer(); reg placement.registrations; d record; was_interested boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT dr.id, dr.title, dr.submitted_by, dr.published, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = target_drive;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That drive no longer exists.'; END IF;
  IF d.submitted_by IS DISTINCT FROM actor AND NOT placement.is_chief(actor) THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the officer who posted this drive, or the Chief, can remove students from it.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM erp.students WHERE id = target_student) THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'That student no longer exists.';
  END IF;
  SELECT * INTO reg FROM placement.registrations WHERE drive_id = d.id AND student_id = target_student FOR UPDATE;
  was_interested := EXISTS (SELECT 1 FROM placement.interests WHERE drive_id = d.id AND student_id = target_student AND state = 'interested');
  -- Told only when they had engaged with the drive: applied, or marked interested.
  IF d.published AND (reg.id IS NOT NULL OR was_interested) THEN
    PERFORM erp.notify_student(target_student, left('Removed from drive: ' || d.company || ', ' || d.title, 200),
      CASE WHEN reg.id IS NOT NULL THEN 'The placement office removed your application to this drive.'
        ELSE 'The placement office removed you from this drive.' END || ' Contact them if you have questions.',
      '/student/placement?drive=' || d.id);
  END IF;
  DELETE FROM student.calendar_events e USING placement.round_schedules s, erp.memberships m
   WHERE e.round_schedule_id = s.id AND s.drive_id = d.id AND m.student_id = target_student AND m.role = 'student' AND e.user_id = m.user_id;
  DELETE FROM placement.interests WHERE drive_id = d.id AND student_id = target_student;
  IF reg.id IS NOT NULL THEN DELETE FROM placement.registrations WHERE id = reg.id; END IF;  -- results and offers cascade
  INSERT INTO placement.drive_exclusions(drive_id, student_id, removed_by) VALUES (d.id, target_student, actor)
  ON CONFLICT (drive_id, student_id) DO UPDATE SET removed_by = EXCLUDED.removed_by, removed_at = now();
  INSERT INTO placement.events(actor_id, action, student_id, drive_id, details)
  VALUES (actor, CASE WHEN reg.id IS NOT NULL THEN 'registration.remove' ELSE 'student.remove' END, target_student, d.id,
    CASE WHEN reg.id IS NOT NULL THEN jsonb_build_object('status', reg.status, 'round', reg.current_round) ELSE '{}'::jsonb END);
  RETURN jsonb_build_object('removed', true, 'hadApplication', reg.id IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION placement.remove_student(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.remove_student(uuid, uuid) TO dsu_api;

-- Removing by application goes through the same path, so it also keeps them off the drive.
CREATE OR REPLACE FUNCTION placement.remove_registration(target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE reg placement.registrations;
BEGIN
  PERFORM placement.assert_officer();
  SELECT * INTO reg FROM placement.registrations WHERE id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That application no longer exists.'; END IF;
  RETURN placement.remove_student(reg.drive_id, reg.student_id);
END $$;
