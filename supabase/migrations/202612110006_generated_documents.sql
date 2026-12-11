-- Documents FRIDAY generates for placement officers (PDF, PowerPoint, Excel),
-- on request or on a schedule (daily and weekly updates).
--
-- * Only placement officers (junior and Chief) can create, list or download
--   them; students and companies never reach these functions.
-- * Every number comes from the read-only friday.* views. Without the
--   officer's explicit request a document is built as dsu_friday_safe, a role
--   that cannot read student contact columns at all (phone, emails, WhatsApp,
--   parent details), so a renamed or aliased column cannot leak them either.
-- * An officer sees the documents they made and the scheduled ones. Each
--   document records who made it, from what, and whether contacts were in it.
-- * Generated files are small and can be made again, so the bytes are kept
--   here for 90 days and then removed.

CREATE TABLE placement.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,          -- NULL = scheduled, shared with all officers
  kind text NOT NULL CHECK (kind IN ('custom', 'daily', 'weekly')),
  format text NOT NULL CHECK (format IN ('pdf', 'pptx', 'xlsx')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  filename text NOT NULL CHECK (length(filename) BETWEEN 5 AND 200),
  mime text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 1 AND 15728640),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bytea NOT NULL,
  spec jsonb NOT NULL,
  includes_contacts boolean NOT NULL DEFAULT false,
  period_start date,
  period_end date,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'custom') = (owner_id IS NOT NULL))
);
CREATE INDEX documents_owner ON placement.documents (owner_id, created_at DESC);
CREATE INDEX documents_scheduled ON placement.documents (created_at DESC) WHERE owner_id IS NULL;
-- One scheduled document per kind, format and period.
CREATE UNIQUE INDEX documents_schedule_once ON placement.documents (kind, format, period_start) WHERE owner_id IS NULL;

ALTER TABLE placement.documents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON placement.documents FROM PUBLIC, anon, authenticated;

-- Saves a generated file. Officers save their own; the scheduler (sync worker,
-- no signed-in user) saves the shared daily and weekly updates.
CREATE FUNCTION placement.save_document(p_kind text, p_format text, p_title text, p_filename text, p_mime text,
  p_bytes bytea, p_sha256 text, p_spec jsonb, p_contacts boolean, p_start date, p_end date)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := erp.actor_id(); new_id uuid;
BEGIN
  IF p_kind = 'custom' THEN
    IF actor IS NULL OR placement.officer_access() IS NULL THEN
      RAISE SQLSTATE 'PT403' USING MESSAGE = 'Placement Officer access is required.';
    END IF;
  ELSIF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Scheduled documents are made by the server only.';
  END IF;
  INSERT INTO placement.documents (owner_id, kind, format, title, filename, mime, size, sha256, bytes, spec,
    includes_contacts, period_start, period_end)
  VALUES (CASE WHEN p_kind = 'custom' THEN actor END, p_kind, p_format, btrim(p_title), p_filename, p_mime,
    length(p_bytes), p_sha256, p_bytes, p_spec, coalesce(p_contacts, false), p_start, p_end)
  ON CONFLICT DO NOTHING
  RETURNING id INTO new_id;
  -- Officer-made documents are audited (who, what, contacts or not).
  IF new_id IS NOT NULL AND actor IS NOT NULL THEN
    INSERT INTO placement.events (actor_id, action, resource_id, details)
    VALUES (actor, 'document.generate', new_id,
      jsonb_build_object('kind', p_kind, 'format', p_format, 'title', left(p_title, 200), 'contacts', coalesce(p_contacts, false)));
  END IF;
  RETURN new_id;
END $$;

-- What the signed-in officer may see: their own documents and the scheduled ones.
CREATE FUNCTION placement.list_documents(p_limit integer DEFAULT 50)
RETURNS TABLE (id uuid, kind text, format text, title text, filename text, size integer, includes_contacts boolean,
  period_start date, period_end date, created_at timestamptz, mine boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT d.id, d.kind, d.format, d.title, d.filename, d.size, d.includes_contacts, d.period_start, d.period_end,
    d.created_at, d.owner_id IS NOT NULL
  FROM placement.documents d
  WHERE placement.officer_access() IS NOT NULL
    AND (d.owner_id = erp.actor_id() OR d.owner_id IS NULL)
  ORDER BY d.created_at DESC
  LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)
$$;

CREATE FUNCTION placement.read_document(p_id uuid)
RETURNS TABLE (id uuid, title text, filename text, mime text, size integer, bytes bytea)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  RETURN QUERY
    SELECT d.id, d.title, d.filename, d.mime, d.size, d.bytes FROM placement.documents d
    WHERE d.id = p_id AND placement.officer_access() IS NOT NULL
      AND (d.owner_id = erp.actor_id() OR d.owner_id IS NULL);
  IF FOUND AND erp.actor_id() IS NOT NULL THEN
    INSERT INTO placement.events (actor_id, action, resource_id) VALUES (erp.actor_id(), 'document.download', p_id);
  END IF;
END $$;

CREATE FUNCTION placement.delete_document(p_id uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  WITH gone AS (
    DELETE FROM placement.documents d
    WHERE d.id = p_id AND d.owner_id = erp.actor_id() AND placement.officer_access() IS NOT NULL
    RETURNING d.id)
  SELECT EXISTS (SELECT 1 FROM gone)
$$;

-- Retention: run by the scheduler.
CREATE FUNCTION placement.prune_documents() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n integer;
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the server prunes documents.';
  END IF;
  DELETE FROM placement.documents WHERE created_at < now() - interval '90 days';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

REVOKE ALL ON FUNCTION placement.save_document(text, text, text, text, text, bytea, text, jsonb, boolean, date, date),
  placement.list_documents(integer), placement.read_document(uuid), placement.delete_document(uuid),
  placement.prune_documents() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.save_document(text, text, text, text, text, bytea, text, jsonb, boolean, date, date),
  placement.list_documents(integer), placement.read_document(uuid), placement.delete_document(uuid),
  placement.prune_documents() TO dsu_api;

-- Scheduler helpers (sync worker only): skip a period already made, and tell
-- every officer in the bell once a scheduled update is ready.
CREATE FUNCTION placement.has_scheduled_document(p_kind text, p_start date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(current_setting('app.sync_worker', true), '') = 'on'
     AND EXISTS (SELECT 1 FROM placement.documents WHERE owner_id IS NULL AND kind = p_kind AND period_start = p_start)
$$;

CREATE FUNCTION placement.announce_document(p_kind text, p_title text, p_body text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF coalesce(current_setting('app.sync_worker', true), '') <> 'on' THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the server announces scheduled documents.';
  END IF;
  RETURN erp.notify_officers('document.' || p_kind, p_title, p_body, '/placement/documents', 'document', NULL);
END $$;

REVOKE ALL ON FUNCTION placement.has_scheduled_document(text, date), placement.announce_document(text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION placement.has_scheduled_document(text, date), placement.announce_document(text, text, text) TO dsu_api;

-- ------------------------------------------------------------ package category fix
-- placement.package_category was a SQL function calling placement.package_rank.
-- SQL function bodies are parsed with the caller's rights, so the FRIDAY reader
-- roles (no access to the placement schema, by design) got "permission denied
-- for schema placement" from friday.offers.package_category whenever an offer
-- existed. Same bands, no nested call: Regular <=5, Dream <=10, Super Dream <=15,
-- Mega above (LPA).
CREATE OR REPLACE FUNCTION placement.package_category(value numeric) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN value IS NULL OR value < 0 OR value = 'NaN'::numeric OR value = 'Infinity'::numeric THEN NULL
    WHEN value <= 5 THEN 'regular' WHEN value <= 10 THEN 'dream' WHEN value <= 15 THEN 'super-dream' ELSE 'mega' END
$$;

-- ------------------------------------------------------------ contact-safe reader
-- Same reach as dsu_friday_reader, except the student contact columns.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dsu_friday_safe') THEN
    CREATE ROLE dsu_friday_safe NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $roles$;
GRANT dsu_friday_safe TO dsu_api;
GRANT USAGE ON SCHEMA friday TO dsu_friday_safe;

DO $grants$
DECLARE r record; cols text;
BEGIN
  -- Every friday view the reader can read, except students.
  FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'friday' AND c.relkind IN ('v', 'r', 'm') AND c.relname <> 'students'
             AND has_table_privilege('dsu_friday_reader', c.oid, 'SELECT')
  LOOP
    EXECUTE format('GRANT SELECT ON friday.%I TO dsu_friday_safe', r.relname);
  END LOOP;
  -- friday.students without the contact columns.
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO cols
  FROM pg_attribute a
  WHERE a.attrelid = 'friday.students'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname NOT IN ('email', 'personal_email', 'phone', 'whatsapp', 'father_name', 'mother_name',
                          'father_mobile', 'mother_mobile');
  EXECUTE format('GRANT SELECT (%s) ON friday.students TO dsu_friday_safe', cols);
  -- The functions the views call, as for the reader.
  FOR r IN SELECT p.oid::regprocedure AS fn FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname IN ('erp', 'placement', 'student')
             AND EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                         WHERE x.grantee = 'dsu_friday_reader'::regrole AND x.privilege_type = 'EXECUTE')
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO dsu_friday_safe', r.fn);
  END LOOP;
END $grants$;
