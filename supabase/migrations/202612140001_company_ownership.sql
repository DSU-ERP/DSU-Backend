-- Permanent company ownership, lead attribution and owner approval.
--
-- * The officer whose outreach first turns a company converted (marked
--   converted, or the first drive for that company in the outreach cohort)
--   becomes its permanent owner. Ownership never resets with a new season.
-- * Only the current owner may publish drives for the company, change a live
--   drive's material details, or edit the company. Every other officer sends a
--   publish request; publishing waits until the owner approves it.
-- * Nobody can override the owner: there is no admin, Chief or worker path.
--   The only change of owner is a hand-over that the owner offers and the
--   receiving officer accepts. The original acquisition (who, when, which
--   cohort) never changes and keeps the credit.
-- * Rules live in triggers on companies, drives and outreach, so they apply
--   to every writer: the officer actions, approved company-portal requests,
--   imports, workers and FRIDAY.
-- * ownership_events is append-only: triggers refuse UPDATE, DELETE and
--   TRUNCATE.
-- Existing companies start unowned (decision of 2026-12-14).

-- ---------------------------------------------------------------------------
-- 1. Company identity: normalised name, official domain, former names.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.company_name_key(n text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT nullif(lower(regexp_replace(normalize(coalesce(n, ''), NFKC), '[^[:alnum:]]+', '', 'g')), '')
$$;

-- The registrable host of a website, without scheme, www. and path. Shared
-- hosts (job boards, social sites, form and link services) identify nobody.
CREATE FUNCTION placement.company_domain(w text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN h IS NULL OR h !~ '\.' OR h ~ '(^|\.)(linkedin\.com|naukri\.com|indeed\.com|glassdoor\.com|google\.com|forms\.gle|goo\.gl|bit\.ly|tinyurl\.com|facebook\.com|instagram\.com|twitter\.com|x\.com|youtube\.com|github\.com|gmail\.com|outlook\.com|yahoo\.com|unstop\.com|internshala\.com|wellfound\.com|angel\.co|notion\.site|wixsite\.com|blogspot\.com|wordpress\.com|medium\.com|lnkd\.in)$'
    THEN NULL ELSE h END
  FROM (SELECT nullif(regexp_replace(regexp_replace(lower(btrim(coalesce(w, ''))), '^[a-z][a-z0-9+.-]*://', ''), '^www\.|[/:?#].*$', '', 'g'), '') AS h) x
$$;

ALTER TABLE placement.companies ADD COLUMN name_key text, ADD COLUMN domain text;
UPDATE placement.companies SET name_key = placement.company_name_key(name), domain = placement.company_domain(website);
-- Not unique: existing duplicates must not break the migration. New
-- duplicates are refused by the identity trigger below.
CREATE INDEX placement_company_name_key ON placement.companies (name_key);
CREATE INDEX placement_company_domain ON placement.companies (domain) WHERE domain IS NOT NULL;

CREATE TABLE placement.company_aliases (
  company_id uuid NOT NULL REFERENCES placement.companies(id) ON DELETE CASCADE,
  name_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, name_key)
);
CREATE INDEX placement_company_alias_key ON placement.company_aliases (name_key);

-- ---------------------------------------------------------------------------
-- 2. Owners, events, requests, hand-overs.
-- ---------------------------------------------------------------------------
CREATE TABLE placement.company_owners (
  -- No cascade: a company with an owner cannot be deleted.
  company_id uuid PRIMARY KEY REFERENCES placement.companies(id),
  original_owner_id uuid NOT NULL,
  current_owner_id uuid NOT NULL,
  acquired_on date NOT NULL,
  acquired_cohort integer NOT NULL CHECK (acquired_cohort BETWEEN 2000 AND 2100),
  source_outreach_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_owners_current ON placement.company_owners (current_owner_id);
CREATE INDEX company_owners_original ON placement.company_owners (original_owner_id);

CREATE TABLE placement.ownership_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id uuid NOT NULL,
  request_id uuid,
  kind text NOT NULL CHECK (kind IN (
    'acquired', 'handover_offered', 'handover_accepted', 'handover_declined', 'handover_cancelled',
    'request_submitted', 'request_resubmitted', 'request_changes', 'request_approved', 'request_rejected',
    'request_withdrawn', 'request_superseded', 'reminded', 'delayed_notice',
    'duplicate_blocked', 'outreach_blocked', 'publish_blocked')),
  actor_id uuid,
  officer_id uuid,
  details jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ownership_events_company ON placement.ownership_events (company_id, id DESC);
CREATE INDEX ownership_events_request ON placement.ownership_events (request_id, id) WHERE request_id IS NOT NULL;

CREATE TABLE placement.publish_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES placement.companies(id),
  kind text NOT NULL CHECK (kind IN ('drive', 'drive_change', 'company_update')),
  drive_id uuid REFERENCES placement.drives(id) ON DELETE SET NULL,
  company_request_id uuid REFERENCES company.drive_requests(id) ON DELETE SET NULL,
  requester_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'changes_requested', 'approved', 'rejected', 'withdrawn', 'superseded')),
  summary jsonb NOT NULL,
  changes jsonb,
  base_hash text NOT NULL,
  note text CHECK (length(note) <= 2000),
  decided_by uuid,
  decided_at timestamptz,
  comment text CHECK (length(comment) <= 2000),
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX publish_requests_open_drive ON placement.publish_requests (drive_id, kind)
  WHERE status = 'pending' AND drive_id IS NOT NULL;
CREATE INDEX publish_requests_company ON placement.publish_requests (company_id, created_at DESC);
CREATE INDEX publish_requests_requester ON placement.publish_requests (requester_id, created_at DESC);
CREATE INDEX publish_requests_pending ON placement.publish_requests (created_at) WHERE status = 'pending';

CREATE TABLE placement.ownership_handovers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES placement.companies(id),
  from_officer uuid NOT NULL,
  to_officer uuid NOT NULL CHECK (to_officer <> from_officer),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  note text CHECK (length(note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE UNIQUE INDEX ownership_handovers_open ON placement.ownership_handovers (company_id) WHERE status = 'pending';

ALTER TABLE placement.drives
  ADD COLUMN lead_owner_id uuid,
  ADD COLUMN submitted_by uuid,
  ADD COLUMN approved_by uuid,
  ADD COLUMN approval_request_id uuid;

-- Drive columns that are not material: changing them never needs approval.
-- Every other column (including ones added later) is material by default.
CREATE FUNCTION placement.drive_material(d placement.drives) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT to_jsonb(d) - ARRAY['id', 'status', 'revision', 'created_at', 'updated_at', 'published', 'audience_mode',
    'applicants_released_at', 'applicants_released_by', 'original_pdf_url', 'origin',
    'lead_owner_id', 'submitted_by', 'approved_by', 'approval_request_id']
$$;

-- Company columns an approved company update may change.
CREATE FUNCTION placement.company_material(c placement.companies) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT jsonb_build_object('name', c.name, 'short_name', c.short_name, 'industry', c.industry, 'website', c.website,
    'hr_name', c.hr_name, 'hr_email', c.hr_email, 'hr_phone', c.hr_phone, 'about', c.about, 'headquarters', c.headquarters,
    'hiring_roles', c.hiring_roles, 'job_categories', to_jsonb(c.job_categories), 'drive_defaults', c.drive_defaults, 'active', c.active)
$$;

CREATE FUNCTION placement.officer_name(who uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), nullif(btrim(u.raw_user_meta_data->>'name'), ''),
           nullif(split_part(coalesce(u.email, ''), '@', 1), ''), 'Officer')
  FROM (SELECT who AS id) x LEFT JOIN auth.users u ON u.id = x.id
  WHERE who IS NOT NULL
$$;

-- "Owned by Asha Rao since 12 Jan 2026 (2026-27)"
CREATE FUNCTION placement.owner_summary(target uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT 'Owned by ' || placement.officer_name(o.current_owner_id)
    || CASE WHEN o.current_owner_id <> o.original_owner_id
            THEN ' (originally acquired by ' || placement.officer_name(o.original_owner_id) || ')' ELSE '' END
    || ' since ' || to_char(o.acquired_on, 'DD Mon YYYY')
    || ' (' || o.acquired_cohort || '-' || right((o.acquired_cohort + 1)::text, 2) || ', ' || (o.acquired_cohort + 1) || ' batch)'
  FROM placement.company_owners o WHERE o.company_id = target
$$;

-- ---------------------------------------------------------------------------
-- 3. Guards.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.refuse_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE SQLSTATE 'PT403' USING MESSAGE = 'Ownership history cannot be changed or deleted.', HINT = 'HISTORY_LOCKED';
END $$;
CREATE TRIGGER ownership_events_append_only BEFORE UPDATE OR DELETE ON placement.ownership_events
  FOR EACH ROW EXECUTE FUNCTION placement.refuse_change();
CREATE TRIGGER ownership_events_no_truncate BEFORE TRUNCATE ON placement.ownership_events
  FOR EACH STATEMENT EXECUTE FUNCTION placement.refuse_change();
CREATE TRIGGER company_owners_no_delete BEFORE DELETE ON placement.company_owners
  FOR EACH ROW EXECUTE FUNCTION placement.refuse_change();
CREATE TRIGGER company_owners_no_truncate BEFORE TRUNCATE ON placement.company_owners
  FOR EACH STATEMENT EXECUTE FUNCTION placement.refuse_change();

-- Only the hand-over function may change current_owner_id; nothing else changes.
CREATE FUNCTION placement.company_owner_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.original_owner_id IS DISTINCT FROM OLD.original_owner_id
     OR NEW.acquired_on IS DISTINCT FROM OLD.acquired_on OR NEW.acquired_cohort IS DISTINCT FROM OLD.acquired_cohort
     OR NEW.source_outreach_id IS DISTINCT FROM OLD.source_outreach_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'The original acquisition of a company cannot be changed.', HINT = 'OWNERSHIP_LOCKED';
  END IF;
  IF NEW.current_owner_id IS DISTINCT FROM OLD.current_owner_id
     AND coalesce(current_setting('placement.handover', true), '') <> OLD.company_id::text || ':' || NEW.current_owner_id::text THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the owner can hand a company over, and the other officer must accept.', HINT = 'OWNERSHIP_LOCKED';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_owner_guard BEFORE UPDATE ON placement.company_owners
  FOR EACH ROW EXECUTE FUNCTION placement.company_owner_guard();

-- Duplicate detection (name key, former names, domain) and owner-only edits.
CREATE FUNCTION placement.company_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  other record;
  own placement.company_owners;
  who uuid := placement.actor();
  name_changed boolean;
  domain_changed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM placement.company_owners WHERE company_id = OLD.id) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = OLD.name || ' has a permanent owner, so it cannot be deleted. Its owner can deactivate it instead.',
        HINT = 'OWNERSHIP_LOCKED';
    END IF;
    RETURN OLD;
  END IF;

  NEW.name_key := placement.company_name_key(NEW.name);
  NEW.domain := placement.company_domain(NEW.website);

  IF TG_OP = 'UPDATE' THEN
    SELECT * INTO own FROM placement.company_owners WHERE company_id = OLD.id;
    IF FOUND AND who IS DISTINCT FROM own.current_owner_id
       AND placement.company_material(NEW) IS DISTINCT FROM placement.company_material(OLD) THEN
      RAISE SQLSTATE 'PT409' USING
        MESSAGE = OLD.name || ' is owned by ' || placement.officer_name(own.current_owner_id) || '. Send them a company update request instead.',
        HINT = 'APPROVAL_REQUIRED', DETAIL = OLD.id::text;
    END IF;
  END IF;

  name_changed := NEW.name_key IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.name_key IS DISTINCT FROM OLD.name_key);
  domain_changed := NEW.domain IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.domain IS DISTINCT FROM OLD.domain);
  IF NOT name_changed AND NOT domain_changed THEN RETURN NEW; END IF;

  -- Serialise registrations of the same name or domain (no double claims).
  IF name_changed THEN PERFORM pg_advisory_xact_lock(hashtext('placement.company:' || NEW.name_key)); END IF;
  IF domain_changed THEN PERFORM pg_advisory_xact_lock(hashtext('placement.domain:' || NEW.domain)); END IF;

  SELECT c.id, c.name INTO other FROM placement.companies c
  WHERE c.id <> NEW.id AND (
    (name_changed AND (c.name_key = NEW.name_key
       OR EXISTS (SELECT 1 FROM placement.company_aliases a WHERE a.company_id = c.id AND a.name_key = NEW.name_key)))
    OR (domain_changed AND c.domain = NEW.domain))
  ORDER BY EXISTS (SELECT 1 FROM placement.company_owners o WHERE o.company_id = c.id) DESC, c.created_at
  LIMIT 1;
  IF FOUND THEN
    RAISE SQLSTATE 'PT409' USING
      MESSAGE = other.name || ' is already registered.' || coalesce(' ' || placement.owner_summary(other.id) || '.', ''),
      HINT = 'COMPANY_EXISTS', DETAIL = other.id::text;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER company_identity BEFORE INSERT OR UPDATE OR DELETE ON placement.companies
  FOR EACH ROW EXECUTE FUNCTION placement.company_identity();

-- A renamed company keeps its old names, so nobody can re-register it under one.
CREATE FUNCTION placement.company_keep_alias() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF OLD.name_key IS NOT NULL AND OLD.name_key IS DISTINCT FROM NEW.name_key THEN
    INSERT INTO placement.company_aliases(company_id, name_key) VALUES (NEW.id, OLD.name_key) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER company_keep_alias AFTER UPDATE ON placement.companies
  FOR EACH ROW EXECUTE FUNCTION placement.company_keep_alias();

-- Drives of an owned company: only the current owner publishes, changes a
-- live drive's material details or deletes a live drive. Attribution columns
-- are written only by these triggers and the approval functions.
CREATE FUNCTION placement.drive_owner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  who uuid := placement.actor();
  own placement.company_owners;
  old_own placement.company_owners;
  company_name text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT * INTO own FROM placement.company_owners WHERE company_id = OLD.company_id;
    IF FOUND AND OLD.published AND who IS DISTINCT FROM own.current_owner_id THEN
      RAISE SQLSTATE 'PT409' USING
        MESSAGE = 'Only ' || placement.officer_name(own.current_owner_id) || ', who owns this company, can remove a live drive. Cancel it instead.',
        HINT = 'APPROVAL_REQUIRED';
    END IF;
    RETURN OLD;
  END IF;

  SELECT * INTO own FROM placement.company_owners WHERE company_id = NEW.company_id;
  SELECT name INTO company_name FROM placement.companies WHERE id = NEW.company_id;

  IF TG_OP = 'INSERT' THEN
    NEW.submitted_by := coalesce(NEW.submitted_by, who);
    NEW.lead_owner_id := own.original_owner_id;
    NEW.approval_request_id := NULL;
    NEW.approved_by := NULL;
    IF own.company_id IS NOT NULL AND NEW.published THEN
      IF who IS DISTINCT FROM own.current_owner_id THEN
        RAISE SQLSTATE 'PT409' USING
          MESSAGE = company_name || ' is owned by ' || placement.officer_name(own.current_owner_id) || '. Save the drive unpublished and submit it for their approval.',
          HINT = 'APPROVAL_REQUIRED';
      END IF;
      NEW.approved_by := who;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.lead_owner_id, NEW.submitted_by, NEW.approved_by, NEW.approval_request_id)
       IS DISTINCT FROM (OLD.lead_owner_id, OLD.submitted_by, OLD.approved_by, OLD.approval_request_id)
     AND coalesce(current_setting('placement.attribution', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Lead attribution cannot be changed.', HINT = 'OWNERSHIP_LOCKED';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    SELECT * INTO old_own FROM placement.company_owners WHERE company_id = OLD.company_id;
    IF (old_own.company_id IS NOT NULL AND who IS DISTINCT FROM old_own.current_owner_id)
       OR (own.company_id IS NOT NULL AND who IS DISTINCT FROM own.current_owner_id) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'A drive cannot be moved to or from a company that another officer owns.', HINT = 'APPROVAL_REQUIRED';
    END IF;
    NEW.lead_owner_id := own.original_owner_id;
  END IF;

  IF own.company_id IS NOT NULL THEN
    IF who IS DISTINCT FROM own.current_owner_id THEN
      IF NEW.published AND NOT OLD.published THEN
        RAISE SQLSTATE 'PT409' USING
          MESSAGE = company_name || ' is owned by ' || placement.officer_name(own.current_owner_id) || '. Submit this drive for their approval; it goes live when they approve.',
          HINT = 'APPROVAL_REQUIRED';
      END IF;
      IF OLD.published AND placement.drive_material(NEW) IS DISTINCT FROM placement.drive_material(OLD) THEN
        RAISE SQLSTATE 'PT409' USING
          MESSAGE = 'This live drive belongs to ' || placement.officer_name(own.current_owner_id) || '''s company. Submit the change for their approval.',
          HINT = 'APPROVAL_REQUIRED';
      END IF;
    ELSIF NEW.published AND NOT OLD.published AND NEW.approved_by IS NULL THEN
      NEW.approved_by := who;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER drive_owner_guard BEFORE INSERT OR UPDATE OR DELETE ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_owner_guard();

-- Outreach: only the current owner logs new outreach for an owned company,
-- and an owned company's outreach is never reassigned.
CREATE FUNCTION placement.outreach_owner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE own placement.company_owners;
BEGIN
  SELECT * INTO own FROM placement.company_owners WHERE company_id = NEW.company_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' AND NEW.officer_id IS DISTINCT FROM own.current_owner_id THEN
    RAISE SQLSTATE 'PT409' USING
      MESSAGE = (SELECT name FROM placement.companies WHERE id = NEW.company_id) || ' is already acquired. '
        || placement.owner_summary(NEW.company_id) || '. Bring new opportunities to them as a publish request.',
      HINT = 'COMPANY_OWNED', DETAIL = NEW.company_id::text;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.officer_id IS DISTINCT FROM OLD.officer_id OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This company has a permanent owner, so its outreach cannot be reassigned.', HINT = 'OWNERSHIP_LOCKED';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outreach_owner_guard BEFORE INSERT OR UPDATE ON placement.outreach
  FOR EACH ROW EXECUTE FUNCTION placement.outreach_owner_guard();

-- ---------------------------------------------------------------------------
-- 4. Acquisition.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.claim_company(p_company uuid, p_officer uuid, p_outreach uuid, p_cohort integer, p_on date) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE company_name text;
BEGIN
  INSERT INTO placement.company_owners(company_id, original_owner_id, current_owner_id, acquired_on, acquired_cohort, source_outreach_id)
  VALUES (p_company, p_officer, p_officer, p_on, p_cohort, p_outreach)
  ON CONFLICT (company_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM set_config('placement.attribution', 'on', true);
  UPDATE placement.drives SET lead_owner_id = p_officer
  WHERE company_id = p_company AND lead_owner_id IS NULL AND left(academic_year, 4) ~ '^[0-9]{4}$' AND left(academic_year, 4)::int >= p_cohort;
  PERFORM set_config('placement.attribution', '', true);
  INSERT INTO placement.ownership_events(company_id, kind, actor_id, officer_id, details)
  VALUES (p_company, 'acquired', placement.actor(), p_officer, jsonb_build_object('cohort', p_cohort, 'outreach', p_outreach, 'on', p_on));
  SELECT name INTO company_name FROM placement.companies WHERE id = p_company;
  INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
  VALUES (p_officer, 'officer', 'ownership_acquired', left('You now own ' || company_name, 200),
    'The lead credit for this company stays with you in every placement season. Other officers need your approval to publish for it.',
    '/placement/companies/' || p_company, 'company', p_company);
  RETURN true;
END $$;

CREATE FUNCTION placement.outreach_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM placement.claim_company(NEW.company_id, NEW.officer_id, NEW.id, NEW.cohort_year,
    coalesce(NEW.converted_on, ((now() AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date));
  RETURN NULL;
END $$;
CREATE TRIGGER outreach_claim_insert AFTER INSERT ON placement.outreach
  FOR EACH ROW WHEN (NEW.status = 'converted') EXECUTE FUNCTION placement.outreach_claim();
CREATE TRIGGER outreach_claim_update AFTER UPDATE ON placement.outreach
  FOR EACH ROW WHEN (NEW.status = 'converted' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION placement.outreach_claim();

-- The first drive for a company in an outreach cohort converts that outreach
-- (the same rule as placement.outreach_effective).
CREATE FUNCTION placement.drive_claim() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE o placement.outreach; created_on date := ((NEW.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date;
BEGIN
  IF NEW.status = 'cancelled' OR left(NEW.academic_year, 4) !~ '^[0-9]{4}$'
     OR EXISTS (SELECT 1 FROM placement.company_owners WHERE company_id = NEW.company_id) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO o FROM placement.outreach
  WHERE company_id = NEW.company_id AND cohort_year = left(NEW.academic_year, 4)::int AND approached_on <= created_on;
  IF FOUND THEN PERFORM placement.claim_company(o.company_id, o.officer_id, o.id, o.cohort_year, created_on); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER drive_claim AFTER INSERT ON placement.drives
  FOR EACH ROW EXECUTE FUNCTION placement.drive_claim();

-- ---------------------------------------------------------------------------
-- 5. Publish requests.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.log_ownership(p_company uuid, p_request uuid, p_kind text, p_officer uuid, p_details jsonb DEFAULT '{}')
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  INSERT INTO placement.ownership_events(company_id, request_id, kind, actor_id, officer_id, details)
  VALUES (p_company, p_request, p_kind, placement.actor(), p_officer, coalesce(p_details, '{}'))
$$;

CREATE FUNCTION placement.notify_officer(p_to uuid, p_kind text, p_title text, p_body text, p_href text, p_entity uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
  VALUES (p_to, 'officer', p_kind, left(p_title, 200), left(p_body, 1000), p_href, 'publish_request', p_entity)
$$;

-- "Batch 2027 · internship · 6 LPA · 10 openings · drive 12 Jan 2027 · register by 05 Jan 2027"
CREATE FUNCTION placement.request_brief(s jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT concat_ws(' · ',
    CASE WHEN s->>'batch' IS NOT NULL THEN 'Batch ' || (s->>'batch') END,
    s->>'employment_type',
    CASE WHEN s->>'package_lpa' IS NOT NULL THEN (s->>'package_lpa') || ' LPA' END,
    CASE WHEN s->>'stipend_monthly' IS NOT NULL THEN 'stipend ' || (s->>'stipend_monthly') || '/month' END,
    CASE WHEN s->>'openings' IS NOT NULL THEN (s->>'openings') || ' openings' END,
    CASE WHEN s->>'drive_date' IS NOT NULL THEN 'drive ' || to_char((s->>'drive_date')::date, 'DD Mon YYYY') END,
    CASE WHEN s->>'registration_deadline' IS NOT NULL THEN 'register by ' || to_char((s->>'registration_deadline')::date, 'DD Mon YYYY') END)
$$;

-- The known, allowed keys of a proposed change. A blank form value for a
-- non-text field means "empty" (null).
CREATE FUNCTION placement.request_input(p_changes jsonb, p_base jsonb, p_blocked text[]) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(jsonb_object_agg(e.key,
      CASE WHEN e.value = '""'::jsonb AND jsonb_typeof(p_base->e.key) IS DISTINCT FROM 'string' THEN 'null'::jsonb ELSE e.value END), '{}')
  FROM jsonb_each(CASE WHEN jsonb_typeof(p_changes) = 'object' THEN p_changes ELSE '{}' END) e
  WHERE p_base ? e.key AND NOT e.key = ANY(p_blocked)
$$;

-- The keys whose (type-normalised) value differs from the current one.
CREATE FUNCTION placement.request_changes(p_normalised jsonb, p_base jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}')
  FROM jsonb_each(p_normalised) e
  WHERE p_base ? e.key AND e.value IS DISTINCT FROM p_base->e.key
$$;

-- Creates (or reopens after "changes requested") a publish request.
-- Called by officers, and by review_request for company-portal requests.
CREATE FUNCTION placement.open_publish_request(who uuid, p_kind text, p_drive uuid, p_company uuid, p_changes jsonb,
  p_note text, p_company_request uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d placement.drives;
  c placement.companies;
  own placement.company_owners;
  base jsonb;
  ch jsonb;
  summ jsonb;
  rid uuid;
  reopened boolean := false;
  label text;
BEGIN
  IF length(p_note) > 2000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Keep the note under 2000 characters.'; END IF;
  IF p_kind IN ('drive', 'drive_change') THEN
    SELECT * INTO d FROM placement.drives WHERE id = p_drive FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That drive does not exist.'; END IF;
    p_company := d.company_id;
  ELSIF p_kind <> 'company_update' THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose a drive, a drive change or a company update.';
  END IF;
  SELECT * INTO c FROM placement.companies WHERE id = p_company;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'That company does not exist.'; END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id = p_company FOR SHARE;
  IF NOT FOUND THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = c.name || ' has no owner yet, so no approval is needed.', HINT = 'NOT_OWNED';
  END IF;
  IF own.current_owner_id = who THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'You own ' || c.name || ', so you can publish directly.', HINT = 'OWNER';
  END IF;

  IF p_kind = 'drive' THEN
    IF d.published THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is already live. Submit a change instead.'; END IF;
    IF d.status = 'cancelled' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is cancelled.'; END IF;
    summ := placement.drive_material(d);
    base := summ;
  ELSIF p_kind = 'drive_change' THEN
    IF NOT d.published THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This drive is not live yet. Submit the drive itself.'; END IF;
    base := placement.drive_material(d);
    BEGIN
      ch := placement.request_changes(placement.drive_material(jsonb_populate_record(NULL::placement.drives,
              to_jsonb(d) || placement.request_input(p_changes, base, ARRAY['company_id']))), base);
    EXCEPTION WHEN OTHERS THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Check the values in this change.';
    END;
    IF ch = '{}' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Nothing in this change needs approval.', HINT = 'NO_CHANGE'; END IF;
    summ := base || ch;
  ELSE
    base := placement.company_material(c);
    BEGIN
      ch := placement.request_changes(placement.company_material(jsonb_populate_record(NULL::placement.companies,
              to_jsonb(c) || placement.request_input(p_changes, base, ARRAY[]::text[]))), base);
    EXCEPTION WHEN OTHERS THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE = 'Check the values in this update.';
    END;
    IF ch = '{}' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Nothing in this update changes the company.', HINT = 'NO_CHANGE'; END IF;
    summ := base || ch;
  END IF;

  -- The requester's own request that came back with "changes requested" is reopened.
  SELECT id INTO rid FROM placement.publish_requests
  WHERE requester_id = who AND kind = p_kind AND status = 'changes_requested'
    AND company_request_id IS NOT DISTINCT FROM p_company_request
    AND (CASE WHEN p_kind = 'company_update' THEN company_id = p_company ELSE drive_id = p_drive END)
  ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  BEGIN
    IF rid IS NOT NULL THEN
      reopened := true;
      UPDATE placement.publish_requests SET status = 'pending', summary = summ, changes = ch, base_hash = md5(base::text),
        note = coalesce(p_note, note), owner_id = own.current_owner_id, decided_by = NULL, decided_at = NULL,
        revision = revision + 1, updated_at = now(), created_at = now()
      WHERE id = rid;
    ELSE
      INSERT INTO placement.publish_requests(company_id, kind, drive_id, company_request_id, requester_id, owner_id, summary, changes, base_hash, note)
      VALUES (p_company, p_kind, p_drive, p_company_request, who, own.current_owner_id, summ, ch, md5(base::text), p_note)
      RETURNING id INTO rid;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'A request for this drive is already waiting for the owner.', HINT = 'REQUEST_OPEN';
  END;

  PERFORM placement.log_ownership(p_company, rid, CASE WHEN reopened THEN 'request_resubmitted' ELSE 'request_submitted' END, who,
    jsonb_build_object('kind', p_kind, 'drive', p_drive, 'companyRequest', p_company_request));
  label := CASE p_kind WHEN 'drive' THEN 'publish ' || coalesce(summ->>'title', 'a drive')
                       WHEN 'drive_change' THEN 'change the live drive ' || coalesce(summ->>'title', '')
                       ELSE 'update the company details' END;
  PERFORM placement.notify_officer(own.current_owner_id, 'ownership_request',
    placement.officer_name(who) || ' asks to ' || label || ' for ' || c.name,
    concat_ws('. ', nullif(placement.request_brief(summ), ''),
      CASE WHEN p_company_request IS NOT NULL THEN 'Sent by the company through the portal' END,
      CASE WHEN p_note IS NOT NULL THEN 'Note: ' || p_note END,
      'Nothing is published until you approve.'),
    '/placement/approvals/' || rid, rid);
  RETURN rid;
END $$;

CREATE FUNCTION placement.submit_publish_request(p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); rid uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  rid := placement.open_publish_request(who, p->>'kind', nullif(p->>'drive_id', '')::uuid, nullif(p->>'company_id', '')::uuid,
    p->'changes', nullif(btrim(coalesce(p->>'note', '')), ''));
  RETURN jsonb_build_object('id', rid, 'status', 'pending');
EXCEPTION WHEN invalid_text_representation THEN
  RAISE SQLSTATE 'PT400' USING MESSAGE = 'Check the drive or company id.';
END $$;

-- Applies approved keys to a row; keys were checked when the request was made.
CREATE FUNCTION placement.apply_changes(p_table text, p_id uuid, p_changes jsonb, p_allowed text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE sets text;
BEGIN
  SELECT string_agg(format('%I = x.%I', k, k), ', ') INTO sets
  FROM jsonb_object_keys(p_changes) k WHERE k = ANY(p_allowed);
  IF sets IS NULL THEN RETURN; END IF;
  IF p_table = 'drives' THEN
    EXECUTE format('UPDATE placement.drives t SET %s, revision = t.revision + 1, updated_at = now()
                    FROM jsonb_populate_record(NULL::placement.drives, (SELECT to_jsonb(d) FROM placement.drives d WHERE d.id = $2) || $1) x
                    WHERE t.id = $2', sets) USING p_changes, p_id;
  ELSE
    EXECUTE format('UPDATE placement.companies t SET %s, revision = t.revision + 1, updated_at = now()
                    FROM jsonb_populate_record(NULL::placement.companies, (SELECT to_jsonb(c) FROM placement.companies c WHERE c.id = $2) || $1) x
                    WHERE t.id = $2', sets) USING p_changes, p_id;
  END IF;
END $$;

CREATE FUNCTION placement.decide_publish_request(target uuid, p jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  who uuid := placement.assert_officer();
  r placement.publish_requests;
  own placement.company_owners;
  d placement.drives;
  c placement.companies;
  decision text := p->>'decision';
  v_comment text := nullif(btrim(coalesce(p->>'comment', '')), '');
  outcome text;
  what text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO r FROM placement.publish_requests WHERE id = target FOR UPDATE;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Request not found.'; END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id = r.company_id FOR UPDATE;
  SELECT * INTO c FROM placement.companies WHERE id = r.company_id;
  -- Only the current owner decides. No Chief, admin or worker override exists.
  IF own.current_owner_id IS DISTINCT FROM who THEN
    RAISE SQLSTATE 'PT403' USING
      MESSAGE = 'Only ' || placement.officer_name(own.current_owner_id) || ', who owns ' || c.name || ', can decide this request.',
      HINT = 'NOT_OWNER';
  END IF;
  IF r.status <> 'pending' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This request is no longer waiting for a decision.', HINT = 'REQUEST_CLOSED'; END IF;
  IF p ? 'revision' AND (p->>'revision')::integer IS DISTINCT FROM r.revision THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'The request changed. Reload before deciding.', HINT = 'REQUEST_STALE';
  END IF;
  IF length(v_comment) > 2000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Keep the comment under 2000 characters.'; END IF;
  what := CASE r.kind WHEN 'company_update' THEN 'company update for ' || c.name
                      ELSE coalesce(r.summary->>'title', 'drive') || ' (' || c.name || ')' END;

  IF decision IN ('reject', 'changes') THEN
    IF v_comment IS NULL THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Say why, so the officer knows what to do.'; END IF;
    outcome := CASE decision WHEN 'reject' THEN 'rejected' ELSE 'changes_requested' END;
    UPDATE placement.publish_requests SET status = outcome, decided_by = who, decided_at = now(), comment = v_comment,
      revision = revision + 1, updated_at = now() WHERE id = target;
    IF r.company_request_id IS NOT NULL THEN
      -- The company's own request goes back to the company with the owner's words.
      UPDATE company.drive_requests SET status = CASE decision WHEN 'reject' THEN 'rejected' ELSE 'returned' END,
        review_comment = v_comment, reviewed_by = who, reviewed_at = now(), revision = revision + 1, updated_at = now()
      WHERE id = r.company_request_id AND status = 'submitted';
      IF r.kind = 'drive' AND r.drive_id IS NOT NULL THEN
        UPDATE placement.drives SET status = 'cancelled' WHERE id = r.drive_id AND NOT published;
      END IF;
    END IF;
    PERFORM placement.log_ownership(r.company_id, target, CASE decision WHEN 'reject' THEN 'request_rejected' ELSE 'request_changes' END, r.requester_id,
      jsonb_build_object('comment', v_comment));
    PERFORM placement.notify_officer(r.requester_id, 'ownership_decision',
      placement.officer_name(who) || CASE decision WHEN 'reject' THEN ' rejected your ' ELSE ' asked for changes to your ' END || what,
      v_comment, '/placement/approvals/' || target, target);
    RETURN jsonb_build_object('status', outcome);
  END IF;
  IF decision <> 'approve' THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose approve, request changes or reject.'; END IF;

  -- The owner approves exactly what was submitted: a later edit, or a company
  -- that withdrew its portal request, supersedes it.
  IF r.company_request_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM company.drive_requests WHERE id = r.company_request_id AND status = 'submitted') THEN
    UPDATE placement.publish_requests SET status = 'superseded', decided_at = now(), revision = revision + 1, updated_at = now() WHERE id = target;
    PERFORM placement.log_ownership(r.company_id, target, 'request_superseded', r.requester_id, '{}');
    RETURN jsonb_build_object('status', 'superseded');
  END IF;
  IF r.kind IN ('drive', 'drive_change') THEN
    SELECT * INTO d FROM placement.drives WHERE id = r.drive_id FOR UPDATE;
    IF NOT FOUND OR md5(placement.drive_material(d)::text) <> r.base_hash OR (r.kind = 'drive' AND d.published) THEN
      UPDATE placement.publish_requests SET status = 'superseded', decided_at = now(), revision = revision + 1, updated_at = now() WHERE id = target;
      PERFORM placement.log_ownership(r.company_id, target, 'request_superseded', r.requester_id, '{}');
      PERFORM placement.notify_officer(r.requester_id, 'ownership_decision', 'Your request for ' || what || ' needs to be sent again',
        'The drive changed after you submitted it, so the owner could not approve the old version.', '/placement/approvals/' || target, target);
      RETURN jsonb_build_object('status', 'superseded');
    END IF;
  ELSIF md5(placement.company_material(c)::text) <> r.base_hash THEN
    UPDATE placement.publish_requests SET status = 'superseded', decided_at = now(), revision = revision + 1, updated_at = now() WHERE id = target;
    PERFORM placement.log_ownership(r.company_id, target, 'request_superseded', r.requester_id, '{}');
    RETURN jsonb_build_object('status', 'superseded');
  END IF;

  PERFORM set_config('placement.attribution', 'on', true);
  IF r.kind = 'drive' THEN
    UPDATE placement.drives SET published = true, approved_by = who, approval_request_id = target, submitted_by = r.requester_id,
      revision = revision + 1, updated_at = now() WHERE id = r.drive_id;
  ELSIF r.kind = 'drive_change' THEN
    IF r.changes ? 'rounds' AND EXISTS (SELECT 1 FROM placement.registrations WHERE drive_id = r.drive_id)
       AND (r.changes->'rounds') IS DISTINCT FROM to_jsonb(d.rounds) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE = 'Rounds are locked after registration starts. Ask for changes instead.';
    END IF;
    PERFORM placement.apply_changes('drives', r.drive_id, r.changes,
      ARRAY(SELECT jsonb_object_keys(placement.drive_material(d)) EXCEPT SELECT 'company_id'));
    UPDATE placement.drives SET approved_by = who, approval_request_id = target WHERE id = r.drive_id;
  ELSE
    PERFORM placement.apply_changes('companies', r.company_id, r.changes, ARRAY(SELECT jsonb_object_keys(placement.company_material(c))));
  END IF;
  PERFORM set_config('placement.attribution', '', true);

  IF r.company_request_id IS NOT NULL THEN
    UPDATE company.drive_requests SET status = 'approved', drive_id = coalesce(drive_id, r.drive_id), reviewed_by = who, reviewed_at = now(),
      revision = revision + 1, updated_at = now()
    WHERE id = r.company_request_id AND status = 'submitted';
  END IF;
  UPDATE placement.publish_requests SET status = 'approved', decided_by = who, decided_at = now(), comment = v_comment,
    revision = revision + 1, updated_at = now() WHERE id = target;
  PERFORM placement.log_ownership(r.company_id, target, 'request_approved', r.requester_id, jsonb_build_object('comment', v_comment));
  PERFORM placement.notify_officer(r.requester_id, 'ownership_decision',
    placement.officer_name(who) || ' approved your ' || what,
    CASE r.kind WHEN 'drive' THEN 'The drive is now live for students.' WHEN 'drive_change' THEN 'The change is now live.' ELSE 'The company details are updated.' END,
    '/placement/approvals/' || target, target);
  RETURN jsonb_build_object('status', 'approved', 'driveId', r.drive_id);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow OR check_violation OR not_null_violation THEN
  RAISE SQLSTATE 'PT400' USING MESSAGE = 'These details are not valid any more. Ask for changes instead.';
END $$;

CREATE FUNCTION placement.withdraw_publish_request(target uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); r placement.publish_requests;
BEGIN
  SELECT * INTO r FROM placement.publish_requests WHERE id = target FOR UPDATE;
  IF NOT FOUND OR r.requester_id <> who THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Request not found.'; END IF;
  IF r.status NOT IN ('pending', 'changes_requested') THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'This request is already closed.', HINT = 'REQUEST_CLOSED';
  END IF;
  UPDATE placement.publish_requests SET status = 'withdrawn', decided_at = now(), revision = revision + 1, updated_at = now() WHERE id = target;
  PERFORM placement.log_ownership(r.company_id, target, 'request_withdrawn', who, '{}');
  RETURN jsonb_build_object('status', 'withdrawn');
END $$;

-- ---------------------------------------------------------------------------
-- 6. Hand-over (the only change of owner).
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.offer_handover(p_company uuid, p_to uuid, p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); own placement.company_owners; hid uuid; company_name text;
BEGIN
  SELECT * INTO own FROM placement.company_owners WHERE company_id = p_company FOR UPDATE;
  IF NOT FOUND OR own.current_owner_id <> who THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the owner can hand a company over.', HINT = 'NOT_OWNER';
  END IF;
  IF p_to = who OR NOT EXISTS (SELECT 1 FROM placement.officers WHERE user_id = p_to AND active) THEN
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose another active officer.';
  END IF;
  IF length(p_note) > 1000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Keep the note under 1000 characters.'; END IF;
  BEGIN
    INSERT INTO placement.ownership_handovers(company_id, from_officer, to_officer, note)
    VALUES (p_company, who, p_to, nullif(btrim(coalesce(p_note, '')), '')) RETURNING id INTO hid;
  EXCEPTION WHEN unique_violation THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'A hand-over for this company is already waiting.', HINT = 'HANDOVER_OPEN';
  END;
  SELECT name INTO company_name FROM placement.companies WHERE id = p_company;
  PERFORM placement.log_ownership(p_company, NULL, 'handover_offered', p_to, jsonb_build_object('handover', hid));
  INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
  VALUES (p_to, 'officer', 'ownership_handover', left(placement.officer_name(who) || ' wants to hand ' || company_name || ' over to you', 200),
    'Accept it on the company page. The original acquisition credit stays with ' || placement.officer_name(own.original_owner_id) || '.',
    '/placement/companies/' || p_company, 'company', p_company);
  RETURN jsonb_build_object('id', hid, 'status', 'pending');
END $$;

CREATE FUNCTION placement.respond_handover(target uuid, p_decision text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); h placement.ownership_handovers; own placement.company_owners; outcome text; company_name text;
BEGIN
  SELECT * INTO h FROM placement.ownership_handovers WHERE id = target FOR UPDATE;
  IF NOT FOUND OR who NOT IN (h.from_officer, h.to_officer) THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Hand-over not found.'; END IF;
  IF h.status <> 'pending' THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'This hand-over is already closed.'; END IF;
  IF p_decision = 'cancel' THEN
    IF who <> h.from_officer THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the owner can cancel the hand-over.'; END IF;
    outcome := 'cancelled';
  ELSIF p_decision IN ('accept', 'decline') THEN
    IF who <> h.to_officer THEN RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the receiving officer can answer the hand-over.'; END IF;
    outcome := CASE p_decision WHEN 'accept' THEN 'accepted' ELSE 'declined' END;
  ELSE
    RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose accept, decline or cancel.';
  END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id = h.company_id FOR UPDATE;
  IF outcome = 'accepted' THEN
    IF own.current_owner_id <> h.from_officer THEN RAISE SQLSTATE 'PT409' USING MESSAGE = 'The company changed hands already.'; END IF;
    PERFORM set_config('placement.handover', h.company_id::text || ':' || who::text, true);
    UPDATE placement.company_owners SET current_owner_id = who, updated_at = now() WHERE company_id = h.company_id;
    PERFORM set_config('placement.handover', '', true);
  END IF;
  UPDATE placement.ownership_handovers SET status = outcome, decided_at = now() WHERE id = target;
  PERFORM placement.log_ownership(h.company_id, NULL, 'handover_' || outcome, h.to_officer, jsonb_build_object('handover', target, 'from', h.from_officer));
  SELECT name INTO company_name FROM placement.companies WHERE id = h.company_id;
  IF outcome IN ('accepted', 'declined') THEN
    INSERT INTO erp.notifications(recipient, audience, kind, title, body, href, entity_type, entity_id)
    VALUES (h.from_officer, 'officer', 'ownership_handover',
      left(placement.officer_name(who) || CASE outcome WHEN 'accepted' THEN ' accepted ' ELSE ' declined ' END || company_name, 200),
      CASE outcome WHEN 'accepted' THEN 'They now approve requests for this company. The original acquisition credit is unchanged.'
                   ELSE 'You are still the owner.' END,
      '/placement/companies/' || h.company_id, 'company', h.company_id);
  END IF;
  RETURN jsonb_build_object('status', outcome);
END $$;

-- ---------------------------------------------------------------------------
-- 7. Company-portal requests: any officer reviews, then the owner approves.
-- ---------------------------------------------------------------------------
ALTER TABLE company.drive_requests ADD COLUMN officer_reviewed_by uuid, ADD COLUMN officer_reviewed_at timestamptz;

CREATE OR REPLACE FUNCTION placement.review_request(target uuid,decision text,p jsonb DEFAULT '{}') RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor uuid:=placement.assert_officer(); r company.drive_requests; d placement.drives; live_id uuid; first_batch text;
  comment text:=nullif(btrim(coalesce(p->>'comment','')),''); audience_size integer; notified integer:=0; spec jsonb;
  own placement.company_owners; needs_owner boolean; changes jsonb; pr uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('placement.write'));
  SELECT * INTO r FROM company.drive_requests WHERE id=target FOR UPDATE;
  IF NOT FOUND OR r.status='draft' THEN RAISE SQLSTATE 'PT404' USING MESSAGE='Drive request not found.'; END IF;
  IF r.status<>'submitted' THEN RAISE SQLSTATE 'PT409' USING MESSAGE='This request is not awaiting review.'; END IF;
  IF r.officer_reviewed_at IS NOT NULL THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE='An officer already reviewed this request. It is waiting for the company owner''s approval.', HINT='WAITING_FOR_OWNER';
  END IF;
  IF p ? 'revision' AND (p->>'revision')::integer IS DISTINCT FROM r.revision THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE='The company changed this request. Reload before deciding.';
  END IF;
  IF length(comment)>2000 THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Keep the comment under 2000 characters.'; END IF;
  IF decision IN ('return','reject') THEN
    IF comment IS NULL THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Tell the company why.'; END IF;
    UPDATE company.drive_requests SET status=CASE decision WHEN 'return' THEN 'returned' ELSE 'rejected' END,review_comment=comment,
      reviewed_by=actor,reviewed_at=now(),revision=revision+1,updated_at=now() WHERE id=target RETURNING * INTO r;
    INSERT INTO placement.events(actor_id,action,resource_id,drive_id,details)
    VALUES(actor,'request.'||decision,target,r.drive_id,jsonb_build_object('company',r.company_id));
    RETURN jsonb_build_object('status',r.status);
  END IF;
  IF decision<>'approve' THEN RAISE SQLSTATE 'PT400' USING MESSAGE='Choose approve, return or reject.'; END IF;
  IF NOT EXISTS(SELECT 1 FROM placement.companies WHERE id=r.company_id AND active) THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE='This company is inactive. Reactivate it before approving.';
  END IF;
  IF r.title IS NULL OR r.package_lpa IS NULL OR cardinality(r.rounds)=0 THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE='The request is incomplete. Return it to the company.';
  END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id=r.company_id;
  needs_owner := own.company_id IS NOT NULL AND own.current_owner_id<>actor;
  IF r.kind='new' THEN
    spec:=placement.audience_spec(coalesce(p->'audience','{}'));
    first_batch:=spec->'batches'->>0;
    IF nullif(p->>'academic_year','') IS NOT NULL AND p->>'academic_year' !~ '^20[0-9]{2}-([0-9]{2}|20[0-9]{2})$' THEN
      RAISE SQLSTATE 'PT400' USING MESSAGE='Academic year must look like 2026-27.';
    END IF;
    INSERT INTO placement.drives(company_id,title,description,package_lpa,academic_year,batch,min_cgpa,max_backlogs,branches,rounds,
      drive_date,registration_deadline,status,published,location,skills,required_documents,job_category,employment_type,openings,
      origin,ctc_fixed_lpa,ctc_variable_lpa,stipend_monthly,internship_months,bond_months,bond_details,work_mode,joining_date,jd_file_id)
    VALUES(r.company_id,r.title,r.description,r.package_lpa,
      coalesce(nullif(p->>'academic_year',''),(first_batch::integer-1)::text||'-'||right(first_batch,2)),first_batch,0,100,'{}',r.rounds,
      coalesce(nullif(p->>'drive_date','')::date,r.drive_date),coalesce(nullif(p->>'registration_deadline','')::date,r.registration_deadline),
      'upcoming',false,r.location,r.skills,r.required_documents,r.job_category,r.employment_type,r.openings,
      'company',r.ctc_fixed_lpa,r.ctc_variable_lpa,r.stipend_monthly,r.internship_months,r.bond_months,r.bond_details,r.work_mode,r.joining_date,r.jd_file_id)
    RETURNING id INTO live_id;
    audience_size:=placement.apply_audience(live_id,spec,actor);
    IF audience_size=0 THEN RAISE SQLSTATE 'PT409' USING MESSAGE='No student matches this audience. Widen the filters or add students.'; END IF;
    -- The new drive may itself have converted an officer's outreach (acquisition).
    SELECT * INTO own FROM placement.company_owners WHERE company_id=r.company_id;
    needs_owner := own.company_id IS NOT NULL AND own.current_owner_id<>actor;
    IF needs_owner THEN
      -- The owner publishes it by approving; the drive waits unpublished.
      pr:=placement.open_publish_request(actor,'drive',live_id,r.company_id,NULL,comment,target);
    ELSE
      -- Publishing after the snapshot exists notifies exactly that audience.
      UPDATE placement.drives SET published=true WHERE id=live_id;
    END IF;
  ELSE
    SELECT * INTO d FROM placement.drives WHERE id=r.drive_id FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE='The live drive no longer exists. Reject this change.'; END IF;
    IF d.rounds<>r.rounds AND EXISTS(SELECT 1 FROM placement.registrations WHERE drive_id=d.id) THEN
      RAISE SQLSTATE 'PT409' USING MESSAGE='Rounds are locked after registration starts. Return the change to the company.';
    END IF;
    live_id:=d.id;
    changes:=jsonb_build_object('title',r.title,'description',r.description,'package_lpa',r.package_lpa,'rounds',to_jsonb(r.rounds),
      'drive_date',r.drive_date,'registration_deadline',r.registration_deadline,'location',r.location,'skills',r.skills,
      'required_documents',r.required_documents,'job_category',r.job_category,'employment_type',r.employment_type,'openings',r.openings,
      'ctc_fixed_lpa',r.ctc_fixed_lpa,'ctc_variable_lpa',r.ctc_variable_lpa,'stipend_monthly',r.stipend_monthly,'internship_months',r.internship_months,
      'bond_months',r.bond_months,'bond_details',r.bond_details,'work_mode',r.work_mode,'joining_date',r.joining_date,'jd_file_id',r.jd_file_id);
    IF needs_owner AND d.published THEN
      pr:=placement.open_publish_request(actor,'drive_change',d.id,r.company_id,changes,comment,target);
    ELSE
      UPDATE placement.drives SET title=r.title,description=r.description,package_lpa=r.package_lpa,rounds=r.rounds,
        drive_date=r.drive_date,registration_deadline=r.registration_deadline,location=r.location,skills=r.skills,
        required_documents=r.required_documents,job_category=r.job_category,employment_type=r.employment_type,openings=r.openings,
        ctc_fixed_lpa=r.ctc_fixed_lpa,ctc_variable_lpa=r.ctc_variable_lpa,stipend_monthly=r.stipend_monthly,internship_months=r.internship_months,
        bond_months=r.bond_months,bond_details=r.bond_details,work_mode=r.work_mode,joining_date=r.joining_date,jd_file_id=r.jd_file_id,
        revision=revision+1,updated_at=now() WHERE id=d.id;
    END IF;
    SELECT count(*) INTO audience_size FROM placement.drive_audience WHERE drive_id=d.id;
  END IF;
  IF pr IS NOT NULL THEN
    UPDATE company.drive_requests SET officer_reviewed_by=actor,officer_reviewed_at=now(),drive_id=live_id,
      revision=revision+1,updated_at=now() WHERE id=target;
    INSERT INTO placement.events(actor_id,action,resource_id,drive_id,details)
    VALUES(actor,'request.forward_to_owner',target,live_id,jsonb_build_object('company',r.company_id,'kind',r.kind,'publishRequest',pr));
    RETURN jsonb_build_object('status','waiting_for_owner','driveId',live_id,'publishRequestId',pr,'audience',audience_size,'notified',0);
  END IF;
  SELECT count(*) INTO notified FROM placement.drive_notices WHERE drive_notices.drive_id=live_id;
  UPDATE company.drive_requests SET status='approved',drive_id=live_id,review_comment=comment,reviewed_by=actor,reviewed_at=now(),
    revision=revision+1,updated_at=now() WHERE id=target;
  INSERT INTO placement.events(actor_id,action,resource_id,drive_id,details)
  VALUES(actor,'request.approve',target,live_id,jsonb_build_object('company',r.company_id,'kind',r.kind,'audience',audience_size));
  RETURN jsonb_build_object('status','approved','driveId',live_id,'audience',audience_size,'notified',notified);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow OR check_violation THEN
  RAISE SQLSTATE 'PT400' USING MESSAGE='Check the audience, dates and academic year.';
END $$;

-- ---------------------------------------------------------------------------
-- 8. Reads.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.request_json(r placement.publish_requests) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', r.id, 'kind', r.kind, 'status', r.status, 'companyId', r.company_id, 'company', c.name,
    'driveId', r.drive_id, 'companyRequestId', r.company_request_id,
    'title', CASE WHEN r.kind = 'company_update' THEN 'Company update' ELSE r.summary->>'title' END,
    'employmentType', r.summary->>'employment_type', 'batch', r.summary->>'batch', 'academicYear', r.summary->>'academic_year',
    'brief', placement.request_brief(r.summary),
    'requester', jsonb_build_object('id', r.requester_id, 'name', placement.officer_name(r.requester_id)),
    'owner', jsonb_build_object('id', o.current_owner_id, 'name', placement.officer_name(o.current_owner_id)),
    'leadOwner', jsonb_build_object('id', o.original_owner_id, 'name', placement.officer_name(o.original_owner_id)),
    'acquiredOn', o.acquired_on, 'acquiredCohort', o.acquired_cohort,
    'decidedBy', CASE WHEN r.decided_by IS NOT NULL THEN jsonb_build_object('id', r.decided_by, 'name', placement.officer_name(r.decided_by)) END,
    'decidedAt', r.decided_at, 'comment', r.comment, 'note', r.note, 'revision', r.revision,
    'createdAt', r.created_at, 'updatedAt', r.updated_at,
    'waitingHours', CASE WHEN r.status = 'pending' THEN floor(extract(epoch FROM now() - r.created_at) / 3600)::int END,
    'delayed', r.status = 'pending' AND r.created_at < now() - interval '48 hours')
  FROM placement.companies c LEFT JOIN placement.company_owners o ON o.company_id = c.id
  WHERE c.id = r.company_id
$$;

-- box: incoming (companies I own now), sent (mine), all (the Chief only, read-only).
CREATE FUNCTION placement.approval_list(q jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); box text := coalesce(nullif(q->>'box', ''), 'incoming'); st text := nullif(q->>'status', '');
  items jsonb; counts jsonb;
BEGIN
  IF box NOT IN ('incoming', 'sent', 'all') THEN RAISE SQLSTATE 'PT400' USING MESSAGE = 'Choose incoming, sent or all.'; END IF;
  IF box = 'all' AND placement.officer_access() IS DISTINCT FROM 'full' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the Chief Placement Officer can see every request.';
  END IF;
  WITH scoped AS (
    SELECT r.* FROM placement.publish_requests r JOIN placement.company_owners o ON o.company_id = r.company_id
    WHERE CASE box WHEN 'incoming' THEN o.current_owner_id = who WHEN 'sent' THEN r.requester_id = who ELSE true END
  )
  SELECT coalesce(jsonb_object_agg(status, n), '{}') INTO counts FROM (SELECT status, count(*) n FROM scoped GROUP BY status) x;
  WITH scoped AS (
    SELECT r.* FROM placement.publish_requests r JOIN placement.company_owners o ON o.company_id = r.company_id
    WHERE CASE box WHEN 'incoming' THEN o.current_owner_id = who WHEN 'sent' THEN r.requester_id = who ELSE true END
      AND (st IS NULL OR r.status = st)
  )
  SELECT coalesce(jsonb_agg(placement.request_json(s) ORDER BY (s.status = 'pending') DESC, s.created_at DESC), '[]') INTO items
  FROM (SELECT * FROM scoped ORDER BY created_at DESC LIMIT 300) s;
  RETURN jsonb_build_object('box', box, 'status', st, 'counts', counts, 'requests', items);
END $$;

CREATE FUNCTION placement.approval_detail(target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); r placement.publish_requests; own placement.company_owners; cur jsonb;
BEGIN
  SELECT * INTO r FROM placement.publish_requests WHERE id = target;
  IF NOT FOUND THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Request not found.'; END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id = r.company_id;
  IF who NOT IN (r.requester_id, own.current_owner_id, r.owner_id) AND placement.officer_access() IS DISTINCT FROM 'full' THEN
    RAISE SQLSTATE 'PT404' USING MESSAGE = 'Request not found.';
  END IF;
  IF r.kind IN ('drive', 'drive_change') THEN
    SELECT placement.drive_material(d) INTO cur FROM placement.drives d WHERE d.id = r.drive_id;
  ELSE
    SELECT placement.company_material(c) INTO cur FROM placement.companies c WHERE c.id = r.company_id;
  END IF;
  RETURN placement.request_json(r) || jsonb_build_object(
    'summary', r.summary, 'changes', r.changes, 'current', cur,
    'changedSinceSubmit', cur IS NULL OR md5(cur::text) <> r.base_hash,
    'canDecide', r.status = 'pending' AND own.current_owner_id = who,
    'canWithdraw', r.status IN ('pending', 'changes_requested') AND r.requester_id = who,
    'history', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'at', e.created_at, 'actor', placement.officer_name(e.actor_id),
        'comment', e.details->>'comment') ORDER BY e.id) FROM placement.ownership_events e WHERE e.request_id = r.id), '[]'));
END $$;

CREATE FUNCTION placement.company_ownership(target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer(); own placement.company_owners; h placement.ownership_handovers;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM placement.companies WHERE id = target) THEN RAISE SQLSTATE 'PT404' USING MESSAGE = 'Company not found.'; END IF;
  SELECT * INTO own FROM placement.company_owners WHERE company_id = target;
  SELECT * INTO h FROM placement.ownership_handovers WHERE company_id = target AND status = 'pending';
  RETURN jsonb_build_object(
    'companyId', target,
    'owned', own.company_id IS NOT NULL,
    'mine', own.current_owner_id = who,
    'owner', CASE WHEN own.company_id IS NOT NULL THEN jsonb_build_object('id', own.current_owner_id, 'name', placement.officer_name(own.current_owner_id)) END,
    'leadOwner', CASE WHEN own.company_id IS NOT NULL THEN jsonb_build_object('id', own.original_owner_id, 'name', placement.officer_name(own.original_owner_id)) END,
    'acquiredOn', own.acquired_on, 'acquiredCohort', own.acquired_cohort,
    'summary', placement.owner_summary(target),
    'handover', CASE WHEN h.id IS NOT NULL THEN jsonb_build_object('id', h.id, 'from', jsonb_build_object('id', h.from_officer, 'name', placement.officer_name(h.from_officer)),
      'to', jsonb_build_object('id', h.to_officer, 'name', placement.officer_name(h.to_officer)), 'note', h.note, 'createdAt', h.created_at,
      'mineToAnswer', h.to_officer = who, 'mineToCancel', h.from_officer = who) END,
    'history', coalesce((SELECT jsonb_agg(x ORDER BY (x->>'id')::bigint DESC) FROM (
        SELECT jsonb_build_object('id', e.id, 'kind', e.kind, 'at', e.created_at, 'actor', placement.officer_name(e.actor_id),
          'officer', placement.officer_name(e.officer_id), 'requestId', e.request_id, 'details', e.details - 'outreach') AS x
        FROM placement.ownership_events e WHERE e.company_id = target AND e.kind NOT IN ('reminded', 'delayed_notice')
        ORDER BY e.id DESC LIMIT 100) y), '[]'),
    'requests', coalesce((SELECT jsonb_agg(placement.request_json(r) ORDER BY r.created_at DESC) FROM (
        SELECT * FROM placement.publish_requests WHERE company_id = target ORDER BY created_at DESC LIMIT 50) r), '[]'),
    'seasons', coalesce((SELECT jsonb_agg(jsonb_build_object('academicYear', s.academic_year, 'drives', s.drives, 'submitters', s.submitters) ORDER BY s.academic_year DESC)
      FROM (SELECT d.academic_year, count(*)::int AS drives,
              jsonb_agg(DISTINCT placement.officer_name(d.submitted_by)) FILTER (WHERE d.submitted_by IS NOT NULL) AS submitters
            FROM placement.drives d WHERE d.company_id = target AND d.status <> 'cancelled' GROUP BY d.academic_year) s), '[]'));
END $$;

-- Owner names for company lists and pickers.
CREATE FUNCTION placement.company_owner_list() RETURNS TABLE (company_id uuid, owner_id uuid, owner text, lead_owner text, acquired_on date, acquired_cohort integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM placement.assert_officer();
  RETURN QUERY SELECT o.company_id, o.current_owner_id, placement.officer_name(o.current_owner_id), placement.officer_name(o.original_owner_id),
    o.acquired_on, o.acquired_cohort FROM placement.company_owners o;
END $$;

-- Before registering a company: is it (or a former name, or its domain) already here?
CREATE FUNCTION placement.company_lookup(p_name text, p_website text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE k text := placement.company_name_key(p_name); dm text := placement.company_domain(p_website); hit record;
BEGIN
  PERFORM placement.assert_officer();
  SELECT c.id, c.name INTO hit FROM placement.companies c
  WHERE (k IS NOT NULL AND (c.name_key = k OR EXISTS (SELECT 1 FROM placement.company_aliases a WHERE a.company_id = c.id AND a.name_key = k)))
     OR (dm IS NOT NULL AND c.domain = dm)
  ORDER BY EXISTS (SELECT 1 FROM placement.company_owners o WHERE o.company_id = c.id) DESC, c.created_at LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('match', NULL); END IF;
  RETURN jsonb_build_object('match', placement.company_ownership(hit.id) || jsonb_build_object('name', hit.name));
END $$;

-- The Chief's read-only overview. It decides nothing.
CREATE FUNCTION placement.ownership_overview(q jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM placement.assert_officer();
  IF placement.officer_access() IS DISTINCT FROM 'full' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'The ownership overview is for the Chief Placement Officer only.';
  END IF;
  RETURN jsonb_build_object(
    'owners', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'companyId', o.company_id, 'company', c.name, 'active', c.active,
        'owner', placement.officer_name(o.current_owner_id), 'ownerId', o.current_owner_id,
        'leadOwner', placement.officer_name(o.original_owner_id), 'leadOwnerId', o.original_owner_id,
        'acquiredOn', o.acquired_on, 'acquiredCohort', o.acquired_cohort,
        'seasons', (SELECT count(DISTINCT d.academic_year) FROM placement.drives d WHERE d.company_id = o.company_id AND d.status <> 'cancelled'),
        'drives', (SELECT count(*) FROM placement.drives d WHERE d.company_id = o.company_id AND d.status <> 'cancelled'),
        'assistedDrives', (SELECT count(*) FROM placement.drives d WHERE d.company_id = o.company_id AND d.status <> 'cancelled'
                            AND d.submitted_by IS NOT NULL AND d.submitted_by <> o.original_owner_id),
        'pending', (SELECT count(*) FROM placement.publish_requests r WHERE r.company_id = o.company_id AND r.status = 'pending'))
        ORDER BY lower(c.name)) FROM placement.company_owners o JOIN placement.companies c ON c.id = o.company_id), '[]'),
    'officers', coalesce((SELECT jsonb_agg(x ORDER BY x->>'name') FROM (
        SELECT jsonb_build_object('id', f.user_id, 'name', placement.officer_name(f.user_id), 'active', f.active,
          'acquired', (SELECT count(*) FROM placement.company_owners o WHERE o.original_owner_id = f.user_id),
          'owns', (SELECT count(*) FROM placement.company_owners o WHERE o.current_owner_id = f.user_id),
          'assisted', (SELECT count(*) FROM placement.publish_requests r WHERE r.requester_id = f.user_id AND r.status = 'approved'),
          'sentPending', (SELECT count(*) FROM placement.publish_requests r WHERE r.requester_id = f.user_id AND r.status = 'pending'),
          'toDecide', (SELECT count(*) FROM placement.publish_requests r JOIN placement.company_owners o ON o.company_id = r.company_id
                       WHERE o.current_owner_id = f.user_id AND r.status = 'pending'),
          'delayed', (SELECT count(*) FROM placement.publish_requests r JOIN placement.company_owners o ON o.company_id = r.company_id
                      WHERE o.current_owner_id = f.user_id AND r.status = 'pending' AND r.created_at < now() - interval '48 hours')) AS x
        FROM placement.officers f WHERE NOT f.hidden) y), '[]'),
    'counts', coalesce((SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*) n FROM placement.publish_requests GROUP BY status) x), '{}'),
    'delayed', coalesce((SELECT jsonb_agg(placement.request_json(r) ORDER BY r.created_at) FROM placement.publish_requests r
        WHERE r.status = 'pending' AND r.created_at < now() - interval '48 hours'), '[]'),
    'conflicts', coalesce((SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'at', e.created_at, 'companyId', e.company_id,
        'company', (SELECT name FROM placement.companies WHERE id = e.company_id), 'officer', placement.officer_name(e.actor_id),
        'attempted', e.details->>'name') ORDER BY e.id DESC)
      FROM (SELECT * FROM placement.ownership_events WHERE kind IN ('duplicate_blocked', 'outreach_blocked', 'publish_blocked')
            ORDER BY id DESC LIMIT 100) e), '[]'),
    'recent', coalesce((SELECT jsonb_agg(x) FROM (
        SELECT jsonb_build_object('kind', e.kind, 'at', e.created_at, 'companyId', e.company_id,
          'company', (SELECT name FROM placement.companies WHERE id = e.company_id),
          'actor', placement.officer_name(e.actor_id), 'officer', placement.officer_name(e.officer_id)) AS x
        FROM placement.ownership_events e WHERE e.kind NOT IN ('reminded', 'delayed_notice') ORDER BY e.id DESC LIMIT 100) y), '[]'));
END $$;

-- A blocked attempt (duplicate registration, outreach or publish on an owned
-- company) is recorded in its own transaction after the refusal.
CREATE FUNCTION placement.record_conflict(p_company uuid, p_kind text, p_details jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE who uuid := placement.assert_officer();
BEGIN
  IF p_kind NOT IN ('duplicate_blocked', 'outreach_blocked', 'publish_blocked') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM placement.companies WHERE id = p_company) THEN RETURN; END IF;
  PERFORM placement.log_ownership(p_company, NULL, p_kind, who,
    jsonb_build_object('name', left(coalesce(p_details->>'name', ''), 200)));
END $$;

-- ---------------------------------------------------------------------------
-- 9. Reminders: never an approval. The owner from 48 hours, the Chief from 5 days.
-- ---------------------------------------------------------------------------
CREATE FUNCTION placement.send_ownership_reminders(p_today date) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE sent integer := 0; r record; chief record;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Reminders are sent by the worker only.';
  END IF;
  FOR r IN
    SELECT q.*, o.current_owner_id, c.name AS company FROM placement.publish_requests q
    JOIN placement.company_owners o ON o.company_id = q.company_id JOIN placement.companies c ON c.id = q.company_id
    WHERE q.status = 'pending' AND q.created_at < now() - interval '48 hours'
      AND NOT EXISTS (SELECT 1 FROM placement.ownership_events e WHERE e.request_id = q.id AND e.kind = 'reminded'
                      AND ((e.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date = p_today)
  LOOP
    PERFORM placement.notify_officer(r.current_owner_id, 'ownership_reminder',
      'Waiting for your approval: ' || coalesce(r.summary->>'title', 'company update') || ' (' || r.company || ')',
      placement.officer_name(r.requester_id) || ' sent this ' || floor(extract(epoch FROM now() - r.created_at) / 86400)::int
        || ' day(s) ago. It stays unpublished until you decide.',
      '/placement/approvals/' || r.id, r.id);
    INSERT INTO placement.ownership_events(company_id, request_id, kind, officer_id, details)
    VALUES (r.company_id, r.id, 'reminded', r.current_owner_id, '{}');
    sent := sent + 1;
    IF r.created_at < now() - interval '5 days' THEN
      FOR chief IN SELECT user_id FROM placement.officers WHERE active AND NOT hidden AND access = 'full' AND user_id <> r.current_owner_id LOOP
        PERFORM placement.notify_officer(chief.user_id, 'ownership_delayed',
          'Delayed approval: ' || coalesce(r.summary->>'title', 'company update') || ' (' || r.company || ')',
          placement.officer_name(r.current_owner_id) || ' has not decided ' || placement.officer_name(r.requester_id)
            || '''s request for ' || floor(extract(epoch FROM now() - r.created_at) / 86400)::int
            || ' days. Only the owner can decide; you can follow up with them.',
          '/placement/team/ownership', r.id);
        sent := sent + 1;
      END LOOP;
      INSERT INTO placement.ownership_events(company_id, request_id, kind, officer_id, details)
      VALUES (r.company_id, r.id, 'delayed_notice', r.current_owner_id, '{}');
    END IF;
  END LOOP;
  RETURN sent;
END $$;

-- ---------------------------------------------------------------------------
-- 10. Attribution in the performance views.
-- ---------------------------------------------------------------------------
-- new_business: the row can count as a company acquisition (the company is
-- unowned, or this row acquired it). Repeat work on an owned company is not
-- a new acquisition.
CREATE OR REPLACE VIEW placement.outreach_effective AS
SELECT o.*, c.name AS company_name, c.industry AS company_industry,
  c.hr_name AS company_hr_name, c.hr_email AS company_hr_email, c.hr_phone AS company_hr_phone,
  d.first_drive_on, d.drives,
  CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END AS eff_converted_on,
  CASE WHEN o.status = 'converted' OR d.first_drive_on IS NOT NULL THEN 'converted' ELSE o.status END AS eff_status,
  coalesce(o.responded_on, o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_responded_on,
  coalesce(o.interested_on, CASE WHEN o.status = 'converted' THEN o.converted_on ELSE d.first_drive_on END) AS eff_interested_on,
  (co.company_id IS NULL OR co.source_outreach_id = o.id) AS new_business
FROM placement.outreach o
JOIN placement.companies c ON c.id = o.company_id
LEFT JOIN placement.company_owners co ON co.company_id = o.company_id
LEFT JOIN LATERAL (
  SELECT min(((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date) AS first_drive_on, count(*)::int AS drives
  FROM placement.drives dr
  WHERE dr.company_id = o.company_id
    AND dr.status <> 'cancelled'
    AND left(dr.academic_year, 4)::int = o.cohort_year
    AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
) d ON true
WHERE placement.performance_reader();

CREATE OR REPLACE VIEW placement.outreach_company_drives AS
SELECT d.id, d.company_id, left(d.academic_year, 4)::int AS cohort_year, d.title, d.status, d.drive_date, d.registration_deadline,
  d.package_lpa, d.branches, d.min_cgpa, d.max_backlogs,
  ((d.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date AS created_on,
  d.lead_owner_id, d.submitted_by, d.published
FROM placement.drives d WHERE placement.performance_reader();

CREATE OR REPLACE VIEW placement.outreach_companies AS
SELECT c.id, c.name, c.industry, c.active, o.current_owner_id AS owner_id, placement.officer_name(o.current_owner_id) AS owner_name
FROM placement.companies c LEFT JOIN placement.company_owners o ON o.company_id = c.id
WHERE placement.performance_reader();

-- Offers are credited to the company's original owner (lead_owner_id on the
-- drive) when it has one, else to the outreach row as before. assisted_by is
-- the officer who submitted a drive of someone else's company.
CREATE OR REPLACE VIEW placement.outreach_offers AS
SELECT o.id AS outreach_id, coalesce(dr.lead_owner_id, o.officer_id) AS officer_id,
  CASE WHEN left(dr.academic_year, 4) ~ '^[0-9]{4}$' THEN left(dr.academic_year, 4)::int END AS cohort_year,
  dr.company_id, f.id AS offer_id, r.student_id, f.status, f.package_lpa,
  ((f.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date AS offered_on,
  CASE WHEN dr.submitted_by IS DISTINCT FROM coalesce(dr.lead_owner_id, o.officer_id) THEN dr.submitted_by END AS assisted_by
FROM placement.drives dr
JOIN placement.registrations r ON r.drive_id = dr.id
JOIN placement.offers f ON f.registration_id = r.id
LEFT JOIN placement.outreach o ON o.company_id = dr.company_id
  AND left(dr.academic_year, 4) ~ '^[0-9]{4}$'
  AND o.cohort_year = left(dr.academic_year, 4)::int
  AND ((dr.created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date >= o.approached_on
WHERE dr.status <> 'cancelled' AND f.status <> 'revoked' AND coalesce(dr.lead_owner_id, o.officer_id) IS NOT NULL
  AND placement.performance_reader();

-- ---------------------------------------------------------------------------
-- 11. FRIDAY can read ownership (officers already see owners in the app).
-- ---------------------------------------------------------------------------
CREATE VIEW friday.company_owners AS
SELECT o.company_id, c.name AS company, o.current_owner_id AS owner_id, placement.officer_name(o.current_owner_id) AS owner,
  o.original_owner_id AS lead_owner_id, placement.officer_name(o.original_owner_id) AS lead_owner,
  o.acquired_on, o.acquired_cohort, o.acquired_cohort + 1 AS acquired_batch
FROM placement.company_owners o JOIN placement.companies c ON c.id = o.company_id;

CREATE VIEW friday.publish_requests AS
SELECT r.id, r.company_id, c.name AS company, r.kind, r.summary->>'title' AS title, r.summary->>'batch' AS batch,
  r.summary->>'employment_type' AS employment_type, r.requester_id, placement.officer_name(r.requester_id) AS requester,
  r.owner_id, placement.officer_name(r.owner_id) AS owner, r.status, r.created_at, r.decided_at,
  placement.officer_name(r.decided_by) AS decided_by
FROM placement.publish_requests r JOIN placement.companies c ON c.id = r.company_id;

REVOKE ALL ON friday.company_owners, friday.publish_requests FROM PUBLIC;
GRANT SELECT ON friday.company_owners, friday.publish_requests TO dsu_friday_reader, dsu_friday_safe;

-- ---------------------------------------------------------------------------
-- 12. Privileges. Tables are written only by the functions above.
-- ---------------------------------------------------------------------------
REVOKE ALL ON placement.company_owners, placement.ownership_events, placement.publish_requests, placement.ownership_handovers,
  placement.company_aliases FROM PUBLIC, anon, authenticated;
REVOKE ALL ON placement.company_owners, placement.ownership_events, placement.publish_requests, placement.ownership_handovers,
  placement.company_aliases FROM dsu_placement;
GRANT SELECT ON placement.company_owners, placement.publish_requests TO dsu_api;

DO $$ DECLARE f text; BEGIN
  FOREACH f IN ARRAY ARRAY[
    'placement.company_name_key(text)', 'placement.company_domain(text)', 'placement.drive_material(placement.drives)',
    'placement.company_material(placement.companies)', 'placement.officer_name(uuid)', 'placement.owner_summary(uuid)',
    'placement.refuse_change()', 'placement.company_owner_guard()', 'placement.company_identity()', 'placement.company_keep_alias()',
    'placement.drive_owner_guard()', 'placement.outreach_owner_guard()', 'placement.claim_company(uuid,uuid,uuid,integer,date)',
    'placement.outreach_claim()', 'placement.drive_claim()', 'placement.log_ownership(uuid,uuid,text,uuid,jsonb)',
    'placement.notify_officer(uuid,text,text,text,text,uuid)', 'placement.request_brief(jsonb)',
    'placement.request_input(jsonb,jsonb,text[])', 'placement.request_changes(jsonb,jsonb)', 'placement.open_publish_request(uuid,text,uuid,uuid,jsonb,text,uuid)',
    'placement.submit_publish_request(jsonb)', 'placement.apply_changes(text,uuid,jsonb,text[])',
    'placement.decide_publish_request(uuid,jsonb)', 'placement.withdraw_publish_request(uuid)',
    'placement.offer_handover(uuid,uuid,text)', 'placement.respond_handover(uuid,text)',
    'placement.request_json(placement.publish_requests)', 'placement.approval_list(jsonb)', 'placement.approval_detail(uuid)',
    'placement.company_ownership(uuid)', 'placement.company_owner_list()', 'placement.company_lookup(text,text)',
    'placement.ownership_overview(jsonb)', 'placement.record_conflict(uuid,text,jsonb)', 'placement.send_ownership_reminders(date)']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $$;
-- Called by the API (each checks the officer itself).
GRANT EXECUTE ON FUNCTION placement.submit_publish_request(jsonb), placement.decide_publish_request(uuid,jsonb),
  placement.withdraw_publish_request(uuid), placement.offer_handover(uuid,uuid,text), placement.respond_handover(uuid,text),
  placement.approval_list(jsonb), placement.approval_detail(uuid), placement.company_ownership(uuid), placement.company_owner_list(),
  placement.company_lookup(text,text), placement.ownership_overview(jsonb), placement.record_conflict(uuid,text,jsonb),
  placement.send_ownership_reminders(date) TO dsu_api;
-- Used inside views and by review_request (owned by dsu_placement).
GRANT EXECUTE ON FUNCTION placement.officer_name(uuid), placement.company_name_key(text), placement.company_domain(text),
  placement.drive_material(placement.drives), placement.company_material(placement.companies), placement.owner_summary(uuid)
  TO dsu_api, dsu_placement, dsu_friday_reader, dsu_friday_safe;
GRANT EXECUTE ON FUNCTION placement.open_publish_request(uuid,text,uuid,uuid,jsonb,text,uuid) TO dsu_placement;
GRANT SELECT ON placement.company_owners TO dsu_placement;
