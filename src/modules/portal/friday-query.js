// FRIDAY's open-ended database lookup for placement officers. The model writes
// one SELECT over the friday.* views; it runs inside friday_exec.run_reader
// (owned by dsu_friday_reader, which can read only the friday schema) in a
// read-only transaction with a short timeout and a row cap, after the caller is
// confirmed as an active officer. Inside that function the SQL cannot switch
// role, and the views know the officer from a row it cannot forge
// (friday-sandbox.js), so tables, auth data and fees stay out of reach.
import { createHash } from "node:crypto";
import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { enterFridaySandbox, runFridaySelect } from "./friday-sandbox.js";

export const MAX_ROWS = 200;
const MAX_SQL = 6000;

/** Returns the SELECT to run, or throws a 400 the model can act on. */
export function cleanFridaySql(input) {
  const sql = String(input ?? "").trim().replace(/;\s*$/, "").trim();
  if (!sql) throw httpError(400, "QUERY_INVALID", "Write one SELECT query.");
  if (sql.length > MAX_SQL) throw httpError(400, "QUERY_INVALID", `Keep the query under ${MAX_SQL} characters.`);
  if (sql.includes(";")) throw httpError(400, "QUERY_INVALID", "Send exactly one statement, without semicolons.");
  if (!/^(select|with)\b/i.test(sql)) throw httpError(400, "QUERY_INVALID", "Only SELECT queries (optionally starting with WITH) are allowed.");
  return sql;
}

const MESSAGES = {
  "42501": "That object is not available. Query only the friday views: students, offers, drives, companies, registrations, round_results, test_results, points, predictions, skill_profiles, platform_accounts, platform_metrics, github_stats, leetcode_stats, github_projects, officers, outreach, outreach_activity, outreach_offers, officer_targets, team_reports.",
  "57014": "The query took too long. Add filters or aggregate instead of returning everything.",
  "25006": "Only read-only queries are allowed.",
};

export function registerFridayQueryRoutes(api, { pool }) {
  api.post(
    "/placement/friday/query",
    { bodyLimit: 20000, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (req) => {
      const { sql: raw } = z.object({ sql: z.string().max(MAX_SQL + 100) }).strict().parse(req.body);
      const sql = cleanFridaySql(raw);
      req.log.info({ event: "friday_query", sha: createHash("sha256").update(sql).digest("hex").slice(0, 16), length: sql.length });
      return withActor(pool, req.actor.id, async (client) => {
        let access;
        try {
          access = (await client.query("SELECT placement.officer_access() AS access")).rows[0]?.access;
        } catch (error) {
          throw databaseError(error);
        }
        if (!access) throw httpError(403, "OFFICER_REQUIRED", "Placement Officer access is required.");
        await enterFridaySandbox(client, { actor: req.actor.id, access, timeout: "8s" });
        try {
          const result = await runFridaySelect(client, sql, { role: "reader", maxRows: MAX_ROWS + 1 });
          const rows = result.rows.slice(0, MAX_ROWS);
          // The web client expects every backend response wrapped in `data`.
          return {
            data: {
              columns: result.columns,
              rows,
              rowCount: rows.length,
              truncated: result.rows.length > MAX_ROWS,
            },
          };
        } catch (error) {
          const message = MESSAGES[error.code] || String(error.message || "The query failed.").slice(0, 300);
          throw httpError(400, "QUERY_FAILED", message);
        }
      });
    },
  );
}
