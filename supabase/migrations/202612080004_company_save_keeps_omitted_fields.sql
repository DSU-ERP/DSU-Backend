-- company.save on an existing company wrote coalesce(active,true) when the payload
-- had no 'active' key, so any edit reactivated a deactivated company. Short name,
-- industry, website and HR contact fields were cleared the same way. An update now
-- keeps each of these when its key is absent; a key that is present still applies
-- (an empty value clears it). New companies are still active by default.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure);
  edits text[][] := ARRAY[
    [$a$active=coalesce((p->>'active')::boolean,true),revision=revision+1$a$,
     $b$active=coalesce((p->>'active')::boolean,company.active),revision=revision+1$b$],
    [$a$short_name=nullif(btrim(p->>'short_name'),'')$a$,
     $b$short_name=CASE WHEN p ? 'short_name' THEN nullif(btrim(p->>'short_name'),'') ELSE company.short_name END$b$],
    [$a$industry=nullif(btrim(p->>'industry'),'')$a$,
     $b$industry=CASE WHEN p ? 'industry' THEN nullif(btrim(p->>'industry'),'') ELSE company.industry END$b$],
    [$a$website=nullif(btrim(p->>'website'),'')$a$,
     $b$website=CASE WHEN p ? 'website' THEN nullif(btrim(p->>'website'),'') ELSE company.website END$b$],
    [$a$hr_name=nullif(btrim(p->>'hr_name'),'')$a$,
     $b$hr_name=CASE WHEN p ? 'hr_name' THEN nullif(btrim(p->>'hr_name'),'') ELSE company.hr_name END$b$],
    [$a$hr_email=nullif(btrim(p->>'hr_email'),'')$a$,
     $b$hr_email=CASE WHEN p ? 'hr_email' THEN nullif(btrim(p->>'hr_email'),'') ELSE company.hr_email END$b$],
    [$a$hr_phone=nullif(btrim(p->>'hr_phone'),'')$a$,
     $b$hr_phone=CASE WHEN p ? 'hr_phone' THEN nullif(btrim(p->>'hr_phone'),'') ELSE company.hr_phone END$b$]];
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
