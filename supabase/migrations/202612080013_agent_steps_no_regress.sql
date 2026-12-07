-- ops.trace_steps upserted every field of an existing step, so a late or
-- retried 'running' report of a step that had already finished moved it back
-- to 'running' (and cleared its end time). A finished step now keeps its
-- result: a 'running' upsert only applies while the stored step is running.
DO $$
DECLARE
  def text;
  anchor constant text := $a$attempt=EXCLUDED.attempt,error_category=EXCLUDED.error_category,meta=EXCLUDED.meta,label=EXCLUDED.label;$a$;
  guarded constant text := $a$attempt=EXCLUDED.attempt,error_category=EXCLUDED.error_category,meta=EXCLUDED.meta,label=EXCLUDED.label
    WHERE ops.agent_steps.status='running' OR EXCLUDED.status<>'running';$a$;
BEGIN
  SELECT pg_get_functiondef('ops.trace_steps(uuid,jsonb,jsonb)'::regprocedure) INTO def;
  IF (length(def) - length(replace(def, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'ops.trace_steps step upsert not found exactly once';
  END IF;
  EXECUTE replace(def, anchor, guarded);
END $$;
