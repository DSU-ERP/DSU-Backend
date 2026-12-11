// Officer document generation (PDF, PowerPoint, Excel). Officer-only: the
// database functions re-check placement.officer_access() for every call, so a
// student or company token gets 403/404 even if it reaches these routes.
import { z } from "zod";
import { DATASET_NAMES } from "./datasets.js";
import { MAX_SECTIONS, deleteDocument, generateDocument, listDocuments, readDocument } from "./service.js";

const text = (n) => z.string().trim().min(1).max(n);
const section = z.object({
  dataset: z.enum(DATASET_NAMES),
  params: z.object({
    batch: z.string().regex(/^20\d{2}$/).optional(),
    branch: z.string().trim().max(60).optional(),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).strict().default({}),
  title: text(160).optional(),
  note: text(400).optional(),
  chart: z.boolean().optional(),
}).strict();
const body = z.object({
  title: text(160),
  subtitle: text(240).optional(),
  format: z.enum(["pdf", "pptx", "xlsx"]),
  sections: z.array(section).min(1).max(MAX_SECTIONS),
  includeContacts: z.boolean().default(false),
}).strict();
// Or a question: the report designer plans it and the analyst answers it from live data.
const question = z.object({
  request: z.string().trim().min(3).max(2000),
  format: z.enum(["pdf", "pptx", "xlsx"]),
  includeContacts: z.boolean().default(false),
}).strict();
const id = z.object({ id: z.string().uuid() });

export function registerDocumentRoutes(api, { pool, env = process.env, request = fetch }) {
  api.post(
    "/placement/documents",
    { bodyLimit: 30000, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const spec = req.body && typeof req.body === "object" && "request" in req.body ? question.parse(req.body) : body.parse(req.body);
      req.log.info({ event: "document_generate", format: spec.format, mode: spec.request ? "question" : "sections", contacts: spec.includeContacts });
      return { data: await generateDocument(pool, req.actor.id, spec, { env, request }) };
    },
  );
  api.get("/placement/documents", async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query ?? {});
    return { data: await listDocuments(pool, req.actor.id, limit) };
  });
  // Bytes travel base64 inside the usual { data } envelope; files are <= 15 MB.
  api.get("/placement/documents/:id", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const row = await readDocument(pool, req.actor.id, id.parse(req.params).id);
    reply.header("Cache-Control", "private, no-store");
    return { data: { filename: row.filename, mime: row.mime, size: row.size, base64: Buffer.from(row.bytes).toString("base64") } };
  });
  api.post("/placement/documents/:id/delete", async (req) => ({
    data: await deleteDocument(pool, req.actor.id, id.parse(req.params).id),
  }));
}
