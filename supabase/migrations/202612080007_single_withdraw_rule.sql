-- One withdraw rule for officers (registration.withdraw) and students
-- (POST /student/opportunities/:id/withdraw): a registration can be withdrawn
-- while it is registered, in-progress or selected and has no offered or accepted
-- offer. The drive's status does not matter (a cancelled drive's registrations
-- can be closed). The officer path used to skip the offer check and the student
-- path the cancelled-drive check; both now call placement.withdrawable, and the
-- registration status trigger applies the same rule to any other writer.
CREATE FUNCTION placement.withdrawable(r placement.registrations) RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT r.status IN ('registered','in-progress','selected')
    AND NOT EXISTS(SELECT 1 FROM placement.offers o WHERE o.registration_id=r.id AND o.status IN ('offered','accepted'))
$$;
REVOKE ALL ON FUNCTION placement.withdrawable(placement.registrations) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION placement.withdrawable(placement.registrations) TO dsu_api,dsu_placement;

CREATE OR REPLACE FUNCTION placement.registration_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status IN ('registered','in-progress') AND NEW.status IN ('in-progress','selected','rejected'))
  OR (OLD.status='selected' AND NEW.status='placed')
  OR (NEW.status='withdrawn' AND placement.withdrawable(OLD))
  OR (OLD.status='placed' AND NEW.status='selected' AND NOT EXISTS(
        SELECT 1 FROM placement.offers o WHERE o.registration_id=NEW.id AND o.status IN ('offered','accepted'))) THEN
    RETURN NEW;
  END IF;
  RAISE SQLSTATE 'PT409' USING MESSAGE=format('A registration cannot move from %s to %s.',OLD.status,NEW.status);
END $$;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  anchor text := $a$IF reg.status NOT IN ('registered','in-progress','selected') THEN RAISE SQLSTATE 'PT409' USING MESSAGE='Only active candidates without an offer can be withdrawn.'; END IF;$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', anchor;
  END IF;
  EXECUTE replace(definition, anchor,
    $b$IF NOT placement.withdrawable(reg) THEN RAISE SQLSTATE 'PT409' USING MESSAGE='Only active candidates without an offer can be withdrawn.'; END IF;$b$);
END
$migration$;
