-- A company's drive request that an officer forwarded to the company owner used
-- to stay "already reviewed" forever: after the owner asked for changes, or the
-- company withdrew and resubmitted it, no officer could review it again, and a
-- still-pending owner approval could publish the old content.
-- Now, when a forwarded request goes back to the company (returned or draft):
--   * the officer review is cleared, so the resubmitted request is reviewed afresh;
--   * the owner's pending approval for it is superseded (the owner's notice is resolved);
--   * the unpublished drive created for a new-drive request is retired (cancelled,
--     unlinked) when it has no registrations, so the next review creates a fresh one.
-- Decided requests (approved, rejected) keep their review history.

CREATE FUNCTION company.drive_request_reset_review() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE pr record;
BEGIN
  IF OLD.officer_reviewed_at IS NULL OR NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('draft','returned') THEN
    RETURN NEW;
  END IF;
  NEW.officer_reviewed_by := NULL;
  NEW.officer_reviewed_at := NULL;
  FOR pr IN SELECT id, company_id, requester_id FROM placement.publish_requests
             WHERE company_request_id = NEW.id AND status IN ('pending','changes_requested') FOR UPDATE LOOP
    UPDATE placement.publish_requests SET status = 'superseded', decided_at = now(), revision = revision + 1, updated_at = now() WHERE id = pr.id;
    UPDATE erp.notifications SET read_at = now() WHERE entity_id = pr.id AND read_at IS NULL;
    PERFORM placement.log_ownership(pr.company_id, pr.id, 'request_superseded', pr.requester_id, '{}');
  END LOOP;
  IF NEW.kind = 'new' AND NEW.drive_id IS NOT NULL THEN
    UPDATE placement.drives SET status = 'cancelled', updated_at = now()
     WHERE id = NEW.drive_id AND NOT published AND origin = 'company' AND status <> 'cancelled'
       AND NOT EXISTS (SELECT 1 FROM placement.registrations WHERE drive_id = NEW.drive_id);
    IF NOT EXISTS (SELECT 1 FROM placement.drives WHERE id = NEW.drive_id AND (published OR EXISTS (SELECT 1 FROM placement.registrations WHERE drive_id = NEW.drive_id))) THEN
      NEW.drive_id := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER drive_request_reset_review BEFORE UPDATE OF status ON company.drive_requests
  FOR EACH ROW EXECUTE FUNCTION company.drive_request_reset_review();

-- Requests stuck before this fix: already back with the company but still marked reviewed.
UPDATE company.drive_requests SET officer_reviewed_by = NULL, officer_reviewed_at = NULL
 WHERE officer_reviewed_at IS NOT NULL AND status IN ('draft','returned');
