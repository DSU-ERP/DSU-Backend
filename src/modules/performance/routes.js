import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { addDays, cohortLabel, cohortYear, isDay, istToday, weekStart } from "./periods.js";
import {
  activity, companyChoices, createOutreach, deleteOutreach, getOutreach, officerAccess, officerSummary, outreachRows,
  people, setTarget, hiringNow, teamView, updateOutreach, upcoming, weeklyTrend, metrics, ratio, targets, achievement,
} from "./service.js";
import { getReport, lastWeek, listReports, startReport } from "./reports.js";

const day = z.string().refine(isDay, "Use a real date (YYYY-MM-DD).");
const optionalDay = day.nullable().optional();
const cohort = z.coerce.number().int().min(2000).max(2100);
const text = (n) => z.string().trim().max(n);
const channel = z.enum(["call", "email", "meeting", "visit", "message", "other"]);
const email = z.union([z.literal(""), z.string().trim().max(320).regex(/^[^@\s]+@[^@\s]+$/, "Enter a valid email.")]);
const recruiter = {
  recruiterName: text(200).optional(),
  recruiterRole: text(200).optional(),
  recruiterEmail: email.optional(),
  recruiterPhone: text(40).optional(),
  requirements: text(2000).optional(),
};

/** Runs fn for a signed-in placement officer; anyone else gets 403. */
async function asOfficer(pool, actor, fn) {
  try {
    return await withActor(pool, actor, async (client) => {
      const access = await officerAccess(client);
      if (!access) throw httpError(403, "OFFICER_ONLY", "This is available to placement officers only.");
      return fn(client, access);
    });
  } catch (raw) {
    const error = databaseError(raw);
    // Outreach on a company another officer owns: refused, and recorded for the Chief.
    if (error.code === "COMPANY_OWNED" && error.subject)
      await withActor(pool, actor, (client) =>
        client.query("SELECT placement.record_conflict($1, 'outreach_blocked', '{}'::jsonb)", [error.subject]),
      ).catch(() => {});
    throw error;
  }
}

/** Runs fn for the Chief Placement Officer (full access) only. */
async function asChief(pool, actor, fn) {
  return asOfficer(pool, actor, (client, access) => {
    if (access !== "full")
      throw httpError(403, "TEAM_FORBIDDEN", "Team performance is visible to the Chief Placement Officer only.");
    return fn(client);
  });
}

export function registerPerformanceRoutes(api, { pool, env, request = fetch }) {
  // ---- Every officer: their own outreach log and numbers. ----
  api.get("/placement/outreach", async (req) => {
    const q = z.object({ cohort: cohort.optional() }).strict().parse(req.query ?? {});
    const actor = req.actor.id;
    return {
      data: await asOfficer(pool, actor, async (client, access) => {
        const today = istToday();
        const year = q.cohort ?? cohortYear(today);
        const me = (await client.query("SELECT name FROM placement.officer_people() WHERE user_id = $1", [actor])).rows[0];
        return {
          access,
          today,
          me: { id: actor, name: me?.name ?? "You" },
          cohort: year,
          cohortLabel: cohortLabel(year),
          entries: await outreachRows(client, [actor], year),
          summary: await officerSummary(client, actor, today),
          upcoming: await upcoming(client, [actor], today),
          hiring: await hiringNow(client, [actor]),
          companies: await companyChoices(client, actor, year),
        };
      }),
    };
  });

  api.post("/placement/outreach", { bodyLimit: 8000 }, async (req, reply) => {
    const body = z
      .object({
        companyId: z.uuid(),
        cohortYear: cohort.optional(),
        status: z.enum(["approached", "responded", "interested"]).optional(),
        channel: channel.optional(),
        ...recruiter,
        approachedOn: day.optional(),
        followUpOn: day.optional(),
        expectedHiringOn: day.optional(),
        notes: text(2000).optional(),
        officerId: z.uuid().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    const entry = await asOfficer(pool, req.actor.id, (client, access) => createOutreach(client, req.actor.id, access, body));
    reply.code(201);
    return { data: entry };
  });

  api.get("/placement/outreach/:id", async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    return { data: await asOfficer(pool, req.actor.id, (client, access) => getOutreach(client, req.actor.id, access, id)) };
  });

  api.post("/placement/outreach/:id", { bodyLimit: 8000 }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    const body = z
      .object({
        revision: z.number().int().min(1),
        status: z.enum(["approached", "responded", "interested", "converted", "rejected"]).optional(),
        channel: channel.optional(),
        ...recruiter,
        rejectionReason: text(500).optional(),
        followUpOn: optionalDay,
        expectedHiringOn: optionalDay,
        notes: text(2000).nullable().optional(),
        contacted: z.boolean().optional(),
        contactNote: text(2000).optional(),
        officerId: z.uuid().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    return { data: await asOfficer(pool, req.actor.id, (client, access) => updateOutreach(client, req.actor.id, access, id, body)) };
  });

  api.post("/placement/outreach/:id/delete", { bodyLimit: 100 }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    await asOfficer(pool, req.actor.id, (client, access) => deleteOutreach(client, req.actor.id, access, id));
    return { data: { id, deleted: true } };
  });

  // ---- Chief Placement Officer only: the team, leaderboard, targets and reports. ----
  api.get("/placement/team", async (req) => {
    const q = z
      .object({ period: z.enum(["week", "month", "year"]).default("week"), day: day.optional() })
      .strict()
      .parse(req.query ?? {});
    return {
      data: await asChief(pool, req.actor.id, async (client) => {
        const today = istToday();
        const view = await teamView(client, { kind: q.period, day: q.day ?? today, today });
        const ids = view.officers.map((o) => o.id);
        return { ...view, today, upcoming: await upcoming(client, ids, today), hiring: await hiringNow(client, ids) };
      }),
    };
  });

  api.get("/placement/team/officers/:id", async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    const q = z.object({ cohort: cohort.optional() }).strict().parse(req.query ?? {});
    return {
      data: await asChief(pool, req.actor.id, async (client) => {
        const officer = (await people(client)).find((p) => p.id === id);
        if (!officer) throw httpError(404, "TEAM_OFFICER", "That officer does not exist.");
        const today = istToday();
        const year = q.cohort ?? cohortYear(today);
        const entries = await outreachRows(client, [id], year);
        const yearM = (await metrics(client, [id], { cohort: year, from: `${year}-06-01`, to: `${year + 1}-05-31` }, today)).get(id);
        const target = (await targets(client, [id], year)).get(id) ?? null;
        return {
          officer,
          today,
          cohort: year,
          cohortLabel: cohortLabel(year),
          entries,
          activity: await activity(client, entries.map((e) => e.id), 300),
          year: { metrics: yearM, ratio: ratio(yearM) },
          target,
          achievement: achievement(target, yearM),
          trend: await weeklyTrend(client, id, today, 8),
          upcoming: await upcoming(client, [id], today),
          hiring: await hiringNow(client, [id]),
          companies: await companyChoices(client, id, year),
          officers: (await people(client)).filter((p) => p.active).map(({ id: pid, name }) => ({ id: pid, name })),
        };
      }),
    };
  });

  api.post("/placement/team/targets/:officerId", { bodyLimit: 1000 }, async (req) => {
    const { officerId } = z.object({ officerId: z.uuid() }).strict().parse(req.params);
    const measures = {
      companies: z.number().int().min(0).max(10000),
      offers: z.number().int().min(0).max(100000),
      placed: z.number().int().min(0).max(100000),
    };
    const body = z
      .object({
        cohort,
        ...measures,
        // Optional: the same three measures for every month / every week of the year.
        month: z.object(measures).strict().optional(),
        week: z.object(measures).strict().optional(),
      })
      .strict()
      .parse(req.body ?? {});
    await asChief(pool, req.actor.id, (client) => setTarget(client, req.actor.id, officerId, body.cohort, body));
    return { data: { officerId, ...body } };
  });

  api.get("/placement/team/reports", async (req) => {
    await asChief(pool, req.actor.id, async () => {});
    return { data: { reports: await listReports(pool, req.actor.id), lastWeek: lastWeek(), configured: Boolean(env.OPENROUTER_API_KEY) } };
  });

  api.get("/placement/team/reports/:id", async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    await asChief(pool, req.actor.id, async () => {});
    const report = await getReport(pool, req.actor.id, id);
    if (!report) throw httpError(404, "TEAM_REPORT_NOT_FOUND", "That report does not exist.");
    return { data: report };
  });

  // Builds (or rebuilds) one week's report now. The current week gives a report so far.
  api.post(
    "/placement/team/reports",
    { bodyLimit: 1000, config: { rateLimit: { max: 6, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      const body = z.object({ weekStart: day.optional() }).strict().parse(req.body ?? {});
      await asChief(pool, req.actor.id, async () => {});
      const today = istToday();
      const from = weekStart(body.weekStart ?? lastWeek(today));
      if (from > today) throw httpError(400, "TEAM_REPORT_FUTURE", "That week has not started yet.");
      if (from < addDays(today, -7 * 104)) throw httpError(400, "TEAM_REPORT_OLD", "Reports go back two years.");
      const started = await startReport(pool, from, { env, request, kind: "manual", actor: req.actor.id });
      if (!started) throw httpError(409, "TEAM_REPORT_RUNNING", "That week's report is being built right now.");
      reply.code(202);
      return { data: { id: started.id, weekStart: from } };
    },
  );
}
