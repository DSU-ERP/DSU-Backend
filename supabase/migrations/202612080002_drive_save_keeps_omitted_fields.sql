-- drive.save on an existing drive wrote coalesce(status,'upcoming') when the
-- payload had no status, so any edit reopened a completed or cancelled drive.
-- Description, drive date, registration deadline and branches were cleared the
-- same way. An update now keeps each of these when its key is absent; a key that
-- is present still applies (status changes, including reopening, stay explicit).
-- New drives still start 'upcoming'.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  edits text[][] := ARRAY[
    [$a$status=coalesce(p->>'status','upcoming'),revision=revision+1$a$,
     $b$status=coalesce(nullif(p->>'status',''),drive.status),revision=revision+1$b$],
    [$a$description=coalesce(p->>'description','')$a$,
     $b$description=CASE WHEN p ? 'description' THEN coalesce(p->>'description','') ELSE drive.description END$b$],
    [$a$drive_date=nullif(p->>'drive_date','')::date$a$,
     $b$drive_date=CASE WHEN p ? 'drive_date' THEN nullif(p->>'drive_date','')::date ELSE drive.drive_date END$b$],
    [$a$registration_deadline=nullif(p->>'registration_deadline','')::date$a$,
     $b$registration_deadline=CASE WHEN p ? 'registration_deadline' THEN nullif(p->>'registration_deadline','')::date ELSE drive.registration_deadline END$b$],
    [$a$branches=chosen_branches$a$,
     $b$branches=CASE WHEN p ? 'branches' THEN chosen_branches ELSE drive.branches END$b$]];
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
