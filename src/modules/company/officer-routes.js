// Placement officer side of the company portal: invitations, drive request
// review, audience targeting and releasing applicants. Each SQL function
// re-checks the officer (placement.assert_officer).
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { hashToken, sqlCall } from "./routes.js";
import { withActor } from "../../integrations/supabase/db.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { sheetText } from "./sheet-text.js";

const year = z.string().regex(/^20\d{2}$/);
const limit = (max) => z.union([z.number().min(0).max(max), z.literal(""), z.null()]);
export const audienceSchema = z
  .object({
    // "selected": only the students in `add`; the filters are ignored.
    mode: z.enum(["rules", "selected"]).optional(),
    batches: z.array(year).max(10).default([]),
    branches: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
    min_cgpa: limit(10).optional(),
    max_backlogs: z.union([z.number().int().min(0).max(100), z.literal(""), z.null()]).optional(),
    min_attendance: limit(100).optional(),
    add: z.array(z.uuid()).max(5000).default([]),
    remove: z.array(z.uuid()).max(5000).default([]),
  })
  .strict();

export function registerCompanyOfficerRoutes(api, { pool }) {
  const call = (req, sql, values) => sqlCall(pool, req.actor.id, sql, values);
  const id = (req) => z.uuid().parse(req.params.id);

  api.get("/placement/company-requests", async (req) => {
    const q = z
      .object({ status: z.enum(["submitted", "returned", "approved", "rejected"]).optional(), search: z.string().max(100).optional() })
      .strict()
      .parse(req.query);
    return { data: await call(req, "SELECT placement.drive_requests($1::jsonb) AS result", [JSON.stringify(q)]) };
  });
  api.get("/placement/company-requests/:id", async (req) => ({
    data: await call(req, "SELECT placement.drive_request($1::uuid) AS result", [id(req)]),
  }));
  api.post("/placement/company-requests/:id/review", { bodyLimit: 400000 }, async (req) => {
    const body = z
      .object({
        decision: z.enum(["approve", "return", "reject"]),
        comment: z.string().max(2000).optional(),
        revision: z.number().int().min(1).optional(),
        academic_year: z.string().regex(/^20\d{2}-(\d{2}|20\d{2})$/).optional(),
        audience: audienceSchema.optional(),
      })
      .strict()
      .parse(req.body);
    const { decision, ...payload } = body;
    return {
      data: await call(req, "SELECT placement.review_request($1::uuid,$2,$3::jsonb) AS result", [id(req), decision, JSON.stringify(payload)]),
    };
  });

  api.post("/placement/audience/preview", { bodyLimit: 400000 }, async (req) => {
    const { spec, search, page } = z
      .object({ spec: audienceSchema, search: z.string().max(100).optional(), page: z.number().int().min(1).max(1000).optional() })
      .strict()
      .parse(req.body);
    return {
      data: await call(req, "SELECT placement.audience_preview($1::jsonb,$2::jsonb) AS result", [
        JSON.stringify(spec),
        JSON.stringify({ search: search || "", page: String(page || 1), limit: "50" }),
      ]),
    };
  });
  api.get("/placement/audience/search", async (req) => {
    const { q } = z.object({ q: z.string().max(100) }).strict().parse(req.query);
    return { data: await call(req, "SELECT placement.audience_search($1,20) AS result", [q]) };
  });
  api.get("/placement/drives/:id/audience", async (req) => ({
    data: await call(req, "SELECT placement.drive_audience_state($1::uuid) AS result", [id(req)]),
  }));
  api.post("/placement/drives/:id/audience", { bodyLimit: 400000 }, async (req) => {
    const spec = audienceSchema.parse(req.body);
    return { data: await call(req, "SELECT placement.save_audience($1::uuid,$2::jsonb) AS result", [id(req), JSON.stringify(spec)]) };
  });
  api.post("/placement/drives/:id/release", { bodyLimit: 1000 }, async (req) => {
    const { release } = z.object({ release: z.boolean() }).strict().parse(req.body);
    return { data: await call(req, "SELECT placement.release_applicants($1::uuid,$2) AS result", [id(req), release]) };
  });

  // Round schedules: every round of a drive, and scheduling / rescheduling / cancelling one.
  api.get("/placement/drives/:id/rounds", async (req) => ({
    data: await call(req, "SELECT placement.round_plan($1::uuid) AS result", [id(req)]),
  }));
  api.post("/placement/drives/:id/rounds/:round", { bodyLimit: 5000 }, async (req) => {
    const round = z.coerce.number().int().min(1).max(20).parse(req.params.round);
    const local = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Enter a valid date and time.");
    const body = z
      .union([
        z.object({ cancel: z.literal(true), revision: z.number().int().min(1) }).strict(),
        z.object({
          starts_at: local,
          ends_at: local,
          mode: z.enum(["on-campus", "online"]),
          venue: z.string().trim().max(300).default(""),
          meeting_link: z.string().trim().max(500).default(""),
          instructions: z.string().trim().max(2000).default(""),
          revision: z.number().int().min(1).optional(),
          // Round 1 only: register everyone marked interested; tell eligible students who have not applied.
          register_interested: z.boolean().optional(),
          notify_unapplied: z.boolean().optional(),
        }).strict(),
      ])
      .parse(req.body);
    return { data: await call(req, "SELECT placement.schedule_round($1::uuid,$2,$3::jsonb) AS result", [id(req), round, JSON.stringify(body)]) };
  });

  // A company's shortlist for one round: preview the match, then apply it.
  // Applying records the results with the usual round.record action (in
  // batches of 500, all in one transaction), so the same rules and notices apply.
  api.post("/placement/drives/:id/rounds/:round/shortlist", { bodyLimit: 120000 }, async (req) => {
    const round = z.coerce.number().int().min(1).max(20).parse(req.params.round);
    const body = z
      .object({
        usns: z.array(z.string().trim().min(1).max(40)).max(5000),
        rest: z.enum(["fail", "absent", "keep"]).default("keep"),
        apply: z.boolean().default(false),
        // Completing the round: everyone else awaiting it is not selected, and the round is marked complete.
        complete: z.boolean().default(false),
        // How the students not selected hear about it (default: the drive's own setting).
        notify_via: z.enum(["app", "email", "both"]).optional(),
      })
      .strict()
      .parse(req.body);
    if (body.complete) body.rest = "fail";
    if (!body.usns.length && !body.complete) throw httpError(400, "NO_USNS", "Add at least one USN.");
    const driveId = id(req);
    return withActor(pool, req.actor.id, async (client) => {
      try {
        const match = (await client.query("SELECT placement.shortlist_match($1::uuid,$2,$3::text[]) AS m", [driveId, round, body.usns])).rows[0].m;
        if (!body.apply) return { data: { ...match, applied: false } };
        if (!match.pass.length && !body.complete) throw httpError(409, "NOTHING_TO_APPLY", "None of these USNs is awaiting this round.");
        const record = async (rows, result) => {
          for (let i = 0; i < rows.length; i += 500)
            await client.query("SELECT public.dsu_placement_mutate('round.record',$1::jsonb,$2::uuid)", [
              JSON.stringify({ drive_id: driveId, registration_ids: rows.slice(i, i + 500).map((r) => r.id), round, result }),
              randomUUID(),
            ]);
        };
        await record(match.pass, "pass");
        if (body.rest !== "keep" && match.rest.length) {
          if (body.notify_via) await client.query("SELECT set_config('placement.notify_via_override',$1,true)", [body.notify_via]);
          await record(match.rest, body.rest);
          await client.query("SELECT set_config('placement.notify_via_override','',true)");
        }
        const closed = body.complete
          ? (await client.query("SELECT placement.complete_round($1::uuid,$2) AS r", [driveId, round])).rows[0].r?.closed === true
          : false;
        return {
          data: { ...match, applied: true, completed: body.complete, closed, recorded: { pass: match.pass.length, [body.rest]: body.rest === "keep" ? 0 : match.rest.length } },
        };
      } catch (error) {
        if (error.code === "NOTHING_TO_APPLY" || error.code === "NO_USNS") throw error;
        throw databaseError(error);
      }
    });
  });

  // Marks a round complete when every student who reached it already has a result.
  // Round 1: every registered student is selected to take it, and told.
  api.post("/placement/drives/:id/rounds/1/select-registered", { bodyLimit: 1000 }, async (req) => ({
    data: await call(req, "SELECT placement.select_registered_round1($1::uuid) AS result", [id(req)]),
  }));
  api.post("/placement/drives/:id/rounds/:round/complete", { bodyLimit: 1000 }, async (req) => {
    const round = z.coerce.number().int().min(1).max(20).parse(req.params.round);
    return { data: await call(req, "SELECT placement.complete_round($1::uuid,$2) AS result", [id(req), round]) };
  });

  // Removes a student from a drive (the poster or the Chief): erases the application.
  api.post("/placement/registrations/:id/remove", { bodyLimit: 1000 }, async (req) => ({
    data: await call(req, "SELECT placement.remove_registration($1::uuid) AS result", [id(req)]),
  }));
  // Any student in a drive's list, applied or not: they are taken off the drive.
  api.post("/placement/drives/:id/students/:student/remove", { bodyLimit: 1000 }, async (req) => {
    const student = z.string().uuid().parse(req.params.student);
    return { data: await call(req, "SELECT placement.remove_student($1::uuid, $2::uuid) AS result", [id(req), student]) };
  });

  // The text of an uploaded Excel sheet (.xlsx), so a shortlist can be read from it.
  api.post("/placement/sheets/read", { bodyLimit: 3_000_000 }, async (req) => {
    const { data } = z.object({ name: z.string().max(200), data: z.string().max(2_800_000) }).strict().parse(req.body);
    const officer = await withActor(pool, req.actor.id, async (client) => (await client.query("SELECT placement.officer_access() AS access")).rows[0]?.access);
    if (!officer) throw httpError(403, "OFFICER_ONLY", "This is available to placement officers only.");
    return { data: { text: await sheetText(Buffer.from(data, "base64")) } };
  });

  api.get("/placement/companies/:id/access", async (req) => ({
    data: await call(req, "SELECT placement.company_access($1::uuid) AS result", [id(req)]),
  }));
  // The token is returned once, to build the invitation link; only its hash is stored.
  api.post("/placement/companies/:id/invites", { bodyLimit: 2000, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const { email, name } = z
      .object({ email: z.email().max(320), name: z.string().trim().max(200).optional() })
      .strict()
      .parse(req.body);
    const token = randomBytes(32).toString("base64url");
    const invite = await call(req, "SELECT placement.company_invite($1::uuid,$2,$3,$4) AS result", [id(req), email, name || "", hashToken(token)]);
    return { data: { ...invite, token } };
  });
  api.post("/placement/company-invites/:id/revoke", { bodyLimit: 1000 }, async (req) => ({
    data: await call(req, "SELECT placement.company_invite_revoke($1::uuid) AS result", [id(req)]),
  }));
  api.post("/placement/company-members/:id/revoke", { bodyLimit: 1000 }, async (req) => ({
    data: await call(req, "SELECT placement.company_member_revoke($1::uuid) AS result", [id(req)]),
  }));
}
