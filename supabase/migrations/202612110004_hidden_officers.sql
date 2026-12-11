-- Hidden officer accounts (internal testing logins). They keep working, but
-- never appear in officer lists, team performance, the leaderboard, weekly
-- reports or FRIDAY, and their outreach is left out of every count. Which
-- accounts are hidden is set on the server, not in this migration.
ALTER TABLE placement.officers ADD COLUMN hidden boolean NOT NULL DEFAULT false;

-- The result gains a hidden column, so the function is recreated.
DROP FUNCTION placement.officer_people();
CREATE FUNCTION placement.officer_people() RETURNS TABLE (user_id uuid, name text, email text, access text, active boolean, hidden boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT o.user_id,
    coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), nullif(btrim(u.raw_user_meta_data->>'name'), ''),
             split_part(coalesce(u.email, ''), '@', 1), 'Officer'),
    u.email, o.access, o.active, o.hidden
  FROM placement.officers o LEFT JOIN auth.users u ON u.id = o.user_id
  -- A hidden account still finds itself (its own outreach page); no one else sees it.
  -- Lists of officers filter on hidden as well, so it is never listed even to itself.
  WHERE placement.performance_reader() AND (NOT o.hidden OR o.user_id = erp.actor_id())
$$;
REVOKE ALL ON FUNCTION placement.officer_people() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.officer_people() TO dsu_api;
