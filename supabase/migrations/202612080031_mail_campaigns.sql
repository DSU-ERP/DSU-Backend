-- Bulk email from FRIDAY ("mail all CSE 2026 students about the drive").
--
-- Flow: an officer's request becomes a DRAFT campaign whose recipient list is
-- frozen at once from structured filters, so the count the officer reviews is
-- exactly who receives it. Confirming (only by the officer who prepared it,
-- within 24 hours) starts sending and posts an in-app notice to every
-- recipient who has a student account. The API worker then sends one email per
-- student through the mail relay under a per-minute and a per-day cap that
-- the database enforces across every API instance. Any officer can stop a
-- campaign; unsent recipients are then cancelled.
--
-- Tables are reachable only through the SECURITY DEFINER functions below.

CREATE TABLE placement.mail_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 180),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 10000),
  filters jsonb NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sending','completed','stopped')),
  matched integer NOT NULL DEFAULT 0,
  no_email integer NOT NULL DEFAULT 0,
  duplicates integer NOT NULL DEFAULT 0,
  notified integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  finished_at timestamptz,
  stopped_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);
CREATE INDEX mail_campaigns_recent ON placement.mail_campaigns (created_at DESC);
CREATE INDEX mail_campaigns_sending ON placement.mail_campaigns (confirmed_at) WHERE status = 'sending';

CREATE TABLE placement.mail_recipients (
  campaign_id uuid NOT NULL REFERENCES placement.mail_campaigns(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES erp.students(id) ON DELETE CASCADE,
  email text NOT NULL,
  name text NOT NULL,
  usn text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed','skipped','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  error text,
  PRIMARY KEY (campaign_id, student_id)
);
CREATE UNIQUE INDEX mail_recipients_one_per_address ON placement.mail_recipients (campaign_id, email);
CREATE INDEX mail_recipients_due ON placement.mail_recipients (next_attempt_at) WHERE status = 'pending';
CREATE INDEX mail_recipients_sent_at ON placement.mail_recipients (sent_at) WHERE status = 'sent';
CREATE INDEX mail_recipients_claimed ON placement.mail_recipients (claimed_at) WHERE status IN ('sending','sent');

ALTER TABLE placement.mail_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.mail_recipients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.mail_campaigns, placement.mail_recipients FROM PUBLIC, anon, authenticated;

-- Students matching the filters, with the email on record (institutional,
-- else personal). Filters are ANDed; absent keys do not filter.
CREATE FUNCTION placement.mail_cohort(f jsonb)
RETURNS TABLE (student_id uuid, name text, usn text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT s.id, coalesce(s.full_name, ''), s.enrollment_no,
         lower(btrim(coalesce(nullif(btrim(c.details->>'email'), ''), nullif(btrim(c.details->>'personalEmail'), ''))))
  FROM erp.students s
  LEFT JOIN erp.academics a ON a.student_id = s.id
  LEFT JOIN erp.contacts c ON c.student_id = s.id
  WHERE (NOT f ? 'batches' OR s.source_batch = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'batches'))))
    AND (NOT f ? 'departments' OR upper(s.department_short_name) = ANY (ARRAY(SELECT upper(jsonb_array_elements_text(f->'departments')))))
    AND (NOT f ? 'usns' OR upper(s.enrollment_no) = ANY (ARRAY(SELECT upper(btrim(jsonb_array_elements_text(f->'usns'))))))
    AND (NOT f ? 'gender' OR f->>'gender' = CASE
          WHEN c.details->>'gender' IN ('M','Male') THEN 'male'
          WHEN c.details->>'gender' IN ('F','Female') THEN 'female'
          WHEN nullif(c.details->>'gender','') IS NULL THEN NULL
          ELSE 'other' END)
    AND (NOT f ? 'min_cgpa' OR a.cgpa >= (f->>'min_cgpa')::numeric)
    AND (NOT f ? 'max_backlogs' OR coalesce(a.current_backlog, 0) <= (f->>'max_backlogs')::integer)
    AND (NOT f ? 'placement_eligible' OR coalesce(erp.placement_eligible(a.cgpa), false) = (f->>'placement_eligible')::boolean)
    AND (NOT f ? 'placed' OR EXISTS (
          SELECT 1 FROM placement.offers o JOIN placement.registrations r ON r.id = o.registration_id
          WHERE r.student_id = s.id AND o.status IN ('offered','accepted')) = (f->>'placed')::boolean)
    AND (NOT f ? 'drive_id' OR EXISTS (
          SELECT 1 FROM placement.registrations r
          WHERE r.student_id = s.id AND r.drive_id = (f->>'drive_id')::uuid
            AND (NOT f ? 'registration_statuses'
                 OR r.status = ANY (ARRAY(SELECT jsonb_array_elements_text(f->'registration_statuses'))))))
$$;

-- {name}, {first_name} and {usn} placeholders, filled per student.
CREATE FUNCTION placement.mail_render(t text, name text, usn text) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT replace(replace(replace(t,
    '{first_name}', initcap(split_part(btrim(coalesce(name, '')), ' ', 1))),
    '{name}', initcap(btrim(coalesce(name, '')))),
    '{usn}', coalesce(usn, ''))
$$;

-- One campaign as the officer sees it.
CREATE FUNCTION placement.mail_campaign_view(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', c.id, 'status', c.status, 'subject', c.subject, 'body', c.body, 'filters', c.filters,
    'created_at', c.created_at, 'confirmed_at', c.confirmed_at, 'finished_at', c.finished_at,
    'expires_at', CASE WHEN c.status = 'draft' THEN c.created_at + interval '24 hours' END,
    'mine', c.created_by = erp.actor_id(),
    'matched', c.matched, 'no_email', c.no_email, 'duplicates', c.duplicates, 'notified', c.notified,
    'recipients', count(r.student_id) FILTER (WHERE r.status <> 'skipped'),
    'pending', count(r.student_id) FILTER (WHERE r.status IN ('pending','sending')),
    'sent', count(r.student_id) FILTER (WHERE r.status = 'sent'),
    'failed', count(r.student_id) FILTER (WHERE r.status = 'failed'),
    'skipped', count(r.student_id) FILTER (WHERE r.status = 'skipped'),
    'cancelled', count(r.student_id) FILTER (WHERE r.status = 'cancelled'))
  FROM placement.mail_campaigns c
  LEFT JOIN placement.mail_recipients r ON r.campaign_id = c.id
  WHERE c.id = target
  GROUP BY c.id
$$;

-- A draft as the officer reviews it: the campaign plus the first recipients
-- and the recipients per batch and department.
CREATE FUNCTION placement.mail_campaign_preview(target uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT placement.mail_campaign_view(target) || jsonb_build_object(
    'sample', (SELECT coalesce(jsonb_agg(x ORDER BY x->>'name', x->>'usn'), '[]') FROM (
       SELECT jsonb_build_object('name', r.name, 'usn', r.usn, 'email', r.email) x
       FROM placement.mail_recipients r WHERE r.campaign_id = target AND r.status = 'pending'
       ORDER BY r.name, r.usn LIMIT 5) s),
    'groups', (SELECT coalesce(jsonb_agg(g ORDER BY (g->>'count')::int DESC, g->>'batch', g->>'department'), '[]') FROM (
       SELECT jsonb_build_object('batch', s.source_batch, 'department', s.department_short_name, 'count', count(*)) g
       FROM placement.mail_recipients r JOIN erp.students s ON s.id = r.student_id
       WHERE r.campaign_id = target AND r.status = 'pending'
       GROUP BY s.source_batch, s.department_short_name
       ORDER BY count(*) DESC LIMIT 12) x))
$$;

CREATE FUNCTION placement.mail_require_officer() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF erp.actor_id() IS NULL THEN RAISE SQLSTATE 'PT401' USING MESSAGE = 'Sign in to continue.'; END IF;
  IF placement.officer_access() IS NULL THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Placement Officer access is required.';
  END IF;
  RETURN erp.actor_id();
END $$;

-- Draft: freeze the recipients and return what the officer must review.
CREATE FUNCTION placement.mail_campaign_create(subject text, body text, filters jsonb, max_recipients integer DEFAULT 2000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := placement.mail_require_officer();
  campaign uuid;
  total integer; valid integer; kept integer; due integer;
BEGIN
  IF NOT (filters ?| ARRAY['batches','departments','usns','drive_id']) THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose who receives the email: a batch, departments, a drive or a list of USNs.';
  END IF;
  IF filters ? 'drive_id' AND NOT EXISTS (SELECT 1 FROM placement.drives WHERE id = (filters->>'drive_id')::uuid) THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'That drive was not found.';
  END IF;
  IF (SELECT count(*) FROM placement.mail_campaigns
       WHERE created_by = actor AND created_at > now() - interval '1 hour') >= 20 THEN
    RAISE SQLSTATE 'PT429' USING MESSAGE = 'You prepared 20 bulk emails in the last hour. Wait a little before preparing another.';
  END IF;

  INSERT INTO placement.mail_campaigns (created_by, subject, body, filters)
  VALUES (actor, subject, body, filters) RETURNING id INTO campaign;

  WITH cohort AS (SELECT * FROM placement.mail_cohort(filters)),
  usable AS (
    SELECT * FROM cohort WHERE email ~ '^[^@[:space:]<>,;"]+@[^@[:space:]<>,;"]+\.[^@[:space:]<>,;"]+$'),
  added AS (
    INSERT INTO placement.mail_recipients (campaign_id, student_id, email, name, usn, status)
    SELECT campaign, t.student_id, t.email, t.name, t.usn,
           CASE WHEN t.email ~ '@(example\.(com|org|net)|([^@]+\.)?(invalid|test|local|localhost|example))$'
                THEN 'skipped' ELSE 'pending' END
    FROM (SELECT DISTINCT ON (u.email) * FROM usable u ORDER BY u.email, u.usn, u.student_id) t
    RETURNING status)
  SELECT (SELECT count(*) FROM cohort), (SELECT count(*) FROM usable),
         (SELECT count(*) FROM added), (SELECT count(*) FROM added WHERE status = 'pending')
    INTO total, valid, kept, due;

  IF total = 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'No students match these filters. Check the batch and department names.';
  END IF;
  IF due = 0 THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = format('%s students match, but none has a usable email address on record.', total);
  END IF;
  IF due > max_recipients THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = format(
      '%s students match. One bulk email can reach at most %s students: narrow the filters (for example by department) and send it in parts.',
      due, max_recipients);
  END IF;

  UPDATE placement.mail_campaigns
     SET matched = total, no_email = total - valid, duplicates = valid - kept
   WHERE id = campaign;
  INSERT INTO placement.events (actor_id, action, resource_id, details)
  VALUES (actor, 'mail.draft', campaign, jsonb_build_object('recipients', due, 'filters', filters));

  RETURN placement.mail_campaign_preview(campaign);
END $$;

-- Confirm: start sending. Repeating a confirm returns the campaign unchanged.
CREATE FUNCTION placement.mail_campaign_confirm(target uuid, max_active integer DEFAULT 3)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := placement.mail_require_officer();
  c placement.mail_campaigns;
  posted integer;
BEGIN
  SELECT * INTO c FROM placement.mail_campaigns WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That bulk email was not found.'; END IF;
  IF c.status <> 'draft' THEN
    IF c.status = 'stopped' AND c.confirmed_at IS NULL THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'This draft was discarded. Ask FRIDAY to prepare it again.';
    END IF;
    RETURN placement.mail_campaign_view(target);
  END IF;
  IF c.created_by <> actor THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the officer who prepared this email can send it.';
  END IF;
  IF c.created_at < now() - interval '24 hours' THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This draft is more than 24 hours old. Ask FRIDAY to prepare it again so the recipient list is current.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('placement.mail_campaign_confirm'));
  IF (SELECT count(*) FROM placement.mail_campaigns WHERE status = 'sending') >= max_active THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = format(
      '%s bulk emails are already sending. Wait for one to finish or stop one, then send this again.', max_active);
  END IF;

  UPDATE placement.mail_campaigns SET status = 'sending', confirmed_at = now() WHERE id = target;
  UPDATE placement.mail_recipients SET next_attempt_at = now() WHERE campaign_id = target AND status = 'pending';

  -- In-app notice for every recipient with a student account, sent at once.
  WITH sent AS (
    INSERT INTO student.notifications (user_id, title, body, href)
    SELECT m.user_id,
           left(placement.mail_render(c.subject, r.name, r.usn), 200),
           left(placement.mail_render(c.body, r.name, r.usn), 1000),
           NULL
    FROM placement.mail_recipients r
    JOIN erp.memberships m ON m.student_id = r.student_id AND m.role = 'student'
    WHERE r.campaign_id = target AND r.status IN ('pending','skipped')
    RETURNING 1)
  SELECT count(*) INTO posted FROM sent;
  UPDATE placement.mail_campaigns SET notified = posted WHERE id = target;

  INSERT INTO placement.events (actor_id, action, resource_id, details)
  VALUES (actor, 'mail.confirm', target, jsonb_build_object('notified', posted));
  RETURN placement.mail_campaign_view(target);
END $$;

-- Stop a sending campaign (unsent recipients are cancelled) or discard a draft.
CREATE FUNCTION placement.mail_campaign_stop(target uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  actor uuid := placement.mail_require_officer();
  c placement.mail_campaigns;
  cancelled integer;
BEGIN
  SELECT * INTO c FROM placement.mail_campaigns WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That bulk email was not found.'; END IF;
  IF c.status IN ('completed','stopped') THEN RETURN placement.mail_campaign_view(target); END IF;
  UPDATE placement.mail_recipients SET status = 'cancelled', error = NULL
   WHERE campaign_id = target AND status = 'pending';
  GET DIAGNOSTICS cancelled = ROW_COUNT;
  UPDATE placement.mail_campaigns SET status = 'stopped', finished_at = now(), stopped_by = actor WHERE id = target;
  INSERT INTO placement.events (actor_id, action, resource_id, details)
  VALUES (actor, CASE WHEN c.status = 'draft' THEN 'mail.discard' ELSE 'mail.stop' END, target,
          jsonb_build_object('cancelled', cancelled));
  RETURN placement.mail_campaign_view(target);
END $$;

CREATE FUNCTION placement.mail_campaign_get(target uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  PERFORM placement.mail_require_officer();
  result := placement.mail_campaign_view(target);
  IF result->>'status' = 'draft' THEN result := placement.mail_campaign_preview(target); END IF;
  IF result IS NULL THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That bulk email was not found.'; END IF;
  RETURN result;
END $$;

-- Recent campaigns (drafts that were never confirmed are left out).
CREATE FUNCTION placement.mail_campaign_list(max_rows integer DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM placement.mail_require_officer();
  RETURN (SELECT coalesce(jsonb_agg(placement.mail_campaign_view(c.id) ORDER BY c.created_at DESC), '[]')
          FROM (SELECT id, created_at FROM placement.mail_campaigns
                 WHERE status <> 'draft' AND confirmed_at IS NOT NULL
                 ORDER BY created_at DESC LIMIT least(greatest(max_rows, 1), 100)) c);
END $$;

-- Worker only: hand out due recipients within the caps, with the subject and
-- body already filled in. Serialized so two API instances never overshoot.
CREATE FUNCTION placement.mail_claim(batch integer, per_minute integer, per_day integer)
RETURNS TABLE (campaign_id uuid, student_id uuid, email text, subject text, body text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  day_start timestamptz := date_trunc('day', now() + interval '5 hours 30 minutes') - interval '5 hours 30 minutes';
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

  room := least(
    batch,
    per_minute - (SELECT count(*) FROM placement.mail_recipients r
                   WHERE r.status IN ('sending','sent') AND r.claimed_at > now() - interval '1 minute'),
    per_day - (SELECT count(*) FROM placement.mail_recipients r
                WHERE (r.status = 'sent' AND r.sent_at >= day_start) OR r.status = 'sending'));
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

-- Worker only: record one delivery outcome.
--   sent     accepted by the relay
--   retry    temporary failure: try again after `delay` unless 3 attempts are used
--   failed   permanent rejection (for example, the mailbox does not exist)
--   deferred every provider is at its daily limit: try again after `delay`
--            without using an attempt
CREATE FUNCTION placement.mail_result(target uuid, student uuid, outcome text, message text DEFAULT NULL, delay interval DEFAULT interval '5 minutes')
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c placement.mail_campaigns;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Worker only.';
  END IF;
  IF outcome NOT IN ('sent','retry','failed','deferred') THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Unknown outcome.';
  END IF;
  UPDATE placement.mail_recipients r SET
    status = CASE
      WHEN outcome = 'sent' THEN 'sent'
      WHEN outcome = 'failed' OR (outcome = 'retry' AND r.attempts >= 3) THEN 'failed'
      WHEN c2.status = 'sending' THEN 'pending'
      ELSE 'cancelled' END,
    sent_at = CASE WHEN outcome = 'sent' THEN now() END,
    attempts = CASE WHEN outcome = 'deferred' THEN greatest(r.attempts - 1, 0) ELSE r.attempts END,
    next_attempt_at = now() + delay,
    error = CASE WHEN outcome = 'sent' THEN NULL ELSE left(message, 300) END
  FROM placement.mail_campaigns c2
  WHERE c2.id = r.campaign_id AND r.campaign_id = target AND r.student_id = student AND r.status = 'sending';

  SELECT * INTO c FROM placement.mail_campaigns WHERE id = target FOR UPDATE;
  IF c.status = 'sending' AND NOT EXISTS (
       SELECT 1 FROM placement.mail_recipients r
       WHERE r.campaign_id = target AND r.status IN ('pending','sending')) THEN
    UPDATE placement.mail_campaigns SET status = 'completed', finished_at = now() WHERE id = target;
    INSERT INTO placement.events (actor_id, action, resource_id, details)
    SELECT c.created_by, 'mail.completed', target,
           jsonb_build_object('sent', count(*) FILTER (WHERE r.status = 'sent'),
                              'failed', count(*) FILTER (WHERE r.status = 'failed'))
    FROM placement.mail_recipients r WHERE r.campaign_id = target;
    INSERT INTO erp.notifications (recipient, audience, kind, title, body, entity_type, entity_id)
    SELECT c.created_by, 'officer', 'mail.completed',
           left('Bulk email sent: ' || c.subject, 200),
           format('%s delivered to the mail provider, %s failed.',
                  count(*) FILTER (WHERE r.status = 'sent'), count(*) FILTER (WHERE r.status = 'failed')),
           'mail_campaign', target
    FROM placement.mail_recipients r WHERE r.campaign_id = target
    HAVING EXISTS (SELECT 1 FROM placement.officers o WHERE o.user_id = c.created_by);
  END IF;
END $$;

REVOKE ALL ON FUNCTION placement.mail_cohort(jsonb), placement.mail_render(text, text, text),
  placement.mail_campaign_view(uuid), placement.mail_campaign_preview(uuid), placement.mail_require_officer(),
  placement.mail_campaign_create(text, text, jsonb, integer), placement.mail_campaign_confirm(uuid, integer),
  placement.mail_campaign_stop(uuid), placement.mail_campaign_get(uuid), placement.mail_campaign_list(integer),
  placement.mail_claim(integer, integer, integer), placement.mail_result(uuid, uuid, text, text, interval)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  placement.mail_campaign_create(text, text, jsonb, integer), placement.mail_campaign_confirm(uuid, integer),
  placement.mail_campaign_stop(uuid), placement.mail_campaign_get(uuid), placement.mail_campaign_list(integer),
  placement.mail_claim(integer, integer, integer), placement.mail_result(uuid, uuid, text, text, interval)
  TO dsu_api;
