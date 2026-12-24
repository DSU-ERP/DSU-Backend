-- Officer pages (decided 2026-12-23):
-- * Companies list: one row per company with new/existing, its latest role and
--   location (and how many more), stipend and CTC as ranges, students selected
--   and the owner.
-- * New = the company's first drive is in the current academic year (June to
--   May); Existing = it had a drive in an earlier year. No drive yet = neither.
-- * Companies brought by the whole office, on both officers' home pages.
-- * The students selected in a drive, listed once the drive is completed.
-- * Backlogs in the students list.
-- * "Eligible for a drive": students who met the recorded criteria of at least
--   one drive for their batch, beside the CGPA baseline.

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

-- Academic years start in June, as cohortYear() in performance/periods.js.
CREATE OR REPLACE FUNCTION placement.current_academic_year() RETURNS integer
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT extract(year FROM (now() AT TIME ZONE 'Asia/Kolkata') - interval '5 months')::integer
$$;

-- First and latest academic year each company had a drive in (cancelled drives do not count).
CREATE OR REPLACE FUNCTION placement.company_years() RETURNS TABLE(company_id uuid, first_year integer, latest_year integer)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT d.company_id, min(left(d.academic_year, 4)::integer), max(left(d.academic_year, 4)::integer)
  FROM placement.drives d WHERE d.status <> 'cancelled' AND d.academic_year ~ '^\d{4}' GROUP BY d.company_id
$$;

CREATE OR REPLACE FUNCTION placement.company_arrival(target uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN min(left(d.academic_year, 4)::integer) >= placement.current_academic_year() THEN 'new'
              WHEN count(*) > 0 THEN 'existing' END
  FROM placement.drives d WHERE d.company_id = target AND d.status <> 'cancelled' AND d.academic_year ~ '^\d{4}'
$$;

-- Companies this academic year, and every company ever brought. Office-wide.
CREATE OR REPLACE FUNCTION placement.company_arrivals() RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'year', y.now || '-' || lpad(((y.now + 1) % 100)::text, 2, '0'),
    'total', count(*) FILTER (WHERE c.latest_year >= y.now),
    'new', count(*) FILTER (WHERE c.first_year >= y.now),
    'existing', count(*) FILTER (WHERE c.latest_year >= y.now AND c.first_year < y.now),
    'all_time', count(c.company_id))
  FROM (SELECT placement.current_academic_year() AS now) y LEFT JOIN placement.company_years() c ON true GROUP BY y.now
$$;

-- What the companies list shows beside the company's own record. An
-- internship's stored package only stands in for its stipend, so it is not CTC.
CREATE OR REPLACE FUNCTION placement.company_summary(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH d AS (
    SELECT x.id, regexp_replace(x.title, '\s*\(recorded\)\s*$', '', 'i') AS title, nullif(btrim(x.location), '') AS location,
      x.stipend_monthly, x.status,
      CASE WHEN x.employment_type IS DISTINCT FROM 'internship' AND x.package_lpa > 0 THEN x.package_lpa END AS ctc,
      row_number() OVER (ORDER BY x.drive_date DESC NULLS LAST, x.created_at DESC, x.id) AS n
    FROM placement.drives x WHERE x.company_id = target AND x.status <> 'cancelled'),
  latest AS (SELECT * FROM d WHERE n = 1),
  place AS (SELECT location FROM d WHERE location IS NOT NULL ORDER BY n LIMIT 1)
  SELECT jsonb_build_object(
    'arrival', placement.company_arrival(target),
    'drives', (SELECT count(*) FROM placement.drives x WHERE x.company_id = target),
    'drives_ended', (SELECT count(*) FROM d WHERE status = 'completed'),
    'role', (SELECT title FROM latest),
    'more_roles', (SELECT count(DISTINCT lower(title)) FROM d WHERE lower(title) <> (SELECT lower(title) FROM latest)),
    'location', (SELECT location FROM place),
    'more_locations', (SELECT count(DISTINCT lower(location)) FROM d WHERE lower(location) <> (SELECT lower(location) FROM place)),
    'stipend_min', (SELECT min(stipend_monthly) FROM d WHERE stipend_monthly > 0), 'stipend_max', (SELECT max(stipend_monthly) FROM d WHERE stipend_monthly > 0),
    'package_min', (SELECT min(ctc) FROM d), 'package_max', (SELECT max(ctc) FROM d),
    'selected', (SELECT count(DISTINCT r.student_id) FROM placement.registrations r JOIN placement.drives x ON x.id = r.drive_id
       WHERE x.company_id = target AND r.status IN ('selected','placed')),
    'offers', (SELECT count(*) FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
       JOIN placement.drives x ON x.id = r.drive_id WHERE x.company_id = target),
    'owner', (SELECT placement.officer_name(co.current_owner_id) FROM placement.company_owners co WHERE co.company_id = target))
$$;

-- The students selected in completed drives, of one drive or one company.
CREATE OR REPLACE FUNCTION placement.selected_students(drive uuid, company uuid)
RETURNS TABLE(id uuid, usn text, name text, department text, batch text, drive_id uuid, title text, package_lpa numeric, employment_type text, stipend_monthly numeric, offer_status text)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT s.id, s.enrollment_no, s.full_name, s.department_short_name, s.source_batch, d.id,
    regexp_replace(d.title, '\s*\(recorded\)\s*$', '', 'i'), coalesce(o.package_lpa, d.package_lpa), d.employment_type, d.stipend_monthly, o.status
  FROM placement.registrations r JOIN placement.drives d ON d.id = r.drive_id JOIN erp.students s ON s.id = r.student_id
  LEFT JOIN LATERAL (SELECT x.package_lpa, x.status FROM placement.offers x WHERE x.registration_id = r.id ORDER BY x.created_at DESC LIMIT 1) o ON true
  WHERE d.status = 'completed' AND r.status IN ('selected','placed')
    AND (drive IS NOT NULL OR company IS NOT NULL) AND (drive IS NULL OR d.id = drive) AND (company IS NULL OR d.company_id = company)
$$;

REVOKE ALL ON FUNCTION placement.current_academic_year(), placement.company_years(), placement.company_arrival(uuid),
  placement.company_arrivals(), placement.company_summary(uuid), placement.selected_students(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.current_academic_year(), placement.company_years(), placement.company_arrival(uuid),
  placement.company_arrivals(), placement.company_summary(uuid), placement.selected_students(uuid, uuid) TO dsu_placement;

SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$   WITH companies AS(SELECT c.*,(SELECT count(*) FROM placement.drives d WHERE d.company_id=c.id) drives,
     (SELECT count(*) FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id JOIN placement.drives d ON d.id=r.drive_id WHERE d.company_id=c.id) offers,(SELECT count(DISTINCT r.student_id) FROM placement.registrations r JOIN placement.drives d ON d.id=r.drive_id WHERE d.company_id=c.id AND r.status IN ('selected','placed')) selected,(SELECT coalesce(sum(d.openings),0) FROM placement.drives d WHERE d.company_id=c.id) openings
     FROM$a$, $b$   WITH companies AS(SELECT c.*
     FROM$b$],
  [$a$(SELECT jsonb_agg(to_jsonb(c)) FROM(SELECT * FROM companies ORDER BY name,id LIMIT size OFFSET off)c)$a$,
   $b$(SELECT jsonb_agg(to_jsonb(c)||placement.company_summary(c.id) ORDER BY c.name,c.id) FROM(SELECT * FROM companies ORDER BY name,id LIMIT size OFFSET off)c)$b$],
  [$a$SELECT to_jsonb(c) INTO payload FROM placement.companies c WHERE id=target;$a$,
   $b$SELECT to_jsonb(c)||jsonb_build_object('arrival',placement.company_arrival(c.id)) INTO payload FROM placement.companies c WHERE id=target;$b$],
  [$a$ WHEN 'offers' THEN$a$,
   $b$ WHEN 'selected-students' THEN
   IF target IS NULL AND nullif(q->>'company','') IS NULL THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Choose a drive or a company.'; END IF;
   WITH chosen AS(SELECT * FROM placement.selected_students(target,nullif(q->>'company','')::uuid))
   SELECT count(*),coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.name,s.usn,s.drive_id) FROM(SELECT * FROM chosen ORDER BY name,usn,drive_id LIMIT size OFFSET off)s),'[]') INTO n,rows_json FROM chosen;
 WHEN 'offers' THEN$b$]]);

SELECT pg_temp.patch('placement.report(jsonb)', ARRAY[
  [$a$ 'recent',coalesce($a$, $b$ 'arrivals',placement.company_arrivals(),
 'recent',coalesce($b$]]);

SELECT pg_temp.patch('placement.ranking_list(jsonb)', ARRAY[
  [$a$s.current_semester AS semester,a.cgpa,$a$, $b$s.current_semester AS semester,a.cgpa,a.current_backlog AS backlogs,$b$],
  [$a$'cgpa',o.cgpa::text,'rank',$a$, $b$'cgpa',o.cgpa::text,'backlogs',o.backlogs,'rank',$b$]]);

SELECT pg_temp.patch('placement.overview_charts(jsonb)', ARRAY[
  [$a$WITH students AS MATERIALIZED(SELECT c.id,c.department,c.cgpa,c.category,c.eligible FROM placement.cohort(f) c),$a$,
   $b$WITH criteria AS MATERIALIZED(SELECT DISTINCT d.batch,d.min_cgpa,d.max_backlogs,d.branches,d.min_attendance FROM placement.drives d
    WHERE d.status<>'cancelled' AND (d.published OR d.status='completed') AND NOT d.audience_mode),
  chosen AS MATERIALIZED(SELECT DISTINCT a.student_id FROM placement.drive_audience a JOIN placement.drives d ON d.id=a.drive_id
    WHERE d.status<>'cancelled' AND (d.published OR d.status='completed') AND d.audience_mode),
  students AS MATERIALIZED(SELECT c.id,c.department,c.cgpa,c.category,c.eligible,
    (EXISTS(SELECT 1 FROM criteria x WHERE x.batch=c.batch AND c.cgpa BETWEEN x.min_cgpa AND 10 AND c.backlogs BETWEEN 0 AND x.max_backlogs
      AND (cardinality(x.branches)=0 OR c.department=ANY(x.branches)) AND (x.min_attendance IS NULL OR c.attendance>=x.min_attendance))
     OR EXISTS(SELECT 1 FROM chosen x WHERE x.student_id=c.id)) AS drive_eligible FROM placement.cohort(f) c),$b$],
  [$a$(SELECT count(*) FROM students s WHERE s.eligible IS TRUE)::integer AS eligible,$a$,
   $b$(SELECT count(*) FROM students s WHERE s.eligible IS TRUE)::integer AS eligible,
    (SELECT count(*) FROM students s WHERE s.drive_eligible)::integer AS drive_eligible,$b$],
  [$a$'eligible',k.eligible,'placed',k.placed,$a$, $b$'eligible',k.eligible,'driveEligible',k.drive_eligible,'placed',k.placed,$b$],
  [$a$'total',x.total,'eligible',x.eligible,$a$, $b$'total',x.total,'driveEligible',x.drive_eligible,'eligible',x.eligible,$b$],
  [$a$count(*) FILTER(WHERE s.eligible IS TRUE) AS eligible,
        count(p.student_id)$a$, $b$count(*) FILTER(WHERE s.eligible IS TRUE) AS eligible,
        count(*) FILTER(WHERE s.drive_eligible) AS drive_eligible,count(p.student_id)$b$],
  [$a$'eligible','Students with a valid CGPA of 6.75 or above.',$a$,
   $b$'eligible','Students with a valid CGPA of 6.75 or above.',
      'driveEligible','Students who met the recorded criteria (CGPA, backlogs, branch, attendance) of at least one drive for their batch, or were chosen for one. A drive with no criteria recorded counts as open to its whole batch.',$b$],
  [$a$'Bar chart per department: total students, placement eligible students and students placed.'$a$,
   $b$'Bar chart per department: total students, students eligible for a drive, placement eligible students and students placed.'$b$]]);

-- The companies list shows a stipend, so officers can enter one on a drive.
SELECT pg_temp.patch('public.dsu_placement_mutate(text,jsonb,uuid)', ARRAY[
  [$a$   IF nullif(p->>'employment_type','') IS NOT NULL AND$a$,
   $b$   IF nullif(p->>'stipend_monthly','') IS NOT NULL AND ((p->>'stipend_monthly') !~ '^[0-9]{1,8}(\.[0-9]{1,2})?$' OR (p->>'stipend_monthly')::numeric > 10000000) THEN
     RAISE SQLSTATE 'PT400' USING MESSAGE='Stipend must be a monthly amount from 0 to 1,00,00,000.';
   END IF;
   IF nullif(p->>'employment_type','') IS NOT NULL AND$b$],
  [$a$ELSE drive.openings END,$a$,
   $b$ELSE drive.openings END,stipend_monthly=CASE WHEN p ? 'stipend_monthly' THEN nullif(p->>'stipend_monthly','')::numeric ELSE drive.stipend_monthly END,$b$],
  [$a$INSERT INTO placement.drives(notify_via,job_category,employment_type,openings,$a$,
   $b$INSERT INTO placement.drives(notify_via,job_category,employment_type,openings,stipend_monthly,$b$],
  [$a$nullif(p->>'openings','')::integer,nullif(p->>'min_attendance','')$a$,
   $b$nullif(p->>'openings','')::integer,nullif(p->>'stipend_monthly','')::numeric,nullif(p->>'min_attendance','')$b$]]);
