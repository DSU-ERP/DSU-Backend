-- Who may delete a company (decided 2026-12-24): its current owner, and the
-- Chief Placement Officer for any company. Before this, a company with an owner
-- could not be deleted by anyone.
-- Everything under the company goes with it: drives (whoever posted them),
-- registrations, round results, offers, outreach and ownership records.
-- Registered students are told, as when a single drive is deleted.
-- Ownership history still cannot be deleted in any other way.

CREATE FUNCTION placement.can_delete_company(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT placement.actor() IS NOT NULL AND (placement.is_chief(placement.actor())
    OR EXISTS (SELECT 1 FROM placement.company_owners o WHERE o.company_id = target AND o.current_owner_id = placement.actor()))
$$;

-- What the delete button needs: whether to show it, and what would be erased.
CREATE FUNCTION placement.company_delete_facts(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('can_delete', placement.can_delete_company(target),
    'drive_total', (SELECT count(*) FROM placement.drives d WHERE d.company_id = target),
    'student_total', (SELECT count(DISTINCT r.student_id) FROM placement.registrations r JOIN placement.drives d ON d.id = r.drive_id WHERE d.company_id = target))
$$;
REVOKE ALL ON FUNCTION placement.can_delete_company(uuid), placement.company_delete_facts(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.can_delete_company(uuid), placement.company_delete_facts(uuid) TO dsu_placement;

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

SELECT pg_temp.patch('placement.company_identity()', ARRAY[[
$a$    IF EXISTS (SELECT 1 FROM placement.company_owners WHERE company_id = OLD.id) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = OLD.name || ' has a permanent owner, so it cannot be deleted. Its owner can deactivate it instead.',
        HINT = 'OWNERSHIP_LOCKED';
    END IF;
    RETURN OLD;$a$,
$b$    SELECT * INTO own FROM placement.company_owners WHERE company_id = OLD.id;
    -- Without a signed-in officer (maintenance), only an unowned company can go.
    IF (who IS NULL AND own.company_id IS NOT NULL) OR (who IS NOT NULL AND NOT placement.can_delete_company(OLD.id)) THEN
      RAISE SQLSTATE 'PT403' USING MESSAGE = CASE WHEN own.company_id IS NULL
          THEN 'Only the Chief Placement Officer can delete ' || OLD.name || ', because it has no owner.'
          ELSE 'Only ' || coalesce(placement.officer_name(own.current_owner_id), 'its owner') || ', who owns ' || OLD.name
            || ', or the Chief Placement Officer can delete it.' END,
        HINT = 'NOT_OWNER';
    END IF;
    -- Lets the guards below accept rows of this company only, and only now.
    PERFORM set_config('placement.deleting_company', OLD.id::text, true);
    -- Closing open requests also clears the officers' "review this" notices.
    UPDATE company.drive_requests SET status = 'rejected', review_comment = 'The company was deleted.', reviewed_by = who,
      reviewed_at = now(), revision = revision + 1, updated_at = now()
    WHERE company_id = OLD.id AND status IN ('draft', 'submitted', 'returned');
    DELETE FROM placement.publish_requests WHERE company_id = OLD.id;
    DELETE FROM placement.ownership_handovers WHERE company_id = OLD.id;
    -- While the company still exists, so each student's notice can name it.
    DELETE FROM placement.drives WHERE company_id = OLD.id;
    DELETE FROM placement.company_owners WHERE company_id = OLD.id;
    PERFORM set_config('placement.deleting_company', '', true);
    RETURN OLD;$b$]]);

SELECT pg_temp.patch('placement.drive_delete_guard()', ARRAY[[
  $a$IF who IS NULL OR who = OLD.submitted_by$a$,
  $b$IF current_setting('placement.deleting_company', true) = OLD.company_id::text AND placement.can_delete_company(OLD.company_id) THEN RETURN OLD; END IF;
  IF who IS NULL OR who = OLD.submitted_by$b$]]);

CREATE FUNCTION placement.company_owner_delete_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF current_setting('placement.deleting_company', true) = OLD.company_id::text AND placement.can_delete_company(OLD.company_id) THEN RETURN OLD; END IF;
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Ownership history cannot be changed or deleted.', HINT = 'HISTORY_LOCKED';
END $$;
REVOKE ALL ON FUNCTION placement.company_owner_delete_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER company_owners_no_delete ON placement.company_owners;
CREATE TRIGGER company_owners_no_delete BEFORE DELETE ON placement.company_owners
  FOR EACH ROW EXECUTE FUNCTION placement.company_owner_delete_guard();

SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$jsonb_agg(to_jsonb(c)||placement.company_summary(c.id) ORDER BY$a$,
   $b$jsonb_agg(to_jsonb(c)||placement.company_summary(c.id)||placement.company_delete_facts(c.id) ORDER BY$b$],
  [$a$jsonb_build_object('arrival',placement.company_arrival(c.id))$a$,
   $b$jsonb_build_object('arrival',placement.company_arrival(c.id))||placement.company_delete_facts(c.id)$b$]]);
