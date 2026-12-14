-- FRIDAY runs SQL written by officers and by the model. Before this migration
-- the API switched to dsu_friday_reader (or dsu_friday_safe) with SET LOCAL
-- ROLE. dsu_api is a member of those roles, so the query itself could switch
-- back (set_config('role', ...)) and read everything dsu_api can read, and
-- could forge app.user_id or request.jwt.claims to see another officer's
-- outreach. (Security audit, 2026-12-12, findings 1, 4 and 11.)
--
-- Now:
-- * the SQL runs inside SECURITY DEFINER functions owned by the FRIDAY roles.
--   PostgreSQL refuses to change role inside such a function, so the query
--   keeps exactly the FRIDAY role's rights;
-- * the views identify the officer from friday_exec.viewers: one row the API
--   writes for the transaction before it turns read-only. The query can
--   neither write nor forge it (txid_current_if_assigned() is the real
--   transaction id).

CREATE SCHEMA friday_exec;
REVOKE ALL ON SCHEMA friday_exec FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA friday_exec TO dsu_api, dsu_friday_reader, dsu_friday_safe;

CREATE TABLE friday_exec.viewers (
  txid bigint PRIMARY KEY,
  user_id uuid NOT NULL,
  access text,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON friday_exec.viewers FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON friday_exec.viewers TO dsu_api;

CREATE FUNCTION friday_exec.viewer_id() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT user_id FROM friday_exec.viewers WHERE txid = txid_current_if_assigned()
$$;
CREATE FUNCTION friday_exec.viewer_access() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT access FROM friday_exec.viewers WHERE txid = txid_current_if_assigned()
$$;
REVOKE ALL ON FUNCTION friday_exec.viewer_id(), friday_exec.viewer_access() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION friday_exec.viewer_id(), friday_exec.viewer_access() TO dsu_api, dsu_friday_reader, dsu_friday_safe;

-- One SELECT, as rows of JSON in column order. The caller sets the
-- transaction read-only and the statement timeout first.
CREATE FUNCTION friday_exec.run_reader(q text, max_rows integer) RETURNS SETOF json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = friday, pg_catalog AS $$
BEGIN
  IF max_rows IS NULL OR max_rows < 1 OR max_rows > 5000 THEN RAISE EXCEPTION 'Row limit out of range.'; END IF;
  RETURN QUERY EXECUTE format(E'SELECT row_to_json(friday_result) FROM (\n%s\n) AS friday_result LIMIT %s', q, max_rows);
END $$;
CREATE FUNCTION friday_exec.run_safe(q text, max_rows integer) RETURNS SETOF json
LANGUAGE plpgsql SECURITY DEFINER SET search_path = friday, pg_catalog AS $$
BEGIN
  IF max_rows IS NULL OR max_rows < 1 OR max_rows > 5000 THEN RAISE EXCEPTION 'Row limit out of range.'; END IF;
  RETURN QUERY EXECUTE format(E'SELECT row_to_json(friday_result) FROM (\n%s\n) AS friday_result LIMIT %s', q, max_rows);
END $$;
-- Owned by the FRIDAY roles, so the query runs with their rights only.
GRANT CREATE ON SCHEMA friday_exec TO dsu_friday_reader, dsu_friday_safe;
ALTER FUNCTION friday_exec.run_reader(text, integer) OWNER TO dsu_friday_reader;
ALTER FUNCTION friday_exec.run_safe(text, integer) OWNER TO dsu_friday_safe;
REVOKE CREATE ON SCHEMA friday_exec FROM dsu_friday_reader, dsu_friday_safe;
REVOKE ALL ON FUNCTION friday_exec.run_reader(text, integer), friday_exec.run_safe(text, integer) FROM PUBLIC, anon, authenticated;
-- Only the API may call them. The FRIDAY roles may not (no hop from the
-- contact-safe role to the contact reader).
GRANT EXECUTE ON FUNCTION friday_exec.run_reader(text, integer), friday_exec.run_safe(text, integer) TO dsu_api;

-- The officer-scoped views read the viewer row instead of settings the query
-- could change.
CREATE OR REPLACE VIEW friday.officers AS
SELECT p.user_id AS officer_id, p.name, p.access, p.active
FROM placement.officer_people() p
WHERE NOT p.hidden AND (friday_exec.viewer_access() = 'full' OR p.user_id = friday_exec.viewer_id());

CREATE OR REPLACE VIEW friday.outreach AS
SELECT e.id, e.officer_id, p.name AS officer, e.company_id, e.company_name AS company, e.company_industry AS industry,
  e.cohort_year, e.eff_status AS status, e.approached_on, e.eff_responded_on AS responded_on, e.eff_interested_on AS interested_on,
  e.eff_converted_on AS converted_on, e.rejected_on, e.rejection_reason, e.follow_up_on,
  (e.eff_status IN ('approached','responded','interested') AND e.follow_up_on < ((now() AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS follow_up_overdue,
  e.expected_hiring_on, e.last_contact_on, coalesce(e.drives, 0) AS drives,
  e.recruiter_name, e.recruiter_role, e.recruiter_email, e.recruiter_phone, e.requirements, e.notes, e.created_at, e.updated_at
FROM placement.outreach_effective e
JOIN placement.officer_people() p ON p.user_id = e.officer_id AND NOT p.hidden
WHERE friday_exec.viewer_access() = 'full' OR e.officer_id = friday_exec.viewer_id();

CREATE OR REPLACE VIEW friday.team_reports AS
SELECT r.week_start, r.status, r.data, r.finished_at
FROM placement.team_reports r
WHERE friday_exec.viewer_access() = 'full' AND r.status = 'ready';
