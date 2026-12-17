-- Drives close on time:
--   * A drive with a drive date but no registration deadline closes registration
--     on the drive date (the deadline defaults to it). Drives already saved that
--     way get the same deadline, without telling students (it is not a change for them).
--   * The officer responsible for a drive whose date has passed but which is still
--     Upcoming or Ongoing is reminded in the bell to mark it Completed (or cancel
--     it): the company owner, else the officer who posted it, else the Chief.
--     First reminder two days after the drive date, then weekly. Status itself
--     only changes by hand.

CREATE FUNCTION placement.drive_default_deadline() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.registration_deadline IS NULL AND NEW.drive_date IS NOT NULL THEN
    NEW.registration_deadline := NEW.drive_date;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER drive_default_deadline BEFORE INSERT OR UPDATE OF registration_deadline, drive_date ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_default_deadline();

ALTER TABLE placement.drives DISABLE TRIGGER drive_published_notice;
UPDATE placement.drives SET registration_deadline = drive_date WHERE registration_deadline IS NULL AND drive_date IS NOT NULL;
ALTER TABLE placement.drives ENABLE TRIGGER drive_published_notice;

CREATE TABLE placement.drive_close_reminders (
  drive_id uuid PRIMARY KEY REFERENCES placement.drives(id) ON DELETE CASCADE,
  officer_id uuid NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON placement.drive_close_reminders FROM PUBLIC, anon, authenticated;

CREATE FUNCTION placement.send_closing_reminders(p_today date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE sent integer := 0; r record; who uuid;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Reminders are sent by the worker only.';
  END IF;
  FOR r IN
    SELECT d.id, d.title, d.drive_date, d.submitted_by, c.name AS company, o.current_owner_id
      FROM placement.drives d JOIN placement.companies c ON c.id = d.company_id
      LEFT JOIN placement.company_owners o ON o.company_id = d.company_id
     WHERE d.status IN ('upcoming','ongoing') AND d.drive_date <= p_today - 2
       AND NOT EXISTS (SELECT 1 FROM placement.drive_close_reminders x WHERE x.drive_id = d.id AND x.sent_at > now() - interval '6 days 12 hours')
  LOOP
    who := coalesce(
      (SELECT user_id FROM placement.officers WHERE user_id = r.current_owner_id AND active),
      (SELECT user_id FROM placement.officers WHERE user_id = r.submitted_by AND active),
      (SELECT user_id FROM placement.officers WHERE active AND NOT hidden AND access = 'full' ORDER BY created_at LIMIT 1));
    CONTINUE WHEN who IS NULL;
    INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
    VALUES (who, 'officer', 'drive_close_reminder',
      left('Close the drive: ' || r.company || ', ' || r.title, 200),
      'The drive date (' || to_char(r.drive_date, 'DD Mon YYYY') || ') has passed and the drive is still open. Record the remaining results and offers, then mark it Completed.',
      '/placement/drives/' || r.id, 'drive', r.id);
    INSERT INTO placement.drive_close_reminders(drive_id, officer_id) VALUES (r.id, who)
      ON CONFLICT (drive_id) DO UPDATE SET officer_id = EXCLUDED.officer_id, sent_at = now();
    sent := sent + 1;
  END LOOP;
  RETURN sent;
END $$;
REVOKE ALL ON FUNCTION placement.send_closing_reminders(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.send_closing_reminders(date) TO dsu_api;
