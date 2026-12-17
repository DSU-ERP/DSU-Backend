-- Students hear about every step of an application, not only the final
-- selection and the offer:
--   * a round result (shortlisted for the next round, not shortlisted, absent);
--   * a withdrawal made by the placement office;
--   * an offer decision recorded or made by the placement office (accepted,
--     declined, revoked).
-- The notices are triggers, so the officer workspace, the company portal and
-- any later import all notify the same way. Round remarks stay private to the
-- placement office and the company. Selection after the final round is
-- already announced by placement.selection_notice and is not repeated here.

CREATE FUNCTION placement.round_result_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d record;
  next_round text;
BEGIN
  SELECT r.student_id, dr.id, dr.title, dr.rounds, c.name AS company
    INTO d
    FROM placement.registrations r
    JOIN placement.drives dr ON dr.id = r.drive_id
    JOIN placement.companies c ON c.id = dr.company_id
   WHERE r.id = NEW.registration_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF NEW.result = 'pass' THEN
    -- Passing the last round makes the student 'selected': selection_notice says so.
    IF NEW.round_number >= cardinality(d.rounds) THEN RETURN NULL; END IF;
    next_round := d.rounds[NEW.round_number + 1];
    PERFORM erp.notify_student(d.student_id,
      'Shortlisted for ' || next_round || ': ' || d.company || ', ' || d.title,
      'You cleared ' || NEW.round_name || '. The next round is ' || next_round
        || '. The placement office will share the schedule.',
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
CREATE TRIGGER round_result_notice AFTER INSERT ON placement.round_results
  FOR EACH ROW EXECUTE FUNCTION placement.round_result_notice();

-- A withdrawal by the placement office (a student withdrawing their own
-- application already sees the result on screen).
CREATE FUNCTION placement.withdrawal_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF NEW.status <> 'withdrawn' OR OLD.status = 'withdrawn' THEN RETURN NULL; END IF;
  IF erp.actor_student() IS NOT DISTINCT FROM NEW.student_id THEN RETURN NULL; END IF;
  SELECT dr.id, dr.title, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = NEW.drive_id;
  PERFORM erp.notify_student(NEW.student_id,
    'Application withdrawn: ' || d.company || ', ' || d.title,
    'The placement office withdrew your application to this drive. Contact them if you have questions.',
    '/student/placement?drive=' || d.id);
  RETURN NULL;
END $$;
CREATE TRIGGER withdrawal_notice AFTER UPDATE OF status ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.withdrawal_notice();

-- An offer decision made or recorded by the placement office.
CREATE FUNCTION placement.offer_decision_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('accepted','declined','revoked') THEN RETURN NULL; END IF;
  SELECT r.student_id, dr.id, dr.title, c.name AS company INTO d
    FROM placement.registrations r
    JOIN placement.drives dr ON dr.id = r.drive_id
    JOIN placement.companies c ON c.id = dr.company_id
   WHERE r.id = NEW.registration_id;
  -- A student answering their own offer already sees the result on screen.
  IF erp.actor_student() IS NOT DISTINCT FROM d.student_id THEN RETURN NULL; END IF;
  PERFORM erp.notify_student(d.student_id,
    CASE NEW.status
      WHEN 'accepted' THEN 'Offer acceptance recorded: '
      WHEN 'declined' THEN 'Offer decline recorded: '
      ELSE 'Offer revoked: ' END || d.company || ', ' || d.title,
    CASE NEW.status
      WHEN 'accepted' THEN 'The placement office recorded that you accepted the ' || NEW.package_lpa || ' LPA offer.'
      WHEN 'declined' THEN 'The placement office recorded that you declined the ' || NEW.package_lpa || ' LPA offer.'
      ELSE 'The ' || NEW.package_lpa || ' LPA offer was revoked. Contact the placement office for details.' END,
    '/student/placement?drive=' || d.id);
  RETURN NULL;
END $$;
CREATE TRIGGER offer_decision_notice AFTER UPDATE OF status ON placement.offers
  FOR EACH ROW EXECUTE FUNCTION placement.offer_decision_notice();

REVOKE ALL ON FUNCTION placement.round_result_notice(), placement.withdrawal_notice(),
  placement.offer_decision_notice() FROM PUBLIC, anon, authenticated;
