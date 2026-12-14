// Permanent company ownership and owner approvals for placement officers.
// Every rule is enforced in the database (placement.* functions and triggers,
// migration 202612140001); these routes only validate input and pass the
// signed-in officer through withActor. Nobody (Chief, admin, worker) has an
// override: decisions are accepted from the company's current owner only.
import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { databaseError } from "../../platform/http/errors.js";

const id = z.uuid();
const note = z.string().trim().max(2000).optional();
// Changes are checked against the real columns in the database.
const changes = z.record(z.string().regex(/^[a-z_]{1,40}$/), z.json()).refine((o) => Object.keys(o).length <= 60, "Too many fields.");

async function call(pool, actor, sql, values) {
  try {
    return await withActor(pool, actor, async (client) => (await client.query(sql, values)).rows[0]?.result ?? null);
  } catch (error) {
    throw databaseError(error);
  }
}

export function registerOwnershipRoutes(api, { pool }) {
  api.get("/placement/approvals", async (req) => {
    const q = z.object({
      box: z.enum(["incoming", "sent", "all"]).optional(),
      status: z.enum(["pending", "changes_requested", "approved", "rejected", "withdrawn", "superseded"]).optional(),
    }).strict().parse(req.query ?? {});
    return { data: await call(pool, req.actor.id, "SELECT placement.approval_list($1::jsonb) AS result", [JSON.stringify(q)]) };
  });

  api.get("/placement/approvals/:id", async (req) => {
    const target = id.parse(req.params.id);
    return { data: await call(pool, req.actor.id, "SELECT placement.approval_detail($1) AS result", [target]) };
  });

  api.post("/placement/approvals", { bodyLimit: 100000 }, async (req) => {
    const body = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("drive"), driveId: id, note }).strict(),
      z.object({ kind: z.literal("drive_change"), driveId: id, changes, note }).strict(),
      z.object({ kind: z.literal("company_update"), companyId: id, changes, note }).strict(),
    ]).parse(req.body);
    const payload = { kind: body.kind, drive_id: body.driveId, company_id: body.companyId, changes: body.changes, note: body.note };
    return { data: await call(pool, req.actor.id, "SELECT placement.submit_publish_request($1::jsonb) AS result", [JSON.stringify(payload)]) };
  });

  api.post("/placement/approvals/:id/decision", async (req) => {
    const target = id.parse(req.params.id);
    const body = z.object({
      decision: z.enum(["approve", "reject", "changes"]),
      comment: z.string().trim().max(2000).optional(),
      revision: z.number().int().positive().optional(),
    }).strict().parse(req.body);
    return { data: await call(pool, req.actor.id, "SELECT placement.decide_publish_request($1, $2::jsonb) AS result", [target, JSON.stringify(body)]) };
  });

  api.post("/placement/approvals/:id/withdraw", async (req) => {
    const target = id.parse(req.params.id);
    return { data: await call(pool, req.actor.id, "SELECT placement.withdraw_publish_request($1) AS result", [target]) };
  });

  api.get("/placement/companies/:id/ownership", async (req) => {
    const target = id.parse(req.params.id);
    return { data: await call(pool, req.actor.id, "SELECT placement.company_ownership($1) AS result", [target]) };
  });

  api.get("/placement/ownership/owners", async (req) => {
    try {
      return {
        data: await withActor(pool, req.actor.id, async (client) =>
          (await client.query(
            `SELECT company_id AS "companyId", owner_id AS "ownerId", owner, lead_owner AS "leadOwner",
               acquired_on::text AS "acquiredOn", acquired_cohort AS "acquiredCohort", owner_id = $1 AS mine
             FROM placement.company_owner_list()`,
            [req.actor.id],
          )).rows),
      };
    } catch (error) {
      throw databaseError(error);
    }
  });

  api.get("/placement/ownership/lookup", async (req) => {
    const q = z.object({ name: z.string().trim().max(200).optional(), website: z.string().trim().max(500).optional() }).strict().parse(req.query ?? {});
    return { data: await call(pool, req.actor.id, "SELECT placement.company_lookup($1, $2) AS result", [q.name ?? null, q.website ?? null]) };
  });

  // Colleagues an owner can hand a company to (names only, for owners only).
  api.get("/placement/ownership/officers", async (req) => {
    try {
      return {
        data: await withActor(pool, req.actor.id, async (client) => {
          const owns = await client.query("SELECT 1 FROM placement.company_owner_list() WHERE owner_id = $1 LIMIT 1", [req.actor.id]);
          if (!owns.rows.length) return [];
          return (await client.query(
            `SELECT user_id AS id, name FROM placement.officer_people() WHERE active AND NOT hidden AND user_id <> $1 ORDER BY lower(name)`,
            [req.actor.id],
          )).rows;
        }),
      };
    } catch (error) {
      throw databaseError(error);
    }
  });

  api.post("/placement/companies/:id/handover", async (req) => {
    const target = id.parse(req.params.id);
    const body = z.object({ officerId: id, note: z.string().trim().max(1000).optional() }).strict().parse(req.body);
    return { data: await call(pool, req.actor.id, "SELECT placement.offer_handover($1, $2, $3) AS result", [target, body.officerId, body.note ?? null]) };
  });

  api.post("/placement/handovers/:id", async (req) => {
    const target = id.parse(req.params.id);
    const body = z.object({ decision: z.enum(["accept", "decline", "cancel"]) }).strict().parse(req.body);
    return { data: await call(pool, req.actor.id, "SELECT placement.respond_handover($1, $2) AS result", [target, body.decision]) };
  });

  // The Chief's read-only overview (the function refuses everyone else).
  api.get("/placement/team/ownership", async (req) => {
    return { data: await call(pool, req.actor.id, "SELECT placement.ownership_overview('{}'::jsonb) AS result", []) };
  });

  // The signed-in officer's own basic details (Profile page).
  api.get("/placement/profile", async (req) => {
    return { data: await call(pool, req.actor.id, "SELECT placement.my_profile() AS result", []) };
  });
}
