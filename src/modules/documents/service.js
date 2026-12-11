// Builds documents for placement officers. The data step runs inside one
// read-only transaction as a FRIDAY reader role (contact-safe unless the
// officer asked for contacts), the file is rendered outside it, and the result
// is saved in a second, normal transaction through placement.save_document.
import { withActor } from "../../integrations/supabase/db.js";
import { workerTransaction } from "../intelligence/sync.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { DATASETS } from "./datasets.js";
import { documentFilename, renderDocument } from "./render.js";
import { istToday } from "../performance/periods.js";

export const MAX_SECTIONS = 12;

const pick = (v, fn) => (typeof v === "function" ? fn(v) : v);

/** Resolves one section request into SQL + parameters, or throws a 400 FRIDAY can act on. */
export function planSection(request, contacts) {
  const def = DATASETS[request.dataset];
  if (!def) throw httpError(400, "UNKNOWN_DATASET", `Unknown dataset ${request.dataset}.`);
  const p = { ...request.params };
  for (const name of def.params) {
    if (name === "batch" && !/^20\d{2}$/.test(String(p.batch ?? "")))
      throw httpError(400, "BATCH_REQUIRED", `${request.dataset} needs a passing-out batch such as 2026.`);
    if ((name === "from" || name === "to") && !/^\d{4}-\d{2}-\d{2}$/.test(String(p[name] ?? "")))
      throw httpError(400, "DATE_REQUIRED", `${request.dataset} needs ${def.params.filter((n) => n !== "batch").join(" and ")} as YYYY-MM-DD.`);
  }
  if (p.from && p.to && p.from > p.to) throw httpError(400, "DATE_ORDER", "The start date must be on or before the end date.");
  const withContacts = Boolean(contacts && def.contacts);
  const values = def.params.map((name) => (name === "branch" ? (p.branch ? `%${String(p.branch).slice(0, 60)}%` : null) : String(p[name])));
  return {
    sql: pick(def.sql, (f) => f(withContacts)),
    values,
    columns: pick(def.columns, (f) => f(withContacts)),
    title: request.title?.trim() || def.title(p),
    kind: def.kind ?? "table",
    chart: request.chart === false ? null : def.chart ?? null,
    total: Boolean(def.total),
    note: request.note?.trim() || null,
    contacts: withContacts,
  };
}

// pg returns `date` as a local-midnight Date; numeric as string. Normalise.
function clean(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Date)
      out[k] = `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
    else out[k] = v;
  }
  return out;
}

/** Runs the planned sections on a client already inside a transaction. */
async function readSections(client, plans) {
  const contacts = plans.some((p) => p.contacts);
  await client.query("SET LOCAL transaction_read_only = on");
  await client.query("SET LOCAL statement_timeout = '20s'");
  await client.query("SET LOCAL search_path = friday, pg_catalog");
  await client.query(contacts ? "SET LOCAL ROLE dsu_friday_reader" : "SET LOCAL ROLE dsu_friday_safe");
  const sections = [];
  for (const plan of plans) {
    let result;
    try {
      result = await client.query(plan.sql, plan.values);
    } catch (error) {
      throw databaseError(error);
    }
    const rows = result.rows.map(clean);
    sections.push({ ...plan, rows, truncated: rows.length >= 2000 });
  }
  return sections;
}

async function finish(spec, sections, format) {
  const doc = {
    title: spec.title,
    subtitle: spec.subtitle,
    generatedAt: new Date().toISOString(),
    includesContacts: sections.some((s) => s.contacts),
    sections: sections.map(({ sql: _sql, values: _values, ...rest }) => rest),
  };
  const file = await renderDocument(doc, format);
  return { doc, file, filename: documentFilename(spec.title, format, istToday()) };
}

const storedSpec = (spec, plans) => ({
  title: spec.title,
  subtitle: spec.subtitle ?? null,
  sections: spec.sections.map((s) => ({ dataset: s.dataset, params: s.params ?? {} })),
  contacts: plans.some((p) => p.contacts),
});

/** An officer's on-request document. spec = { title, subtitle?, format, sections:[{dataset, params, title?, note?, chart?}], includeContacts } */
export async function generateDocument(pool, actor, spec) {
  if (!spec.sections?.length) throw httpError(400, "NO_SECTIONS", "Add at least one section.");
  if (spec.sections.length > MAX_SECTIONS) throw httpError(400, "TOO_MANY_SECTIONS", `Use at most ${MAX_SECTIONS} sections.`);
  const plans = spec.sections.map((s) => planSection(s, spec.includeContacts));
  const sections = await withActor(pool, actor, async (client) => {
    const access = (await client.query("SELECT placement.officer_access() AS access").catch((e) => { throw databaseError(e); })).rows[0]?.access;
    if (!access) throw httpError(403, "OFFICER_REQUIRED", "Placement Officer access is required.");
    return readSections(client, plans);
  });
  const { doc, file, filename } = await finish(spec, sections, spec.format);
  if (file.bytes.length > 15 * 1024 * 1024)
    throw httpError(413, "DOCUMENT_TOO_LARGE", "That document is over 15 MB. Narrow it down (a branch, fewer sections) or use Excel.");
  const id = await withActor(pool, actor, async (client) => {
    try {
      return (await client.query(
        "SELECT placement.save_document('custom',$1,$2,$3,$4,$5,$6,$7,$8,NULL,NULL) AS id",
        [spec.format, spec.title, filename, file.mime, file.bytes, file.sha256, storedSpec(spec, plans), doc.includesContacts],
      )).rows[0].id;
    } catch (error) {
      throw databaseError(error);
    }
  });
  return {
    id, title: spec.title, format: spec.format, filename, size: file.bytes.length, includesContacts: doc.includesContacts,
    sections: sections.map((s) => ({ title: s.title, rows: s.rows.length })),
  };
}

/** A scheduled (shared) update, made by the server with no signed-in user. Returns the ids saved. */
export async function generateScheduled(pool, { kind, spec, formats, start, end }) {
  const plans = spec.sections.map((s) => planSection(s, false));
  const sections = await workerTransaction(pool, (client) => readSections(client, plans));
  const ids = [];
  for (const format of formats) {
    const { file, filename } = await finish(spec, sections, format);
    const id = await workerTransaction(pool, async (client) =>
      (await client.query(
        "SELECT placement.save_document($1,$2,$3,$4,$5,$6,$7,$8,false,$9,$10) AS id",
        [kind, format, spec.title, filename, file.mime, file.bytes, file.sha256, storedSpec(spec, plans), start, end],
      )).rows[0].id);
    if (id) ids.push(id);
  }
  return ids;
}

export async function listDocuments(pool, actor, limit = 50) {
  return withActor(pool, actor, async (client) => {
    try {
      return (await client.query(
        `SELECT id, kind, format, title, filename, size, includes_contacts AS "includesContacts",
           period_start::text AS "periodStart", period_end::text AS "periodEnd", created_at AS "createdAt", mine
         FROM placement.list_documents($1)`, [limit])).rows;
    } catch (error) {
      throw databaseError(error);
    }
  });
}

export async function readDocument(pool, actor, id) {
  const row = await withActor(pool, actor, async (client) => {
    try {
      return (await client.query("SELECT filename, mime, size, bytes FROM placement.read_document($1)", [id])).rows[0];
    } catch (error) {
      throw databaseError(error);
    }
  });
  if (!row) throw httpError(404, "DOCUMENT_NOT_FOUND", "That document does not exist or is not yours.");
  return row;
}

export async function deleteDocument(pool, actor, id) {
  const gone = await withActor(pool, actor, async (client) =>
    (await client.query("SELECT placement.delete_document($1) AS gone", [id]).catch((e) => { throw databaseError(e); })).rows[0].gone);
  if (!gone) throw httpError(404, "DOCUMENT_NOT_FOUND", "Only documents you made can be deleted.");
  return { deleted: true };
}
