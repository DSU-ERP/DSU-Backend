-- 1. A round that nobody passed ends the drive: completing it closes the drive
--    (status 'completed'), so no later round can be scheduled. Students who sat
--    it were already told they were not selected, so closing sends no
--    "Drive updated" notice.
-- 2. Conducting a drive counts as outreach: a drive for a company with no
--    outreach record that academic year creates one for the company's owner
--    (or, for an unowned company, the officer who posted it), approached on the
--    day the drive was posted. The drive itself makes it count as converted
--    (outreach_effective), and no ownership is claimed by this record.
--    Officers no longer have to log a company they ran a drive for.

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

SELECT pg_temp.patch('placement.complete_round(uuid,integer)', ARRAY[
  [$a$  RETURN jsonb_build_object('round', round_no, 'completed', true);$a$,
   $b$  -- Nobody passed: the drive is over.
  IF NOT EXISTS (SELECT 1 FROM placement.round_results rr JOIN placement.registrations r ON r.id = rr.registration_id
                 WHERE r.drive_id = target AND rr.round_number = round_no AND rr.result = 'pass') THEN
    PERFORM set_config('placement.quiet_close', 'on', true);
    UPDATE placement.drives SET status = 'completed', updated_at = now() WHERE id = target AND status IN ('upcoming','ongoing');
    PERFORM set_config('placement.quiet_close', '', true);
    INSERT INTO placement.events(actor_id, action, drive_id, details)
    VALUES (actor, 'drive.close', target, jsonb_build_object('reason', 'nobody passed', 'round', round_no));
    RETURN jsonb_build_object('round', round_no, 'completed', true, 'closed', true);
  END IF;
  RETURN jsonb_build_object('round', round_no, 'completed', true, 'closed', false);$b$]]);

SELECT pg_temp.patch('placement.drive_published_notice()', ARRAY[
  [$a$  IF NEW.status IS DISTINCT FROM OLD.status THEN changed := array_append(changed, 'status (' || NEW.status || ')'); END IF;$a$,
   $b$  IF NEW.status IS DISTINCT FROM OLD.status AND coalesce(current_setting('placement.quiet_close', true), '') <> 'on' THEN
    changed := array_append(changed, 'status (' || NEW.status || ')');
  END IF;$b$]]);

-- Automatic records never acquire a company: drive_claim ignores them (an
-- officer converting one by hand still acquires, as before).
ALTER TABLE placement.outreach ADD COLUMN IF NOT EXISTS automatic boolean NOT NULL DEFAULT false;
SELECT pg_temp.patch('placement.drive_claim()', ARRAY[
  [$a$  WHERE company_id = NEW.company_id AND cohort_year = left(NEW.academic_year, 4)::int AND approached_on <= created_on;$a$,
   $b$  WHERE company_id = NEW.company_id AND cohort_year = left(NEW.academic_year, 4)::int AND approached_on <= created_on AND NOT automatic;$b$]]);

CREATE OR REPLACE FUNCTION placement.drive_auto_outreach() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE cohort integer; officer uuid; started date;
BEGIN
  IF NEW.status = 'cancelled' OR NEW.academic_year !~ '^\d{4}' THEN RETURN NULL; END IF;
  cohort := left(NEW.academic_year, 4)::integer;
  IF EXISTS (SELECT 1 FROM placement.outreach WHERE company_id = NEW.company_id AND cohort_year = cohort) THEN RETURN NULL; END IF;
  officer := coalesce((SELECT current_owner_id FROM placement.company_owners WHERE company_id = NEW.company_id),
    (SELECT user_id FROM placement.officers WHERE user_id = NEW.submitted_by));
  IF officer IS NULL THEN RETURN NULL; END IF;
  started := ((NEW.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date;
  INSERT INTO placement.outreach(company_id, officer_id, cohort_year, status, approached_on, notes, automatic)
  VALUES (NEW.company_id, officer, cohort, 'approached', started, 'Recorded automatically from the drive "' || left(NEW.title, 150) || '".', true)
  ON CONFLICT (company_id, cohort_year) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS drive_auto_outreach ON placement.drives;
CREATE TRIGGER drive_auto_outreach AFTER INSERT ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_auto_outreach();

-- Drives already posted by officers get the same record (oldest drive first).
DO $$
DECLARE d placement.drives; cohort integer; officer uuid; started date;
BEGIN
  FOR d IN SELECT * FROM placement.drives WHERE status <> 'cancelled' AND academic_year ~ '^\d{4}'
             AND submitted_by IN (SELECT user_id FROM placement.officers) ORDER BY created_at LOOP
    cohort := left(d.academic_year, 4)::integer;
    CONTINUE WHEN EXISTS (SELECT 1 FROM placement.outreach WHERE company_id = d.company_id AND cohort_year = cohort);
    officer := coalesce((SELECT current_owner_id FROM placement.company_owners WHERE company_id = d.company_id), d.submitted_by);
    started := ((d.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date;
    INSERT INTO placement.outreach(company_id, officer_id, cohort_year, status, approached_on, notes, automatic)
    VALUES (d.company_id, officer, cohort, 'approached', started, 'Recorded automatically from the drive "' || left(d.title, 150) || '".', true)
    ON CONFLICT (company_id, cohort_year) DO NOTHING;
  END LOOP;
END $$;
