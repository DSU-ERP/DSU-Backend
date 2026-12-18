-- Three placement-office changes (decided 2026-12-18):
-- 1. Students cannot be added to an unpublished drive: a draft is invisible to
--    them, so they were notified about a drive they could not open.
-- 2. Each drive says how its students hear about it: in the app (dashboard),
--    by email, or both (default). Every notice linked to the drive follows it.
-- 3. A drive can be created for a company that is not in the directory yet:
--    the company record is created with the drive, in the same transaction.

ALTER TABLE placement.drives
  ADD COLUMN notify_via text NOT NULL DEFAULT 'both' CHECK (notify_via IN ('app','email','both'));

DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.dsu_placement_mutate(text,jsonb,uuid)'::regprocedure), chr(13), '');
  edits text[][] := ARRAY[
    -- 1. No students on drafts.
    [$a$   IF drive.status NOT IN ('upcoming','ongoing') OR (drive.registration_deadline IS NOT NULL AND drive.registration_deadline<(now() AT TIME ZONE 'Asia/Kolkata')::date) THEN RAISE SQLSTATE 'PT409' USING MESSAGE='Registration is closed for this drive.'; END IF;
   eligible_ids:=$a$,
     $b$   IF drive.status NOT IN ('upcoming','ongoing') OR (drive.registration_deadline IS NOT NULL AND drive.registration_deadline<(now() AT TIME ZONE 'Asia/Kolkata')::date) THEN RAISE SQLSTATE 'PT409' USING MESSAGE='Registration is closed for this drive.'; END IF;
   IF action IN ('registration.add','registration.interested') AND NOT drive.published THEN
     RAISE SQLSTATE 'PT409' USING MESSAGE='Publish the drive before adding students: students cannot open a draft drive.', HINT='DRAFT_DRIVE';
   END IF;
   eligible_ids:=$b$],
    -- 2 and 3. drive.save: the channel, and a new company by name.
    [$a$   SELECT * INTO company FROM placement.companies WHERE id=(p->>'company_id')::uuid;
   IF NOT FOUND OR$a$,
     $b$   IF nullif(p->>'notify_via','') IS NOT NULL AND p->>'notify_via' NOT IN ('app','email','both') THEN
     RAISE SQLSTATE 'PT400' USING MESSAGE='Choose how students are notified: dashboard, email or both.';
   END IF;
   IF target IS NULL AND nullif(p->>'company_id','') IS NULL AND nullif(btrim(p->>'company_name'),'') IS NOT NULL THEN
     IF length(btrim(p->>'company_name'))>200 THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Keep the company name under 200 characters.'; END IF;
     -- The same name (any case) is the same company: reuse it, active again.
     SELECT * INTO company FROM placement.companies WHERE lower(btrim(name))=lower(btrim(p->>'company_name')) FOR UPDATE;
     IF NOT FOUND THEN
       INSERT INTO placement.companies(name,active) VALUES(btrim(p->>'company_name'),true) RETURNING * INTO company;
       INSERT INTO placement.events(actor_id,action,details) VALUES(actor,'company.save',jsonb_build_object('company_id',company.id,'created_with_drive',true));
     ELSIF NOT company.active THEN
       UPDATE placement.companies SET active=true,revision=revision+1,updated_at=now() WHERE id=company.id RETURNING * INTO company;
     END IF;
   ELSE
     SELECT * INTO company FROM placement.companies WHERE id=nullif(p->>'company_id','')::uuid;
   END IF;
   IF company.id IS NULL OR$b$],
    [$a$status=coalesce(nullif(p->>'status',''),drive.status),revision=revision+1,updated_at=now() WHERE id=target RETURNING to_jsonb(placement.drives.*) INTO result;$a$,
     $b$status=coalesce(nullif(p->>'status',''),drive.status),notify_via=coalesce(nullif(p->>'notify_via',''),drive.notify_via),revision=revision+1,updated_at=now() WHERE id=target RETURNING to_jsonb(placement.drives.*) INTO result;$b$],
    [$a$INSERT INTO placement.drives(job_category,$a$, $b$INSERT INTO placement.drives(notify_via,job_category,$b$],
    [$a$       VALUES(nullif(left(btrim(p->>'job_category'),100),''),$a$, $b$       VALUES(coalesce(nullif(p->>'notify_via',''),'both'),nullif(left(btrim(p->>'job_category'),100),''),$b$]];
BEGIN
  FOR i IN 1..array_length(edits,1) LOOP
    edits[i][1] := replace(edits[i][1], chr(13), ''); edits[i][2] := replace(edits[i][2], chr(13), '');
    IF (length(definition) - length(replace(definition, edits[i][1], ''))) / length(edits[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Expected text was not found exactly once in dsu_placement_mutate: %', edits[i][1];
    END IF;
    definition := replace(definition, edits[i][1], edits[i][2]);
  END LOOP;
  EXECUTE definition;
END
$migration$;

-- The drive a student notice is about, from its link (/student/placement?drive=<id>).
CREATE FUNCTION placement.notice_drive(href text) RETURNS uuid
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT substring(coalesce(href,'') FROM '[?&]drive=([0-9a-fA-F-]{36})')::uuid
$$;

-- Email follows the drive's channel. Notices not linked to a drive keep the
-- old rule (only the important ones are emailed). 'app' sends no email;
-- 'email' sends every notice of the drive by email and removes it from the
-- dashboard, unless no email could be queued (no address, or the student
-- turned placement emails off): then it stays in the dashboard.
CREATE OR REPLACE FUNCTION placement.queue_update_mail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE s record; channel text;
BEGIN
  SELECT d.notify_via INTO channel FROM placement.drives d WHERE d.id = placement.notice_drive(NEW.href);
  IF channel = 'app' THEN RETURN NULL; END IF;
  IF channel IS NULL AND NOT placement.mail_worthy(NEW.title) THEN RETURN NULL; END IF;
  SELECT st.id, split_part(btrim(coalesce(st.full_name, '')), ' ', 1) AS first_name,
         lower(btrim(coalesce(nullif(btrim(c.details->>'email'), ''), nullif(btrim(c.details->>'personalEmail'), '')))) AS email
    INTO s
    FROM erp.memberships m
    JOIN erp.students st ON st.id = m.student_id
    LEFT JOIN erp.contacts c ON c.student_id = st.id
   WHERE m.user_id = NEW.user_id AND m.role = 'student';
  IF s.id IS NULL OR s.email IS NULL OR s.email !~ '^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$' THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM student.mail_preferences p WHERE p.student_id = s.id AND NOT p.placement_updates) THEN RETURN NULL; END IF;
  INSERT INTO placement.update_mail(student_id, email, name, subject, body, href)
  VALUES (s.id, s.email, coalesce(s.first_name, ''), left(NEW.title, 180), coalesce(NEW.body, ''), NEW.href);
  IF channel = 'email' THEN DELETE FROM student.notifications WHERE id = NEW.id; END IF;
  RETURN NULL;
END $$;
