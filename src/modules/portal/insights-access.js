import { httpError } from "../../platform/http/errors.js";

// Insights is the Placement-Officer ('full') workspace's analysis area. The
// Placement ('standard') workspace keeps every other officer tool. These reads
// are Insights: department and batch analytics, and the cohort summary or
// charts filtered by branch or search (Home filters by batch only).
const INSIGHTS_RESOURCES = new Set(["departments", "batch"]);
const has = (query, key) => typeof query?.[key] === "string" && query[key].trim() !== "";

export function isInsightsRead(resource, query = {}) {
  if (INSIGHTS_RESOURCES.has(resource)) return true;
  if (resource === "overview" || resource === "overview_charts")
    return has(query, "department") || has(query, "search");
  return false;
}

/** Throws 403 when the signed-in officer may not read Insights. Run inside withActor. */
export async function assertInsightsAccess(client) {
  const { rows } = await client.query("SELECT placement.officer_access() AS access");
  // NULL (not an officer) is left to the SQL read, which returns its own 401/403.
  if (rows[0]?.access === "standard")
    throw httpError(403, "INSIGHTS_FORBIDDEN", "Insights is available to Placement Officers only.");
}
