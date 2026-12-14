-- 1. Only the officer who posted a drive, or the Chief (access 'full'), can
--    delete it. Drives with no recorded poster (imported ones) can be deleted
--    by the Chief only. System work with no signed-in officer is unaffected.
-- 2. Posters are filled in for drives saved through the workspace before
--    ownership recorded them (from the drive.save audit events).
-- 3. The drives list names each drive's poster and says whether the signed-in
--    officer may delete it.
-- 4. placement.my_profile(): the signed-in officer's basic details.

CREATE FUNCTION placement.is_chief(who uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM placement.officers WHERE user_id = who AND active AND access = 'full')
$$;

CREATE FUNCTION placement.drive_delete_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.actor();
BEGIN
  IF who IS NULL OR who = OLD.submitted_by OR placement.is_chief(who) THEN RETURN OLD; END IF;
  RAISE SQLSTATE 'PT403' USING
    MESSAGE = CASE WHEN OLD.submitted_by IS NULL
      THEN 'Only the Chief Placement Officer can delete "' || OLD.title || '".'
      ELSE 'Only ' || coalesce(placement.officer_name(OLD.submitted_by), 'the officer') || ', who posted "' || OLD.title
        || '", or the Chief Placement Officer can delete it.' END,
    HINT = 'NOT_POSTER';
END $$;
CREATE TRIGGER drive_delete_guard BEFORE DELETE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_delete_guard();

-- The poster rule replaces the older "only the company owner removes a live
-- drive" rule, so the Chief and the poster can delete as agreed.
DO $$
DECLARE
  def text;
  old_part constant text := $a$    SELECT * INTO own FROM placement.company_owners WHERE company_id = OLD.company_id;
    IF FOUND AND OLD.published AND who IS DISTINCT FROM own.current_owner_id THEN
      RAISE SQLSTATE 'PT409' USING
        MESSAGE = 'Only ' || placement.officer_name(own.current_owner_id) || ', who owns this company, can remove a live drive. Cancel it instead.',
        HINT = 'APPROVAL_REQUIRED';
    END IF;
    RETURN OLD;$a$;
BEGIN
  SELECT pg_get_functiondef('placement.drive_owner_guard()'::regprocedure) INTO def;
  def := replace(def, chr(13), '');  -- line endings differ between checkouts
  IF (length(def) - length(replace(def, old_part, ''))) / length(old_part) <> 1 THEN
    RAISE EXCEPTION 'drive_owner_guard delete branch not found exactly once';
  END IF;
  EXECUTE replace(def, old_part, '    RETURN OLD;');
END $$;

-- Backfill posters from the audit trail.
SELECT set_config('placement.attribution', 'on', true);
UPDATE placement.drives d SET submitted_by = e.actor_id
FROM (
  SELECT DISTINCT ON (coalesce(ev.drive_id, ev.resource_id)) coalesce(ev.drive_id, ev.resource_id) AS drive_id, ev.actor_id
  FROM placement.events ev JOIN placement.officers o ON o.user_id = ev.actor_id
  WHERE ev.action = 'drive.save'
  ORDER BY coalesce(ev.drive_id, ev.resource_id), ev.created_at, ev.id
) e
WHERE e.drive_id = d.id AND d.submitted_by IS NULL;
SELECT set_config('placement.attribution', '', true);

-- Drives list: poster and whether the viewer may delete.
DO $$
DECLARE
  def text;
  old_part constant text := $a$    placement.officer_name(co.current_owner_id) owner,$a$;
  new_part constant text := $a$    placement.officer_name(co.current_owner_id) owner,
    placement.officer_name(d.submitted_by) posted_by,
    (d.submitted_by IS NOT DISTINCT FROM placement.actor() AND d.submitted_by IS NOT NULL) OR placement.is_chief(placement.actor()) can_delete,$a$;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure) INTO def;
  def := replace(def, chr(13), '');  -- line endings differ between checkouts
  IF (length(def) - length(replace(def, old_part, ''))) / length(old_part) <> 1 THEN
    RAISE EXCEPTION 'dsu_placement_read owner column not found exactly once';
  END IF;
  EXECUTE replace(def, old_part, new_part);
END $$;

CREATE FUNCTION placement.my_profile() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.actor(); o placement.officers; u jsonb;
BEGIN
  SELECT * INTO o FROM placement.officers WHERE user_id = who AND active;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Placement officers only.'; END IF;
  SELECT to_jsonb(x) INTO u FROM auth.users x WHERE x.id = who;
  RETURN jsonb_build_object(
    'id', who,
    'name', placement.officer_name(who),
    'email', u->>'email',
    'phone', coalesce(nullif(u->>'phone', ''), nullif(u->'raw_user_meta_data'->>'phone', '')),
    'role', CASE WHEN o.access = 'full' THEN 'chief' ELSE 'officer' END,
    'memberSince', o.created_at,
    'lastSignIn', u->>'last_sign_in_at',
    'companiesOwned', (SELECT count(*) FROM placement.company_owners WHERE current_owner_id = who),
    'companiesAcquired', (SELECT count(*) FROM placement.company_owners WHERE original_owner_id = who),
    'drivesPosted', (SELECT count(*) FROM placement.drives WHERE submitted_by = who),
    'liveDrivesPosted', (SELECT count(*) FROM placement.drives WHERE submitted_by = who AND published AND status IN ('upcoming', 'ongoing')),
    'pendingApprovals', (SELECT count(*) FROM placement.publish_requests r JOIN placement.company_owners c ON c.company_id = r.company_id
                         WHERE r.status = 'pending' AND c.current_owner_id = who));
END $$;

REVOKE ALL ON FUNCTION placement.is_chief(uuid), placement.drive_delete_guard(), placement.my_profile() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.is_chief(uuid) TO dsu_api, dsu_placement;
GRANT EXECUTE ON FUNCTION placement.my_profile() TO dsu_api;
