-- Two levels of placement access. 'full' is the Placement-Officer workspace
-- (everything, including Insights). 'standard' is the Placement workspace:
-- the same officer tools without Insights (cohort summary filtered by branch or
-- search, department and batch analytics). Every existing officer stays 'full'.
-- The API checks placement.officer_access() before serving Insights data.
ALTER TABLE placement.officers
  ADD COLUMN access text NOT NULL DEFAULT 'full' CHECK (access IN ('full', 'standard'));

-- The signed-in account's access level, or NULL when it is not an active officer.
CREATE FUNCTION placement.officer_access() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT access FROM placement.officers WHERE user_id = erp.actor_id() AND active
$$;
REVOKE ALL ON FUNCTION placement.officer_access() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.officer_access() TO dsu_api;
