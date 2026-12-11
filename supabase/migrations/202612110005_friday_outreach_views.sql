-- FRIDAY can answer from the officers' outreach work: who approached which
-- company, pipeline stages, recruiter details, requirements, follow-ups,
-- targets, credited offers and the weekly reports.
--
-- Same rule as the Team pages: a full-access officer (the Chief) sees every
-- officer; a standard officer sees only their own rows; hidden accounts are
-- never shown (placement.officer_people() applies that). Team reports are for
-- the Chief only. The views are owned by the migration role, so
-- dsu_friday_reader reads them without any access to the placement tables.

CREATE VIEW friday.officers AS
SELECT p.user_id AS officer_id, p.name, p.access, p.active
FROM placement.officer_people() p
WHERE NOT p.hidden AND (placement.officer_access() = 'full' OR p.user_id = erp.actor_id());

CREATE VIEW friday.outreach AS
SELECT e.id, e.officer_id, p.name AS officer, e.company_id, e.company_name AS company, e.company_industry AS industry,
  e.cohort_year, e.eff_status AS status, e.approached_on, e.eff_responded_on AS responded_on, e.eff_interested_on AS interested_on,
  e.eff_converted_on AS converted_on, e.rejected_on, e.rejection_reason, e.follow_up_on,
  (e.eff_status IN ('approached','responded','interested') AND e.follow_up_on < ((now() AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS follow_up_overdue,
  e.expected_hiring_on, e.last_contact_on, coalesce(e.drives, 0) AS drives,
  e.recruiter_name, e.recruiter_role, e.recruiter_email, e.recruiter_phone, e.requirements, e.notes, e.created_at, e.updated_at
FROM placement.outreach_effective e
JOIN placement.officer_people() p ON p.user_id = e.officer_id AND NOT p.hidden
WHERE placement.officer_access() = 'full' OR e.officer_id = erp.actor_id();

CREATE VIEW friday.outreach_activity AS
SELECT a.outreach_id, o.officer_id, a.kind, a.channel, a.on_date, a.due_on, a.from_status, a.to_status, a.note, a.created_at
FROM placement.outreach_activity a
JOIN friday.outreach o ON o.id = a.outreach_id;

CREATE VIEW friday.outreach_offers AS
SELECT f.outreach_id, f.officer_id, f.company_id, f.cohort_year, f.offer_id, f.student_id, f.status, f.package_lpa, f.offered_on
FROM placement.outreach_offers f
JOIN friday.outreach o ON o.id = f.outreach_id;

CREATE VIEW friday.officer_targets AS
SELECT t.officer_id, t.cohort_year, t.companies, t.offers, t.placed, t.updated_at
FROM placement.officer_targets t
JOIN friday.officers o ON o.officer_id = t.officer_id;

CREATE VIEW friday.team_reports AS
SELECT r.week_start, r.status, r.data, r.finished_at
FROM placement.team_reports r
WHERE placement.officer_access() = 'full' AND r.status = 'ready';

REVOKE ALL ON friday.officers, friday.outreach, friday.outreach_activity, friday.outreach_offers,
  friday.officer_targets, friday.team_reports FROM PUBLIC;
GRANT SELECT ON friday.officers, friday.outreach, friday.outreach_activity, friday.outreach_offers,
  friday.officer_targets, friday.team_reports TO dsu_friday_reader;
-- Functions a view calls are checked against the reader; these only look at the
-- signed-in account (the definer ones run with their owner's rights).
GRANT EXECUTE ON FUNCTION placement.officer_people(), placement.officer_access(), placement.performance_reader(), erp.actor_id()
  TO dsu_friday_reader;
