-- Students' placement record: applications also carry the drive's stipend, and the
-- officer-facing "(recorded)" suffix of sheet-imported drives is dropped from titles.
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
    SELECT o.id, o.package_lpa, o.status, o.created_at, placement.package_category(o.package_lpa) AS category,
      regexp_replace(d.title, '\s*\(recorded\)\s*$', '', 'i') AS title, c.name AS company, d.employment_type, d.stipend_monthly
    FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
    JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id
    WHERE r.student_id = (SELECT id FROM me)
  )
  SELECT jsonb_build_object(
    'registrations', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC) FROM regs x), '[]'),
    'offers', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC) FROM offers x), '[]'))
  WHERE (SELECT id FROM me) IS NOT NULL
$$;
REVOKE ALL ON FUNCTION student.placement_record() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION student.placement_record() TO dsu_api;
