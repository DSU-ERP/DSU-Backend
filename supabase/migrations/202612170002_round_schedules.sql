-- Each round of a drive can be scheduled: date and time, on campus or online,
-- the venue or meeting link, and instructions. The students awaiting that
-- round are told, and the round appears in their calendar. A change of time
-- or place is announced again; a cancelled schedule is announced and removed
-- from calendars. A student who clears the previous round later is told the
-- schedule straight away. A student who leaves the drive (not shortlisted,
-- absent, withdrawn) loses the drive's upcoming calendar entries.
-- Venue, link and instructions are shown only to students awaiting the round.

CREATE TABLE placement.round_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drive_id uuid NOT NULL REFERENCES placement.drives(id) ON DELETE CASCADE,
  round_number integer NOT NULL CHECK (round_number BETWEEN 1 AND 20),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  mode text NOT NULL CHECK (mode IN ('on-campus','online')),
  venue text NOT NULL DEFAULT '' CHECK (char_length(venue) <= 300),
  meeting_link text NOT NULL DEFAULT '' CHECK (meeting_link = '' OR (meeting_link ~ '^https://[^\s]+$' AND char_length(meeting_link) <= 500)),
  instructions text NOT NULL DEFAULT '' CHECK (char_length(instructions) <= 2000),
  revision integer NOT NULL DEFAULT 1,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (drive_id, round_number)
);
ALTER TABLE placement.round_schedules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.round_schedules FROM PUBLIC, anon, authenticated;

ALTER TABLE student.calendar_events
  ADD COLUMN round_schedule_id uuid REFERENCES placement.round_schedules(id) ON DELETE CASCADE;
CREATE INDEX calendar_events_round_schedule ON student.calendar_events(round_schedule_id) WHERE round_schedule_id IS NOT NULL;

-- "Tue 23 Dec 2026, 10:00 AM to 12:00 PM, on campus at Block A, Room 101"
CREATE FUNCTION placement.round_slot_text(s placement.round_schedules) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT to_char(s.starts_at AT TIME ZONE 'Asia/Kolkata', 'Dy DD Mon YYYY, HH12:MI AM')
    || ' to ' || to_char(s.ends_at AT TIME ZONE 'Asia/Kolkata',
         CASE WHEN (s.starts_at AT TIME ZONE 'Asia/Kolkata')::date = (s.ends_at AT TIME ZONE 'Asia/Kolkata')::date
              THEN 'HH12:MI AM' ELSE 'Dy DD Mon, HH12:MI AM' END)
    || CASE WHEN s.mode = 'online' THEN ', online' ELSE ', on campus' || coalesce(' at ' || nullif(s.venue, ''), '') END
$$;

-- Puts the round in the calendar of every student awaiting it (and only them).
CREATE FUNCTION placement.sync_round_calendar(target uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE s placement.round_schedules; d record; n integer;
BEGIN
  SELECT * INTO s FROM placement.round_schedules WHERE id = target;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT dr.title, dr.rounds, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = s.drive_id;
  DELETE FROM student.calendar_events WHERE round_schedule_id = s.id;
  INSERT INTO student.calendar_events(user_id, created_by, title, kind, starts_at, ends_at, location, description, round_schedule_id)
  SELECT m.user_id, s.updated_by, left(d.rounds[s.round_number] || ': ' || d.company || ', ' || d.title, 200), 'interview',
         s.starts_at, s.ends_at,
         CASE WHEN s.mode = 'online' THEN 'Online' ELSE nullif(s.venue, '') END,
         nullif(concat_ws(E'\n', nullif(s.meeting_link, ''), nullif(s.instructions, '')), ''),
         s.id
    FROM placement.registrations r
    JOIN erp.memberships m ON m.student_id = r.student_id AND m.role = 'student'
   WHERE r.drive_id = s.drive_id AND r.current_round = s.round_number AND r.status IN ('registered','in-progress');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Tells the students awaiting the round.
CREATE FUNCTION placement.round_schedule_notice(s placement.round_schedules, heading text, extra text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; n integer := 0; who uuid;
BEGIN
  SELECT dr.id, dr.title, dr.rounds, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = s.drive_id;
  FOR who IN SELECT r.student_id FROM placement.registrations r
    WHERE r.drive_id = s.drive_id AND r.current_round = s.round_number AND r.status IN ('registered','in-progress') LOOP
    n := n + erp.notify_student(who,
      heading || ': ' || d.rounds[s.round_number] || ', ' || d.company || ', ' || d.title,
      placement.round_slot_text(s) || '.' || coalesce(' ' || extra, '') || ' Details are on your placement page and in your calendar.',
      '/student/placement?drive=' || d.id);
  END LOOP;
  RETURN n;
END $$;

-- Officer: schedule, reschedule or cancel a round. Times are India time,
-- sent as "YYYY-MM-DDTHH:MI".
CREATE FUNCTION placement.schedule_round(target uuid, round_no integer, p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := placement.assert_officer();
  d placement.drives;
  old placement.round_schedules;
  s placement.round_schedules;
  starts timestamptz; ends timestamptz;
  mode_value text := coalesce(p->>'mode', '');
  venue_value text := btrim(coalesce(p->>'venue', ''));
  link_value text := btrim(coalesce(p->>'meeting_link', ''));
  notes text := btrim(coalesce(p->>'instructions', ''));
  told integer;
  changed boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO d FROM placement.drives WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  IF round_no IS NULL OR round_no NOT BETWEEN 1 AND cardinality(d.rounds) THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose a round of this drive.';
  END IF;
  SELECT * INTO old FROM placement.round_schedules WHERE drive_id = target AND round_number = round_no FOR UPDATE;
  IF FOUND AND nullif(p->>'revision', '')::integer IS DISTINCT FROM old.revision THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This round''s schedule changed. Reload before saving.';
  END IF;

  IF coalesce((p->>'cancel')::boolean, false) THEN
    IF old.id IS NULL THEN RETURN jsonb_build_object('cancelled', false); END IF;
    told := placement.round_schedule_notice(old, 'Round schedule cancelled',
      'This slot is cancelled. The placement office will share a new schedule.');
    DELETE FROM placement.round_schedules WHERE id = old.id;
    RETURN jsonb_build_object('cancelled', true, 'notified', told);
  END IF;

  IF d.status IN ('cancelled','completed') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Rounds can only be scheduled for upcoming or ongoing drives.';
  END IF;
  BEGIN
    starts := (p->>'starts_at')::timestamp AT TIME ZONE 'Asia/Kolkata';
    ends := (p->>'ends_at')::timestamp AT TIME ZONE 'Asia/Kolkata';
  EXCEPTION WHEN others THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter a valid start and end date and time.';
  END;
  IF starts IS NULL THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter the start date and time.'; END IF;
  IF ends IS NULL THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter the end time.'; END IF;
  IF ends <= starts THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'The end time must be after the start time.'; END IF;
  IF ends - starts > interval '3 days' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'A round can last at most 3 days.'; END IF;
  IF old.id IS NULL AND starts < now() - interval '1 hour' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'The start time is in the past.';
  END IF;
  IF mode_value NOT IN ('on-campus','online') THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose on campus or online.'; END IF;
  IF mode_value = 'on-campus' AND venue_value = '' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter the venue for an on-campus round.'; END IF;
  IF mode_value = 'online' AND link_value !~ '^https://[^\s]+$' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter the meeting link (starting with https://) for an online round.';
  END IF;
  IF char_length(venue_value) > 300 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'The venue can be at most 300 characters.'; END IF;
  IF char_length(link_value) > 500 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'The meeting link can be at most 500 characters.'; END IF;
  IF char_length(notes) > 2000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Instructions can be at most 2000 characters.'; END IF;
  IF mode_value = 'on-campus' THEN link_value := ''; END IF;

  INSERT INTO placement.round_schedules(drive_id, round_number, starts_at, ends_at, mode, venue, meeting_link, instructions, updated_by)
  VALUES (target, round_no, starts, ends, mode_value, venue_value, link_value, notes, actor)
  ON CONFLICT (drive_id, round_number) DO UPDATE SET
    starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, mode = EXCLUDED.mode, venue = EXCLUDED.venue,
    meeting_link = EXCLUDED.meeting_link, instructions = EXCLUDED.instructions, updated_by = actor,
    revision = placement.round_schedules.revision + 1, updated_at = now()
  RETURNING * INTO s;

  PERFORM placement.sync_round_calendar(s.id);
  IF old.id IS NULL THEN
    told := placement.round_schedule_notice(s, 'Round scheduled', NULL);
  ELSE
    changed := (old.starts_at, old.ends_at, old.mode, old.venue, old.meeting_link)
               IS DISTINCT FROM (s.starts_at, s.ends_at, s.mode, s.venue, s.meeting_link);
    told := CASE WHEN changed THEN placement.round_schedule_notice(s, 'Schedule changed',
                   'It was ' || placement.round_slot_text(old) || '.')
                 WHEN old.instructions IS DISTINCT FROM s.instructions THEN placement.round_schedule_notice(s, 'Instructions updated', NULL)
                 ELSE 0 END;
  END IF;
  INSERT INTO placement.events(actor_id, action, drive_id, details)
  VALUES (actor, CASE WHEN old.id IS NULL THEN 'round.schedule' ELSE 'round.reschedule' END, target,
          jsonb_build_object('round', round_no, 'starts_at', s.starts_at, 'mode', s.mode));
  RETURN to_jsonb(s) || jsonb_build_object('notified', told);
END $$;

-- Officer: every round of a drive with its schedule and how many students await it.
CREATE FUNCTION placement.round_plan(target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE d placement.drives;
BEGIN
  PERFORM placement.assert_officer();
  SELECT * INTO d FROM placement.drives WHERE id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'round', n, 'name', d.rounds[n],
      'awaiting', (SELECT count(*) FROM placement.registrations r WHERE r.drive_id = d.id AND r.current_round = n AND r.status IN ('registered','in-progress')),
      'cleared', (SELECT count(*) FROM placement.round_results rr JOIN placement.registrations r ON r.id = rr.registration_id WHERE r.drive_id = d.id AND rr.round_number = n AND rr.result = 'pass'),
      'notCleared', (SELECT count(*) FROM placement.round_results rr JOIN placement.registrations r ON r.id = rr.registration_id WHERE r.drive_id = d.id AND rr.round_number = n AND rr.result = 'fail'),
      'absent', (SELECT count(*) FROM placement.round_results rr JOIN placement.registrations r ON r.id = rr.registration_id WHERE r.drive_id = d.id AND rr.round_number = n AND rr.result = 'absent'),
      'schedule', (SELECT to_jsonb(s) || jsonb_build_object(
          'starts_local', to_char(s.starts_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI'),
          'ends_local', to_char(s.ends_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI'),
          'text', placement.round_slot_text(s))
        FROM placement.round_schedules s WHERE s.drive_id = d.id AND s.round_number = n)
    ) ORDER BY n) FROM generate_series(1, cardinality(d.rounds)) n), '[]'::jsonb);
END $$;

-- Student: the schedule of each round of a drive they can see. Venue, link and
-- instructions only for the round the student is awaiting.
CREATE FUNCTION student.round_schedules(target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE me uuid := erp.actor_student(); reg placement.registrations;
BEGIN
  IF me IS NULL OR NOT placement.student_sees_drive(target, me) THEN RETURN '[]'::jsonb; END IF;
  SELECT * INTO reg FROM placement.registrations WHERE drive_id = target AND student_id = me;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'round', s.round_number, 'starts_at', s.starts_at, 'ends_at', s.ends_at, 'mode', s.mode,
      'text', CASE WHEN mine THEN placement.round_slot_text(s)
                   ELSE to_char(s.starts_at AT TIME ZONE 'Asia/Kolkata', 'Dy DD Mon YYYY, HH12:MI AM') END,
      'venue', CASE WHEN mine THEN s.venue END,
      'meeting_link', CASE WHEN mine THEN nullif(s.meeting_link, '') END,
      'instructions', CASE WHEN mine THEN nullif(s.instructions, '') END,
      'yours', mine) ORDER BY s.round_number)
    FROM placement.round_schedules s,
         LATERAL (SELECT reg.id IS NOT NULL AND reg.current_round = s.round_number AND reg.status IN ('registered','in-progress') AS mine) x
    WHERE s.drive_id = target), '[]'::jsonb);
END $$;

-- A student who clears a round hears the next round's schedule at once, and it
-- goes into their calendar. (Replaces the 202612170001 version.)
CREATE OR REPLACE FUNCTION placement.round_result_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d record;
  next_round text;
  slot placement.round_schedules;
BEGIN
  SELECT r.student_id, dr.id, dr.title, dr.rounds, c.name AS company
    INTO d
    FROM placement.registrations r
    JOIN placement.drives dr ON dr.id = r.drive_id
    JOIN placement.companies c ON c.id = dr.company_id
   WHERE r.id = NEW.registration_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NEW.result = 'pass' THEN
    IF NEW.round_number >= cardinality(d.rounds) THEN RETURN NULL; END IF;
    next_round := d.rounds[NEW.round_number + 1];
    SELECT * INTO slot FROM placement.round_schedules WHERE drive_id = d.id AND round_number = NEW.round_number + 1;
    PERFORM erp.notify_student(d.student_id,
      'Shortlisted for ' || next_round || ': ' || d.company || ', ' || d.title,
      'You cleared ' || NEW.round_name || '. The next round is ' || next_round || '. '
        || CASE WHEN slot.id IS NULL THEN 'The placement office will share the schedule.'
                ELSE 'It is on ' || placement.round_slot_text(slot) || '. Details are on your placement page and in your calendar.' END,
      '/student/placement?drive=' || d.id);
  ELSIF NEW.result = 'fail' THEN
    PERFORM erp.notify_student(d.student_id,
      'Not shortlisted after ' || NEW.round_name || ': ' || d.company,
      'Thank you for taking part in ' || d.company || ', ' || d.title
        || '. You were not shortlisted after ' || NEW.round_name
        || '. Other open drives are on your placement page.',
      '/student/placement?drive=' || d.id);
  ELSE
    PERFORM erp.notify_student(d.student_id,
      'Marked absent for ' || NEW.round_name || ': ' || d.company,
      'You were marked absent for ' || NEW.round_name || ' of ' || d.company || ', ' || d.title
        || ', so this application has ended. Contact the placement office if this is wrong.',
      '/student/placement?drive=' || d.id);
  END IF;
  RETURN NULL;
END $$;

-- Keeps calendars in step with the round each student is awaiting.
CREATE FUNCTION placement.round_calendar_follow() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE slot uuid;
BEGIN
  IF (NEW.status, NEW.current_round) IS NOT DISTINCT FROM (OLD.status, OLD.current_round) THEN RETURN NULL; END IF;
  -- Leaving the round (moving on, not shortlisted, absent, withdrawn): drop its entry.
  DELETE FROM student.calendar_events e
   USING placement.round_schedules s, erp.memberships m
   WHERE e.round_schedule_id = s.id AND s.drive_id = NEW.drive_id AND s.round_number = OLD.current_round
     AND m.student_id = NEW.student_id AND m.role = 'student' AND e.user_id = m.user_id
     AND NOT (NEW.status IN ('registered','in-progress') AND NEW.current_round = OLD.current_round);
  -- Awaiting a scheduled round now: add it.
  IF NEW.status IN ('registered','in-progress') THEN
    SELECT id INTO slot FROM placement.round_schedules WHERE drive_id = NEW.drive_id AND round_number = NEW.current_round;
    IF slot IS NOT NULL THEN
      INSERT INTO student.calendar_events(user_id, created_by, title, kind, starts_at, ends_at, location, description, round_schedule_id)
      SELECT m.user_id, s.updated_by, left(dr.rounds[s.round_number] || ': ' || c.name || ', ' || dr.title, 200), 'interview',
             s.starts_at, s.ends_at, CASE WHEN s.mode = 'online' THEN 'Online' ELSE nullif(s.venue, '') END,
             nullif(concat_ws(E'\n', nullif(s.meeting_link, ''), nullif(s.instructions, '')), ''), s.id
        FROM placement.round_schedules s
        JOIN placement.drives dr ON dr.id = s.drive_id
        JOIN placement.companies c ON c.id = dr.company_id
        JOIN erp.memberships m ON m.student_id = NEW.student_id AND m.role = 'student'
       WHERE s.id = slot
         AND NOT EXISTS (SELECT 1 FROM student.calendar_events e WHERE e.round_schedule_id = s.id AND e.user_id = m.user_id);
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER round_calendar_follow AFTER UPDATE OF status, current_round ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.round_calendar_follow();

REVOKE ALL ON FUNCTION placement.round_slot_text(placement.round_schedules), placement.sync_round_calendar(uuid),
  placement.round_schedule_notice(placement.round_schedules, text, text), placement.schedule_round(uuid, integer, jsonb),
  placement.round_plan(uuid), student.round_schedules(uuid), placement.round_calendar_follow()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.schedule_round(uuid, integer, jsonb), placement.round_plan(uuid),
  student.round_schedules(uuid) TO dsu_api;
