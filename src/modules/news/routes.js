import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { httpError } from "../../platform/http/errors.js";
import { newsState, setOpeningHidden, startManual } from "./service.js";

// News is part of the Placement-Officer (full access) workspace only.
async function assertFullOfficer(pool, actor) {
  const access = await withActor(pool, actor, async (client) =>
    (await client.query("SELECT placement.officer_access() AS access")).rows[0]?.access,
  );
  if (access !== "full") throw httpError(403, "NEWS_FORBIDDEN", "News is available to Placement Officers only.");
}

export function registerNewsRoutes(api, { pool, env, request = fetch }) {
  api.get("/placement/news", async (req) => {
    const { report } = z.object({ report: z.uuid().optional() }).strict().parse(req.query ?? {});
    await assertFullOfficer(pool, req.actor.id);
    return { data: { ...(await newsState(pool, { reportId: report ?? null })), configured: Boolean(env.OPENROUTER_API_KEY) } };
  });

  api.post(
    "/placement/news/refresh",
    { bodyLimit: 1000, config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } },
    async (req, reply) => {
      await assertFullOfficer(pool, req.actor.id);
      if (!env.OPENROUTER_API_KEY) throw httpError(503, "NEWS_UNAVAILABLE", "The AI model is not configured on this server.");
      const { id, started } = await startManual(pool, req.actor.id, { env, request });
      reply.code(202);
      return { data: { id, started } };
    },
  );

  // Hide an opening that is not relevant, or show a hidden one again.
  api.post("/placement/news/openings/:id", { bodyLimit: 1000 }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    const { hidden } = z.object({ hidden: z.boolean() }).strict().parse(req.body ?? {});
    await assertFullOfficer(pool, req.actor.id);
    if (!(await setOpeningHidden(pool, id, hidden, req.actor.id))) throw httpError(404, "NEWS_OPENING_NOT_FOUND", "That opening no longer exists.");
    return { data: { id, hidden } };
  });
}
