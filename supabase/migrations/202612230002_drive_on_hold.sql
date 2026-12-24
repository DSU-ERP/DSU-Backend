-- Drives can be put on hold (decided 2026-12-23).
-- A pause marker beside the stored status, not a new status: a held drive is
-- still upcoming or ongoing underneath, so every rule that lists open drives
-- keeps working. While held, students still see the drive but cannot apply, and
-- rounds cannot be scheduled, recorded or completed. Applicants are told when
-- it is paused and when it resumes. Completing or cancelling clears the marker.
-- Offers wait too: none is made, answered or expired while the drive is held,
-- and the days on hold are added to each open offer's reply-by date.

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

ALTER TABLE placement.drives ADD COLUMN IF NOT EXISTS held_at timestamptz;
ALTER TABLE placement.drives DROP CONSTRAINT IF EXISTS drives_held_open;
ALTER TABLE placement.drives ADD CONSTRAINT drives_held_open CHECK (held_at IS NULL OR status IN ('upcoming','ongoing'));

-- The status officers and students read: in-progress, on-hold, completed, cancelled.
CREATE OR REPLACE FUNCTION placement.drive_state(status text, held_at timestamptz) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN held_at IS NOT NULL THEN 'on-hold' WHEN status IN ('upcoming','ongoing') THEN 'in-progress' ELSE status END
$$;
REVOKE ALL ON FUNCTION placement.drive_state(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.drive_state(text, timestamptz) TO dsu_api, dsu_placement, dsu_company;

CREATE OR REPLACE FUNCTION placement.drive_hold_clear() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.status NOT IN ('upcoming','ongoing') THEN NEW.held_at := NULL; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS drive_hold_clear ON placement.drives;
CREATE TRIGGER drive_hold_clear BEFORE UPDATE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_hold_clear();

-- Pausing is not a change to the drive's terms, so the Chief may pause a drive
-- of an owned company (as with cancelling) without the owner approving terms.
SELECT pg_temp.patch('placement.drive_material(placement.drives)', ARRAY[
  [$a$ARRAY['id', 'status', 'revision',$a$, $b$ARRAY['id', 'status', 'held_at', 'revision',$b$]]);

CREATE OR REPLACE FUNCTION placement.hold_drive(p jsonb, actor uuid, pause boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d placement.drives; company_name text; owner_id uuid; told integer := 0; r record;
  note text := left(btrim(coalesce(p->>'reason', '')), 500);
BEGIN
  PERFORM placement.assert_officer();
  SELECT * INTO d FROM placement.drives WHERE id = nullif(p->>'id', '')::uuid FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Drive not found.'; END IF;
  IF nullif(p->>'revision', '')::integer IS DISTINCT FROM d.revision THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'Drive changed. Reload before saving.';
  END IF;
  SELECT c.name, o.current_owner_id INTO company_name, owner_id
    FROM placement.companies c LEFT JOIN placement.company_owners o ON o.company_id = c.id WHERE c.id = d.company_id;
  IF owner_id IS NOT NULL AND actor <> owner_id AND NOT placement.is_chief(actor) THEN
    RAISE SQLSTATE 'PT403' USING HINT = 'OWNER_ONLY', MESSAGE = 'Only ' || coalesce(placement.officer_name(owner_id), 'the company owner')
      || ', who owns this company, or the Chief Placement Officer can ' || CASE WHEN pause THEN 'put this drive on hold.' ELSE 'resume this drive.' END;
  END IF;
  IF d.status NOT IN ('upcoming','ongoing') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is ' || d.status || ', so it cannot be put on hold or resumed.';
  END IF;
  IF pause AND NOT d.published THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is a draft. Students cannot see it, so there is nothing to put on hold.', HINT = 'DRAFT_DRIVE';
  END IF;
  IF pause = (d.held_at IS NOT NULL) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = CASE WHEN pause THEN 'This drive is already on hold.' ELSE 'This drive is not on hold.' END;
  END IF;
  UPDATE placement.drives SET held_at = CASE WHEN pause THEN now() END, revision = revision + 1, updated_at = now()
   WHERE id = d.id RETURNING * INTO d;
  -- 'placed' here means an offer the student has not answered yet.
  FOR r IN SELECT g.student_id, g.status = 'placed' AS has_offer FROM placement.registrations g
    WHERE g.drive_id = d.id AND (g.status IN ('registered','in-progress','selected') OR (g.status = 'placed' AND EXISTS (
      SELECT 1 FROM placement.offers o WHERE o.registration_id = g.id AND o.status = 'offered' AND o.respond_by IS NOT NULL))) LOOP
    told := told + coalesce(erp.notify_student(r.student_id,
      left(CASE WHEN pause THEN 'Drive on hold: ' ELSE 'Drive resumed: ' END || company_name || ', ' || d.title, 200),
      CASE WHEN r.has_offer AND pause THEN 'The placement office has paused this drive. Your offer stays open: you can answer it when the drive resumes, and the time on hold will be added to your reply-by date.'
           WHEN r.has_offer THEN 'This drive is running again, so you can answer your offer. Open it to see your new reply-by date.'
           WHEN pause THEN 'The placement office has paused this drive. Your application is safe. Any scheduled round will not take place until the drive resumes, and you will be told when it does.'
           ELSE 'This drive is running again. Open it to see where you stand; the placement office will confirm the next round.' END,
      '/student/placement?drive=' || d.id), 0);
  END LOOP;
  INSERT INTO placement.events(actor_id, action, resource_id, drive_id, details)
  VALUES (actor, CASE WHEN pause THEN 'drive.hold' ELSE 'drive.resume' END, d.id, d.id,
    jsonb_build_object('reason', nullif(note, ''), 'notified', told));
  RETURN to_jsonb(d) || jsonb_build_object('notified', told);
END $$;
REVOKE ALL ON FUNCTION placement.hold_drive(jsonb, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.hold_drive(jsonb, uuid, boolean) TO dsu_placement;

SELECT pg_temp.patch('public.dsu_placement_mutate(text,jsonb,uuid)', ARRAY[
  [$a$ WHEN 'drive.delete' THEN$a$,
   $b$ WHEN 'drive.hold','drive.resume' THEN
   result:=placement.hold_drive(p,actor,action='drive.hold');
 WHEN 'drive.delete' THEN$b$]]);

-- Nothing moves on a held drive, whoever records it: the office or the company.
CREATE OR REPLACE FUNCTION placement.refuse_when_held() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE target uuid; row_json jsonb := to_jsonb(NEW);
BEGIN
  target := coalesce((row_json->>'drive_id')::uuid,
    (SELECT r.drive_id FROM placement.registrations r WHERE r.id = (row_json->>'registration_id')::uuid));
  IF EXISTS (SELECT 1 FROM placement.drives d WHERE d.id = target AND d.held_at IS NOT NULL) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is on hold. It must be resumed first.', HINT = 'DRIVE_ON_HOLD';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS held_no_registrations ON placement.registrations;
CREATE TRIGGER held_no_registrations BEFORE INSERT ON placement.registrations FOR EACH ROW EXECUTE FUNCTION placement.refuse_when_held();
DROP TRIGGER IF EXISTS held_no_results ON placement.round_results;
CREATE TRIGGER held_no_results BEFORE INSERT ON placement.round_results FOR EACH ROW EXECUTE FUNCTION placement.refuse_when_held();
DROP TRIGGER IF EXISTS held_no_schedules ON placement.round_schedules;
CREATE TRIGGER held_no_schedules BEFORE INSERT OR UPDATE ON placement.round_schedules FOR EACH ROW EXECUTE FUNCTION placement.refuse_when_held();
DROP TRIGGER IF EXISTS held_no_completions ON placement.round_completions;
CREATE TRIGGER held_no_completions BEFORE INSERT ON placement.round_completions FOR EACH ROW EXECUTE FUNCTION placement.refuse_when_held();
DROP TRIGGER IF EXISTS held_no_round1 ON placement.round1_selected;
CREATE TRIGGER held_no_round1 BEFORE INSERT ON placement.round1_selected FOR EACH ROW EXECUTE FUNCTION placement.refuse_when_held();
-- An application on a held drive can be withdrawn, or lose its offer, but not move on or come back.
DROP TRIGGER IF EXISTS held_no_moves ON placement.registrations;
CREATE TRIGGER held_no_moves BEFORE UPDATE OF status ON placement.registrations FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'withdrawn' AND OLD.status <> 'placed')
  EXECUTE FUNCTION placement.refuse_when_held();

-- Offers wait while the drive is held, and get the time back when it ends.
CREATE OR REPLACE FUNCTION placement.held_offer_time() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE since date := (OLD.held_at AT TIME ZONE 'Asia/Kolkata')::date; days integer := (now() AT TIME ZONE 'Asia/Kolkata')::date - since;
BEGIN
  IF days > 0 THEN
    UPDATE placement.offers o SET respond_by = o.respond_by + days, revision = o.revision + 1, updated_at = now()
      FROM placement.registrations r
     WHERE r.id = o.registration_id AND r.drive_id = NEW.id AND o.status = 'offered' AND o.respond_by >= since;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION placement.held_offer_time() FROM PUBLIC;
DROP TRIGGER IF EXISTS held_offer_time ON placement.drives;
CREATE TRIGGER held_offer_time AFTER UPDATE ON placement.drives FOR EACH ROW
  WHEN (OLD.held_at IS NOT NULL AND NEW.held_at IS NULL AND NEW.status <> 'cancelled') EXECUTE FUNCTION placement.held_offer_time();
SELECT pg_temp.patch('placement.expire_offers()', ARRAY[
  [$a$WHERE status = 'offered' AND respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date$a$,
   $b$WHERE status = 'offered' AND respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date
              AND NOT EXISTS (SELECT 1 FROM placement.registrations g JOIN placement.drives h ON h.id = g.drive_id
                               WHERE g.id = registration_id AND h.held_at IS NOT NULL)$b$]]);
SELECT pg_temp.patch('student.respond_to_offer(uuid,text,integer)', ARRAY[
  [$a$  IF o.respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN$a$,
   $b$  IF EXISTS (SELECT 1 FROM placement.registrations g JOIN placement.drives h ON h.id = g.drive_id WHERE g.id = o.registration_id AND h.held_at IS NOT NULL) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is on hold. You can answer this offer when it resumes, and the time on hold will be added to your reply-by date.', HINT = 'DRIVE_ON_HOLD';
  END IF;
  IF o.respond_by < (now() AT TIME ZONE 'Asia/Kolkata')::date THEN$b$]]);
SELECT pg_temp.patch('student.placement_record()', ARRAY[
  [$a$coalesce(o.respond_by >= (now() AT TIME ZONE 'Asia/Kolkata')::date, false)) AS can_respond,$a$,
   $b$coalesce(o.respond_by >= (now() AT TIME ZONE 'Asia/Kolkata')::date, false) AND d.held_at IS NULL) AS can_respond,
      (d.held_at IS NOT NULL) AS on_hold,$b$]]);

-- Students: still visible, not open for applications.
SELECT pg_temp.patch('student.drive_eligibility(uuid)', ARRAY[
  [$a$coalesce(c.eligible,false) AND d.status IN ('upcoming','ongoing')$a$,
   $b$coalesce(c.eligible,false) AND d.held_at IS NULL AND d.status IN ('upcoming','ongoing')$b$],
  [$a$'code',code,$a$, $b$'code',CASE WHEN d.held_at IS NOT NULL THEN 'On hold' ELSE code END,$b$],
  [$a$'reason',coalesce($a$,
   $b$'reason',coalesce(CASE WHEN d.held_at IS NOT NULL THEN 'This drive is on hold. You can apply once the placement office resumes it.' END,$b$]]);

-- No "New drive for you" or "Close the drive" while paused; resuming tells newly eligible students.
SELECT pg_temp.patch('placement.notify_eligible_students(uuid)', ARRAY[
  [$a$IF NOT FOUND OR NOT d.published OR$a$, $b$IF NOT FOUND OR NOT d.published OR d.held_at IS NOT NULL OR$b$]]);
-- Pausing or resuming changes no criteria: nobody is told they stopped being eligible.
SELECT pg_temp.patch('placement.drive_published_notice()', ARRAY[
  [$a$IF NOT NEW.published THEN RETURN NULL; END IF;$a$,
   $b$IF NOT NEW.published THEN RETURN NULL; END IF;
  IF NEW.held_at IS DISTINCT FROM OLD.held_at AND NEW.status = OLD.status THEN RETURN NULL; END IF;$b$],
  [$a$WHERE n.drive_id = NEW.id AND NOT (n.student_id = ANY(eligible_ids))$a$,
   $b$WHERE n.drive_id = NEW.id AND now_open AND NOT (n.student_id = ANY(eligible_ids))$b$]]);
SELECT pg_temp.patch('placement.send_closing_reminders(date)', ARRAY[
  [$a$WHERE d.status IN ('upcoming','ongoing') AND d.drive_date$a$, $b$WHERE d.status IN ('upcoming','ongoing') AND d.held_at IS NULL AND d.drive_date$b$]]);
SELECT pg_temp.patch('placement.mail_worthy(text)', ARRAY[
  [$a$'Drive cancelled%',$a$, $b$'Drive cancelled%', 'Drive on hold%', 'Drive resumed%',$b$]]);

-- Officer reads: filter by the shown status, and why a drive is on hold.
SELECT pg_temp.patch('public.dsu_placement_read(text,jsonb)', ARRAY[
  [$a$WHEN 'current' THEN d.status IN ('upcoming','ongoing') ELSE$a$,
   $b$WHEN 'current' THEN d.status IN ('upcoming','ongoing')
      WHEN 'in-progress' THEN d.status IN ('upcoming','ongoing') AND d.held_at IS NULL
      WHEN 'on-hold' THEN d.held_at IS NOT NULL ELSE$b$],
  [$a$SELECT jsonb_build_object('drive',to_jsonb(selected),$a$,
   $b$SELECT jsonb_build_object('drive',to_jsonb(selected),
    'hold',CASE WHEN selected.held_at IS NOT NULL THEN (SELECT jsonb_build_object('since',selected.held_at,'by',placement.officer_name(e.actor_id),'reason',e.details->>'reason')
      FROM placement.events e WHERE e.drive_id=target AND e.action='drive.hold' ORDER BY e.id DESC LIMIT 1) END,$b$]]);
SELECT pg_temp.patch('placement.report(jsonb)', ARRAY[
  [$a$WHERE d.status=v.status))) FROM unnest(ARRAY['upcoming','ongoing','completed','cancelled'])$a$,
   $b$WHERE placement.drive_state(d.status,d.held_at)=v.status))) FROM unnest(ARRAY['in-progress','completed','on-hold','cancelled'])$b$]]);
