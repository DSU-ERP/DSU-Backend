-- Deleting a drive that had an open company change request (draft, submitted or
-- returned) failed with "Check the required fields": the request's drive_id is set
-- to NULL on delete, which its CHECK only allows for decided requests. drive.delete
-- now first closes those requests as rejected with the note "The drive was
-- deleted.", the same columns an officer's review fills. The request_notice trigger
-- then resolves the officers' "review this request" notice (and tells the company
-- about a submitted request), exactly as when an officer rejects it.
--
-- Officers cannot see company drafts through row security, so the closing runs in
-- this owner-rights helper, which itself requires an officer.
CREATE FUNCTION company.close_requests_for_deleted_drive(target uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=placement.assert_officer(); closed integer;
BEGIN
  UPDATE company.drive_requests SET status='rejected',review_comment='The drive was deleted.',reviewed_by=actor,reviewed_at=now(),
    revision=revision+1,updated_at=now()
  WHERE drive_id=target AND status IN ('draft','submitted','returned');
  GET DIAGNOSTICS closed = ROW_COUNT;
  RETURN closed;
END $$;
REVOKE ALL ON FUNCTION company.close_requests_for_deleted_drive(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION company.close_requests_for_deleted_drive(uuid) TO dsu_placement;

DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  anchor text := $a$DELETE FROM placement.drives WHERE id=target; result:=jsonb_build_object('deleted',true);$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', anchor;
  END IF;
  EXECUTE replace(definition, anchor,
    $b$PERFORM company.close_requests_for_deleted_drive(target);
   DELETE FROM placement.drives WHERE id=target; result:=jsonb_build_object('deleted',true);$b$);
END
$migration$;
