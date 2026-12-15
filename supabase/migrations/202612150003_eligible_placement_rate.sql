-- The placement rate is measured against placement-eligible students, the same
-- base as the officer Home (eligible students placed / eligible students), so
-- FRIDAY's answers, its documents, Insights and Reports quote one figure.
-- placement_percentage (summary and per department) is now that eligible rate;
-- overall_percentage keeps placed / all students, and eligible, eligible_placed
-- and eligible_unplaced are added. Everything else is unchanged.
-- Built on 202612150002_company_report_columns, which it must follow.
CREATE OR REPLACE FUNCTION placement.report(q jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
 WITH students AS MATERIALIZED(SELECT * FROM placement.cohort(q)),
 offers AS MATERIALIZED(SELECT * FROM placement.offer_facts(jsonb_build_object('inactive','false')||q)),
 eligible AS MATERIALIZED(SELECT s.id FROM students s WHERE s.eligible IS TRUE),
 placed_eligible AS MATERIALIZED(SELECT DISTINCT o.student_id FROM offers o JOIN eligible e ON e.id=o.student_id),
 drives AS MATERIALIZED(SELECT * FROM placement.drives d WHERE nullif(q->>'batch','') IS NULL OR d.batch=q->>'batch'),
 departments AS(SELECT s.department,count(*) total,count(*) FILTER(WHERE s.eligible IS TRUE) eligible FROM students s GROUP BY s.department),
 department_rows AS(SELECT d.*,
   count(o.id) AS offers,count(DISTINCT o.student_id) AS placed,count(o.id) FILTER(WHERE o.status='accepted') AS accepted,
   count(DISTINCT o.student_id) FILTER(WHERE o.student_id IN (SELECT student_id FROM placed_eligible)) AS eligible_placed,
   round(100.0*count(DISTINCT o.student_id) FILTER(WHERE o.student_id IN (SELECT student_id FROM placed_eligible))/nullif(d.eligible,0),2) AS placement_percentage,
   round(100.0*count(DISTINCT o.student_id)/nullif(d.total,0),2) AS overall_percentage,
   round(count(o.id)::numeric/nullif(d.total,0),2) AS offers_per_student,
   round(100.0*count(o.id) FILTER(WHERE o.status='accepted')/nullif(count(o.id),0),2) AS acceptance_percentage,
   min(o.package_lpa) AS minimum,max(o.package_lpa) AS highest,avg(o.package_lpa) AS average,
   percentile_cont(0.5) WITHIN GROUP(ORDER BY o.package_lpa) AS median,
   percentile_cont(0.75) WITHIN GROUP(ORDER BY o.package_lpa) AS p75,
   percentile_cont(0.90) WITHIN GROUP(ORDER BY o.package_lpa) AS p90,
   count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2) AS dream_and_above,
   round(100.0*count(o.id) FILTER(WHERE placement.package_rank(o.package_lpa)>=2)/nullif(count(o.id),0),2) AS dream_share,
   (SELECT f.company FROM offers f WHERE f.department IS NOT DISTINCT FROM d.department GROUP BY f.company ORDER BY count(*) DESC,f.company LIMIT 1) AS leading_company
 FROM departments d LEFT JOIN offers o ON o.department IS NOT DISTINCT FROM d.department GROUP BY d.department,d.total,d.eligible),
 drive_counts AS MATERIALIZED(SELECT d.company_id,count(*) AS drives,
   coalesce(jsonb_agg(DISTINCT to_char(d.drive_date,'YYYY-MM') ORDER BY to_char(d.drive_date,'YYYY-MM')) FILTER(WHERE d.drive_date IS NOT NULL),'[]') AS drive_months,
   min(d.stipend_monthly) AS stipend_min,max(d.stipend_monthly) AS stipend_max,
   min(d.package_lpa) AS package_min,max(d.package_lpa) AS package_max,
   string_agg(DISTINCT placement.officer_name(d.submitted_by),', ' ORDER BY placement.officer_name(d.submitted_by)) AS posted_by
   FROM drives d GROUP BY d.company_id),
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
 'eligible',(SELECT count(*) FROM eligible),'eligible_placed',(SELECT count(*) FROM placed_eligible),
 'eligible_unplaced',(SELECT count(*) FROM eligible)-(SELECT count(*) FROM placed_eligible),
 'placement_percentage',coalesce(round(100.0*(SELECT count(*) FROM placed_eligible)/nullif((SELECT count(*) FROM eligible),0),2),0),
 'overall_percentage',coalesce((SELECT round(100.0*count(DISTINCT student_id)/nullif((SELECT count(*) FROM students),0),2) FROM offers),0),
 'offers',(SELECT count(*) FROM offers),'accepted',(SELECT count(*) FROM offers WHERE status='accepted'),
 'average',(SELECT avg(package_lpa) FROM offers),'highest',(SELECT max(package_lpa) FROM offers),
 'median',(SELECT percentile_cont(0.5) WITHIN GROUP(ORDER BY package_lpa) FROM offers),
 'drives',(SELECT count(*) FROM drives),'companies',(SELECT count(DISTINCT company_id) FROM drives)),
 'departments',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY placement_percentage DESC NULLS LAST,department) FROM department_rows d),'[]'),
 'companies',coalesce((SELECT jsonb_agg(to_jsonb(c)||jsonb_build_object('selection_percentage',round(100.0*c.selected/nullif(c.registered,0),2),
 'acceptance_percentage',round(100.0*c.accepted/nullif(c.offers,0),2),
 'drive_months',coalesce(x.drive_months,'[]'),'stipend_min',x.stipend_min,'stipend_max',x.stipend_max,
 'package_min',x.package_min,'package_max',x.package_max,'posted_by',x.posted_by,
 'owner',placement.officer_name(co.current_owner_id)) ORDER BY c.offers DESC,c.name)
 FROM company_rows c LEFT JOIN drive_counts x ON x.company_id=c.id LEFT JOIN placement.company_owners co ON co.company_id=c.id),'[]'),
 'categories',(SELECT jsonb_agg(jsonb_build_object('category',v.category,'offers',(SELECT count(*) FROM offers o WHERE o.category=v.category))) FROM unnest(ARRAY['regular','dream','super-dream','mega']) v(category)),
 'drive_statuses',(SELECT jsonb_agg(jsonb_build_object('status',v.status,'count',(SELECT count(*) FROM drives d WHERE d.status=v.status))) FROM unnest(ARRAY['upcoming','ongoing','completed','cancelled']) v(status)),
 'recent',coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM(SELECT * FROM offers ORDER BY created_at DESC,id LIMIT 8)o),'[]'),
 'scheduled',coalesce((SELECT jsonb_agg(to_jsonb(d)) FROM(SELECT d.*,c.name company FROM drives d JOIN placement.companies c ON c.id=d.company_id WHERE d.status IN ('upcoming','ongoing') ORDER BY d.drive_date NULLS LAST,d.id LIMIT 10)d),'[]'))
$function$;
