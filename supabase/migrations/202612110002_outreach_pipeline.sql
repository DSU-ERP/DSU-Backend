-- Outreach pipeline: approached -> responded -> interested -> converted
-- (a drive) -> offers -> placed. Adds the recruiter contact and the company's
-- recruitment requirements to each outreach row, the channel of each contact,
-- and follow-up reminders through the officer notification bell.

ALTER TABLE placement.outreach DROP CONSTRAINT outreach_status_check;
UPDATE placement.outreach SET status = 'interested' WHERE status = 'in_talks';
ALTER TABLE placement.outreach
  ADD CONSTRAINT outreach_status_check CHECK (status IN ('approached', 'responded', 'interested', 'converted', 'rejected')),
  -- The day each stage was first reached; kept when a company moves on or is lost.
  ADD COLUMN responded_on date,
  ADD COLUMN interested_on date,
  ADD COLUMN recruiter_name text CHECK (length(recruiter_name) <= 200),
  ADD COLUMN recruiter_role text CHECK (length(recruiter_role) <= 200),
  ADD COLUMN recruiter_email text CHECK (recruiter_email IS NULL OR recruiter_email ~ '^[^@[:space:]]+@[^@[:space:]]+$' AND length(recruiter_email) <= 320),
  ADD COLUMN recruiter_phone text CHECK (length(recruiter_phone) <= 40),
  -- Roles, openings, package, eligibility and timing the company asked for.
  ADD COLUMN requirements text CHECK (length(requirements) <= 2000),
  ADD CONSTRAINT outreach_responded_after CHECK (responded_on IS NULL OR responded_on >= approached_on),
  ADD CONSTRAINT outreach_interested_after CHECK (interested_on IS NULL OR interested_on >= approached_on);
UPDATE placement.outreach SET interested_on = coalesce(converted_on, approached_on), responded_on = coalesce(converted_on, approached_on)
WHERE status IN ('interested', 'converted');

ALTER TABLE placement.outreach_activity DROP CONSTRAINT outreach_activity_kind_check;
ALTER TABLE placement.outreach_activity
  ADD CONSTRAINT outreach_activity_kind_check
    CHECK (kind IN ('created', 'status', 'contact', 'follow_up', 'hiring_date', 'note', 'reassigned', 'recruiter', 'requirements')),
  ADD COLUMN channel text CHECK (channel IN ('call', 'email', 'meeting', 'visit', 'message', 'other'));

-- One reminder per follow-up date, so the bell does not repeat itself.
CREATE TABLE placement.outreach_reminders (
  outreach_id uuid NOT NULL REFERENCES placement.outreach(id) ON DELETE CASCADE,
  due_on date NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (outreach_id, due_on)
);
ALTER TABLE placement.outreach_reminders ENABLE ROW LEVEL SECURITY;

-- Rebuild the views so they carry the new columns.
DROP VIEW placement.outreach_effective;
DROP VIEW placement.outreach_company_drives;

CREATE VIEW placement.outreach_company_drives AS
SELECT d.id, d.company_id, left(d.academic_year, 4)::int AS cohort_year, d.title, d.status, d.drive_date, d.registration_deadline,
  d.package_lpa, d.branches, d.min_cgpa, d.max_backlogs,
  ((d.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date AS created_on
FROM placement.drives d WHERE placement.performance_reader();

CREATE VIEW placement.outreach_effective AS
SELECT o.*, c.name AS company_name, c.industry AS company_industry,
  c.hr_name AS company_hr_name, c.hr_email AS company_hr_email, c.hr_phone AS company_hr_phone,
  d.first_drive_on, d.drives,
  CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END AS eff_converted_on,
  CASE WHEN o.status = 'converted' OR d.first_drive_on IS NOT NULL THEN 'converted' ELSE o.status END AS eff_status,
  -- A later stage implies the earlier ones were reached.
  coalesce(o.responded_on, o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_responded_on,
  coalesce(o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_interested_on
FROM placement.outreach o
JOIN placement.companies c ON c.id = o.company_id
LEFT JOIN LATERAL (
  SELECT min(((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS first_drive_on, count(*)::int AS drives
  FROM placement.drives dr
  WHERE dr.company_id = o.company_id
    AND dr.status <> 'cancelled'
    AND left(dr.academic_year, 4)::int = o.cohort_year
    AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
) d ON true
WHERE placement.performance_reader();

GRANT SELECT ON placement.outreach_effective, placement.outreach_company_drives TO dsu_api;

-- Follow-up reminders: one bell notification per open company whose
-- follow-up is due today or overdue. Run by the API's scheduler (worker only).
CREATE FUNCTION placement.send_outreach_reminders(p_today date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  sent integer;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Reminders are sent by the worker only.';
  END IF;
  WITH due AS (
    INSERT INTO placement.outreach_reminders(outreach_id, due_on)
    SELECT o.id, o.follow_up_on FROM placement.outreach o
    JOIN placement.officers f ON f.user_id = o.officer_id AND f.active
    WHERE o.status IN ('approached', 'responded', 'interested') AND o.follow_up_on <= p_today
      AND NOT EXISTS (SELECT 1 FROM placement.drives d WHERE d.company_id = o.company_id AND d.status <> 'cancelled'
                        AND left(d.academic_year, 4)::int = o.cohort_year)
    ON CONFLICT DO NOTHING
    RETURNING outreach_id, due_on
  ), sent_rows AS (
    INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
    SELECT o.officer_id, 'officer', 'outreach_follow_up',
      left('Follow up with ' || c.name, 200),
      CASE WHEN due.due_on < p_today THEN 'This follow-up was due on ' || to_char(due.due_on, 'DD Mon') || '.'
           ELSE 'This follow-up is due today.' END,
      '/placement/outreach', 'outreach', o.id
    FROM due JOIN placement.outreach o ON o.id = due.outreach_id JOIN placement.companies c ON c.id = o.company_id
    RETURNING 1
  )
  SELECT count(*) INTO sent FROM sent_rows;
  RETURN sent;
END $$;
REVOKE ALL ON FUNCTION placement.send_outreach_reminders(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.send_outreach_reminders(date) TO dsu_api;
