-- A cancelled drive blocked every registration action, including the officer's
-- withdraw, so its registrations stayed open with no way to close them. Officers
-- can now withdraw candidates on a cancelled drive. Recording rounds and creating
-- offers on a cancelled drive stay blocked (rounds on completed drives remain
-- allowed: results arrive after the drive day).
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  anchor text := $a$IF drive.status='cancelled' THEN RAISE SQLSTATE 'PT409' USING MESSAGE='This drive is cancelled.'; END IF;$a$;
BEGIN
  IF (length(definition) - length(replace(definition, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', anchor;
  END IF;
  EXECUTE replace(definition, anchor,
    $b$IF drive.status='cancelled' AND action<>'registration.withdraw' THEN RAISE SQLSTATE 'PT409' USING MESSAGE='This drive is cancelled.'; END IF;$b$);
END
$migration$;
