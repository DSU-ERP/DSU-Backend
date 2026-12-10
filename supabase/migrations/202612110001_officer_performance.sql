-- Officer performance: the company outreach log, per-officer targets and the
-- weekly team report.
--
-- One officer owns a company for one acquisition cohort (the academic year it
-- is approached for, stored as its start year: 2026 = 2026-27). The unique
-- (company_id, cohort_year) key stops two officers counting the same company.
-- A company counts as converted when its owner marks it converted, or when a
-- (not cancelled) drive for that company and cohort is created on or after the
-- day it was approached. Offers from those drives are credited to the owner.
--
-- Junior officers ('standard') see only their own rows. Team comparisons,
-- targets and reports are for the Chief ('full'); the API checks
-- placement.officer_access() before serving them.

CREATE TABLE placement.outreach (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES placement.companies(id) ON DELETE CASCADE,
  officer_id uuid NOT NULL REFERENCES placement.officers(user_id) ON DELETE CASCADE,
  cohort_year integer NOT NULL CHECK (cohort_year BETWEEN 2000 AND 2100),
  status text NOT NULL DEFAULT 'approached' CHECK (status IN ('approached', 'in_talks', 'converted', 'rejected')),
  approached_on date NOT NULL,
  converted_on date,
  rejected_on date,
  rejection_reason text CHECK (length(rejection_reason) <= 500),
  follow_up_on date,
  expected_hiring_on date,
  last_contact_on date,
  notes text CHECK (length(notes) <= 2000),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, cohort_year),
  CHECK ((status = 'converted') = (converted_on IS NOT NULL)),
  CHECK ((status = 'rejected') = (rejected_on IS NOT NULL)),
  CHECK (status <> 'rejected' OR length(btrim(coalesce(rejection_reason, ''))) > 0),
  CHECK (converted_on IS NULL OR converted_on >= approached_on),
  CHECK (rejected_on IS NULL OR rejected_on >= approached_on)
);
CREATE INDEX outreach_officer_idx ON placement.outreach (officer_id, cohort_year);
CREATE INDEX outreach_follow_up_idx ON placement.outreach (follow_up_on) WHERE follow_up_on IS NOT NULL;

-- Everything that happened to an outreach row. 'follow_up' rows keep every
-- follow-up date ever set, so a missed follow-up stays missed after it is moved.
CREATE TABLE placement.outreach_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outreach_id uuid NOT NULL REFERENCES placement.outreach(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('created', 'status', 'contact', 'follow_up', 'hiring_date', 'note', 'reassigned')),
  on_date date NOT NULL,
  due_on date,
  from_status text,
  to_status text,
  note text CHECK (length(note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outreach_activity_row_idx ON placement.outreach_activity (outreach_id, id);
CREATE INDEX outreach_activity_due_idx ON placement.outreach_activity (due_on) WHERE kind = 'follow_up';

CREATE TABLE placement.officer_targets (
  officer_id uuid NOT NULL REFERENCES placement.officers(user_id) ON DELETE CASCADE,
  cohort_year integer NOT NULL CHECK (cohort_year BETWEEN 2000 AND 2100),
  companies integer NOT NULL DEFAULT 0 CHECK (companies BETWEEN 0 AND 10000),
  offers integer NOT NULL DEFAULT 0 CHECK (offers BETWEEN 0 AND 100000),
  placed integer NOT NULL DEFAULT 0 CHECK (placed BETWEEN 0 AND 100000),
  set_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (officer_id, cohort_year)
);

-- One report per IST week (Monday start). 'running' rows double as the lease
-- that lets only one API instance build a week.
CREATE TABLE placement.team_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start date NOT NULL UNIQUE CHECK (extract(isodow FROM week_start) = 1),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ready', 'failed')),
  kind text NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('scheduled', 'manual')),
  attempts integer NOT NULL DEFAULT 1,
  requested_by uuid,
  data jsonb,
  analysis jsonb,
  analysis_error text,
  model text,
  cost numeric,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- dsu_api reads companies and drives only through student policies, so the
-- officer pages read them through these views, which run with the owner's
-- rights and return rows only to an active officer or the report worker.
CREATE FUNCTION placement.performance_reader() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT placement.officer_access() IS NOT NULL OR coalesce(current_setting('app.sync_worker', true), '') = 'on'
$$;
REVOKE ALL ON FUNCTION placement.performance_reader() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.performance_reader() TO dsu_api;

CREATE VIEW placement.outreach_companies AS
SELECT c.id, c.name, c.industry, c.active FROM placement.companies c WHERE placement.performance_reader();

-- Drives by company and cohort; created_on is the IST day the drive was added.
CREATE VIEW placement.outreach_company_drives AS
SELECT d.id, d.company_id, left(d.academic_year, 4)::int AS cohort_year, d.title, d.status, d.drive_date, d.registration_deadline,
  ((d.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date AS created_on
FROM placement.drives d WHERE placement.performance_reader();

-- Outreach rows with the conversion a drive implies. Dates are IST days.
CREATE VIEW placement.outreach_effective AS
SELECT o.*, c.name AS company_name, c.industry AS company_industry,
  d.first_drive_on,
  CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END AS eff_converted_on,
  CASE WHEN o.status = 'converted' OR d.first_drive_on IS NOT NULL THEN 'converted' ELSE o.status END AS eff_status
FROM placement.outreach o
JOIN placement.companies c ON c.id = o.company_id
LEFT JOIN LATERAL (
  SELECT min(((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS first_drive_on
  FROM placement.drives dr
  WHERE dr.company_id = o.company_id
    AND dr.status <> 'cancelled'
    AND left(dr.academic_year, 4)::int = o.cohort_year
    AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
) d ON true
WHERE placement.performance_reader();

-- Offers credited to an outreach row: from its company's drives in its cohort,
-- created on or after the day the company was approached.
CREATE VIEW placement.outreach_offers AS
SELECT o.id AS outreach_id, o.officer_id, o.cohort_year, o.company_id,
  f.id AS offer_id, r.student_id, f.status, f.package_lpa,
  ((f.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date AS offered_on
FROM placement.outreach o
JOIN placement.drives dr ON dr.company_id = o.company_id
  AND dr.status <> 'cancelled'
  AND left(dr.academic_year, 4)::int = o.cohort_year
  AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
JOIN placement.registrations r ON r.drive_id = dr.id
JOIN placement.offers f ON f.registration_id = r.id
WHERE f.status <> 'revoked' AND placement.performance_reader();

-- Officer names for the performance pages. The API calls this only after
-- checking access (a junior only ever gets their own row).
CREATE FUNCTION placement.officer_people() RETURNS TABLE (user_id uuid, name text, email text, access text, active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT o.user_id,
    coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), nullif(btrim(u.raw_user_meta_data->>'name'), ''),
             split_part(coalesce(u.email, ''), '@', 1), 'Officer'),
    u.email, o.access, o.active
  FROM placement.officers o LEFT JOIN auth.users u ON u.id = o.user_id
  WHERE placement.performance_reader()
$$;
REVOKE ALL ON FUNCTION placement.officer_people() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.officer_people() TO dsu_api;

GRANT SELECT, INSERT, UPDATE, DELETE ON placement.outreach TO dsu_api;
GRANT SELECT, INSERT ON placement.outreach_activity TO dsu_api;
GRANT SELECT, INSERT, UPDATE ON placement.officer_targets TO dsu_api;
GRANT SELECT, INSERT, UPDATE ON placement.team_reports TO dsu_api;
GRANT SELECT ON placement.outreach_effective, placement.outreach_offers, placement.outreach_companies, placement.outreach_company_drives TO dsu_api;
ALTER TABLE placement.outreach ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.outreach_activity ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.officer_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.team_reports ENABLE ROW LEVEL SECURITY;
CREATE POLICY outreach_api ON placement.outreach TO dsu_api USING (true) WITH CHECK (true);
CREATE POLICY outreach_activity_api ON placement.outreach_activity TO dsu_api USING (true) WITH CHECK (true);
CREATE POLICY officer_targets_api ON placement.officer_targets TO dsu_api USING (true) WITH CHECK (true);
CREATE POLICY team_reports_api ON placement.team_reports TO dsu_api USING (true) WITH CHECK (true);
