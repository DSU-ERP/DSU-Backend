-- FRIDAY (officer assistant) answers open-ended database questions by writing a
-- single read-only SELECT over these views. The API runs it as
-- dsu_friday_reader inside a read-only transaction with a short timeout and a
-- row cap, after confirming the caller is an active placement officer.
-- The views expose what an officer can already open on a student's record page
-- (academics, admission, contact and family details, placements, tests, points
-- and predictions). Fee fields are not exposed, as on that page.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dsu_friday_reader') THEN
    CREATE ROLE dsu_friday_reader NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
GRANT dsu_friday_reader TO dsu_api;

CREATE SCHEMA friday;
REVOKE ALL ON SCHEMA friday FROM PUBLIC;
GRANT USAGE ON SCHEMA friday TO dsu_friday_reader;

CREATE VIEW friday.students AS
SELECT s.id, s.enrollment_no AS usn, s.full_name AS name, s.source_batch AS batch,
  s.department_short_name AS department, s.department_name, s.course_name AS course,
  s.current_semester AS semester, s.current_division AS division, s.status,
  s.admission_year, s.admission_academic_year, s.admission_type, s.admission_quota AS quota,
  CASE WHEN c.details->>'gender' IN ('M','Male') THEN 'male'
       WHEN c.details->>'gender' IN ('F','Female') THEN 'female'
       WHEN nullif(c.details->>'gender','') IS NULL THEN NULL
       ELSE 'other' END AS gender,
  a.cgpa, a.sgpa, a.percentage, a.attendance, a.achievements,
  a.current_backlog AS current_backlogs, a.total_backlog AS total_backlogs,
  erp.cgpa_category(a.cgpa) AS cgpa_category, erp.placement_eligible(a.cgpa) AS placement_eligible,
  c.details->>'email' AS email, c.details->>'personalEmail' AS personal_email,
  c.details->>'phoneStudent1' AS phone, c.details->>'whatsappNo' AS whatsapp,
  c.details->>'fatherName' AS father_name, c.details->>'motherName' AS mother_name,
  c.details->>'fatherMobile' AS father_mobile, c.details->>'motherMobile' AS mother_mobile,
  c.details->>'presentCity' AS city, c.details->>'presentDistrictName' AS district,
  c.details->>'presentStateName' AS state, c.details->>'presentCountryName' AS country,
  c.details->>'region' AS region, c.details->>'motherTongueLanguageName' AS mother_tongue,
  s.created_at, s.updated_at
FROM erp.students s
LEFT JOIN erp.academics a ON a.student_id = s.id
LEFT JOIN erp.contacts c ON c.student_id = s.id;

CREATE VIEW friday.companies AS
SELECT id, name, short_name, industry, website, headquarters, hr_name, hr_email, hr_phone,
  hiring_roles, job_categories, active, created_at
FROM placement.companies;

CREATE VIEW friday.drives AS
SELECT d.id, d.company_id, c.name AS company, d.title, d.description, d.batch, d.academic_year,
  d.status, d.published, d.employment_type, d.job_category, d.package_lpa, d.ctc_fixed_lpa,
  d.ctc_variable_lpa, d.stipend_monthly, d.internship_months, d.bond_months, d.work_mode,
  d.location, d.openings, d.min_cgpa, d.max_backlogs, d.min_attendance, d.branches, d.rounds,
  d.drive_date, d.registration_deadline, d.joining_date, d.created_at
FROM placement.drives d JOIN placement.companies c ON c.id = d.company_id;

CREATE VIEW friday.registrations AS
SELECT r.id, r.student_id, r.drive_id, d.company_id, c.name AS company, d.title AS drive,
  r.status, r.current_round, r.created_at, r.updated_at
FROM placement.registrations r JOIN placement.drives d ON d.id = r.drive_id
JOIN placement.companies c ON c.id = d.company_id;

CREATE VIEW friday.offers AS
SELECT o.id, r.student_id, r.drive_id, d.company_id, c.name AS company, d.title AS drive,
  d.batch AS drive_batch, d.employment_type, o.package_lpa,
  placement.package_category(o.package_lpa) AS package_category, d.stipend_monthly,
  o.status, o.status IN ('offered','accepted') AS active, o.created_at
FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id;

CREATE VIEW friday.round_results AS
SELECT r.student_id, r.drive_id, rr.registration_id, rr.round_number, rr.round_name,
  rr.result, rr.remarks, rr.recorded_at
FROM placement.round_results rr JOIN placement.registrations r ON r.id = rr.registration_id;

CREATE VIEW friday.test_results AS
SELECT student_id, assessment_id, assessment_name, tier, score, max_score, time_seconds,
  qualified_tier2, classification, flagged, auto_submitted, completed_at
FROM placement.test_results;

CREATE VIEW friday.points AS
SELECT student_id, academic, github, domain, academic + github + domain AS total, updated_at
FROM placement.points;

CREATE VIEW friday.predictions AS
SELECT student_id, readiness, risk, roles, domains, skills, languages, strengths, risks,
  recommendations, alignment, practical, theoretical, course_fit, generated_at
FROM placement.predictions;

REVOKE ALL ON ALL TABLES IN SCHEMA friday FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA friday TO dsu_friday_reader;
-- Pure helpers the views call (no table access).
GRANT EXECUTE ON FUNCTION erp.cgpa_category(numeric), erp.placement_eligible(numeric),
  placement.package_category(numeric), placement.package_rank(numeric) TO dsu_friday_reader;
