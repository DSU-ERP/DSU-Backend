-- Important placement updates are also emailed to the student:
-- shortlisted / not shortlisted / absent, selected, an offer (made, revoked,
-- expired, released), a round scheduled / moved / cancelled, and a drive
-- withdrawn or cancelled. Each in-app notice with one of those titles queues
-- one email to the student's address on record (institutional, else personal).
-- A student can turn these emails off (student.mail_preferences); the in-app
-- notice always stays. The API's mail sender delivers them before bulk
-- campaigns, and both share the same per-minute and per-day limits.

CREATE TABLE student.mail_preferences (
  student_id uuid PRIMARY KEY REFERENCES erp.students(id) ON DELETE CASCADE,
  placement_updates boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE student.mail_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON student.mail_preferences FROM PUBLIC, anon, authenticated;

CREATE TABLE placement.update_mail (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES erp.students(id) ON DELETE CASCADE,
  email text NOT NULL,
  name text NOT NULL DEFAULT '',
  subject text NOT NULL,
  body text NOT NULL,
  href text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX update_mail_due ON placement.update_mail (next_attempt_at) WHERE status = 'pending';
CREATE INDEX update_mail_claimed ON placement.update_mail (claimed_at) WHERE status IN ('sending','sent');
ALTER TABLE placement.update_mail ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.update_mail FROM PUBLIC, anon, authenticated;

-- Which notices are important enough to email (by their fixed title prefix).
CREATE FUNCTION placement.mail_worthy(title text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT title LIKE ANY (ARRAY[
    'Shortlisted for %', 'Not shortlisted after %', 'Marked absent for %', 'You have been selected%',
    'Offer from %', 'Offer revoked%', 'Offer expired%', 'Earlier offer released%',
    'Round scheduled%', 'Schedule changed%', 'Round schedule cancelled%',
    'Drive cancelled%', 'Drive withdrawn%'])
$$;

CREATE FUNCTION placement.queue_update_mail() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE s record;
BEGIN
  IF NOT placement.mail_worthy(NEW.title) THEN RETURN NULL; END IF;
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
  RETURN NULL;
END $$;
CREATE TRIGGER queue_update_mail AFTER INSERT ON student.notifications
  FOR EACH ROW EXECUTE FUNCTION placement.queue_update_mail();

-- Emails sent (or being sent) by both kinds of mail, for the shared limits.
CREATE FUNCTION placement.mail_room(batch integer, per_minute integer, per_day integer) RETURNS integer
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH day AS (SELECT date_trunc('day', now() + interval '5 hours 30 minutes') - interval '5 hours 30 minutes' AS start)
  SELECT least(
    batch,
    per_minute
      - (SELECT count(*) FROM placement.mail_recipients r WHERE r.status IN ('sending','sent') AND r.claimed_at > now() - interval '1 minute')
      - (SELECT count(*) FROM placement.update_mail u WHERE u.status IN ('sending','sent') AND u.claimed_at > now() - interval '1 minute'),
    per_day
      - (SELECT count(*) FROM placement.mail_recipients r, day WHERE (r.status = 'sent' AND r.sent_at >= day.start) OR r.status = 'sending')
      - (SELECT count(*) FROM placement.update_mail u, day WHERE (u.status = 'sent' AND u.sent_at >= day.start) OR u.status = 'sending'))::integer
$$;

CREATE FUNCTION placement.update_mail_claim(batch integer, per_minute integer, per_day integer)
RETURNS TABLE (id uuid, email text, name text, subject text, body text, href text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE room integer;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Worker only.';
  END IF;
  -- One lock for both kinds of mail, so the shared limits hold.
  PERFORM pg_advisory_xact_lock(hashtext('placement.mail_claim'));
  UPDATE placement.update_mail u SET status = 'pending', next_attempt_at = now()
   WHERE u.status = 'sending' AND u.claimed_at < now() - interval '15 minutes';
  DELETE FROM placement.update_mail u WHERE u.status IN ('sent','failed') AND u.created_at < now() - interval '90 days';
  room := placement.mail_room(batch, per_minute, per_day);
  IF room <= 0 THEN RETURN; END IF;
  RETURN QUERY
  WITH due AS (
    SELECT u.id FROM placement.update_mail u
     WHERE u.status = 'pending' AND u.next_attempt_at <= now()
     ORDER BY u.created_at, u.id LIMIT room FOR UPDATE SKIP LOCKED
  )
  UPDATE placement.update_mail u SET status = 'sending', claimed_at = now(), attempts = u.attempts + 1
    FROM due WHERE u.id = due.id
  RETURNING u.id, u.email, u.name, u.subject, u.body, u.href;
END $$;

CREATE FUNCTION placement.update_mail_result(target uuid, outcome text, message text DEFAULT NULL, delay interval DEFAULT interval '10 minutes')
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Worker only.';
  END IF;
  IF outcome NOT IN ('sent','retry','failed','deferred') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown outcome.';
  END IF;
  UPDATE placement.update_mail u SET
    status = CASE WHEN outcome = 'sent' THEN 'sent'
                  WHEN outcome = 'failed' OR (outcome = 'retry' AND u.attempts >= 3) THEN 'failed'
                  ELSE 'pending' END,
    sent_at = CASE WHEN outcome = 'sent' THEN now() END,
    attempts = CASE WHEN outcome = 'deferred' THEN greatest(u.attempts - 1, 0) ELSE u.attempts END,
    next_attempt_at = now() + delay,
    error = CASE WHEN outcome = 'sent' THEN NULL ELSE left(message, 300) END
  WHERE u.id = target AND u.status = 'sending';
END $$;

-- Bulk campaigns now count update emails too (same limits as before otherwise).
CREATE OR REPLACE FUNCTION placement.mail_claim(batch integer, per_minute integer, per_day integer)
RETURNS TABLE (campaign_id uuid, student_id uuid, email text, subject text, body text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  room integer;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Worker only.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('placement.mail_claim'));
  -- A worker that died mid-send leaves rows in 'sending': retry them later.
  UPDATE placement.mail_recipients r SET status = 'pending', next_attempt_at = now()
   WHERE r.status = 'sending' AND r.claimed_at < now() - interval '15 minutes';
  -- Drafts nobody confirmed are dropped after a week.
  DELETE FROM placement.mail_campaigns c WHERE c.status = 'draft' AND c.created_at < now() - interval '7 days';

  room := placement.mail_room(batch, per_minute, per_day);
  IF room <= 0 THEN RETURN; END IF;

  RETURN QUERY
  WITH due AS (
    SELECT r.campaign_id, r.student_id
    FROM placement.mail_recipients r
    JOIN placement.mail_campaigns c ON c.id = r.campaign_id AND c.status = 'sending'
    WHERE r.status = 'pending' AND r.next_attempt_at <= now()
    ORDER BY c.confirmed_at, r.usn, r.student_id
    LIMIT room
    FOR UPDATE OF r SKIP LOCKED
  ), claimed AS (
    UPDATE placement.mail_recipients r
       SET status = 'sending', claimed_at = now(), attempts = r.attempts + 1
      FROM due
     WHERE r.campaign_id = due.campaign_id AND r.student_id = due.student_id
    RETURNING r.campaign_id, r.student_id, r.email, r.name, r.usn
  )
  SELECT k.campaign_id, k.student_id, k.email,
         placement.mail_render(c.subject, k.name, k.usn),
         placement.mail_render(c.body, k.name, k.usn)
  FROM claimed k JOIN placement.mail_campaigns c ON c.id = k.campaign_id;
END $$;

-- The student's own switch.
CREATE FUNCTION student.placement_mail_setting(enabled boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE me uuid := erp.actor_student(); current boolean;
BEGIN
  IF me IS NULL THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only students have this setting.'; END IF;
  IF enabled IS NOT NULL THEN
    INSERT INTO student.mail_preferences(student_id, placement_updates) VALUES (me, enabled)
    ON CONFLICT (student_id) DO UPDATE SET placement_updates = EXCLUDED.placement_updates, updated_at = now();
  END IF;
  SELECT coalesce((SELECT p.placement_updates FROM student.mail_preferences p WHERE p.student_id = me), true) INTO current;
  RETURN jsonb_build_object('placementUpdates', current,
    'email', (SELECT CASE WHEN e IS NULL THEN NULL ELSE regexp_replace(e, '^(.).*(@.*)$', '\1***\2') END
                FROM (SELECT lower(btrim(coalesce(nullif(btrim(c.details->>'email'), ''), nullif(btrim(c.details->>'personalEmail'), '')))) e
                        FROM erp.contacts c WHERE c.student_id = me) x));
END $$;

REVOKE ALL ON FUNCTION placement.mail_worthy(text), placement.queue_update_mail(), placement.mail_room(integer, integer, integer),
  placement.update_mail_claim(integer, integer, integer), placement.update_mail_result(uuid, text, text, interval),
  student.placement_mail_setting(boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.update_mail_claim(integer, integer, integer), placement.update_mail_result(uuid, text, text, interval),
  student.placement_mail_setting(boolean), placement.mail_claim(integer, integer, integer) TO dsu_api;
