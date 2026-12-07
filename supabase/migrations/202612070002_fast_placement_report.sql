-- placement.report counted each company's drives and registrations with correlated
-- subqueries over the cohort CTE (no index), so Home and Insights timed out once
-- hundreds of companies and offers existed. Count once per company instead.
-- Output is unchanged.
CREATE OR REPLACE FUNCTION placement.report(q jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
 WITH students AS MATERIALIZED(SELECT * FROM placement.cohort(q)),
 offers AS MATERIALIZED(SELECT * FROM placement.offer_facts(jsonb_build_object('inactive','false')||q)),
 drives AS MATERIALIZED(SELECT * FROM placement.drives d WHERE nullif(q->>'batch','') IS NULL OR d.batch=q->>'batch'),
 departments AS(SELECT s.department,count(*) total FROM students s GROUP BY s.department),
 department_rows AS(SELECT d.*,
   count(o.id) AS offers,count(DISTINCT o.student_id) AS placed,count(o.id) FILTER(WHERE o.status='accepted') AS accepted,
   round(100.0*count(DISTINCT o.student_id)/nullif(d.total,0),2) AS placement_percentage,
   round(count(o.id)::numeric/nullif(d.total,0),2) AS offers_per_student,
   round(100.0*count(o.id) FILTER(WHERE o.status='accepted')/nullif(count(o.id),0),2) AS acceptance_percentage,
   min(o.package_lpa) AS minimum,max(o.package_lpa) AS highest,avg(o.package_lpa) AS average,
   percentile_cont(0.5) WITHIN GROUP(ORDER BY o.package_lpa) AS median,
   percentile_cont(0.75) WITHIN GROUP(ORDER BY o.package_lpa) AS p75,
   percentile_cont(0.90) WITHIN GROUP(ORDER BY o.package_lpa) AS p90,
   count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2) AS dream_and_above,
   round(100.0*count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2)/nullif(count(o.id),0),2) AS dream_share,
   (SELECT f.company FROM offers f WHERE f.department IS NOT DISTINCT FROM d.department GROUP BY f.company ORDER BY count(*) DESC,f.company LIMIT 1) AS leading_company
 FROM departments d LEFT JOIN offers o ON o.department IS NOT DISTINCT FROM d.department GROUP BY d.department,d.total),
 drive_counts AS MATERIALIZED(SELECT d.company_id,count(*) AS drives FROM drives d GROUP BY d.company_id),
 registration_counts AS MATERIALIZED(SELECT d.company_id,count(*) AS registered,
   count(*) FILTER(WHERE r.status IN ('selected','placed')) AS selected
   FROM placement.registrations r JOIN drives d ON d.id=r.drive_id JOIN students s ON s.id=r.student_id GROUP BY d.company_id),
 company_rows AS(SELECT c.id,c.name,c.industry,c.active,
   coalesce((SELECT x.drives FROM drive_counts x WHERE x.company_id=c.id),0) AS drives,
   coalesce((SELECT x.registered FROM registration_counts x WHERE x.company_id=c.id),0) AS registered,
   coalesce((SELECT x.selected FROM registration_counts x WHERE x.company_id=c.id),0) AS selected,
   count(o.id) AS offers,count(DISTINCT o.student_id) AS hired,count(o.id) FILTER(WHERE o.status='accepted') AS accepted,
   avg(o.package_lpa) AS average,max(o.package_lpa) AS highest,
   count(o.id) FILTER(WHERE o.category='regular') AS regular,count(o.id) FILTER(WHERE o.category='dream') AS dream,
   count(o.id) FILTER(WHERE o.category='super-dream') AS super_dream,count(o.id) FILTER(WHERE o.category='mega') AS mega
 FROM placement.companies c LEFT JOIN offers o ON o.company_id=c.id GROUP BY c.id)
 SELECT jsonb_build_object(
 'summary',jsonb_build_object('students',(SELECT count(*) FROM students),'placed',(SELECT count(DISTINCT student_id) FROM offers),
 'unplaced',(SELECT count(*) FROM students)-(SELECT count(DISTINCT student_id) FROM offers),
 'placement_percentage',coalesce((SELECT round(100.0*count(DISTINCT student_id)/nullif((SELECT count(*) FROM students),0),2) FROM offers),0),
 'offers',(SELECT count(*) FROM offers),'accepted',(SELECT count(*) FROM offers WHERE status='accepted'),
 'average',(SELECT avg(package_lpa) FROM offers),'highest',(SELECT max(package_lpa) FROM offers),
 'median',(SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY package_lpa) FROM offers),
 'drives',(SELECT count(*) FROM drives),'companies',(SELECT count(DISTINCT company_id) FROM drives)),
 'departments',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY placement_percentage DESC NULLS LAST,department) FROM department_rows d),'[]'),
 'companies',coalesce((SELECT jsonb_agg(to_jsonb(c)||jsonb_build_object('selection_percentage',round(100.0*c.selected/nullif(c.registered,0),2),
 'acceptance_percentage',round(100.0*c.accepted/nullif(c.offers,0),2)) ORDER BY offers DESC,name) FROM company_rows c),'[]'),
 'categories',(SELECT jsonb_agg(jsonb_build_object('category',v.category,'offers',(SELECT count(*) FROM offers o WHERE o.category=v.category))) FROM unnest(ARRAY['regular','dream','super-dream','mega']) v(category)),
 'drive_statuses',(SELECT jsonb_agg(jsonb_build_object('status',v.status,'count',(SELECT count(*) FROM drives d WHERE d.status=v.status))) FROM unnest(ARRAY['upcoming','ongoing','completed','cancelled']) v(status)),
 'recent',coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT 8)o),'[]'),
 'scheduled',coalesce((SELECT jsonb_agg(to_jsonb(d)) FROM(SELECT d.*,c.name company FROM drives d JOIN placement.companies c ON c.id=d.company_id WHERE d.status IN ('upcoming','ongoing') ORDER BY d.drive_date NULLS LAST,d.id LIMIT 10)d),'[]'))
$function$;
