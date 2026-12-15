-- Saving a published drive re-checks who is eligible, every time:
--   * students who now qualify get "New drive for you" (as before);
--   * students who were told about it but no longer qualify (and have not
--     registered) are told it is no longer open to them, and become eligible
--     for a fresh notice if the criteria change back;
--   * students already told, or registered, hear what changed when the
--     details they rely on change (date, deadline, package, rounds...);
--   * unpublishing or cancelling a drive tells everyone who was told.

CREATE OR REPLACE FUNCTION placement.drive_published_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  company_name text;
  drive_name text;
  link text := '/student/placement?drive=' || NEW.id;
  eligible_ids uuid[];
  changed text[] := '{}';
  was_open boolean;
  now_open boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.published THEN PERFORM placement.notify_eligible_students(NEW.id); END IF;
    RETURN NULL;
  END IF;
  -- A drive that was never live has told nobody: nothing to re-check.
  IF NOT NEW.published AND NOT OLD.published THEN RETURN NULL; END IF;

  SELECT name INTO company_name FROM placement.companies WHERE id = NEW.company_id;
  drive_name := coalesce(company_name, 'Campus drive') || ', ' || NEW.title;
  was_open := OLD.published AND OLD.status IN ('upcoming','ongoing');
  now_open := NEW.published AND NEW.status IN ('upcoming','ongoing');

  -- Unpublished or cancelled: everyone who was told, or registered, hears it once.
  IF was_open AND NOT now_open AND (NOT NEW.published OR NEW.status = 'cancelled') THEN
    INSERT INTO student.notifications(user_id, title, body, href)
    SELECT DISTINCT m.user_id,
      left(CASE WHEN NEW.status = 'cancelled' THEN 'Drive cancelled: ' ELSE 'Drive withdrawn: ' END || drive_name, 200),
      'This drive is no longer open. You do not need to do anything.', link
    FROM erp.memberships m
    WHERE m.role = 'student' AND m.student_id IN (
      SELECT student_id FROM placement.drive_notices WHERE drive_id = NEW.id
      UNION SELECT student_id FROM placement.registrations WHERE drive_id = NEW.id AND status <> 'withdrawn');
    DELETE FROM placement.drive_notices WHERE drive_id = NEW.id;
    RETURN NULL;
  END IF;
  IF NOT NEW.published THEN RETURN NULL; END IF;

  SELECT coalesce(array_agg(student_id), '{}') INTO eligible_ids
  FROM placement.candidates(NEW.id) WHERE eligible IS TRUE;

  -- 1. No longer eligible, and not registered: tell them, and forget the notice.
  WITH dropped AS (
    DELETE FROM placement.drive_notices n
    WHERE n.drive_id = NEW.id AND NOT (n.student_id = ANY(eligible_ids))
      AND NOT EXISTS (SELECT 1 FROM placement.registrations r WHERE r.drive_id = NEW.id AND r.student_id = n.student_id)
    RETURNING n.student_id
  )
  INSERT INTO student.notifications(user_id, title, body, href)
  SELECT m.user_id, left('No longer eligible: ' || drive_name, 200),
    'The placement office changed this drive''s criteria, and you no longer meet them.', link
  FROM dropped d JOIN erp.memberships m ON m.student_id = d.student_id AND m.role = 'student';

  -- 2. Details students rely on changed: tell those already told, and those registered.
  IF NEW.title IS DISTINCT FROM OLD.title THEN changed := array_append(changed, 'role'); END IF;
  IF NEW.package_lpa IS DISTINCT FROM OLD.package_lpa THEN changed := array_append(changed, 'package'); END IF;
  IF NEW.stipend_monthly IS DISTINCT FROM OLD.stipend_monthly THEN changed := array_append(changed, 'stipend'); END IF;
  IF NEW.drive_date IS DISTINCT FROM OLD.drive_date THEN changed := array_append(changed, 'drive date'); END IF;
  IF NEW.registration_deadline IS DISTINCT FROM OLD.registration_deadline THEN changed := array_append(changed, 'registration deadline'); END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN changed := array_append(changed, 'status (' || NEW.status || ')'); END IF;
  IF NEW.location IS DISTINCT FROM OLD.location THEN changed := array_append(changed, 'location'); END IF;
  IF NEW.employment_type IS DISTINCT FROM OLD.employment_type THEN changed := array_append(changed, 'employment type'); END IF;
  IF NEW.rounds IS DISTINCT FROM OLD.rounds THEN changed := array_append(changed, 'selection rounds'); END IF;
  IF NEW.description IS DISTINCT FROM OLD.description THEN changed := array_append(changed, 'description'); END IF;
  IF NEW.required_documents IS DISTINCT FROM OLD.required_documents THEN changed := array_append(changed, 'required documents'); END IF;
  IF OLD.published AND cardinality(changed) > 0 THEN
    INSERT INTO student.notifications(user_id, title, body, href)
    SELECT DISTINCT m.user_id, left('Drive updated: ' || drive_name, 200),
      left('Changed: ' || array_to_string(changed, ', ') || coalesce(' · Register by ' || to_char(NEW.registration_deadline, 'DD Mon YYYY'), ''), 500),
      link
    FROM erp.memberships m
    WHERE m.role = 'student' AND m.student_id IN (
      SELECT student_id FROM placement.drive_notices WHERE drive_id = NEW.id
      UNION SELECT student_id FROM placement.registrations WHERE drive_id = NEW.id AND status <> 'withdrawn');
  END IF;

  -- 3. Newly eligible (or just published): "New drive for you".
  PERFORM placement.notify_eligible_students(NEW.id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION placement.drive_published_notice() FROM PUBLIC, anon, authenticated;
