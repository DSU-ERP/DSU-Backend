-- Drive status follows rules, for every path that writes a drive (the editor,
-- owner approvals, company requests):
--   * A new drive starts as Upcoming or Ongoing.
--   * Forward moves: upcoming -> ongoing -> completed; any open or completed drive -> cancelled.
--   * Any move back (completed or cancelled -> upcoming/ongoing, ongoing -> upcoming)
--     is a reopen and needs a written reason, which is kept in the drive history.
--   * On a company someone owns, only the owner or the Chief can cancel, reopen
--     or unpublish its drive.
--   * A cancelled drive cannot be published (an owner approval included).
-- Writes with no signed-in officer (imports, maintenance, company portal) are
-- not checked here; they have their own rules.
-- Also: an existing drive of a company that was later made inactive can still be
-- saved (so it can be completed or cancelled); new drives still need an active company.

CREATE FUNCTION placement.drive_status_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  who uuid := placement.actor();
  owner_id uuid;
  reason text := btrim(coalesce(current_setting('placement.reopen_reason', true), ''));
  forward boolean;
  reopening boolean;
BEGIN
  IF who IS NULL OR NOT EXISTS (SELECT 1 FROM placement.officers WHERE user_id = who AND active) THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('upcoming','ongoing') THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'A new drive starts as Upcoming or Ongoing.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.published AND NOT OLD.published AND NEW.status = 'cancelled' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is cancelled. Reopen it before publishing.';
  END IF;

  SELECT current_owner_id INTO owner_id FROM placement.company_owners WHERE company_id = NEW.company_id;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    forward := (OLD.status = 'upcoming' AND NEW.status IN ('ongoing','completed','cancelled'))
            OR (OLD.status = 'ongoing' AND NEW.status IN ('completed','cancelled'))
            OR (OLD.status = 'completed' AND NEW.status = 'cancelled');
    reopening := NOT forward;
    IF reopening AND length(reason) < 5 THEN
      RAISE SQLSTATE 'PT409' USING
        MESSAGE = 'Moving a drive from ' || initcap(OLD.status) || ' back to ' || initcap(NEW.status) || ' reopens it. Give a reason for reopening.',
        HINT = 'REOPEN_REASON';
    END IF;
    IF (reopening OR NEW.status = 'cancelled') AND owner_id IS NOT NULL AND who <> owner_id AND NOT placement.is_chief(who) THEN
      RAISE SQLSTATE 'PT403' USING
        MESSAGE = 'Only ' || coalesce(placement.officer_name(owner_id), 'the company owner') || ', who owns this company, or the Chief Placement Officer can '
          || CASE WHEN reopening THEN 'reopen' ELSE 'cancel' END || ' this drive.',
        HINT = 'OWNER_ONLY';
    END IF;
    IF reopening THEN
      INSERT INTO placement.events(actor_id, action, resource_id, drive_id, details)
      VALUES (who, 'drive.reopen', NEW.id, NEW.id, jsonb_build_object('from', OLD.status, 'to', NEW.status, 'reason', left(reason, 500)));
    END IF;
  END IF;
  IF OLD.published AND NOT NEW.published AND owner_id IS NOT NULL AND who <> owner_id AND NOT placement.is_chief(who) THEN
    RAISE SQLSTATE 'PT403' USING
      MESSAGE = 'Only ' || coalesce(placement.officer_name(owner_id), 'the company owner') || ', who owns this company, or the Chief Placement Officer can unpublish this drive.',
      HINT = 'OWNER_ONLY';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER drive_status_guard BEFORE INSERT OR UPDATE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_status_guard();

-- drive.save passes the reopen reason to the rule above, and accepts an inactive
-- company for a drive that already belongs to it.
DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    [$a$   IF NOT FOUND OR NOT company.active THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Choose an active company.'; END IF;
   IF target IS NOT NULL THEN$a$,
     $b$   IF NOT FOUND OR (NOT company.active AND NOT EXISTS(SELECT 1 FROM placement.drives WHERE id=target AND company_id=company.id)) THEN
     RAISE SQLSTATE 'PT400' USING MESSAGE='Choose an active company.';
   END IF;
   PERFORM set_config('placement.reopen_reason', coalesce(left(btrim(p->>'reopen_reason'),500),''), true);
   IF target IS NOT NULL THEN$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    -- Line endings differ between checkouts: compare without carriage returns.
    edits[i][1] := replace(edits[i][1], chr(13), ''); edits[i][2] := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;
