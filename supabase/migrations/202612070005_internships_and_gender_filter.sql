-- 1. Internship offers no longer block a student from later drives: the
--    upward-only rule (and the offer check) ignores offers on internship drives.
-- 2. Officers can list students by gender (male / female / other, the same
--    groups the batch report counts). Rankings stay batch-wide.

CREATE OR REPLACE FUNCTION placement.cohort(q jsonb)
 RETURNS TABLE(id uuid, usn text, name text, batch text, department text, gender text, quota text, semester text, class_batch text, cgpa numeric, sgpa numeric, backlogs integer, attendance numeric, category text, eligible boolean)
 LANGUAGE sql
 STABLE
AS $function$
 SELECT s.id,s.enrollment_no,s.full_name,s.source_batch,s.department_short_name,c.details->>'gender',s.admission_quota,
 s.current_semester,s.current_batch,a.cgpa,a.sgpa,a.current_backlog,a.attendance,erp.cgpa_category(a.cgpa),erp.placement_eligible(a.cgpa)
 FROM erp.students s LEFT JOIN erp.academics a ON a.student_id=s.id LEFT JOIN erp.contacts c ON c.student_id=s.id
 WHERE (nullif(q->>'batch','') IS NULL OR s.source_batch=q->>'batch')
 AND (nullif(q->>'department','') IS NULL OR coalesce(s.department_short_name,'__missing__')=q->>'department')
 AND (nullif(q->>'search','') IS NULL OR strpos(lower(s.full_name),lower(q->>'search'))>0 OR strpos(lower(s.enrollment_no),lower(q->>'search'))>0)
 AND (nullif(q->>'minimum','') IS NULL OR (erp.cgpa_category(a.cgpa) IS NOT NULL AND a.cgpa >= (q->>'minimum')::numeric))
 AND (nullif(q->>'quota','') IS NULL OR coalesce(s.admission_quota,'__missing__')=q->>'quota')
 AND (nullif(q->>'category','') IS NULL OR coalesce(erp.cgpa_category(a.cgpa),'unclassified')=q->>'category')
 AND (nullif(q->>'gender','') IS NULL OR CASE q->>'gender'
   WHEN 'male' THEN c.details->>'gender' IN ('M','Male')
   WHEN 'female' THEN c.details->>'gender' IN ('F','Female')
   WHEN 'other' THEN c.details->>'gender' IS NULL OR c.details->>'gender' NOT IN ('M','Male','F','Female')
   ELSE false END)
 AND (nullif(q->>'eligibility','') IS NULL OR CASE q->>'eligibility' WHEN 'eligible' THEN erp.placement_eligible(a.cgpa) IS TRUE WHEN 'ineligible' THEN erp.placement_eligible(a.cgpa) IS FALSE ELSE erp.placement_eligible(a.cgpa) IS NULL END)
$function$;

DO $migration$
DECLARE
  definition text;
  edits text[][] := ARRAY[
    ['placement.candidates(uuid)',
     $a$WHERE reg.student_id=s.id AND o.status IN ('offered','accepted')) p ON true$a$,
     $b$WHERE reg.student_id=s.id AND o.status IN ('offered','accepted')
   AND NOT EXISTS(SELECT 1 FROM placement.drives od WHERE od.id=reg.drive_id AND od.employment_type='internship')) p ON true$b$],
    ['public.dsu_placement_mutate(text,jsonb,uuid)',
     $a$IF EXISTS(SELECT 1 FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id WHERE r.student_id=reg.student_id AND o.status IN ('offered','accepted') AND placement.package_rank(o.package_lpa)>=placement.package_rank(price))$a$,
     $b$IF drive.employment_type IS DISTINCT FROM 'internship' AND EXISTS(SELECT 1 FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id WHERE r.student_id=reg.student_id AND o.status IN ('offered','accepted') AND placement.package_rank(o.package_lpa)>=placement.package_rank(price) AND NOT EXISTS(SELECT 1 FROM placement.drives od WHERE od.id=r.drive_id AND od.employment_type='internship'))$b$],
    ['public.dsu_placement_read(text,jsonb)',
     $a$-''minimum'') c),$a$,
     $b$-''minimum''-''gender'') c),$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    definition := pg_get_functiondef(edits[i][1]::regprocedure);
    IF (length(definition) - length(replace(definition, edits[i][2], ''))) / length(edits[i][2]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in %', edits[i][1];
    END IF;
    EXECUTE replace(definition, edits[i][2], edits[i][3]);
  END LOOP;
END
$migration$;
