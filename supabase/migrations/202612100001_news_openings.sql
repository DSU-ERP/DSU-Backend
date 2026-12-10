-- News openings: every verified opening a News report found, kept until it
-- closes, so each run adds to the list instead of replacing it. One row per
-- link (the same opening found again updates its row). An opening is shown
-- while its deadline has not passed, or, when it lists no deadline, while a
-- search has found it again within 30 days. Officers can hide one; a hidden
-- opening stays hidden when it is found again. Public web listings only,
-- never student data.
CREATE TABLE placement.news_openings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url text NOT NULL UNIQUE CHECK (length(url) <= 500),
  title text NOT NULL CHECK (length(title) <= 200),
  organizer text CHECK (length(organizer) <= 120),
  category text NOT NULL CHECK (length(category) <= 30),
  location text CHECK (length(location) <= 120),
  mode text NOT NULL CHECK (length(mode) <= 20),
  deadline date,
  eligibility text CHECK (length(eligibility) <= 200),
  summary text NOT NULL CHECK (length(summary) <= 400),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  times_seen integer NOT NULL DEFAULT 1,
  first_report_id uuid REFERENCES placement.news_reports(id) ON DELETE SET NULL,
  hidden_at timestamptz,
  hidden_by uuid REFERENCES auth.users(id) ON DELETE SET NULL
);
CREATE INDEX news_openings_deadline ON placement.news_openings (deadline);
CREATE INDEX news_openings_last_seen ON placement.news_openings (last_seen_at DESC);

REVOKE ALL ON placement.news_openings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON placement.news_openings TO dsu_api;
ALTER TABLE placement.news_openings ENABLE ROW LEVEL SECURITY;
-- Same model as news_reports: the API checks placement.officer_access() =
-- 'full' before serving or changing openings; report runs write without an actor.
CREATE POLICY news_openings_api ON placement.news_openings TO dsu_api USING (true) WITH CHECK (true);

-- DATA: start the list from the reports already made. Each link takes its
-- details from the newest report that found it and its first-seen time from
-- the oldest. Items were validated when the reports were made (deadline is
-- YYYY-MM-DD or null).
WITH found AS (
  SELECT r.id AS report_id, r.finished_at, i.*
    FROM placement.news_reports r
   CROSS JOIN LATERAL jsonb_to_recordset(r.items) AS i(
     title text, organizer text, category text, location text, mode text,
     deadline text, eligibility text, summary text, url text)
   WHERE r.status = 'ready' AND i.url IS NOT NULL AND i.title IS NOT NULL
),
seen AS (
  SELECT url, min(finished_at) AS first_at, max(finished_at) AS last_at, count(*)::int AS times
    FROM found GROUP BY url
),
first_report AS (
  SELECT DISTINCT ON (url) url, report_id FROM found ORDER BY url, finished_at ASC
),
latest AS (
  SELECT DISTINCT ON (url) * FROM found ORDER BY url, finished_at DESC
)
INSERT INTO placement.news_openings
  (url, title, organizer, category, location, mode, deadline, eligibility, summary,
   first_seen_at, last_seen_at, times_seen, first_report_id)
SELECT l.url, left(l.title, 200), left(l.organizer, 120), coalesce(l.category, 'other'), left(l.location, 120),
       coalesce(l.mode, 'unknown'),
       CASE WHEN l.deadline ~ '^\d{4}-\d{2}-\d{2}$' THEN l.deadline::date END,
       left(l.eligibility, 200), left(coalesce(l.summary, ''), 400),
       s.first_at, s.last_at, s.times, f.report_id
  FROM latest l JOIN seen s USING (url) JOIN first_report f USING (url)
 WHERE length(l.url) <= 500;
