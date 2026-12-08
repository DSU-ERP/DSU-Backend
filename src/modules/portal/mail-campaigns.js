// Bulk email for placement officers (prepared by FRIDAY, confirmed by the
// officer). The database freezes the recipients, enforces who may confirm and
// stop, and hands the worker due recipients within the sending caps; see
// supabase/migrations/202612080031_mail_campaigns.sql.
import { z } from "zod";
import { withActor } from "../../integrations/supabase/db.js";
import { databaseError } from "../../platform/http/errors.js";

export const MAX_RECIPIENTS = 2000;
export const MAX_ACTIVE = 3;

export const REGISTRATION_STATUSES = ["registered", "in-progress", "selected", "placed", "rejected", "withdrawn"];

const list = (item, max) => z.array(item).min(1).max(max).transform((values) => [...new Set(values)]);

export const mailFilters = z
  .object({
    batches: list(z.string().trim().regex(/^20\d{2}$/, "Use a four-digit batch year such as 2026."), 10).optional(),
    departments: list(z.string().trim().min(1).max(40), 40).optional(),
    usns: list(z.string().trim().min(3).max(40).regex(/^[A-Za-z0-9/-]+$/), MAX_RECIPIENTS).optional(),
    gender: z.enum(["male", "female", "other"]).optional(),
    min_cgpa: z.number().min(0).max(10).optional(),
    max_backlogs: z.number().int().min(0).max(50).optional(),
    placement_eligible: z.boolean().optional(),
    placed: z.boolean().optional(),
    drive_id: z.uuid().optional(),
    registration_statuses: list(z.enum(REGISTRATION_STATUSES), REGISTRATION_STATUSES.length).optional(),
  })
  .strict()
  .refine((f) => f.batches || f.departments || f.usns || f.drive_id, {
    message: "Choose who receives the email: a batch, departments, a drive or a list of USNs.",
  })
  .refine((f) => !f.registration_statuses || f.drive_id, {
    message: "Registration statuses need a drive.",
    path: ["registration_statuses"],
  });

const oneLine = (max) =>
  z
    .string()
    .transform((v) => v.replace(/\s+/g, " ").trim())
    .pipe(z.string().min(1).max(max));

export const mailDraft = z
  .object({
    subject: oneLine(180),
    body: z
      .string()
      .transform((v) => v.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim())
      .pipe(z.string().min(1).max(10000)),
    filters: mailFilters,
  })
  .strict();

const call = (pool, actor, sql, values) =>
  withActor(pool, actor, async (client) => {
    try {
      return (await client.query(sql, values)).rows[0].result;
    } catch (error) {
      throw databaseError(error);
    }
  });

export function registerMailCampaignRoutes(api, { pool }) {
  const limited = (max) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });

  api.post("/placement/mail-campaigns", { bodyLimit: 60000, ...limited(20) }, async (req) => {
    const { subject, body, filters } = mailDraft.parse(req.body);
    return {
      data: await call(
        pool,
        req.actor.id,
        "SELECT placement.mail_campaign_create($1,$2,$3::jsonb,$4) AS result",
        [subject, body, JSON.stringify(filters), MAX_RECIPIENTS],
      ),
    };
  });

  api.get("/placement/mail-campaigns", async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }).strict().parse(req.query ?? {});
    return { data: await call(pool, req.actor.id, "SELECT placement.mail_campaign_list($1) AS result", [limit]) };
  });

  api.get("/placement/mail-campaigns/:id", async (req) => {
    const id = z.uuid().parse(req.params.id);
    return { data: await call(pool, req.actor.id, "SELECT placement.mail_campaign_get($1) AS result", [id]) };
  });

  api.post("/placement/mail-campaigns/:id/confirm", { bodyLimit: 1000, ...limited(20) }, async (req) => {
    const id = z.uuid().parse(req.params.id);
    return {
      data: await call(pool, req.actor.id, "SELECT placement.mail_campaign_confirm($1,$2) AS result", [id, MAX_ACTIVE]),
    };
  });

  api.post("/placement/mail-campaigns/:id/stop", { bodyLimit: 1000, ...limited(20) }, async (req) => {
    const id = z.uuid().parse(req.params.id);
    return { data: await call(pool, req.actor.id, "SELECT placement.mail_campaign_stop($1) AS result", [id]) };
  });
}
