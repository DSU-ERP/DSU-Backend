-- A student registered by the placement office confirms sharing their profile
-- (and, optionally, a resume) with the company. Until then the company does not
-- see them (company.shared_registration needs consent_at) and the placement
-- office records their round results. Confirming needs no eligibility or
-- deadline check: the office already registered them. The notice an officer
-- registration sends now asks the student to confirm.

CREATE FUNCTION student.share_application(target uuid, resume uuid, consent boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  me uuid := erp.actor_student();
  d placement.drives;
  reg placement.registrations;
BEGIN
  IF me IS NULL THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only students can confirm sharing.'; END IF;
  IF consent IS NOT TRUE THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Confirm what will be shared with the company.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO reg FROM placement.registrations WHERE drive_id = target AND student_id = me FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'You are not registered for this drive.'; END IF;
  IF reg.consent_at IS NOT NULL THEN RETURN jsonb_build_object('alreadyShared', true); END IF;
  IF reg.status NOT IN ('registered','in-progress','selected','placed') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This application is closed.';
  END IF;
  SELECT * INTO d FROM placement.drives WHERE id = target;
  IF resume IS NULL AND d.origin = 'company' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Attach your resume to share it with the company.'; END IF;
  IF resume IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files.objects f WHERE f.id = resume AND f.owner_kind = 'student' AND f.student_id = me) THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Resume not found. Upload it again.';
  END IF;
  UPDATE placement.registrations SET consent_at = now(), resume_file_id = resume,
    shared_fields = CASE WHEN resume IS NULL
      THEN ARRAY['name','usn','branch','batch','cgpa','backlogs','status','email','phone']
      ELSE ARRAY['name','usn','branch','batch','cgpa','backlogs','status','email','phone','resume'] END,
    updated_at = now()
  WHERE id = reg.id;
  INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
  VALUES (erp.actor_id(), 'student.share', reg.id, me, target, jsonb_build_object('resume', resume IS NOT NULL));
  RETURN jsonb_build_object('id', reg.id, 'shared', true);
END $$;
REVOKE ALL ON FUNCTION student.share_application(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION student.share_application(uuid, uuid, boolean) TO dsu_api;

-- The officer-registration notice asks the student to confirm sharing.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('placement.officer_registration_notice()'::regprocedure), chr(13), '');
  bodies text[];
BEGIN
  bodies := ARRAY(SELECT m[1] FROM regexp_matches(definition, $r$('The placement office registered you[^']*')$r$, 'g') m);
  IF cardinality(bodies) <> 1 THEN
    RAISE EXCEPTION 'officer_registration_notice body not found exactly once';
  END IF;
  EXECUTE replace(definition, bodies[1],
    $b$'The placement office registered you for this drive. Open it to confirm sharing your profile with the company; until you do, the company does not see your application.'$b$);
END
$migration$;
