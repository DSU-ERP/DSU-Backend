-- Ownership follow-up (staging feedback, 2026-12-14).
-- * The officer who registers a new company owns it: bringing the company
--   in is the acquisition. Outreach conversion still acquires companies that
--   have no owner (the older ones). Bulk imports do not acquire.
-- * Another officer who saves a drive of an owned company as published no
--   longer gets a refusal: the drive is saved unpublished and a publish
--   request goes to the owner, who is notified. It goes live only when the
--   owner approves. (A material change to a live drive is still refused, and
--   the editor offers to send it as a change request.)
-- * Companies registered since ownership went live (migration
--   202612140001) are given to the officer who registered them.

-- 1. Registration acquires.
CREATE FUNCTION placement.company_registration_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  who uuid := placement.actor();
  today date := ((now() AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date;
BEGIN
  IF who IS NULL OR coalesce(current_setting('placement.no_claim', true), '') = 'on'
     OR NOT EXISTS (SELECT 1 FROM placement.officers WHERE user_id = who AND active) THEN
    RETURN NULL;
  END IF;
  -- The academic-year cohort: June onwards belongs to that year's cohort.
  PERFORM placement.claim_company(NEW.id, who, NULL, CASE WHEN extract(month FROM today) >= 6
    THEN extract(year FROM today)::int ELSE extract(year FROM today)::int - 1 END, today);
  RETURN NULL;
END $$;
CREATE TRIGGER company_registration_claim AFTER INSERT ON placement.companies
  FOR EACH ROW EXECUTE FUNCTION placement.company_registration_claim();

-- 2. Publishing someone else's company's drive becomes a request.
CREATE OR REPLACE FUNCTION placement.drive_owner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  who uuid := placement.actor();
  own placement.company_owners;
  old_own placement.company_owners;
  company_name text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO own FROM placement.company_owners WHERE company_id = OLD.company_id;
    IF FOUND AND OLD.published AND who IS DISTINCT FROM own.current_owner_id THEN
      RAISE SQLSTATE 'PT409' USING
        MESSAGE = 'Only ' || placement.officer_name(own.current_owner_id) || ', who owns this company, can remove a live drive. Cancel it instead.',
        HINT = 'APPROVAL_REQUIRED';
    END IF;
    RETURN OLD;
  END IF;

  SELECT * INTO own FROM placement.company_owners WHERE company_id = NEW.company_id;
  SELECT name INTO company_name FROM placement.companies WHERE id = NEW.company_id;

  IF TG_OP = 'INSERT' THEN
    NEW.submitted_by := coalesce(NEW.submitted_by, who);
    NEW.lead_owner_id := own.original_owner_id;
    NEW.approval_request_id := NULL;
    NEW.approved_by := NULL;
    IF own.company_id IS NOT NULL AND NEW.published THEN
      IF who IS DISTINCT FROM own.current_owner_id THEN
        -- Saved unpublished; the AFTER trigger asks the owner.
        IF who IS NULL THEN
          RAISE SQLSTATE 'PT409' USING MESSAGE = company_name || ' has an owner; only they can publish its drives.', HINT = 'APPROVAL_REQUIRED';
        END IF;
        NEW.published := false;
        PERFORM set_config('placement.ask_owner', NEW.id::text, true);
      ELSE
        NEW.approved_by := who;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.lead_owner_id, NEW.submitted_by, NEW.approved_by, NEW.approval_request_id)
       IS DISTINCT FROM (OLD.lead_owner_id, OLD.submitted_by, OLD.approved_by, OLD.approval_request_id)
     AND coalesce(current_setting('placement.attribution', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Lead attribution cannot be changed.', HINT = 'OWNERSHIP_LOCKED';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    SELECT * INTO old_own FROM placement.company_owners WHERE company_id = OLD.company_id;
    IF (old_own.company_id IS NOT NULL AND who IS DISTINCT FROM old_own.current_owner_id)
       OR (own.company_id IS NOT NULL AND who IS DISTINCT FROM own.current_owner_id) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'A drive cannot be moved to or from a company that another officer owns.', HINT = 'APPROVAL_REQUIRED';
    END IF;
    NEW.lead_owner_id := own.original_owner_id;
  END IF;

  IF own.company_id IS NOT NULL THEN
    IF who IS DISTINCT FROM own.current_owner_id THEN
      IF OLD.published AND placement.drive_material(NEW) IS DISTINCT FROM placement.drive_material(OLD) THEN
        RAISE SQLSTATE 'PT409' USING
          MESSAGE = 'This live drive belongs to ' || placement.officer_name(own.current_owner_id) || '''s company. Submit the change for their approval.',
          HINT = 'APPROVAL_REQUIRED';
      END IF;
      IF NEW.published AND NOT OLD.published THEN
        IF who IS NULL OR NEW.status = 'cancelled' THEN
          RAISE SQLSTATE 'PT409' USING
            MESSAGE = company_name || ' is owned by ' || placement.officer_name(own.current_owner_id) || '. Only they can publish its drives.',
            HINT = 'APPROVAL_REQUIRED';
        END IF;
        NEW.published := false;
        PERFORM set_config('placement.ask_owner', NEW.id::text, true);
      END IF;
    ELSIF NEW.published AND NOT OLD.published AND NEW.approved_by IS NULL THEN
      NEW.approved_by := who;
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- After the drive row is saved: open (or keep) the owner's publish request.
CREATE FUNCTION placement.drive_ask_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF coalesce(current_setting('placement.ask_owner', true), '') <> NEW.id::text THEN RETURN NULL; END IF;
  PERFORM set_config('placement.ask_owner', '', true);
  -- Already waiting for the owner: nothing new to send.
  IF EXISTS (SELECT 1 FROM placement.publish_requests WHERE drive_id = NEW.id AND kind = 'drive' AND status = 'pending') THEN
    RETURN NULL;
  END IF;
  PERFORM placement.open_publish_request(placement.actor(), 'drive', NEW.id, NEW.company_id, NULL, NULL);
  RETURN NULL;
END $$;
CREATE TRIGGER drive_ask_owner AFTER INSERT OR UPDATE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_ask_owner();

-- 3. The owner's own outreach on a company they registered is still their
-- acquisition (new business); other officers' outreach on it is not.
CREATE OR REPLACE VIEW placement.outreach_effective AS
SELECT o.*, c.name AS company_name, c.industry AS company_industry,
  c.hr_name AS company_hr_name, c.hr_email AS company_hr_email, c.hr_phone AS company_hr_phone,
  d.first_drive_on, d.drives,
  CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END AS eff_converted_on,
  CASE WHEN o.status = 'converted' OR d.first_drive_on IS NOT NULL THEN 'converted' ELSE o.status END AS eff_status,
  coalesce(o.responded_on, o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_responded_on,
  coalesce(o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_interested_on,
  (co.company_id IS NULL OR co.source_outreach_id = o.id
    OR (co.source_outreach_id IS NULL AND co.original_owner_id = o.officer_id AND co.acquired_cohort = o.cohort_year)) AS new_business
FROM placement.outreach o
JOIN placement.companies c ON c.id = o.company_id
LEFT JOIN placement.company_owners co ON co.company_id = o.company_id
LEFT JOIN LATERAL (
  SELECT min(((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS first_drive_on, count(*)::int AS drives
  FROM placement.drives dr
  WHERE dr.company_id = o.company_id
    AND dr.status <> 'cancelled'
    AND left(dr.academic_year, 4)::int = o.cohort_year
    AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
) d ON true
WHERE placement.performance_reader();

-- 4. Companies registered since ownership went live go to their registrar.
DO $$
DECLARE live timestamptz; r record; cohort int; day date;
BEGIN
  SELECT applied_at INTO live FROM erp.schema_migrations WHERE name = '202612140001_company_ownership.sql';
  IF live IS NULL THEN RETURN; END IF;
  FOR r IN
    SELECT DISTINCT ON (c.id) c.id, e.actor_id, c.created_at
    FROM placement.companies c
    JOIN placement.events e ON e.action = 'company.save' AND e.created_at BETWEEN c.created_at - interval '1 minute' AND c.created_at + interval '1 minute'
      AND (e.resource_id = c.id OR e.resource_id IS NULL)
    JOIN placement.officers o ON o.user_id = e.actor_id
    WHERE c.created_at >= live AND NOT EXISTS (SELECT 1 FROM placement.company_owners w WHERE w.company_id = c.id)
    ORDER BY c.id, (e.resource_id = c.id) DESC NULLS LAST, abs(extract(epoch FROM e.created_at - c.created_at))
  LOOP
    day := ((r.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date;
    cohort := CASE WHEN extract(month FROM day) >= 6 THEN extract(year FROM day)::int ELSE extract(year FROM day)::int - 1 END;
    PERFORM placement.claim_company(r.id, r.actor_id, NULL, cohort, day);
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION placement.company_registration_claim(), placement.drive_ask_owner()
  FROM PUBLIC, anon, authenticated;
