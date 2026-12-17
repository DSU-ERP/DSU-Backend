-- Changes that used to happen silently now reach the right people:
--   1. A student registered after a round was scheduled gets it in their calendar
--      (the calendar followed status changes only, not new registrations).
--   2. Cancelling a drive removes its round entries from students' calendars;
--      reopening it puts them back for the students still awaiting each round.
--   3. Changing a live drive's eligibility criteria tells the students who were
--      told about it or registered ("Drive updated: ... eligibility criteria").
--   4. Recording "Invited" tells the student (and emails them) while registration is open.
--   5. A student who withdraws themself tells the officer responsible for the
--      drive (the company owner, else the officer who posted it).
--   6. An officer withdrawing an application is emailed, like other application news.

-- 1. New registrations join the calendar of the round they await.
CREATE TRIGGER round_calendar_join AFTER INSERT ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.round_calendar_follow();

-- 2. Cancelled drives leave calendars; reopened ones come back.
CREATE FUNCTION placement.drive_calendar_status() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE slot uuid;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
  IF NEW.status = 'cancelled' THEN
    DELETE FROM student.calendar_events e USING placement.round_schedules s
     WHERE e.round_schedule_id = s.id AND s.drive_id = NEW.id;
  ELSIF OLD.status = 'cancelled' AND NEW.status IN ('upcoming','ongoing') THEN
    FOR slot IN SELECT id FROM placement.round_schedules WHERE drive_id = NEW.id LOOP
      PERFORM placement.sync_round_calendar(slot);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER drive_calendar_status AFTER UPDATE OF status ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_calendar_status();

-- 3. Eligibility criteria are among the details students are told about.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.drive_published_notice()'::regprocedure), chr(13), '');
  anchor constant text := $a$  IF NEW.required_documents IS DISTINCT FROM OLD.required_documents THEN changed := array_append(changed, 'required documents'); END IF;$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'drive_published_notice anchor not found exactly once';
  END IF;
  EXECUTE replace(definition, anchor, anchor || $b$
  IF (NEW.min_cgpa, NEW.max_backlogs, NEW.branches, NEW.min_attendance, NEW.batch)
     IS DISTINCT FROM (OLD.min_cgpa, OLD.max_backlogs, OLD.branches, OLD.min_attendance, OLD.batch) THEN
    changed := array_append(changed, 'eligibility criteria');
  END IF;$b$);
END
$migration$;

-- 4. Invited students are told.
CREATE FUNCTION placement.invitation_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF NEW.state <> 'invited' OR (TG_OP = 'UPDATE' AND OLD.state = 'invited') THEN RETURN NULL; END IF;
  SELECT dr.id, dr.title, dr.published, dr.status, dr.registration_deadline, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = NEW.drive_id;
  IF NOT d.published OR d.status NOT IN ('upcoming','ongoing') THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM placement.registrations WHERE drive_id = NEW.drive_id AND student_id = NEW.student_id AND status <> 'withdrawn') THEN
    RETURN NULL;
  END IF;
  PERFORM erp.notify_student(NEW.student_id,
    left('Invited to apply: ' || d.company || ', ' || d.title, 200),
    'The placement office invited you to apply for this drive.'
      || coalesce(' Register by ' || to_char(d.registration_deadline, 'DD Mon YYYY') || '.', ''),
    '/student/placement?drive=' || d.id);
  RETURN NULL;
END $$;
CREATE TRIGGER invitation_notice AFTER INSERT OR UPDATE OF state ON placement.interests
  FOR EACH ROW EXECUTE FUNCTION placement.invitation_notice();

-- 5. A student's own withdrawal reaches the responsible officer.
CREATE FUNCTION placement.student_withdrawal_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; who uuid; usn text;
BEGIN
  IF NEW.status <> 'withdrawn' OR OLD.status = 'withdrawn' THEN RETURN NULL; END IF;
  IF erp.actor_student() IS DISTINCT FROM NEW.student_id THEN RETURN NULL; END IF;
  SELECT dr.id, dr.title, dr.submitted_by, c.name AS company, o.current_owner_id INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id
    LEFT JOIN placement.company_owners o ON o.company_id = dr.company_id WHERE dr.id = NEW.drive_id;
  who := coalesce(
    (SELECT user_id FROM placement.officers WHERE user_id = d.current_owner_id AND active),
    (SELECT user_id FROM placement.officers WHERE user_id = d.submitted_by AND active));
  IF who IS NULL THEN RETURN NULL; END IF;
  SELECT enrollment_no INTO usn FROM erp.students WHERE id = NEW.student_id;
  INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
  VALUES (who, 'officer', 'student_withdrew',
    left(usn || ' withdrew: ' || d.company || ', ' || d.title, 200),
    'The student withdrew their application. They can apply again while registration is open; otherwise you can reinstate them from the students list.',
    '/placement/drives/' || d.id || '#students-list', 'drive', d.id);
  RETURN NULL;
END $$;
CREATE TRIGGER student_withdrawal_notice AFTER UPDATE OF status ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.student_withdrawal_notice();

REVOKE ALL ON FUNCTION placement.drive_calendar_status(), placement.invitation_notice(), placement.student_withdrawal_notice()
  FROM PUBLIC, anon, authenticated;

-- 4 and 6: emailed like other important placement news.
CREATE OR REPLACE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%', 'Registered for %',
    'Round result corrected%', 'Application reinstated%', 'Offer restored%', 'Offer updated%',
    'Invited to apply%', 'Application withdrawn%'])
$$;
