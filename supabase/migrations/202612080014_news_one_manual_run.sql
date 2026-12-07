-- A manual News refresh checked for a running or fresh report and then
-- inserted in a separate statement, so two clicks at once could both start a
-- (paid) run. At most one manual report may now be running; the API inserts
-- with ON CONFLICT DO NOTHING against this index.
--
-- DATA: before the index is created, any extra running manual reports (all
-- but the newest) are marked failed with the same message the stale-run
-- expiry writes. Normally there are none: a running report finishes or is
-- expired within minutes.
UPDATE placement.news_reports r
   SET status='failed', finished_at=now(), error='The report did not finish. Try again.'
 WHERE r.kind='manual' AND r.status='running'
   AND r.id <> (SELECT n.id FROM placement.news_reports n
                 WHERE n.kind='manual' AND n.status='running'
                 ORDER BY n.started_at DESC, n.id DESC LIMIT 1);
CREATE UNIQUE INDEX news_reports_one_running_manual ON placement.news_reports (kind)
  WHERE kind='manual' AND status='running';
