-- 1. Internship drives are open to placed students: the upward-only rule
--    (a new placement must be in a higher package category than the student's
--    active offer) no longer applies to drives whose employment type is
--    'internship'. Internship offers already never blocked other drives.
-- 2. A student who cannot apply is told exactly why, in a full sentence with
--    their own figures, instead of a rule code such as
--    "Upward-only placement rule".
-- 3. The student's highest active offer is read with the database's own view
--    of offers. The student API used to read it under the student's row
--    rules, which hide the (completed, unpublished) drives most offers came
--    from, so the page said "eligible" and the apply then failed.

-- 1. placement.candidates: internship drives treat every student's rank as 0.
DO $$
DECLARE
  def text;
  old_part constant text := 'coalesce(p.rank,0)';
  new_part constant text := $a$CASE WHEN d.employment_type='internship' THEN 0 ELSE coalesce(p.rank,0) END$a$;
BEGIN
  SELECT pg_get_functiondef('placement.candidates(uuid)'::regprocedure) INTO def;
  def := replace(def, chr(13), '');
  IF (length(def) - length(replace(def, old_part, ''))) / length(old_part) <> 4 THEN
    RAISE EXCEPTION 'placement.candidates: expected the upward-only comparison 4 times';
  END IF;
  EXECUTE replace(def, old_part, new_part);
END $$;

-- 3. A student's highest active offer that counts for the rule (internship
--    offers never count). Called by the API with the signed-in student's id.
CREATE FUNCTION placement.offer_rank(who uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(max(placement.package_rank(o.package_lpa)), 0)
  FROM placement.offers o
  JOIN placement.registrations r ON r.id = o.registration_id
  JOIN placement.drives d ON d.id = r.drive_id
  WHERE r.student_id = who AND o.status IN ('offered','accepted')
    AND d.employment_type IS DISTINCT FROM 'internship'
$$;
REVOKE ALL ON FUNCTION placement.offer_rank(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.offer_rank(uuid) TO dsu_api;

-- 2. One plain sentence for each rule a student can fail.
CREATE FUNCTION placement.reason_sentence(code text, target uuid, who uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d placement.drives;
  s record;
  best numeric;
  label constant text[] := ARRAY['Regular','Dream','Super Dream','Mega'];
BEGIN
  SELECT * INTO d FROM placement.drives WHERE id = target;
  SELECT st.source_batch batch, st.department_short_name department, a.cgpa, a.current_backlog backlogs, a.attendance
    INTO s FROM erp.students st LEFT JOIN erp.academics a ON a.student_id = st.id WHERE st.id = who;
  IF code IS NULL THEN
    RETURN CASE WHEN d.package_lpa IS NULL THEN 'This drive has no package set yet, so applications are not open.' END;
  END IF;
  RETURN CASE code
    WHEN 'Not in the drive audience' THEN
      CASE WHEN d.audience_mode THEN 'This drive is open only to students the placement office selected.'
        ELSE 'This drive is for the ' || d.batch || ' passing-out batch' || coalesce('; you are in the ' || s.batch || ' batch', '') || '.' END
    WHEN 'Academic data missing' THEN
      'Your CGPA or backlog record is missing from the university data. Please contact the placement office.'
    WHEN 'CGPA requirement' THEN
      'This drive needs a CGPA of ' || d.min_cgpa || ' or above; your CGPA is ' || s.cgpa || '.'
    WHEN 'Backlog requirement' THEN
      'This drive allows at most ' || d.max_backlogs || ' current backlog' || CASE WHEN d.max_backlogs = 1 THEN '' ELSE 's' END
        || '; you have ' || s.backlogs || '.'
    WHEN 'Branch requirement' THEN
      'This drive is open only to ' || array_to_string(d.branches, ', ') || '; your branch is '
        || coalesce(s.department, 'not recorded') || '.'
    WHEN 'Attendance requirement' THEN
      'This drive needs attendance of ' || d.min_attendance || '% or above; your attendance is '
        || coalesce(s.attendance || '%', 'not recorded') || '.'
    WHEN 'Upward-only placement rule' THEN (
      SELECT 'You already hold an active offer of ' || max(o.package_lpa) || ' LPA ('
        || coalesce(label[placement.package_rank(max(o.package_lpa))], 'an offer') || ' category). A new placement must be in a higher category, and this drive ('
        || d.package_lpa || ' LPA) is ' || coalesce(label[placement.package_rank(d.package_lpa)], 'not higher') || '. Internship drives are open to you.'
      FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
      JOIN placement.drives od ON od.id = r.drive_id
      WHERE r.student_id = who AND o.status IN ('offered','accepted') AND od.employment_type IS DISTINCT FROM 'internship')
    ELSE code
  END;
END $$;
REVOKE ALL ON FUNCTION placement.reason_sentence(text, uuid, uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION student.drive_eligibility(target uuid) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE me uuid:=erp.actor_student(); d placement.drives; c record; code text;
BEGIN
  IF me IS NULL OR NOT placement.student_sees_drive(target,me) THEN RETURN NULL; END IF;
  SELECT * INTO d FROM placement.drives WHERE id=target;
  SELECT * INTO c FROM placement.candidates(target) x WHERE x.student_id=me;
  code := CASE WHEN c.student_id IS NULL THEN 'Not in the drive audience' ELSE c.reason END;
  RETURN jsonb_build_object('eligible',coalesce(c.eligible,false) AND d.status IN ('upcoming','ongoing')
      AND (d.registration_deadline IS NULL OR d.registration_deadline>=(now() AT TIME ZONE 'Asia/Kolkata')::date),
    'code',code,
    'reason',coalesce(placement.reason_sentence(code,target,me),'You are not eligible for this drive.'),
    'audienceMode',d.audience_mode);
END $$;
