-- Round flow (decided 2026-12-18):
-- 1. A round is complete when an officer records who passed and marks it
--    complete; everyone else awaiting it is marked not selected and told.
--    The next round can only be scheduled once the previous one is complete,
--    and rounds can only be scheduled on a published drive.
-- 2. Scheduling round 1 can also register every student marked interested,
--    and tell eligible students who have not applied about the drive.
-- 3. The officer who posted a drive, or the Chief, can remove a student from
--    it: the application, its round results and offer are erased.
-- 4. Every date in notices and emails reads dd/mm/yyyy.

CREATE TABLE placement.round_completions (
  drive_id uuid NOT NULL REFERENCES placement.drives(id) ON DELETE CASCADE,
  round_number integer NOT NULL CHECK (round_number BETWEEN 1 AND 20),
  completed_by uuid NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (drive_id, round_number)
);
ALTER TABLE placement.round_completions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.round_completions FROM PUBLIC, anon, authenticated;

-- Marks a round complete. Every student who reached it must have a result.
CREATE FUNCTION placement.complete_round(target uuid, round_no integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := placement.assert_officer(); d placement.drives; waiting integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO d FROM placement.drives WHERE id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  IF round_no IS NULL OR round_no NOT BETWEEN 1 AND cardinality(d.rounds) THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose a round of this drive.';
  END IF;
  IF round_no > 1 AND NOT EXISTS (SELECT 1 FROM placement.round_completions WHERE drive_id = target AND round_number = round_no - 1) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Complete ' || d.rounds[round_no - 1] || ' first.', HINT = 'PREVIOUS_ROUND_OPEN';
  END IF;
  SELECT count(*) INTO waiting FROM placement.registrations r
   WHERE r.drive_id = target AND r.current_round = round_no AND r.status IN ('registered','in-progress');
  IF waiting > 0 THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = waiting || ' student(s) still have no result for ' || d.rounds[round_no] || '.', HINT = 'RESULTS_MISSING';
  END IF;
  INSERT INTO placement.round_completions(drive_id, round_number, completed_by) VALUES (target, round_no, actor)
  ON CONFLICT (drive_id, round_number) DO NOTHING;
  INSERT INTO placement.events(actor_id, action, drive_id, details)
  VALUES (actor, 'round.complete', target, jsonb_build_object('round', round_no));
  RETURN jsonb_build_object('round', round_no, 'completed', true);
END $$;
REVOKE ALL ON FUNCTION placement.complete_round(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.complete_round(uuid, integer) TO dsu_api;

-- Tells eligible students who have not applied that the drive is open to
-- them, with its date and round 1 slot. Returns how many were told.
CREATE FUNCTION placement.notify_unapplied(target uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; slot placement.round_schedules; who uuid; n integer := 0; body text;
BEGIN
  SELECT dr.*, c.name AS company INTO d FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = target;
  IF NOT FOUND OR NOT d.published OR d.status NOT IN ('upcoming','ongoing') THEN RETURN 0; END IF;
  SELECT * INTO slot FROM placement.round_schedules WHERE drive_id = target AND round_number = 1;
  body := 'You are eligible for this drive' || coalesce(', held on ' || to_char(d.drive_date, 'DD/MM/YYYY'), '') || '. '
    || CASE WHEN slot.id IS NULL THEN '' ELSE d.rounds[1] || ' is on ' || placement.round_slot_text(slot) || '. ' END
    || CASE WHEN d.registration_deadline IS NULL OR d.registration_deadline >= (now() AT TIME ZONE 'Asia/Kolkata')::date
            THEN 'You can still apply' || coalesce(' until ' || to_char(d.registration_deadline, 'DD/MM/YYYY'), '') || ' on your placement page.'
            ELSE 'Registration has closed.' END;
  FOR who IN SELECT c.student_id FROM placement.candidates(target) c WHERE c.eligible IS TRUE AND c.registration_id IS NULL LOOP
    n := n + erp.notify_student(who, left('You are eligible: ' || d.company || ', ' || d.title, 200), body, '/student/placement?drive=' || target);
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION placement.notify_unapplied(uuid) FROM PUBLIC, anon, authenticated;

-- Removes a student from a drive (poster or Chief). The student is told first.
CREATE FUNCTION placement.remove_registration(target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := placement.assert_officer(); reg placement.registrations; d record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO reg FROM placement.registrations WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That application no longer exists.'; END IF;
  SELECT dr.id, dr.title, dr.submitted_by, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = reg.drive_id;
  IF d.submitted_by IS DISTINCT FROM actor AND NOT placement.is_chief(actor) THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the officer who posted this drive, or the Chief, can remove students from it.';
  END IF;
  PERFORM erp.notify_student(reg.student_id, left('Removed from drive: ' || d.company || ', ' || d.title, 200),
    'The placement office removed your application to this drive. Contact them if you have questions.',
    '/student/placement?drive=' || d.id);
  DELETE FROM student.calendar_events e USING placement.round_schedules s, erp.memberships m
   WHERE e.round_schedule_id = s.id AND s.drive_id = d.id AND m.student_id = reg.student_id AND m.role = 'student' AND e.user_id = m.user_id;
  DELETE FROM placement.interests WHERE drive_id = d.id AND student_id = reg.student_id;
  DELETE FROM placement.registrations WHERE id = reg.id;
  INSERT INTO placement.events(actor_id, action, student_id, drive_id, details)
  VALUES (actor, 'registration.remove', reg.student_id, d.id, jsonb_build_object('status', reg.status, 'round', reg.current_round));
  RETURN jsonb_build_object('removed', true);
END $$;
REVOKE ALL ON FUNCTION placement.remove_registration(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.remove_registration(uuid) TO dsu_api;

-- schedule_round: published drives only; a new schedule for round N needs
-- round N-1 complete; round 1 can register the interested and tell the rest.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.schedule_round(uuid,integer,jsonb)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$  IF d.status IN ('cancelled','completed') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Rounds can only be scheduled for upcoming or ongoing drives.';
  END IF;$a$,
     $b$  IF d.status IN ('cancelled','completed') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Rounds can only be scheduled for upcoming or ongoing drives.';
  END IF;
  IF NOT d.published THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Publish the drive before scheduling its rounds.', HINT = 'DRAFT_DRIVE';
  END IF;
  IF old.id IS NULL AND round_no > 1
     AND NOT EXISTS (SELECT 1 FROM placement.round_completions WHERE drive_id = target AND round_number = round_no - 1) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Complete ' || d.rounds[round_no - 1] || ' (record who passed) before scheduling ' || d.rounds[round_no] || '.',
      HINT = 'PREVIOUS_ROUND_OPEN';
  END IF;$b$],
    [$a$  INSERT INTO placement.round_schedules(drive_id, round_number, starts_at, ends_at, mode, venue, meeting_link, instructions, updated_by)$a$,
     $b$  -- Round 1: register every eligible student marked interested, so the schedule reaches them too.
  IF round_no = 1 AND coalesce((p->>'register_interested')::boolean, false) THEN
    PERFORM public.dsu_placement_mutate('registration.interested', jsonb_build_object('drive_id', target), gen_random_uuid());
  END IF;
  INSERT INTO placement.round_schedules(drive_id, round_number, starts_at, ends_at, mode, venue, meeting_link, instructions, updated_by)$b$],
    [$a$  RETURN to_jsonb(s) || jsonb_build_object('notified', told);$a$,
     $b$  RETURN to_jsonb(s) || jsonb_build_object('notified', told,
    'told_unapplied', CASE WHEN round_no = 1 AND coalesce((p->>'notify_unapplied')::boolean, false) THEN placement.notify_unapplied(target) ELSE 0 END);$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    edits[i][1] := replace(edits[i][1], chr(13), ''); edits[i][2] := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in schedule_round: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

-- round_plan: whether each round is complete, and whether it can be scheduled.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.round_plan(uuid)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$      'round', n, 'name', d.rounds[n],$a$,
     $b$      'round', n, 'name', d.rounds[n],
      'completed', EXISTS (SELECT 1 FROM placement.round_completions rc WHERE rc.drive_id = d.id AND rc.round_number = n),
      'previousComplete', n = 1 OR EXISTS (SELECT 1 FROM placement.round_completions rc WHERE rc.drive_id = d.id AND rc.round_number = n - 1),
      'published', d.published,
      'interestedWaiting', CASE WHEN n = 1 THEN (SELECT count(*) FROM placement.candidates(d.id) c WHERE c.eligible IS TRUE AND c.interest = 'interested' AND c.registration_id IS NULL) ELSE 0 END,
      'eligibleUnapplied', CASE WHEN n = 1 THEN (SELECT count(*) FROM placement.candidates(d.id) c WHERE c.eligible IS TRUE AND c.registration_id IS NULL) ELSE 0 END,$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    edits[i][1] := replace(edits[i][1], chr(13), ''); edits[i][2] := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in round_plan: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

-- Email follows the drive's channel, or the channel the officer chose for one
-- action (placement.notify_via_override, set for this transaction only).
CREATE OR REPLACE FUNCTION placement.queue_update_mail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE s record; channel text;
BEGIN
  SELECT d.notify_via INTO channel FROM placement.drives d WHERE d.id = placement.notice_drive(NEW.href);
  IF channel IS NOT NULL AND nullif(current_setting('placement.notify_via_override', true), '') IN ('app','email','both') THEN
    channel := current_setting('placement.notify_via_override', true);
  END IF;
  IF channel = 'app' THEN RETURN NULL; END IF;
  IF channel IS NULL AND NOT placement.mail_worthy(NEW.title) THEN RETURN NULL; END IF;
  SELECT st.id, split_part(btrim(coalesce(st.full_name, '')), ' ', 1) AS first_name,
         lower(btrim(coalesce(nullif(btrim(c.details->>'email'), ''), nullif(btrim(c.details->>'personalEmail'), '')))) AS email
    INTO s
    FROM erp.memberships m
    JOIN erp.students st ON st.id = m.student_id
    LEFT JOIN erp.contacts c ON c.student_id = st.id
   WHERE m.user_id = NEW.user_id AND m.role = 'student';
  IF s.id IS NULL OR s.email IS NULL OR s.email !~ '^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$' THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM student.mail_preferences p WHERE p.student_id = s.id AND NOT p.placement_updates) THEN RETURN NULL; END IF;
  INSERT INTO placement.update_mail(student_id, email, name, subject, body, href)
  VALUES (s.id, s.email, coalesce(s.first_name, ''), left(NEW.title, 180), coalesce(NEW.body, ''), NEW.href);
  IF channel = 'email' THEN DELETE FROM student.notifications WHERE id = NEW.id; END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%', 'Registered for %',
    'Round result corrected%', 'Application reinstated%', 'Offer restored%', 'Offer updated%',
    'Invited to apply%', 'Application withdrawn%', 'Drive removed%', 'Removed from drive%', 'You are eligible: %'])
$$;

-- 4. Dates in every notice and email: dd/mm/yyyy.
DO $migration$
DECLARE f record; definition text; changed text;
BEGIN
  FOR f IN
    SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('placement','student','company','erp','public','ranking') AND p.prokind = 'f'
       AND (p.prosrc LIKE '%''Dy DD Mon%' OR p.prosrc LIKE '%''DD Mon%')
  LOOP
    definition := pg_get_functiondef(f.oid);
    changed := replace(replace(replace(replace(definition,
      '''Dy DD Mon YYYY, HH12:MI AM''', '''DD/MM/YYYY, HH12:MI AM'''),
      '''Dy DD Mon, HH12:MI AM''', '''DD/MM/YYYY, HH12:MI AM'''),
      '''DD Mon YYYY''', '''DD/MM/YYYY'''),
      '''DD Mon''', '''DD/MM/YYYY''');
    IF changed <> definition THEN EXECUTE changed; END IF;
  END LOOP;
END
$migration$;
