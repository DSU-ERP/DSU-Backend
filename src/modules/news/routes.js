import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { httpError } from "../../platform/http/errors.js";
import { newsState, reviewOpening, saveOpenings, startManual } from "./service.js";
import { CATEGORIES, normalizeUrl } from "./generator.js";
import { TEXT_LIMIT, extractOpenings, fetchPage } from "./extract.js";
import { inboxSettings } from "./inbox.js";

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
    const inbox = inboxSettings(env);
    const state = await newsState(pool, { reportId: report ?? null });
    return {
      data: {
        ...state,
        configured: Boolean(env.OPENROUTER_API_KEY),
        inbox: inbox ? { address: inbox.address, lastRunAt: state.inbox?.last_run_at ?? null, lastError: state.inbox?.last_error ?? null } : null,
      },
    };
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

  // Hide an opening, show it again, or approve / reject one waiting for review.
  api.post("/placement/news/openings/:id", { bodyLimit: 1000 }, async (req) => {
    const { id } = z.object({ id: z.uuid() }).strict().parse(req.params);
    const body = z
      .object({ hidden: z.boolean().optional(), approve: z.boolean().optional() })
      .strict()
      .refine((b) => (b.hidden === undefined) !== (b.approve === undefined), "Send hidden or approve.")
      .parse(req.body ?? {});
    await assertFullOfficer(pool, req.actor.id);
    if (!(await reviewOpening(pool, id, body, req.actor.id))) throw httpError(404, "NEWS_OPENING_NOT_FOUND", "That opening no longer exists.");
    return { data: { id, ...body } };
  });

  // Reads a pasted link, message or email and returns the openings in it as
  // drafts for the officer to check. Nothing is saved.
  api.post(
    "/placement/news/extract",
    { bodyLimit: 64 * 1024, config: { rateLimit: { max: 20, timeWindow: "10 minutes" } } },
    async (req) => {
      const { text, url } = z
        .object({ text: z.string().max(TEXT_LIMIT).optional(), url: z.string().max(2000).optional() })
        .strict()
        .parse(req.body ?? {});
      await assertFullOfficer(pool, req.actor.id);
      const link = url?.trim() ? normalizeUrl(url) : null;
      if (url?.trim() && !link) throw httpError(400, "NEWS_BAD_LINK", "That link is not a valid http or https address.");
      if (!link && !text?.trim()) throw httpError(400, "NEWS_NOTHING_TO_READ", "Paste a link or the text of the announcement.");
      let page = null;
      if (link && !text?.trim()) {
        try {
          page = await fetchPage(link);
        } catch (error) {
          throw httpError(422, "NEWS_LINK_UNREADABLE", `${String(error?.message || "The page could not be read.")} Paste the text of the announcement instead.`);
        }
      }
      try {
        const items = await extractOpenings({
          env, request, text: page ? page.text : text, pageUrl: page?.url ?? link, links: page?.links ?? [],
        });
        return { data: { items } };
      } catch (error) {
        throw httpError(error?.status === 503 ? 503 : 502, "NEWS_EXTRACT_FAILED", String(error?.message || "The AI model could not read it."));
      }
    },
  );

  // Adds an opening the officer checked (from a draft or typed in).
  const nullableText = (max) => z.string().trim().max(max).nullish().transform((v) => v || null);
  api.post("/placement/news/openings", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    const item = z
      .object({
        title: z.string().trim().min(2).max(200),
        organizer: nullableText(120),
        category: z.enum(CATEGORIES),
        location: nullableText(120),
        mode: z.enum(["online", "onsite", "hybrid", "unknown"]),
        deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish().transform((v) => v || null),
        eligibility: nullableText(200),
        summary: z.string().trim().max(400).nullish().transform((v) => v || ""),
        url: z.string().trim().max(500).nullish().transform((v) => v || null),
      })
      .strict()
      .parse(req.body ?? {});
    await assertFullOfficer(pool, req.actor.id);
    const url = item.url ? normalizeUrl(item.url) : null;
    if (item.url && !url) throw httpError(400, "NEWS_BAD_LINK", "That link is not a valid http or https address.");
    const day = item.deadline ? new Date(`${item.deadline}T00:00:00Z`) : null;
    if (day && (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== item.deadline)) throw httpError(400, "NEWS_BAD_DATE", "That deadline is not a real date.");
    await saveOpenings(pool, [{ ...item, url }], { source: "officer", addedBy: req.actor.id });
    reply.code(201);
    return { data: { saved: true } };
  });
}
