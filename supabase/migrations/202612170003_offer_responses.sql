-- Students answer their own offers.
--   * An offer made by the placement office has a reply-by date (7 days by
--     default; the officer can choose another date when making the offer).
--   * The student accepts or declines it before that date. The placement
--     office and the company's portal members are told.
--   * Accepting a non-internship offer releases the student's other active
--     offers in lower package categories (status 'released'). Those
--     applications end ('withdrawn'), and the student is told which offers were
--     released. This also applies when the officer records an acceptance.
--   * An offer that is not answered by its date expires: the registration
--     returns to 'selected' (as for a declined offer) and both sides are told.
--   * Offers imported from sheets have no reply-by date and never expire.

ALTER TABLE placement.offers
  ADD COLUMN respond_by date,
  ADD COLUMN responded_at timestamptz,
  ADD COLUMN released_by uuid REFERENCES placement.offers(id) ON DELETE SET NULL;
ALTER TABLE placement.offers DROP CONSTRAINT offers_status_check;
ALTER TABLE placement.offers ADD CONSTRAINT offers_status_check
  CHECK (status IN ('offered','accepted','declined','revoked','released','expired'));
CREATE INDEX placement_offers_due ON placement.offers(respond_by) WHERE status = 'offered' AND respond_by IS NOT NULL;

-- The reply-by date an officer chose (or 7 days from today), checked.
CREATE FUNCTION placement.offer_reply_by(p jsonb) RETURNS date
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE
  today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  chosen date;
BEGIN
  BEGIN
    chosen := nullif(p->>'respond_by', '')::date;
  EXCEPTION WHEN others THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter a valid reply-by date.';
  END;
  IF chosen IS NULL THEN RETURN today + 7; END IF;
  IF chosen < today THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'The reply-by date is in the past.'; END IF;
  IF chosen > today + 60 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'The reply-by date can be at most 60 days away.'; END IF;
  RETURN chosen;
END $$;

-- offer.create sets the reply-by date; a declined, revoked or expired offer can
-- be reissued; released and expired offers cannot be decided again.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$UPDATE placement.offers SET package_lpa=price,status='offered',revision=revision+1,created_at=now(),updated_at=now()
         WHERE registration_id=reg.id AND status IN ('declined','revoked');$a$,
     $b$UPDATE placement.offers SET package_lpa=price,status='offered',revision=revision+1,created_at=now(),updated_at=now(),
         respond_by=placement.offer_reply_by(p),responded_at=NULL,released_by=NULL
         WHERE registration_id=reg.id AND status IN ('declined','revoked','expired');$b$],
    [$a$IF NOT FOUND THEN INSERT INTO placement.offers(registration_id,package_lpa) VALUES(reg.id,price); END IF;$a$,
     $b$IF NOT FOUND THEN INSERT INTO placement.offers(registration_id,package_lpa,respond_by) VALUES(reg.id,price,placement.offer_reply_by(p)); END IF;$b$],
    [$a$OR offer.status IN ('declined','revoked') OR$a$,
     $b$OR offer.status IN ('declined','revoked','released','expired') OR$b$]];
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

-- A reissued expired offer is announced like a new one.
DROP TRIGGER offer_reissue_notice ON placement.offers;
CREATE TRIGGER offer_reissue_notice AFTER UPDATE OF status ON placement.offers FOR EACH ROW
  WHEN (OLD.status IN ('declined','revoked','expired') AND NEW.status='offered') EXECUTE FUNCTION placement.offer_notice();

-- The offers that accepting this one would release: the same student's other
-- active, non-internship offers in a lower package category.
CREATE FUNCTION placement.offers_released_by(target uuid) RETURNS SETOF placement.offers
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT o.*
    FROM placement.offers mine
    JOIN placement.registrations mr ON mr.id = mine.registration_id
    JOIN placement.drives md ON md.id = mr.drive_id
    JOIN placement.registrations r ON r.student_id = mr.student_id AND r.id <> mr.id
    JOIN placement.offers o ON o.registration_id = r.id
    JOIN placement.drives d ON d.id = r.drive_id
   WHERE mine.id = target
     AND md.employment_type IS DISTINCT FROM 'internship'
     AND d.employment_type IS DISTINCT FROM 'internship'
     AND o.status IN ('offered','accepted')
     AND coalesce(placement.package_rank(o.package_lpa), 0) < coalesce(placement.package_rank(mine.package_lpa), 0)
$$;

-- Accepting releases lower offers, whoever records the acceptance.
CREATE FUNCTION placement.release_lower_offers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  lower_offer placement.offers;
  d record;
  names text[] := '{}';
  student uuid;
BEGIN
  IF NEW.status <> 'accepted' OR OLD.status = 'accepted' THEN RETURN NULL; END IF;
  FOR lower_offer IN SELECT * FROM placement.offers_released_by(NEW.id) LOOP
    UPDATE placement.offers SET status = 'released', released_by = NEW.id, revision = revision + 1, updated_at = now()
     WHERE id = lower_offer.id;
    SELECT r.id AS registration_id, r.student_id, dr.id AS drive_id, dr.title, c.name AS company, dr.company_id INTO d
      FROM placement.registrations r JOIN placement.drives dr ON dr.id = r.drive_id
      JOIN placement.companies c ON c.id = dr.company_id WHERE r.id = lower_offer.registration_id;
    student := d.student_id;
    -- The application ends: placed -> selected -> withdrawn (the transition rules allow both).
    UPDATE placement.registrations SET status = 'selected', revision = revision + 1, updated_at = now()
     WHERE id = d.registration_id AND status = 'placed';
    UPDATE placement.registrations SET status = 'withdrawn', revision = revision + 1, updated_at = now()
     WHERE id = d.registration_id AND status = 'selected';
    names := names || (d.company || ' (' || lower_offer.package_lpa || ' LPA)');
    PERFORM erp.notify_officers('offer.released', 'Offer released: ' || d.company || ', ' || d.title,
      'The student accepted a higher-category offer, so this ' || lower_offer.package_lpa || ' LPA offer was released.',
      '/placement/drives/' || d.drive_id, 'drive', d.drive_id);
    PERFORM erp.notify_company(d.company_id, 'offer.released', 'A candidate released your offer: ' || d.title,
      'The candidate accepted another offer. The placement office has the details.', '/company/drives/' || d.drive_id, 'drive', d.drive_id);
  END LOOP;
  IF cardinality(names) > 0 THEN
    PERFORM erp.notify_student(student, 'Earlier offer released',
      'You accepted a higher-category offer, so your earlier offer from ' || array_to_string(names, ', ')
        || ' was released. The placement office and the company have been told.',
      '/student/placement');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER release_lower_offers AFTER UPDATE OF status ON placement.offers
  FOR EACH ROW EXECUTE FUNCTION placement.release_lower_offers();

-- A released offer's application ends quietly: the release notice explains it.
CREATE OR REPLACE FUNCTION placement.withdrawal_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF NEW.status <> 'withdrawn' OR OLD.status = 'withdrawn' THEN RETURN NULL; END IF;
  IF erp.actor_student() IS NOT DISTINCT FROM NEW.student_id THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM placement.offers o WHERE o.registration_id = NEW.id AND o.status = 'released') THEN RETURN NULL; END IF;
  SELECT dr.id, dr.title, c.name AS company INTO d
    FROM placement.drives dr JOIN placement.companies c ON c.id = dr.company_id WHERE dr.id = NEW.drive_id;
  PERFORM erp.notify_student(NEW.student_id,
    'Application withdrawn: ' || d.company || ', ' || d.title,
    'The placement office withdrew your application to this drive. Contact them if you have questions.',
    '/student/placement?drive=' || d.id);
  RETURN NULL;
END $$;

-- The student's answer.
CREATE FUNCTION student.respond_to_offer(target uuid, decision text, expected_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  me uuid := erp.actor_student();
  o placement.offers;
  d record;
  released integer;
BEGIN
  IF me IS NULL THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only students can answer offers.'; END IF;
  IF decision NOT IN ('accept','decline') THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose accept or decline.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT o2.* INTO o FROM placement.offers o2 JOIN placement.registrations r ON r.id = o2.registration_id
   WHERE o2.id = target AND r.student_id = me FOR UPDATE OF o2;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Offer not found.'; END IF;
  IF o.revision IS DISTINCT FROM expected_revision THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This offer changed. Reload the page to see its current state.';
  END IF;
  IF o.status <> 'offered' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This offer is ' || o.status || ' and can no longer be answered.';
  END IF;
  IF o.respond_by IS NOT NULL AND o.respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The reply-by date for this offer has passed. Contact the placement office.';
  END IF;
  SELECT r.id AS registration_id, dr.id AS drive_id, dr.title, dr.company_id, c.name AS company, s.enrollment_no INTO d
    FROM placement.registrations r JOIN placement.drives dr ON dr.id = r.drive_id
    JOIN placement.companies c ON c.id = dr.company_id JOIN erp.students s ON s.id = r.student_id
   WHERE r.id = o.registration_id;

  SELECT count(*) INTO released FROM placement.offers_released_by(o.id);
  UPDATE placement.offers SET status = CASE WHEN decision = 'accept' THEN 'accepted' ELSE 'declined' END,
         responded_at = now(), revision = revision + 1, updated_at = now()
   WHERE id = o.id RETURNING * INTO o;
  IF decision = 'decline' THEN
    -- As for a decline the officer records: the registration returns to 'selected'.
    UPDATE placement.registrations SET status = 'selected', revision = revision + 1, updated_at = now()
     WHERE id = d.registration_id AND status = 'placed';
  END IF;
  INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
  VALUES (erp.actor_id(), 'offer.' || decision || '.student', o.id, me, d.drive_id,
          jsonb_build_object('package_lpa', o.package_lpa, 'released', CASE WHEN decision = 'accept' THEN released ELSE 0 END));
  PERFORM erp.notify_officers('offer.' || decision || 'ed',
    d.enrollment_no || CASE WHEN decision = 'accept' THEN ' accepted ' ELSE ' declined ' END || 'the offer: ' || d.company || ', ' || d.title,
    o.package_lpa || ' LPA offer, answered by the student.'
      || CASE WHEN decision = 'accept' AND released > 0 THEN ' ' || released || ' lower offer(s) were released.' ELSE '' END,
    '/placement/drives/' || d.drive_id, 'drive', d.drive_id);
  PERFORM erp.notify_company(d.company_id, 'offer.' || decision || 'ed',
    'A candidate ' || CASE WHEN decision = 'accept' THEN 'accepted' ELSE 'declined' END || ' your offer: ' || d.title,
    'The placement office has the details.', '/company/drives/' || d.drive_id, 'drive', d.drive_id);
  RETURN jsonb_build_object('status', o.status, 'released', CASE WHEN decision = 'accept' THEN released ELSE 0 END);
END $$;

-- Offers past their reply-by date expire (run by the API every few minutes).
CREATE FUNCTION placement.expire_offers() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  o placement.offers;
  d record;
  n integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  FOR o IN SELECT * FROM placement.offers
            WHERE status = 'offered' AND respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date
            ORDER BY respond_by LIMIT 500 FOR UPDATE SKIP LOCKED LOOP
    UPDATE placement.offers SET status = 'expired', revision = revision + 1, updated_at = now() WHERE id = o.id;
    SELECT r.id AS registration_id, r.student_id, dr.id AS drive_id, dr.title, dr.company_id, c.name AS company, s.enrollment_no INTO d
      FROM placement.registrations r JOIN placement.drives dr ON dr.id = r.drive_id
      JOIN placement.companies c ON c.id = dr.company_id JOIN erp.students s ON s.id = r.student_id
     WHERE r.id = o.registration_id;
    UPDATE placement.registrations SET status = 'selected', revision = revision + 1, updated_at = now()
     WHERE id = d.registration_id AND status = 'placed'
       AND NOT EXISTS (SELECT 1 FROM placement.offers x WHERE x.registration_id = d.registration_id AND x.status IN ('offered','accepted'));
    PERFORM erp.notify_student(d.student_id, 'Offer expired: ' || d.company || ', ' || d.title,
      'The ' || o.package_lpa || ' LPA offer was not answered by ' || to_char(o.respond_by, 'DD Mon YYYY')
        || ', so it has expired. Contact the placement office if you still want it.',
      '/student/placement');
    PERFORM erp.notify_officers('offer.expired', 'Offer expired unanswered: ' || d.company || ', ' || d.title,
      d.enrollment_no || ' did not answer the ' || o.package_lpa || ' LPA offer by its reply-by date. You can reissue it.',
      '/placement/drives/' || d.drive_id, 'drive', d.drive_id);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- The student's record shows each offer's reply-by date, whether it can still
-- be answered, and which offers accepting it would release.
CREATE OR REPLACE FUNCTION student.placement_record() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  WITH me AS (SELECT erp.actor_student() AS id),
  regs AS (
    SELECT r.id, r.status, r.current_round, r.created_at, r.updated_at, d.id AS drive_id, regexp_replace(d.title, '\s*\(recorded\)\s*$', '', 'i') AS title, d.rounds,
      d.package_lpa, d.job_category, d.employment_type, d.stipend_monthly, d.drive_date, c.name AS company,
      coalesce((SELECT jsonb_agg(jsonb_build_object('round', rr.round_number, 'name', rr.round_name, 'result', rr.result,
        'recorded_at', rr.recorded_at) ORDER BY rr.round_number) FROM placement.round_results rr WHERE rr.registration_id = r.id), '[]') AS results
    FROM placement.registrations r JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id
    WHERE r.student_id = (SELECT id FROM me)
  ), offers AS (
    SELECT o.id, o.revision, o.package_lpa, o.status, o.created_at, o.respond_by, o.responded_at, d.id AS drive_id,
      placement.package_category(o.package_lpa) AS category,
      regexp_replace(d.title, '\s*\(recorded\)\s*$', '', 'i') AS title, c.name AS company, d.employment_type, d.stipend_monthly,
      (o.status = 'offered' AND (o.respond_by IS NULL OR o.respond_by >= (now() AT TIME ZONE 'Asia/Kolkata')::date)) AS can_respond,
      CASE WHEN o.status = 'offered' THEN coalesce((
        SELECT jsonb_agg(c2.name || ' (' || x.package_lpa || ' LPA)')
          FROM placement.offers_released_by(o.id) x
          JOIN placement.registrations r2 ON r2.id = x.registration_id
          JOIN placement.drives d2 ON d2.id = r2.drive_id
          JOIN placement.companies c2 ON c2.id = d2.company_id), '[]') ELSE '[]' END AS releases,
      (SELECT c3.name FROM placement.offers b JOIN placement.registrations r3 ON r3.id = b.registration_id
         JOIN placement.drives d3 ON d3.id = r3.drive_id JOIN placement.companies c3 ON c3.id = d3.company_id
        WHERE b.id = o.released_by) AS released_for
    FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
    JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id
    WHERE r.student_id = (SELECT id FROM me)
  )
  SELECT jsonb_build_object(
    'registrations', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC) FROM regs x), '[]'),
    'offers', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC) FROM offers x), '[]'))
  WHERE (SELECT id FROM me) IS NOT NULL
$$;

REVOKE ALL ON FUNCTION placement.offer_reply_by(jsonb), placement.offers_released_by(uuid), placement.release_lower_offers(),
  student.respond_to_offer(uuid, text, integer), placement.expire_offers(), student.placement_record()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION student.respond_to_offer(uuid, text, integer), placement.expire_offers(), student.placement_record() TO dsu_api;
-- dsu_placement_mutate runs as dsu_placement and computes the reply-by date.
GRANT EXECUTE ON FUNCTION placement.offer_reply_by(jsonb) TO dsu_placement;
