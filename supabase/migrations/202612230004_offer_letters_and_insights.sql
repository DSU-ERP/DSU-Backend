-- Student side (decided 2026-12-23):
-- 1. Offer letters. A student uploads the letter for each offer they hold. It
--    is compulsory for offers made in this app from this release on; offers
--    imported from the office's sheets, or made before it, may have a letter
--    but are never asked for one. The dashboard reminds until it is uploaded.
--    An offer that is made again needs the new letter.
-- 2. Insights. For drives created from this release on, the drives a student
--    was eligible for, and which of them they applied to and were selected in.
--    Eligibility is recorded while a drive is open, because CGPA, backlogs and
--    offers change later.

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

ALTER TABLE placement.offers ADD COLUMN IF NOT EXISTS letter_required boolean NOT NULL DEFAULT false;
ALTER TABLE placement.offers ALTER COLUMN letter_required SET DEFAULT true;

CREATE TABLE IF NOT EXISTS placement.offer_letters (
  offer_id uuid PRIMARY KEY REFERENCES placement.offers(id) ON DELETE CASCADE,
  file_id uuid NOT NULL UNIQUE REFERENCES files.objects(id) ON DELETE CASCADE,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE placement.offer_letters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.offer_letters FROM PUBLIC, anon, authenticated;
GRANT SELECT ON placement.offer_letters TO dsu_placement;
DROP POLICY IF EXISTS officer_read ON placement.offer_letters;
CREATE POLICY officer_read ON placement.offer_letters FOR SELECT TO dsu_placement USING ((SELECT placement.authorized()));

-- An offer made again after being declined, revoked or expired asks for its letter.
CREATE OR REPLACE FUNCTION placement.offer_letter_again() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.status IN ('declined','revoked','expired') AND NEW.status = 'offered' THEN NEW.letter_required := true; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS offer_letter_again ON placement.offers;
CREATE TRIGGER offer_letter_again BEFORE UPDATE OF status ON placement.offers
  FOR EACH ROW EXECUTE FUNCTION placement.offer_letter_again();

-- The letter of an offer, and whether one is still owed. A letter uploaded
-- before the offer was made again belongs to the earlier offer.
CREATE OR REPLACE FUNCTION placement.offer_letter(o placement.offers) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'file_id', l.file_id, 'filename', f.filename, 'uploaded_at', l.uploaded_at,
    'due', o.letter_required AND o.respond_by IS NOT NULL AND o.status IN ('offered','accepted') AND l.file_id IS NULL)
  FROM (SELECT 1) one
  LEFT JOIN placement.offer_letters l ON l.offer_id = o.id AND l.uploaded_at >= o.created_at
  LEFT JOIN files.objects f ON f.id = l.file_id
$$;
REVOKE ALL ON FUNCTION placement.offer_letter(placement.offers) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.offer_letter(placement.offers) TO dsu_placement;

-- Shown beside every offer officers read: the drive's status and the letter.
CREATE OR REPLACE FUNCTION placement.offer_extras(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('drive_status', placement.drive_state(d.status, d.held_at), 'letter', placement.offer_letter(o))
  FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id JOIN placement.drives d ON d.id = r.drive_id
  WHERE o.id = target
$$;
REVOKE ALL ON FUNCTION placement.offer_extras(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.offer_extras(uuid) TO dsu_placement;
SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$(SELECT jsonb_agg(to_jsonb(o)) FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT size OFFSET off)o)$a$,
   $b$(SELECT jsonb_agg(to_jsonb(o)||placement.offer_extras(o.id) ORDER BY o.created_at DESC,o.id) FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT size OFFSET off)o)$b$],
  [$a$(SELECT jsonb_agg(to_jsonb(o) ORDER BY o.created_at DESC) FROM placement.offer_facts('{}') o WHERE o.student_id=s.id)$a$,
   $b$(SELECT jsonb_agg(to_jsonb(o)||placement.offer_extras(o.id) ORDER BY o.created_at DESC) FROM placement.offer_facts('{}') o WHERE o.student_id=s.id)$b$]]);

SELECT pg_temp.patch('student.placement_record()', ARRAY[
  [$a$(o.respond_by IS NULL) AS recorded_by_office,$a$,
   $b$(o.respond_by IS NULL) AS recorded_by_office, placement.offer_letter(o) AS letter,$b$]]);

-- Stores the uploaded letter's details; the API has already stored the file.
-- Returns the replaced file's place so the API can delete it.
CREATE OR REPLACE FUNCTION student.save_offer_letter(target uuid, f jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE me uuid := erp.actor_student(); o record; old files.objects;
BEGIN
  IF me IS NULL THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only students can upload an offer letter.'; END IF;
  SELECT x.id, x.status, r.drive_id INTO o FROM placement.offers x JOIN placement.registrations r ON r.id = x.registration_id
   WHERE x.id = target AND r.student_id = me FOR UPDATE OF x;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Offer not found.'; END IF;
  IF o.status NOT IN ('offered','accepted') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This offer is ' || o.status || ', so it does not need a letter.';
  END IF;
  SELECT x.* INTO old FROM files.objects x JOIN placement.offer_letters l ON l.file_id = x.id WHERE l.offer_id = target;
  INSERT INTO files.objects(id, bucket, path, filename, mime, size, sha256, owner_kind, student_id, uploaded_by)
  VALUES ((f->>'id')::uuid, 'resumes', f->>'path', f->>'filename', 'application/pdf', (f->>'size')::integer, f->>'sha256', 'student', me, erp.actor_id());
  INSERT INTO placement.offer_letters(offer_id, file_id) VALUES (target, (f->>'id')::uuid)
    ON CONFLICT (offer_id) DO UPDATE SET file_id = EXCLUDED.file_id, uploaded_at = now();
  IF old.id IS NOT NULL THEN DELETE FROM files.objects WHERE id = old.id; END IF;
  INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
  VALUES (erp.actor_id(), 'student.offer.letter', target, me, o.drive_id, jsonb_build_object('replaced', old.id IS NOT NULL));
  RETURN jsonb_build_object('replaced', CASE WHEN old.id IS NOT NULL THEN jsonb_build_object('bucket', old.bucket, 'path', old.path) END);
END $$;

-- The signed-in student's offers that still need a letter.
CREATE OR REPLACE FUNCTION student.offer_letters_due() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('offerId', o.id, 'driveId', d.id, 'company', c.name, 'title', d.title, 'since', o.created_at)
    ORDER BY o.created_at), '[]'::jsonb)
  FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
  JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id
  WHERE r.student_id = erp.actor_student() AND o.letter_required AND o.status IN ('offered','accepted')
    AND (placement.offer_letter(o)->>'due')::boolean
$$;
REVOKE ALL ON FUNCTION student.save_offer_letter(uuid, jsonb), student.offer_letters_due() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION student.save_offer_letter(uuid, jsonb), student.offer_letters_due() TO dsu_api;

-- ------------------------------------------------------------- insights
ALTER TABLE placement.drives ADD COLUMN IF NOT EXISTS track_eligible boolean NOT NULL DEFAULT false;
ALTER TABLE placement.drives ALTER COLUMN track_eligible SET DEFAULT true;
SELECT pg_temp.patch('placement.drive_material(placement.drives)', ARRAY[
  [$a$'status', 'held_at', 'revision',$a$, $b$'status', 'held_at', 'track_eligible', 'revision',$b$]]);

CREATE TABLE IF NOT EXISTS placement.drive_eligible (
  drive_id uuid NOT NULL REFERENCES placement.drives(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES erp.students(id) ON DELETE CASCADE,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (drive_id, student_id)
);
CREATE INDEX IF NOT EXISTS drive_eligible_student ON placement.drive_eligible(student_id);
ALTER TABLE placement.drive_eligible ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.drive_eligible FROM PUBLIC, anon, authenticated;

-- Runs whenever an open drive is published or changed. A student who stops
-- qualifying because the criteria changed is dropped; one who stops only
-- because they took an offer elsewhere stays, since they were eligible.
CREATE OR REPLACE FUNCTION placement.record_eligible(target uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH pool AS MATERIALIZED (SELECT student_id, eligible, reason, registration_id FROM placement.candidates(target)
      WHERE EXISTS (SELECT 1 FROM placement.drives d WHERE d.id = target AND d.track_eligible)),
  dropped AS (DELETE FROM placement.drive_eligible x WHERE x.drive_id = target AND NOT EXISTS (SELECT 1 FROM pool p
      WHERE p.student_id = x.student_id AND (p.eligible IS TRUE OR p.registration_id IS NOT NULL OR p.reason = 'Upward-only placement rule')))
  INSERT INTO placement.drive_eligible(drive_id, student_id) SELECT target, student_id FROM pool WHERE eligible IS TRUE
  ON CONFLICT DO NOTHING
$$;
REVOKE ALL ON FUNCTION placement.record_eligible(uuid) FROM PUBLIC;
SELECT pg_temp.patch('placement.notify_eligible_students(uuid)', ARRAY[
  [$a$  SELECT name INTO company_name FROM placement.companies WHERE id=d.company_id;$a$,
   $b$  PERFORM placement.record_eligible(target);
  SELECT name INTO company_name FROM placement.companies WHERE id=d.company_id;$b$]]);

-- Recorded eligibility, plus drives they are registered for, plus open drives
-- whose criteria they meet now (their CGPA may have been updated since).
CREATE OR REPLACE FUNCTION student.drive_insights() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH me AS (SELECT s.id, s.source_batch, s.department_short_name AS department, a.cgpa, a.current_backlog, a.attendance,
      placement.offer_rank(s.id) AS held FROM erp.students s LEFT JOIN erp.academics a ON a.student_id = s.id WHERE s.id = erp.actor_student()),
  mine AS (
    SELECT d.*, r.status AS application, r.created_at AS applied_at
    FROM me JOIN placement.drives d ON d.track_eligible AND d.published AND d.status <> 'cancelled'
    LEFT JOIN placement.registrations r ON r.drive_id = d.id AND r.student_id = me.id
    WHERE r.id IS NOT NULL
      OR EXISTS (SELECT 1 FROM placement.drive_eligible x WHERE x.drive_id = d.id AND x.student_id = me.id)
      OR (NOT d.audience_mode AND d.status IN ('upcoming','ongoing') AND d.batch = me.source_batch
        AND (d.registration_deadline IS NULL OR d.registration_deadline >= (now() AT TIME ZONE 'Asia/Kolkata')::date)
        AND me.cgpa BETWEEN d.min_cgpa AND 10 AND me.current_backlog BETWEEN 0 AND d.max_backlogs
        AND (cardinality(d.branches) = 0 OR me.department = ANY(d.branches))
        AND (d.min_attendance IS NULL OR me.attendance >= d.min_attendance)
        AND (d.employment_type = 'internship' OR me.held < placement.package_rank(d.package_lpa))
        AND NOT EXISTS (SELECT 1 FROM placement.drive_exclusions x WHERE x.drive_id = d.id AND x.student_id = me.id))),
  listed AS (
    SELECT m.id, c.name AS company, m.title, m.employment_type, m.package_lpa, m.stipend_monthly, m.drive_date, m.registration_deadline,
      placement.drive_state(m.status, m.held_at) AS state, m.application IS NOT NULL AS applied, m.application,
      coalesce(m.application IN ('selected','placed'), false) AS selected, m.created_at
    FROM mine m JOIN placement.companies c ON c.id = m.company_id)
  SELECT jsonb_build_object('eligible', count(*), 'applied', count(*) FILTER (WHERE applied), 'selected', count(*) FILTER (WHERE selected),
    'drives', coalesce(jsonb_agg(to_jsonb(l) - 'created_at' ORDER BY l.created_at DESC, l.id), '[]'::jsonb))
  FROM listed l
$$;
REVOKE ALL ON FUNCTION student.drive_insights() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION student.drive_insights() TO dsu_api;
