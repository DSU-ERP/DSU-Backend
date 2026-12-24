-- * The offers list returns totals over every matching offer, not one page.
-- * Internships are reported apart from salaries (decided 2026-12-24). An
--   internship is paid a monthly stipend and its stored package only stands in
--   for it, so package figures, bands and shares leave internships out, and
--   placement.report returns their own 'internships' section. They still count
--   as offers and as placements.
-- * A new full-time (or internship with PPO) offer needs a package above 0.
--   Offers already recorded are not changed.
-- Built on 202612230004_offer_letters_and_insights, which it must follow.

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

SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT size OFFSET off)o),'[]') INTO n,rows_json FROM offers;$a$,
   $b$FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT size OFFSET off)o),'[]'),
    jsonb_build_object('summary',jsonb_build_object('offers',count(*),'accepted',count(*) FILTER(WHERE status='accepted'),'active',count(*) FILTER(WHERE active)))
    INTO n,rows_json,extra FROM offers;$b$]]);

-- What an internship offer pays a month. The import stores each student's own
-- stipend as a yearly figure on the offer (its drive stays at 0); where that
-- matches the drive's stipend, or there is none, the drive's exact figure is used.
CREATE OR REPLACE FUNCTION placement.offer_stipend(offer_lpa numeric, drive_lpa numeric, drive_stipend numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN offer_lpa > 0 AND coalesce(drive_lpa, 0) = 0 AND offer_lpa IS DISTINCT FROM round(drive_stipend * 12 / 1000) / 100
    THEN round(offer_lpa * 100000 / 12, -2) ELSE drive_stipend END
$$;
REVOKE ALL ON FUNCTION placement.offer_stipend(numeric, numeric, numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.offer_stipend(numeric, numeric, numeric) TO dsu_placement, dsu_friday_reader, dsu_friday_safe;

-- An internship is its own category, never Regular, Dream or above.
SELECT pg_temp.patch('placement.offer_facts(jsonb)', ARRAY[
  [$a$ placement.package_category(o.package_lpa),o.status,$a$,
   $b$ CASE WHEN d.employment_type='internship' THEN 'internship' ELSE placement.package_category(o.package_lpa) END,o.status,$b$],
  [$a$placement.package_category(o.package_lpa)=q->>'package'$a$,
   $b$CASE WHEN d.employment_type='internship' THEN 'internship' ELSE placement.package_category(o.package_lpa) END=q->>'package'$b$]]);

SELECT pg_temp.patch('placement.offer_extras(uuid)', ARRAY[
  [$a$'letter', placement.offer_letter(o))$a$,
   $b$'letter', placement.offer_letter(o), 'employment_type', d.employment_type,
    'stipend', CASE WHEN d.employment_type = 'internship' THEN placement.offer_stipend(o.package_lpa, d.package_lpa, d.stipend_monthly) END)$b$]]);

SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$count(*) offers,max(package_lpa) highest,
    max(package_lpa) FILTER(WHERE active) current_package,$a$,
   $b$count(*) offers,max(package_lpa) FILTER(WHERE category<>'internship') highest,
    max(package_lpa) FILTER(WHERE active AND category<>'internship') current_package,$b$],
  [$a$bool_or(active AND placement.package_category(package_lpa)=q->>'package')$a$, $b$bool_or(active AND category=q->>'package')$b$]]);

SELECT pg_temp.patch('placement.report(jsonb)', ARRAY[
  [$a$ offers AS MATERIALIZED(SELECT * FROM placement.offer_facts(jsonb_build_object('inactive','false')||q)),$a$,
   $b$ offers AS MATERIALIZED(SELECT f.*,CASE WHEN f.category<>'internship' THEN nullif(f.package_lpa,0) END AS salary,
   CASE WHEN f.category='internship' THEN placement.offer_stipend(f.package_lpa,fd.package_lpa,fd.stipend_monthly) END AS stipend
   FROM placement.offer_facts(jsonb_build_object('inactive','false')||q) f JOIN placement.drives fd ON fd.id=f.drive_id),$b$],
  [$a$   min(o.package_lpa) AS minimum,max(o.package_lpa) AS highest,avg(o.package_lpa) AS average,
   percentile_cont(0.5) WITHIN GROUP(ORDER BY o.package_lpa) AS median,
   percentile_cont(0.75) WITHIN GROUP(ORDER BY o.package_lpa) AS p75,
   percentile_cont(0.90) WITHIN GROUP(ORDER BY o.package_lpa) AS p90,
   count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2) AS dream_and_above,
   round(100.0*count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2)/nullif(count(o.id),0),2) AS dream_share,$a$,
   $b$   min(o.salary) AS minimum,max(o.salary) AS highest,avg(o.salary) AS average,
   percentile_cont(0.5) WITHIN GROUP(ORDER BY o.salary) AS median,
   percentile_cont(0.75) WITHIN GROUP(ORDER BY o.salary) AS p75,
   percentile_cont(0.90) WITHIN GROUP(ORDER BY o.salary) AS p90,
   count(o.id) FILTER(WHERE placement.package_rank(o.salary)>=2) AS dream_and_above,
   round(100.0*count(o.id) FILTER(WHERE placement.package_rank(o.salary)>=2)/nullif(count(o.salary),0),2) AS dream_share,$b$],
  [$a$   avg(o.package_lpa) AS average,max(o.package_lpa) AS highest,$a$,
   $b$   avg(o.salary) AS average,max(o.salary) AS highest,$b$],
  [$a$'average',(SELECT avg(package_lpa) FROM offers),'highest',(SELECT max(package_lpa) FROM offers),$a$,
   $b$'average',(SELECT avg(salary) FROM offers),'highest',(SELECT max(salary) FROM offers),$b$],
  [$a$percentile_cont(0.5) WITHIN GROUP(ORDER BY package_lpa) FROM offers$a$,
   $b$percentile_cont(0.5) WITHIN GROUP(ORDER BY salary) FROM offers$b$],
  [$a$unnest(ARRAY['regular','dream','super-dream','mega']) v(category)),$a$,
   $b$unnest(ARRAY['regular','dream','super-dream','mega','internship']) v(category)),
 'internships',(SELECT jsonb_build_object('offers',count(*),'students',count(DISTINCT student_id),'average',avg(stipend),'highest',max(stipend),
   'median',percentile_cont(0.5) WITHIN GROUP(ORDER BY stipend),
   'departments',coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.offers DESC,i.department) FROM(SELECT department,count(*) AS offers,count(DISTINCT student_id) AS students,
     avg(stipend) AS average,percentile_cont(0.5) WITHIN GROUP(ORDER BY stipend) AS median,max(stipend) AS highest
     FROM offers WHERE category='internship' GROUP BY department)i),'[]')) FROM offers WHERE category='internship'),$b$]]);

-- FRIDAY and generated documents read offers through this view.
CREATE OR REPLACE VIEW friday.offers AS
SELECT o.id, r.student_id, r.drive_id, d.company_id, c.name AS company, d.title AS drive,
  d.batch AS drive_batch, d.employment_type, o.package_lpa,
  CASE WHEN d.employment_type = 'internship' THEN 'internship' ELSE placement.package_category(o.package_lpa) END AS package_category,
  CASE WHEN d.employment_type = 'internship' THEN placement.offer_stipend(o.package_lpa, d.package_lpa, d.stipend_monthly) ELSE d.stipend_monthly END AS stipend_monthly,
  o.status, o.status IN ('offered','accepted') AS active, o.created_at
FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
JOIN placement.drives d ON d.id = r.drive_id JOIN placement.companies c ON c.id = d.company_id;

CREATE OR REPLACE FUNCTION placement.offer_package_required() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (SELECT d.employment_type FROM placement.registrations r JOIN placement.drives d ON d.id = r.drive_id
      WHERE r.id = NEW.registration_id) IS DISTINCT FROM 'internship' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Enter a package above 0 LPA. Only an internship offer can have no salary package.';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION placement.offer_package_required() FROM PUBLIC;
DROP TRIGGER IF EXISTS offer_package_required ON placement.offers;
CREATE TRIGGER offer_package_required BEFORE INSERT OR UPDATE OF package_lpa ON placement.offers
  FOR EACH ROW WHEN (NEW.package_lpa <= 0) EXECUTE FUNCTION placement.offer_package_required();
