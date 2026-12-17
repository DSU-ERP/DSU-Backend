-- Mistakes on a drive can be corrected. Any placement officer may:
--   correct.result     undo the latest round result of candidates (a wrong pass,
--                      fail or absent); they await that round again
--   correct.reinstate  reinstate withdrawn applications
--   correct.offer      restore an offer that was released when a higher one was accepted
--   correct.package    fix the package on an offer the student has not answered
-- Every correction needs a written reason, is kept in the event history with
-- what it changed, and tells the student. A student who withdrew may also
-- apply again while registration is open, and an officer re-adding a
-- withdrawn student reinstates them (it used to do nothing).

-- 1. Corrections may make moves the normal flow forbids (rejected -> in-progress,
--    withdrawn -> registered, withdrawn -> placed). They set a transaction-local
--    flag that the transition rule honours; nothing else sets it.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.registration_transition()'::regprocedure), chr(13), '');
  anchor constant text := $a$  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'registration_transition anchor not found exactly once';
  END IF;
  EXECUTE replace(definition, anchor, anchor || $b$
  IF current_setting('placement.correction', true) = 'on' THEN RETURN NEW; END IF;$b$);
END
$migration$;

-- Where a reinstated application stands, from its recorded progress.
CREATE FUNCTION placement.resumed_status(reg placement.registrations) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE
    WHEN reg.current_round > cardinality(d.rounds) THEN 'selected'
    WHEN reg.current_round > 1 OR EXISTS (SELECT 1 FROM placement.round_results rr WHERE rr.registration_id = reg.id) THEN 'in-progress'
    ELSE 'registered' END
  FROM placement.drives d WHERE d.id = reg.drive_id
$$;

-- Reinstates a withdrawn application unless it was closed by a released offer
-- (that is restored with correct.offer). Returns the new status, or NULL.
-- With a notice, the student is told (an officer re-adding them).
CREATE FUNCTION placement.reinstate(reg placement.registrations, notice text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE next_status text; d record;
BEGIN
  IF reg.status <> 'withdrawn'
     OR EXISTS (SELECT 1 FROM placement.offers o WHERE o.registration_id = reg.id AND o.status = 'released') THEN
    RETURN NULL;
  END IF;
  next_status := placement.resumed_status(reg);
  PERFORM set_config('placement.correction', 'on', true);
  UPDATE placement.registrations SET status = next_status, revision = revision + 1, updated_at = now() WHERE id = reg.id;
  PERFORM set_config('placement.correction', '', true);
  IF notice IS NOT NULL THEN
    SELECT dr.id, dr.title, c.name AS company INTO d
      FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = reg.drive_id;
    PERFORM erp.notify_student(reg.student_id, left('Registered for ' || d.company || ', ' || d.title, 200), notice,
      '/student/placement?drive=' || d.id);
  END IF;
  RETURN next_status;
END $$;

CREATE FUNCTION placement.correct(action text, p jsonb, actor uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  reason text := btrim(coalesce(p->>'reason', ''));
  ids uuid[]; rid uuid; reg placement.registrations; o placement.offers; res placement.round_results;
  d record; usn text; next_status text; price numeric; done integer := 0;
BEGIN
  IF length(reason) < 5 OR length(reason) > 500 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Give a reason for the correction (5 to 500 characters).';
  END IF;

  IF action IN ('correct.result', 'correct.reinstate') THEN
    IF jsonb_typeof(p->'registration_ids') <> 'array' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Select candidates first.'; END IF;
    ids := ARRAY(SELECT DISTINCT v::uuid FROM jsonb_array_elements_text(p->'registration_ids') v);
    IF cardinality(ids) = 0 OR cardinality(ids) > 500 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Select 1 to 500 candidates.'; END IF;
    FOREACH rid IN ARRAY ids LOOP
      SELECT * INTO reg FROM placement.registrations WHERE id = rid FOR UPDATE;
      IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'A selected application no longer exists. Refresh the list.'; END IF;
      SELECT dr.id, dr.title, dr.status, c.name AS company INTO d
        FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = reg.drive_id;
      SELECT s.enrollment_no INTO usn FROM erp.students s WHERE s.id = reg.student_id;
      IF d.status = 'cancelled' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is cancelled. Reopen it before making corrections.'; END IF;

      IF action = 'correct.result' THEN
        IF reg.status = 'placed' THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = usn || ' holds an offer on this drive. Revoke the offer before undoing a result.';
        END IF;
        IF reg.status = 'withdrawn' THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = usn || ' has withdrawn. Reinstate the application first.';
        END IF;
        SELECT * INTO res FROM placement.round_results WHERE registration_id = reg.id ORDER BY round_number DESC LIMIT 1;
        IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'No round result is recorded for ' || usn || '.'; END IF;
        DELETE FROM placement.round_results WHERE registration_id = reg.id AND round_number = res.round_number;
        next_status := CASE WHEN res.round_number > 1 THEN 'in-progress' ELSE 'registered' END;
        PERFORM set_config('placement.correction', 'on', true);
        UPDATE placement.registrations SET status = next_status, current_round = res.round_number,
          revision = revision + 1, updated_at = now() WHERE id = reg.id;
        PERFORM set_config('placement.correction', '', true);
        INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
        VALUES (actor, action, reg.id, reg.student_id, reg.drive_id, jsonb_build_object('reason', reason,
          'removed', jsonb_build_object('round', res.round_number, 'round_name', res.round_name, 'result', res.result,
            'remarks', res.remarks, 'recorded_by', res.recorded_by, 'recorded_at', res.recorded_at),
          'from', reg.status, 'to', next_status));
        PERFORM erp.notify_student(reg.student_id,
          left('Round result corrected: ' || d.company || ', ' || d.title, 200),
          'The placement office corrected your ' || res.round_name || ' result. You are awaiting ' || res.round_name || ' again.',
          '/student/placement?drive=' || d.id);
      ELSE
        IF reg.status = 'rejected' THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = usn || ' was not shortlisted. Undo the round result instead.';
        END IF;
        next_status := placement.reinstate(reg);
        IF next_status IS NULL THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = CASE WHEN reg.status <> 'withdrawn'
            THEN usn || ' has not withdrawn.'
            ELSE usn || '''s application closed when a higher offer was accepted. Restore the released offer instead.' END;
        END IF;
        INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
        VALUES (actor, action, reg.id, reg.student_id, reg.drive_id, jsonb_build_object('reason', reason, 'from', 'withdrawn', 'to', next_status));
        PERFORM erp.notify_student(reg.student_id,
          left('Application reinstated: ' || d.company || ', ' || d.title, 200),
          'The placement office reinstated your application. Open the drive to see where you stand.',
          '/student/placement?drive=' || d.id);
      END IF;
      done := done + 1;
    END LOOP;
    RETURN jsonb_build_object('corrected', done);
  END IF;

  IF action IN ('correct.offer', 'correct.package') THEN
    SELECT * INTO o FROM placement.offers WHERE id = (p->>'id')::uuid FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Offer not found.'; END IF;
    IF (p->>'revision')::integer IS DISTINCT FROM o.revision THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'This offer changed. Reload before correcting it.';
    END IF;
    SELECT * INTO reg FROM placement.registrations WHERE id = o.registration_id FOR UPDATE;
    SELECT dr.id, dr.title, dr.status, c.name AS company INTO d
      FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = reg.drive_id;
    IF d.status = 'cancelled' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is cancelled. Reopen it before making corrections.'; END IF;

    IF action = 'correct.offer' THEN
      IF o.status <> 'released' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'Only a released offer can be restored.'; END IF;
      UPDATE placement.offers SET status = 'offered', respond_by = placement.offer_reply_by(p), responded_at = NULL,
        released_by = NULL, revision = revision + 1, updated_at = now() WHERE id = o.id;
      PERFORM set_config('placement.correction', 'on', true);
      UPDATE placement.registrations SET status = 'placed', revision = revision + 1, updated_at = now() WHERE id = reg.id;
      PERFORM set_config('placement.correction', '', true);
      INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
      VALUES (actor, action, o.id, reg.student_id, reg.drive_id, jsonb_build_object('reason', reason, 'released_by', o.released_by, 'package_lpa', o.package_lpa));
      PERFORM erp.notify_student(reg.student_id,
        left('Offer restored: ' || d.company || ', ' || d.title, 200),
        'The placement office restored your ' || o.package_lpa || ' LPA offer. Accept or decline it in the app by '
          || to_char(placement.offer_reply_by(p), 'DD Mon YYYY') || '.',
        '/student/placement?drive=' || d.id);
    ELSE
      IF o.status <> 'offered' THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'The package can be corrected only before the student answers. Revoke and reissue instead.';
      END IF;
      price := (p->>'package_lpa')::numeric;
      IF price IS NULL OR price <= 0 OR price > 10000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter the correct package in LPA.'; END IF;
      IF price = o.package_lpa THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'The package is already ' || price || ' LPA.'; END IF;
      UPDATE placement.offers SET package_lpa = price, revision = revision + 1, updated_at = now() WHERE id = o.id;
      INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
      VALUES (actor, action, o.id, reg.student_id, reg.drive_id, jsonb_build_object('reason', reason, 'from', o.package_lpa, 'to', price));
      PERFORM erp.notify_student(reg.student_id,
        left('Offer updated: ' || d.company || ', ' || d.title, 200),
        'The package on your offer was corrected to ' || price || ' LPA (it showed ' || o.package_lpa || ' LPA).',
        '/student/placement?drive=' || d.id);
    END IF;
    RETURN jsonb_build_object('corrected', 1);
  END IF;

  RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown correction.';
END $$;
REVOKE ALL ON FUNCTION placement.correct(text, jsonb, uuid), placement.reinstate(placement.registrations,text),
  placement.resumed_status(placement.registrations) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.correct(text, jsonb, uuid), placement.reinstate(placement.registrations,text),
  placement.resumed_status(placement.registrations) TO dsu_placement;

-- 2. Officer actions: the corrections, and re-adding a withdrawn student reinstates them.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$ ELSE RAISE SQLSTATE 'PT400' USING MESSAGE='Unknown placement action.';$a$,
     $b$ WHEN 'correct.result','correct.reinstate','correct.offer','correct.package' THEN
   result:=placement.correct(action,p,actor);
 ELSE RAISE SQLSTATE 'PT400' USING MESSAGE='Unknown placement action.';$b$],
    [$a$IF NOT FOUND THEN CONTINUE; END IF;$a$,
     $b$IF NOT FOUND THEN
         -- Re-adding a student who withdrew reinstates them; anyone else already registered is skipped.
         SELECT * INTO reg FROM placement.registrations WHERE drive_id=drive.id AND student_id=student FOR UPDATE;
         IF placement.reinstate(reg,'The placement office registered you for this drive again. Open it to see where you stand.') IS NULL THEN CONTINUE; END IF;
       END IF;$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

-- 3. A student who withdrew may apply again while registration is open. They
--    resume where they were; an application closed by a released offer is not reopened.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('student.apply_to_drive(uuid,uuid,boolean)'::regprocedure), chr(13), '');
  anchor constant text := $a$  IF reg.id IS NULL THEN RETURN jsonb_build_object('alreadyApplied',true); END IF;$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'apply_to_drive anchor not found exactly once';
  END IF;
  EXECUTE replace(definition, anchor, $b$  IF reg.id IS NULL THEN
    SELECT * INTO reg FROM placement.registrations WHERE drive_id=target AND student_id=me FOR UPDATE;
    IF placement.reinstate(reg) IS NULL THEN RETURN jsonb_build_object('alreadyApplied',true); END IF;
    UPDATE placement.registrations SET resume_file_id=resume, consent_at=now(), shared_fields=CASE WHEN resume IS NULL
      THEN ARRAY['name','usn','branch','batch','cgpa','backlogs','status','email','phone']
      ELSE ARRAY['name','usn','branch','batch','cgpa','backlogs','status','email','phone','resume'] END
      WHERE id=reg.id RETURNING * INTO reg;
    INSERT INTO placement.events(actor_id,action,resource_id,student_id,drive_id,details)
    VALUES(actor,'student.reapply',reg.id,me,target,jsonb_build_object('resume',resume IS NOT NULL,'status',reg.status));
    RETURN jsonb_build_object('id',reg.id,'status',reg.status,'reapplied',true);
  END IF;$b$);
END
$migration$;

-- Corrections that change an offer are emailed like other offer news.
CREATE OR REPLACE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%', 'Registered for %',
    'Round result corrected%', 'Application reinstated%', 'Offer restored%', 'Offer updated%'])
$$;
