-- Drives list: a "current" choice (upcoming and ongoing drives), which the
-- Drives page opens on, an "all" choice, and each drive's company owner.
-- Patches the live public.dsu_placement_read like the earlier filter
-- migrations; with no status (FRIDAY, company pages) every drive is listed.
DO $$
DECLARE
  def text;
  pairs text[][] := ARRAY[
    [$a$   WITH drives AS(SELECT d.*,c.name company,placement.package_category(d.package_lpa) category,$a$,
     $b$   WITH drives AS(SELECT d.*,c.name company,placement.package_category(d.package_lpa) category,
    placement.officer_name(co.current_owner_id) owner,$b$],
    [$a$    FROM placement.drives d JOIN placement.companies c ON c.id=d.company_id
    WHERE (nullif(q->>'batch','') IS NULL OR d.batch=q->>'batch')$a$,
     $b$    FROM placement.drives d JOIN placement.companies c ON c.id=d.company_id
    LEFT JOIN placement.company_owners co ON co.company_id=d.company_id
    WHERE (nullif(q->>'batch','') IS NULL OR d.batch=q->>'batch')$b$],
    [$a$    AND (nullif(q->>'status','') IS NULL OR d.status=q->>'status')
    AND (nullif(q->>'package','') IS NULL OR placement.package_category(d.package_lpa)=q->>'package'))$a$,
     $b$    AND (CASE coalesce(nullif(q->>'status',''),'all') WHEN 'all' THEN true
      WHEN 'current' THEN d.status IN ('upcoming','ongoing') ELSE d.status=q->>'status' END)
    AND (nullif(q->>'package','') IS NULL OR placement.package_category(d.package_lpa)=q->>'package'))$b$]];
  i int;
BEGIN
  SELECT pg_get_functiondef('public.dsu_placement_read(text,jsonb)'::regprocedure) INTO def;
  FOR i IN 1 .. array_length(pairs, 1) LOOP
    IF (length(def) - length(replace(def, pairs[i][1], ''))) / length(pairs[i][1]) <> 1 THEN
      RAISE EXCEPTION 'dsu_placement_read drives fragment % not found exactly once', i;
    END IF;
    def := replace(def, pairs[i][1], pairs[i][2]);
  END LOOP;
  EXECUTE def;
END $$;
