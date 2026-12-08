-- FRIDAY skills views: students' skills onboarding, linked platform accounts,
-- verified platform metrics, GitHub and LeetCode figures, and GitHub projects.
--
-- Visibility follows placement.skill_profile(id,'ai') exactly (the function behind
-- the officer profile page and its F.R.I.D.A.Y. purpose,
-- 202610220001_student_intelligence.sql):
--   * accounts the student hid (platform_accounts.visible = false) are absent;
--   * consent comes with onboarding (consent_version >= 1); until then only the
--     platform and its state are shown, never student-provided data;
--   * visibility flags: a missing value means shared, a stored value shares only
--     when it is exactly true;
--   * account details and their metrics need: linked + consent + "platforms";
--   * GitHub activity/contribution metrics need: GitHub linked + consent + "activity"
--     (not "platforms"), as on the profile page;
--   * GitHub projects need: GitHub linked + consent + "projects", and only the
--     repositories the page shows (top 6 by recommendation, featured top 3);
--   * purpose 'ai' drops repository URLs and certification URLs.
-- Tokens, OAuth state, snapshots (raw provider payloads), sync errors, sync jobs
-- and AI summaries are never exposed. The contribution calendar is left out to
-- keep values small. Views are owned by the migration role, so dsu_friday_reader
-- reads them without any access to the student.* tables.

CREATE VIEW friday.skill_profiles AS
SELECT s.id AS student_id,
  -- Same rule as student.skill_status() (hidden accounts still count, as for officers).
  CASE WHEN p.student_id IS NULL THEN 'not_started'
    WHEN p.onboarding_version>=student.onboarding_current_version()
      AND (SELECT count(DISTINCT a.platform) FROM student.platform_accounts a
        WHERE a.student_id=s.id AND a.platform IN ('github','leetcode','linkedin') AND a.state='linked')=3
    THEN 'complete' ELSE 'incomplete' END AS skill_status,
  coalesce(p.onboarding_version,0)>=student.onboarding_current_version() AS onboarding_complete,
  p.onboarding_completed_at,
  p.identity_confirmed_at IS NOT NULL AS identity_confirmed,
  coalesce(p.consent_version,0)>=1 AS consented,
  coalesce(p.visibility->'platforms','true'::jsonb)='true'::jsonb AS shares_platforms,
  coalesce(p.visibility->'projects','true'::jsonb)='true'::jsonb AS shares_projects,
  coalesce(p.visibility->'activity','true'::jsonb)='true'::jsonb AS shares_activity,
  coalesce(p.visibility->'summary','true'::jsonb)='true'::jsonb AS shares_summary,
  p.updated_at
FROM erp.students s LEFT JOIN student.skill_profiles p ON p.student_id=s.id;

CREATE VIEW friday.platform_accounts AS
SELECT a.student_id, a.platform, a.state, x.details_shared,
  CASE WHEN x.details_shared THEN a.handle END AS handle,
  CASE WHEN x.details_shared THEN a.profile_url END AS profile_url,
  CASE WHEN x.details_shared THEN a.auth_method END AS auth_method,
  CASE WHEN x.details_shared THEN a.ownership END AS ownership,
  CASE WHEN x.details_shared THEN a.sync_status END AS sync_status,
  CASE WHEN x.details_shared THEN a.last_synced_at END AS last_synced_at,
  -- Student-submitted figures (HackerRank badges, Kaggle achievements, LeetCode
  -- counts), with certification URLs removed as for purpose 'ai'.
  CASE WHEN x.details_shared THEN
    CASE WHEN jsonb_typeof(a.submitted->'certifications')='array'
      THEN jsonb_set(a.submitted,'{certifications}',(SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(c)='object' THEN c-'url' ELSE c END),'[]'::jsonb)
        FROM jsonb_array_elements(a.submitted->'certifications') c))
      ELSE a.submitted END END AS submitted,
  (a.platform='github' AND a.state='linked' AND v.consented AND v.activity) AS activity_shared,
  (a.platform='github' AND a.state='linked' AND v.consented AND v.projects) AS projects_shared
FROM student.platform_accounts a
LEFT JOIN student.skill_profiles p ON p.student_id=a.student_id
CROSS JOIN LATERAL (SELECT coalesce(p.consent_version,0)>=1 AS consented,
  coalesce(p.visibility->'platforms','true'::jsonb)='true'::jsonb AS platforms,
  coalesce(p.visibility->'projects','true'::jsonb)='true'::jsonb AS projects,
  coalesce(p.visibility->'activity','true'::jsonb)='true'::jsonb AS activity) v
CROSS JOIN LATERAL (SELECT a.state='linked' AND v.consented AND v.platforms AS details_shared) x
WHERE a.visible;

CREATE VIEW friday.platform_metrics AS
SELECT b.student_id, b.platform, m.metric,
  -- METRIC_LABELS in src/modules/intelligence/constants.js, then metricLabel()'s fallback.
  coalesce(l.label, (SELECT upper(left(t,1))||substr(t,2) FROM (SELECT btrim(regexp_replace(m.metric,'[._]+',' ','g')) AS t) z)) AS label,
  CASE WHEN m.metric LIKE 'activity.%' OR m.metric LIKE 'contributions.%' THEN 'activity' ELSE 'platforms' END AS section,
  CASE WHEN octet_length(m.value::text)<=16000 THEN m.value END AS value,
  CASE jsonb_typeof(m.value) WHEN 'number' THEN (m.value#>>'{}')::numeric
    WHEN 'object' THEN CASE WHEN jsonb_typeof(m.value->'value')='number' THEN (m.value->>'value')::numeric END END AS value_number,
  m.verification, m.method, m.note, m.collected_at
FROM student.platform_metrics m
JOIN student.platform_accounts b ON b.id=m.account_id
JOIN friday.platform_accounts a ON a.student_id=b.student_id AND a.platform=b.platform
LEFT JOIN (VALUES
  ('repos.public','Public repositories'),
  ('repos.original','Original public repositories'),
  ('languages.top','Most-used languages (repository share)'),
  ('contributions.total_12m','Contributions (last 12 months)'),
  ('contributions.commits_12m','Commits (last 12 months)'),
  ('contributions.private_12m','Private contributions (last 12 months)'),
  ('contributions.lines_added_52w','Lines added (last 52 weeks)'),
  ('activity.current_streak','Current contribution streak (days)'),
  ('activity.longest_streak','Longest contribution streak (days)'),
  ('activity.active_days','Active days (last 12 months)'),
  ('models.count','Models'),
  ('datasets.count','Datasets'),
  ('spaces.count','Spaces'),
  ('models.top','Top models'),
  ('datasets.top','Top datasets'),
  ('spaces.top','Top spaces'),
  ('problems.solved','Problems solved'),
  ('problems.easy','Easy problems solved'),
  ('problems.medium','Medium problems solved'),
  ('problems.hard','Hard problems solved'),
  ('contest.rating','Contest rating'),
  ('contest.attended','Contests attended'),
  ('topics.solved','Problems solved by topic tag')) l(metric,label) ON l.metric=m.metric
WHERE m.metric<>'activity.calendar'
  AND CASE WHEN m.metric LIKE 'activity.%' OR m.metric LIKE 'contributions.%'
    THEN a.activity_shared ELSE a.details_shared END;

-- One row per student whose linked GitHub shares details or activity. Repository
-- and language columns follow "platforms"; contribution and streak columns follow
-- "activity" (NULL when that section is hidden).
CREATE VIEW friday.github_stats AS
SELECT a.student_id, a.handle, a.profile_url, a.sync_status, a.last_synced_at,
  a.details_shared, a.activity_shared,
  k.public_repos::integer AS public_repos, k.original_repos::integer AS original_repos,
  ARRAY(SELECT e->>'language' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(k.languages)='array' THEN k.languages ELSE '[]'::jsonb END)
    WITH ORDINALITY x(e,i) WHERE jsonb_typeof(e)='object' ORDER BY i) AS top_languages,
  k.languages,
  k.contributions_12m::integer AS contributions_12m, k.commits_12m::integer AS commits_12m,
  k.private_contributions_12m::integer AS private_contributions_12m, k.lines_added_52w::integer AS lines_added_52w,
  k.current_streak::integer AS current_streak, k.longest_streak::integer AS longest_streak, k.active_days::integer AS active_days
FROM friday.platform_accounts a
CROSS JOIN LATERAL (SELECT
    max(m.value_number) FILTER (WHERE m.metric='repos.public') AS public_repos,
    max(m.value_number) FILTER (WHERE m.metric='repos.original') AS original_repos,
    (array_agg(m.value) FILTER (WHERE m.metric='languages.top'))[1] AS languages,
    max(m.value_number) FILTER (WHERE m.metric='contributions.total_12m') AS contributions_12m,
    max(m.value_number) FILTER (WHERE m.metric='contributions.commits_12m') AS commits_12m,
    max(m.value_number) FILTER (WHERE m.metric='contributions.private_12m') AS private_contributions_12m,
    max(m.value_number) FILTER (WHERE m.metric='contributions.lines_added_52w') AS lines_added_52w,
    max(m.value_number) FILTER (WHERE m.metric='activity.current_streak') AS current_streak,
    max(m.value_number) FILTER (WHERE m.metric='activity.longest_streak') AS longest_streak,
    max(m.value_number) FILTER (WHERE m.metric='activity.active_days') AS active_days
  FROM friday.platform_metrics m WHERE m.student_id=a.student_id AND m.platform='github') k
WHERE a.platform='github' AND a.state='linked' AND (a.details_shared OR a.activity_shared);

-- One row per student whose linked LeetCode details are shared (synced figures).
CREATE VIEW friday.leetcode_stats AS
SELECT a.student_id, a.handle, a.profile_url, a.sync_status, a.last_synced_at,
  k.solved::integer AS problems_solved, k.easy::integer AS easy_solved, k.medium::integer AS medium_solved,
  k.hard::integer AS hard_solved, k.rating AS contest_rating, k.attended::integer AS contests_attended
FROM friday.platform_accounts a
CROSS JOIN LATERAL (SELECT
    max(m.value_number) FILTER (WHERE m.metric='problems.solved') AS solved,
    max(m.value_number) FILTER (WHERE m.metric='problems.easy') AS easy,
    max(m.value_number) FILTER (WHERE m.metric='problems.medium') AS medium,
    max(m.value_number) FILTER (WHERE m.metric='problems.hard') AS hard,
    max(m.value_number) FILTER (WHERE m.metric='contest.rating') AS rating,
    max(m.value_number) FILTER (WHERE m.metric='contest.attended') AS attended
  FROM friday.platform_metrics m WHERE m.student_id=a.student_id AND m.platform='leetcode') k
WHERE a.platform='leetcode' AND a.details_shared;

-- The GitHub projects the profile page shows: the top 6 repositories by
-- recommendation score and the featured top 3 (GitHub pinned first, then the
-- student's picks). No URLs, as for purpose 'ai'.
CREATE VIEW friday.github_projects AS
WITH gh AS (
  SELECT b.id, b.student_id FROM student.platform_accounts b
  JOIN friday.platform_accounts a ON a.student_id=b.student_id AND a.platform=b.platform
  WHERE b.platform='github' AND a.projects_shared),
ranked AS (
  SELECT r.*, row_number() OVER (PARTITION BY r.account_id
    ORDER BY r.recommendation_score DESC NULLS LAST, r.stars DESC, r.repo_id) AS list_rank
  FROM student.github_repositories r JOIN gh ON gh.id=r.account_id),
candidates AS (
  SELECT r.account_id, r.repo_id, 'github_pinned'::text AS source, 0 AS grp, r.pin_order AS ord
    FROM ranked r WHERE r.pinned
  UNION ALL
  SELECT fp.account_id, fp.repo_id, 'student_selected', 1, fp.position
    FROM student.featured_projects fp JOIN gh ON gh.id=fp.account_id AND gh.student_id=fp.student_id),
dedup AS (
  SELECT DISTINCT ON (c.account_id, c.repo_id) c.* FROM candidates c
  ORDER BY c.account_id, c.repo_id, c.grp, c.ord NULLS LAST),
featured AS (
  SELECT d.*, row_number() OVER (PARTITION BY d.account_id ORDER BY d.grp, d.ord NULLS LAST, d.repo_id) AS pos FROM dedup d)
SELECT gh.student_id, r.name, r.full_name, r.description, r.primary_language, r.stars, r.pushed_at, r.has_readme,
  r.recommendation_score, r.recommendation_reasons,
  CASE WHEN r.list_rank<=6 THEN r.list_rank::integer END AS list_position,
  CASE WHEN f.pos<=3 THEN f.pos::integer END AS featured_position,
  CASE WHEN f.pos<=3 THEN f.source END AS featured_source
FROM ranked r JOIN gh ON gh.id=r.account_id
LEFT JOIN featured f ON f.account_id=r.account_id AND f.repo_id=r.repo_id
WHERE r.list_rank<=6 OR f.pos<=3;

REVOKE ALL ON friday.skill_profiles, friday.platform_accounts, friday.platform_metrics, friday.github_stats,
  friday.leetcode_stats, friday.github_projects FROM PUBLIC;
GRANT SELECT ON friday.skill_profiles, friday.platform_accounts, friday.platform_metrics, friday.github_stats,
  friday.leetcode_stats, friday.github_projects TO dsu_friday_reader;
-- Pure helper the views call (no table access).
GRANT EXECUTE ON FUNCTION student.onboarding_current_version() TO dsu_friday_reader;
