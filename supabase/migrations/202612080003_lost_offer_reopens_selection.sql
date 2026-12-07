-- When an offer is declined or revoked, the registration no longer has an offer,
-- so it returns from 'placed' to 'selected'. The officer can then make a new offer
-- on the same registration (the declined/revoked offer row is reissued, since a
-- registration has one offer row) or withdraw the candidate. Registration-based
-- counts ('placed' on the dashboard and drive report) then agree with offer-based
-- counts (active offers).

-- 1. Going back to 'selected' after a lost offer is not a new selection: only a
--    student coming out of the rounds is told they were selected.
CREATE OR REPLACE FUNCTION placement.selection_notice() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d record;
BEGIN
  SELECT dr.id,dr.title,c.name company INTO d FROM placement.drives dr JOIN placement.companies c ON c.id=dr.company_id WHERE dr.id=NEW.drive_id;
  IF TG_TABLE_NAME='registrations' AND NEW.status='selected' AND OLD.status IN ('registered','in-progress') THEN
    PERFORM erp.notify_student(NEW.student_id,'You have been selected: '||d.company||', '||d.title,
      'You cleared every round. The placement office will confirm your offer.','/student/placement?drive='||d.id);
  END IF;
  RETURN NULL;
END $$;

-- 2. A reissued offer (declined/revoked -> offered) is announced like a new one.
CREATE TRIGGER offer_reissue_notice AFTER UPDATE OF status ON placement.offers FOR EACH ROW
  WHEN (OLD.status IN ('declined','revoked') AND NEW.status='offered') EXECUTE FUNCTION placement.offer_notice();

-- 3. offer.decide returns the registration to 'selected'; offer.create reissues a lost offer.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  edits text[][] := ARRAY[
    [$a$SELECT * INTO reg FROM placement.registrations WHERE id=offer.registration_id;$a$,
     $b$SELECT * INTO reg FROM placement.registrations WHERE id=offer.registration_id FOR UPDATE;
   IF next_status IN ('declined','revoked') AND reg.status='placed' AND NOT EXISTS(SELECT 1 FROM placement.offers o
     WHERE o.registration_id=reg.id AND o.status IN ('offered','accepted')) THEN
     UPDATE placement.registrations SET status='selected',revision=revision+1,updated_at=now() WHERE id=reg.id;
   END IF;$b$],
    [$a$INSERT INTO placement.offers(registration_id,package_lpa) VALUES(reg.id,price);$a$,
     $b$UPDATE placement.offers SET package_lpa=price,status='offered',revision=revision+1,created_at=now(),updated_at=now()
         WHERE registration_id=reg.id AND status IN ('declined','revoked');
       IF NOT FOUND THEN INSERT INTO placement.offers(registration_id,package_lpa) VALUES(reg.id,price); END IF;$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

-- 4. DATA: registrations still 'placed' whose offer is declined or revoked (or that
--    have no offer at all) go back to 'selected'. Registrations with an offered or
--    accepted offer, including sheet imports, are unchanged. No notices are sent.
UPDATE placement.registrations r SET status='selected',revision=r.revision+1,updated_at=now()
WHERE r.status='placed' AND NOT EXISTS(SELECT 1 FROM placement.offers o WHERE o.registration_id=r.id AND o.status IN ('offered','accepted'));
