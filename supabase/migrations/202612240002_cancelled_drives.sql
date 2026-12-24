-- Cancelling a drive ends its open offers (decided 2026-12-24).
-- Before this, a student could still accept an offer from a cancelled drive,
-- which released their offers elsewhere for a job that no longer exists.
-- * Offers still waiting for the student's answer are revoked and the student is told.
-- * An accepted offer, or one the placement office recorded as final, is a
--   confirmed placement: an officer must revoke it on purpose first.
-- * No offer can be made, restored or accepted on a cancelled or held drive,
--   whichever path writes it.
-- Built on 202612230002_drive_on_hold, which it must follow.

CREATE OR REPLACE FUNCTION pg_temp.patch(fn regprocedure, edits text[][]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition text := replace(pg_get_functiondef(fn), chr(13), ''); a text; b text;
BEGIN
  FOR i IN 1..array_length(edits, 1) LOOP
    a := replace(edits[i][1], chr(13), ''); b := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, a, ''))) / length(a) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in %: %', fn, a;
    END IF;
    definition := replace(definition, a, b);
  END LOOP;
  EXECUTE definition;
END $$;

CREATE OR REPLACE FUNCTION placement.cancel_open_offers() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE confirmed integer; o record; who uuid := placement.actor();
BEGIN
  SELECT count(DISTINCT r.student_id) INTO confirmed FROM placement.offers f JOIN placement.registrations r ON r.id = f.registration_id
   WHERE r.drive_id = NEW.id AND (f.status = 'accepted' OR (f.status = 'offered' AND f.respond_by IS NULL));
  IF confirmed > 0 THEN
    RAISE SQLSTATE 'PT409' USING HINT = 'CONFIRMED_OFFERS', MESSAGE = CASE WHEN confirmed = 1
      THEN '1 student has a confirmed offer from this drive, so it cannot be cancelled. Revoke that offer first.'
      ELSE confirmed || ' students have confirmed offers from this drive, so it cannot be cancelled. Revoke those offers first.' END;
  END IF;
  FOR o IN SELECT f.id, f.registration_id, r.student_id FROM placement.offers f JOIN placement.registrations r ON r.id = f.registration_id
            WHERE r.drive_id = NEW.id AND f.status = 'offered' FOR UPDATE OF f LOOP
    -- The offer's own trigger tells the student.
    UPDATE placement.offers SET status = 'revoked', revision = revision + 1, updated_at = now() WHERE id = o.id;
    UPDATE placement.registrations SET status = 'selected', revision = revision + 1, updated_at = now() WHERE id = o.registration_id AND status = 'placed';
    IF who IS NOT NULL THEN
      INSERT INTO placement.events(actor_id, action, resource_id, student_id, drive_id, details)
      VALUES (who, 'offer.decide', o.id, o.student_id, NEW.id, jsonb_build_object('from', 'offered', 'to', 'revoked', 'reason', 'Drive cancelled'));
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION placement.cancel_open_offers() FROM PUBLIC;
DROP TRIGGER IF EXISTS cancel_open_offers ON placement.drives;
CREATE TRIGGER cancel_open_offers AFTER UPDATE OF status ON placement.drives FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status <> 'cancelled') EXECUTE FUNCTION placement.cancel_open_offers();

CREATE OR REPLACE FUNCTION placement.offer_drive_open() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF NEW.status NOT IN ('offered','accepted') OR (TG_OP = 'UPDATE' AND NEW.status = OLD.status) THEN RETURN NEW; END IF;
  SELECT dr.status, dr.held_at INTO d FROM placement.registrations r JOIN placement.drives dr ON dr.id = r.drive_id WHERE r.id = NEW.registration_id;
  IF d.status = 'cancelled' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is cancelled, so its offers cannot be made or accepted.', HINT = 'DRIVE_CANCELLED';
  ELSIF d.held_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is on hold. It must be resumed first.', HINT = 'DRIVE_ON_HOLD';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION placement.offer_drive_open() FROM PUBLIC;
DROP TRIGGER IF EXISTS offer_drive_open ON placement.offers;
CREATE TRIGGER offer_drive_open BEFORE INSERT OR UPDATE OF status ON placement.offers FOR EACH ROW EXECUTE FUNCTION placement.offer_drive_open();

SELECT pg_temp.patch('placement.offer_decision_notice()', ARRAY[
  [$a$SELECT r.student_id, dr.id, dr.title, c.name AS company INTO d$a$, $b$SELECT r.student_id, dr.id, dr.title, dr.status, c.name AS company INTO d$b$],
  [$a$ELSE 'The ' || NEW.package_lpa || ' LPA offer was revoked. Contact the placement office for details.' END,$a$,
   $b$ELSE CASE WHEN d.status = 'cancelled' THEN 'This drive was cancelled, so the offer has ended. Your other offers are not affected.'
        ELSE 'The ' || NEW.package_lpa || ' LPA offer was revoked. Contact the placement office for details.' END END,$b$]]);
