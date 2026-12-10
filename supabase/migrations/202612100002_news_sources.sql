-- News sources beyond web search: job boards of companies that recruit from
-- DSU (Greenhouse, Lever, Ashby), coding-contest calendars and job APIs, and
-- openings added by officers or read from company emails forwarded to the
-- News inbox. Officer and email openings may have no link. Email openings
-- wait for an officer to approve them (pending) before they are listed.
ALTER TABLE placement.news_openings
  ALTER COLUMN url DROP NOT NULL,
  ADD COLUMN source text NOT NULL DEFAULT 'web'
    CHECK (source IN ('web', 'codeforces', 'clist', 'adzuna', 'greenhouse', 'lever', 'ashby', 'officer', 'email')),
  ADD COLUMN pending boolean NOT NULL DEFAULT false,
  ADD COLUMN added_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN company_id uuid REFERENCES placement.companies(id) ON DELETE SET NULL,
  -- Where an email opening came from: the email's subject and sender.
  ADD COLUMN origin text CHECK (length(origin) <= 300);

-- The job board found for each recruiter, or none (kind NULL). Companies
-- with no board are checked again after 30 days.
CREATE TABLE placement.news_company_boards (
  company_id uuid PRIMARY KEY REFERENCES placement.companies(id) ON DELETE CASCADE,
  kind text CHECK (kind IN ('greenhouse', 'lever', 'ashby')),
  slug text CHECK (length(slug) <= 100),
  checked_at timestamptz NOT NULL DEFAULT now(),
  jobs_seen integer NOT NULL DEFAULT 0,
  CHECK ((kind IS NULL) = (slug IS NULL))
);

-- Emails already read from the News inbox (one row per Message-ID).
CREATE TABLE placement.news_inbox (
  message_id text PRIMARY KEY CHECK (length(message_id) <= 300),
  subject text CHECK (length(subject) <= 300),
  sender text CHECK (length(sender) <= 300),
  received_at timestamptz,
  processed_at timestamptz NOT NULL DEFAULT now(),
  openings integer NOT NULL DEFAULT 0,
  error text CHECK (length(error) <= 300)
);

-- Background News jobs (the inbox check) take a lease so that only one API
-- instance runs each at a time.
CREATE TABLE placement.news_jobs (
  name text PRIMARY KEY CHECK (length(name) <= 40),
  leased_until timestamptz,
  last_run_at timestamptz,
  last_error text CHECK (length(last_error) <= 300)
);

REVOKE ALL ON placement.news_company_boards, placement.news_inbox, placement.news_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON placement.news_company_boards, placement.news_inbox, placement.news_jobs TO dsu_api;
ALTER TABLE placement.news_company_boards ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.news_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE placement.news_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY news_company_boards_api ON placement.news_company_boards TO dsu_api USING (true) WITH CHECK (true);
CREATE POLICY news_inbox_api ON placement.news_inbox TO dsu_api USING (true) WITH CHECK (true);
CREATE POLICY news_jobs_api ON placement.news_jobs TO dsu_api USING (true) WITH CHECK (true);

-- For the News worker (app.sync_worker) only: every recruiter with a known
-- job board, and up to p_limit recruiters whose board should be looked for
-- now (never checked, or none found more than 30 days ago). Company names
-- only.
CREATE FUNCTION placement.news_boards(p_limit integer)
RETURNS TABLE (company_id uuid, name text, short_name text, website text, kind text, slug text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT student.sync_worker() THEN
    RAISE SQLSTATE 'PT403' USING MESSAGE = 'Only the News worker can list recruiters.';
  END IF;
  RETURN QUERY
    SELECT c.id, c.name, c.short_name, c.website, b.kind, b.slug
      FROM placement.companies c JOIN placement.news_company_boards b ON b.company_id = c.id
     WHERE b.kind IS NOT NULL
    UNION ALL
    (SELECT c.id, c.name, c.short_name, c.website, NULL::text, NULL::text
       FROM placement.companies c
       LEFT JOIN placement.news_company_boards b ON b.company_id = c.id
      WHERE b.company_id IS NULL OR (b.kind IS NULL AND b.checked_at < now() - interval '30 days')
      ORDER BY b.checked_at NULLS FIRST, c.name
      LIMIT least(greatest(p_limit, 0), 100));
END $$;
REVOKE ALL ON FUNCTION placement.news_boards(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION placement.news_boards(integer) TO dsu_api;
