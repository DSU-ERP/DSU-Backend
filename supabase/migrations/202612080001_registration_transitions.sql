-- A registration's status may only move along the placement process, whoever
-- writes it (officer actions, company results, the student API, or a direct
-- UPDATE). The allowed moves are exactly the ones the application performs:
--   registered  -> in-progress | selected | rejected | withdrawn   (round results, withdraw)
--   in-progress -> selected | rejected | withdrawn                 (round results, withdraw)
--   selected    -> placed | withdrawn                              (offer created, withdraw)
--   placed      -> selected  only when no offered/accepted offer remains (offer declined or revoked)
-- rejected and withdrawn are final. Inserts are not checked: sheet imports insert
-- finished registrations (for example 'placed') directly.
CREATE FUNCTION placement.registration_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status IN ('registered','in-progress') AND NEW.status IN ('in-progress','selected','rejected','withdrawn'))
  OR (OLD.status='selected' AND NEW.status IN ('placed','withdrawn'))
  OR (OLD.status='placed' AND NEW.status='selected' AND NOT EXISTS(
        SELECT 1 FROM placement.offers o WHERE o.registration_id=NEW.id AND o.status IN ('offered','accepted'))) THEN
    RETURN NEW;
  END IF;
  RAISE SQLSTATE 'PT409' USING MESSAGE=format('A registration cannot move from %s to %s.',OLD.status,NEW.status);
END $$;
REVOKE ALL ON FUNCTION placement.registration_transition() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER registration_transition BEFORE UPDATE OF status ON placement.registrations
  FOR EACH ROW EXECUTE FUNCTION placement.registration_transition();
