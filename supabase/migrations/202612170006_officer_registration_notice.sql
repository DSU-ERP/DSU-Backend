-- A student registered for a drive by the placement office is told so, in the
-- app and by email. Only registrations made by an officer count: a student's
-- own application, sheet imports (status 'placed', no actor) and direct
-- database writes send nothing.

CREATE FUNCTION placement.officer_registration_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; actor uuid := placement.actor();
BEGIN
  IF NEW.status <> 'registered' OR actor IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM placement.officers o WHERE o.user_id = actor AND o.active) THEN RETURN NULL; END IF;
  IF erp.actor_student() IS NOT DISTINCT FROM NEW.student_id THEN RETURN NULL; END IF;
  SELECT dr.id, dr.title, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = NEW.drive_id;
  PERFORM erp.notify_student(NEW.student_id,
    left('Registered for ' || d.company || ', ' || d.title, 200),
    'The placement office registered you for this drive. Open it to see the selection process and any round schedule.',
    '/student/placement?drive=' || d.id);
  RETURN NULL;
END $$;
CREATE TRIGGER officer_registration_notice AFTER INSERT ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.officer_registration_notice();

-- The registration notice is also emailed.
CREATE OR REPLACE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%', 'Registered for %'])
$$;
