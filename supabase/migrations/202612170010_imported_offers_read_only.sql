-- Offers imported from sheets (no reply-by date) are historical records: the
-- student sees them but cannot accept or decline them, so one click can no
-- longer decline a real past placement or release other offers. Only an
-- officer records a decision on them. They still never expire.
DO $migration$
DECLARE
  definition text;
  edits text[][];
BEGIN
  definition := replace(pg_get_functiondef('student.respond_to_offer(uuid,text,integer)'::regprocedure), chr(13), '');
  edits := ARRAY[
    [$a$  IF o.respond_by IS NOT NULL AND o.respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN$a$,
     $b$  IF o.respond_by IS NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This offer was recorded by the placement office. Contact them to change it.';
  END IF;
  IF o.respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN$b$]];
  FOR i IN 1..array_length(edits,1) LOOP
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in respond_to_offer: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;

  definition := replace(pg_get_functiondef('student.placement_record()'::regprocedure), chr(13), '');
  edits := ARRAY[
    [$a$(o.status = 'offered' AND (o.respond_by IS NULL OR o.respond_by >= (now() AT TIME ZONE 'Asia/Kolkata')::date)) AS can_respond,$a$,
     $b$(o.status = 'offered' AND coalesce(o.respond_by >= (now() AT TIME ZONE 'Asia/Kolkata')::date, false)) AS can_respond,
      (o.respond_by IS NULL) AS recorded_by_office,$b$]];
  FOR i IN 1..array_length(edits,1) LOOP
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in placement_record: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;
