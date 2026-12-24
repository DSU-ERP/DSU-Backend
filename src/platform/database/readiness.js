// Objects the current code needs from the latest migrations. Catalog lookups
// work for the restricted runtime role even before it is granted schema usage.
// When a new migration adds something the API depends on, add it here.
const required = [
  ["table", "placement", "news_reports", null],
  // 202612140001_company_ownership.sql, 202612140002_friday_query_sandbox.sql
  ["table", "placement", "company_owners", null],
  ["table", "placement", "publish_requests", null],
  ["function", "placement", "decide_publish_request", null],
  ["column", "placement", "drives", "lead_owner_id"],
  ["function", "friday_exec", "run_reader", null],
  ["function", "placement", "officer_access", null],
  ["function", "student", "clear_platform_data", null],
  ["table", "student", "profiles", null],
  ["table", "student", "registration_drafts", null],
  ["function", "student", "is_officer", null],
  ["function", "student", "registration_context", null],
  ["function", "student", "link_registration", null],
  ["function", "student", "link_by_enrollment", null],
  ["function", "erp", "can_import_students", null],
  ["function", "public", "dsu_friday_rename", null],
  ["column", "student", "attempts", "grading"],
  ["column", "placement", "drives", "published"],
  ["column", "placement", "drives", "min_attendance"],
  ["column", "placement", "drives", "openings"],
  ["column", "placement", "companies", "job_categories"],
  ["function", "student", "placement_record", null],
  ["function", "placement", "notify_eligible_students", null],
  ["column", "student", "attempts", "insights"],
  ["function", "student", "assessment_creator", null],
  ["column", "student", "documents", "meta"],
  ["table", "placement", "drive_intakes", null],
  ["column", "student", "interview_answers", "coaching"],
  ["column", "student", "interviews", "context"],
  // 202610220001_student_intelligence.sql
  ["table", "student", "skill_profiles", null],
  ["column", "student", "skill_profiles", "visibility_saved_at"],
  ["table", "student", "platform_accounts", null],
  ["table", "student", "platform_credentials", null],
  ["table", "student", "platform_snapshots", null],
  ["table", "student", "platform_metrics", null],
  ["table", "student", "github_repositories", null],
  ["table", "student", "featured_projects", null],
  ["table", "student", "profile_summaries", null],
  ["column", "student", "profile_summaries", "sources"],
  ["table", "student", "profile_summary_attempts", null],
  ["table", "student", "sync_jobs", null],
  ["table", "student", "oauth_states", null],
  ["function", "student", "sync_worker", null],
  ["function", "student", "credential_access", null],
  ["function", "student", "onboarding_current_version", null],
  ["function", "student", "skill_status", null],
  ["function", "student", "my_ranking", null],
  ["function", "erp", "cgpa_ranks", null],
  ["function", "placement", "ranked_students", null],
  ["function", "placement", "category_cards", null],
  ["function", "placement", "overview_charts", null],
  ["function", "placement", "student_core", null],
  ["function", "placement", "skill_profile", null],
  ["function", "placement", "lookup_students", null],
  ["function", "placement", "skill_students", null],
  // 202610270001_student_ranking.sql
  ["column", "student", "github_repositories", "evidence"],
  ["column", "student", "platform_accounts", "name_match"],
  ["function", "student", "sync_student_name", null],
  ["table", "ranking", "models", null],
  ["table", "ranking", "scores", null],
  ["table", "ranking", "topic_scores", null],
  ["table", "ranking", "queue", null],
  ["function", "ranking", "calculation_inputs", null],
  ["function", "ranking", "request_recalculation", null],
  ["function", "ranking", "request_full_recalculation", null],
  ["function", "placement", "ranking_overview", null],
  ["function", "placement", "ranking_list", null],
  ["function", "placement", "ranking_student", null],
  // 202611010001_company_portal.sql
  ["table", "company", "members", null],
  ["table", "company", "invites", null],
  ["table", "company", "drive_requests", null],
  ["table", "files", "objects", null],
  ["table", "placement", "drive_audience", null],
  ["column", "placement", "drives", "audience_mode"],
  ["column", "placement", "registrations", "consent_at"],
  ["column", "student", "documents", "file_id"],
  ["function", "company", "is_member", null],
  ["function", "company", "session", null],
  ["function", "company", "accept_invite", null],
  ["function", "files", "can_read", null],
  ["function", "placement", "review_request", null],
  ["function", "placement", "audience_preview", null],
  ["function", "student", "apply_to_drive", null],
  // 202611010002_notifications.sql
  ["table", "erp", "notifications", null],
  ["function", "erp", "notify_officers", null],
  // 202611010003_company_friday.sql
  ["table", "company", "conversations", null],
  ["table", "company", "messages", null],
  // 202611020001_agent_traces.sql
  ["table", "ops", "admins", null],
  ["table", "ops", "agent_runs", null],
  ["table", "ops", "agent_steps", null],
  ["function", "ops", "is_admin", null],
  ["function", "ops", "trace_start", null],
  ["function", "ops", "agent_runs_list", null],
  // 202611040001_audience_selected.sql
  ["column", "placement", "drive_audience_rules", "selected_only"],
  // 202612080011_attempt_expiry.sql
  ["function", "student", "expire_attempts", null],
  // 202612080012_interview_session_expiry.sql
  ["function", "student", "expired_interview_sessions", null],
  // 202612230002_drive_on_hold.sql
  ["column", "placement", "drives", "held_at"],
  // 202612230004_offer_letters_and_insights.sql
  ["function", "student", "offer_letters_due", null],
  // 202612240001_offer_totals_and_packages.sql
  ["function", "placement", "offer_package_required", null],
  ["function", "placement", "offer_stipend", null],
  // 202612240002_cancelled_drives.sql
  ["function", "placement", "cancel_open_offers", null],
  // 202612240004_delete_companies.sql
  ["function", "placement", "can_delete_company", null],
];

const missingSql = `
  SELECT r.kind, r.schema_name || '.' || r.object_name || coalesce('.' || r.column_name, '') AS name
  FROM jsonb_to_recordset($1::jsonb) AS r(kind text, schema_name text, object_name text, column_name text)
  WHERE NOT CASE r.kind
    WHEN 'table' THEN EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = r.schema_name AND c.relname = r.object_name)
    WHEN 'function' THEN EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = r.schema_name AND p.proname = r.object_name)
    ELSE EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = r.schema_name AND c.relname = r.object_name AND a.attname = r.column_name AND NOT a.attisdropped)
  END
  ORDER BY 2`;

export async function schemaStatus(pool) {
  const payload = JSON.stringify(
    required.map(([kind, schema_name, object_name, column_name]) => ({
      kind,
      schema_name,
      object_name,
      column_name,
    })),
  );
  const { rows } = await pool.query(missingSql, [payload]);
  const missing = rows.map((row) => `${row.kind} ${row.name}`);
  if (!missing.length) {
    // Also proves the runtime role can use the student schema.
    await pool.query("SELECT 1 FROM student.profiles LIMIT 0");
  }
  return { ready: missing.length === 0, missing };
}
