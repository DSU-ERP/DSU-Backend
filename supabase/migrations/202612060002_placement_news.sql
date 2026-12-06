-- News: AI reports of open jobs, internships, hackathons, coding contests and
-- similar opportunities for engineering students, found by live web search.
-- One automatic report per IST day (the unique index lets only one API
-- instance start it) plus manual refreshes by Placement-Officer (full access)
-- accounts. Reports hold public web listings only, never student data.
CREATE TABLE placement.news_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('daily', 'manual')),
  report_date date NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ready', 'failed')),
  requested_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary text CHECK (length(summary) <= 2000),
  items jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items) = 'array'),
  sources jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(sources) = 'array'),
  error text CHECK (length(error) <= 500),
  cost_usd numeric(10, 5)
);
CREATE UNIQUE INDEX news_reports_one_daily ON placement.news_reports (report_date) WHERE kind = 'daily';
CREATE INDEX news_reports_recent ON placement.news_reports (started_at DESC);

REVOKE ALL ON placement.news_reports FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON placement.news_reports TO dsu_api;
ALTER TABLE placement.news_reports ENABLE ROW LEVEL SECURITY;
-- The API checks placement.officer_access() = 'full' before serving reports;
-- the scheduler writes without a signed-in actor.
CREATE POLICY news_reports_api ON placement.news_reports TO dsu_api USING (true) WITH CHECK (true);
