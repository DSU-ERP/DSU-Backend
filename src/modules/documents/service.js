// Builds documents for placement officers. The data step runs inside one
// read-only transaction as a FRIDAY reader role (contact-safe unless the
// officer asked for contacts), the file is rendered outside it, and the result
// is saved in a second, normal transaction through placement.save_document.
import { withActor } from "../../integrations/supabase/db.js";
import { workerTransaction } from "../intelligence/sync.js";
import { enterFridaySandbox, runFridaySelect } from "../portal/friday-sandbox.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { DATASETS } from "./datasets.js";
import { documentFilename, renderDocument } from "./render.js";
import { istToday } from "../performance/periods.js";
import { analyse, documentAiConfigured, planFromRequest, repairSection } from "./ai.js";

export const MAX_SECTIONS = 12;

const pick = (v, fn) => (typeof v === "function" ? fn(v) : v);

/** Resolves one section request into SQL + parameters, or throws a 400 FRIDAY can act on. */
export function planSection(request, contacts) {
  // A query the report designer wrote (already checked by cleanFridaySql).
  if (request.query)
    return { sql: request.query, values: [], custom: true, columns: null, title: request.title || "Analysis", kind: request.display === "kpis" ? "kpis" : "table", chart: request.chart ?? null, total: false, note: null, contacts: Boolean(contacts), source: request };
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

/**
 * Runs the planned sections on a client already inside a transaction.
 * Model-written SQL runs in the FRIDAY sandbox (friday-sandbox.js); the fixed
 * dataset queries are this module's own SQL and run as the FRIDAY role.
 */
async function readSections(client, plans, failures = [], viewer = {}) {
  const contacts = plans.some((p) => p.contacts);
  await enterFridaySandbox(client, { actor: viewer.actor ?? null, access: viewer.access ?? null, timeout: "20s" });
  const sections = [];
  for (const plan of plans) {
    if (plan.custom) {
      // A designer-written query that fails is left out, not fatal.
      await client.query("SAVEPOINT custom_query");
      try {
        const result = await runFridaySelect(client, plan.sql, { role: contacts ? "reader" : "safe", maxRows: CUSTOM_ROWS + 1 });
        await client.query("RELEASE SAVEPOINT custom_query");
        const rows = result.rows.map(clean).slice(0, CUSTOM_ROWS);
        const columns = inferColumns(result.columns.map((name) => ({ name })), rows);
        // Marked as containing contacts only when a contact column was actually returned.
        const hasContacts = plan.contacts && columns.some((col) => CONTACT_KEYS.test(col.key));
        sections.push({ ...plan, rows, columns, contacts: hasContacts, ...fitLayout(plan, rows, columns), truncated: result.rows.length > CUSTOM_ROWS });
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT custom_query");
        failures.push({ plan, error: error.message });
      }
      continue;
    }
    let result;
    try {
      await client.query(contacts ? "SET LOCAL ROLE dsu_friday_reader" : "SET LOCAL ROLE dsu_friday_safe");
      result = await client.query(plan.sql, plan.values);
      await client.query("RESET ROLE");
    } catch (error) {
      throw databaseError(error);
    }
    const rows = result.rows.map(clean);
    sections.push({ ...plan, rows, truncated: rows.length >= 2000 });
  }
  return sections;
}

const CUSTOM_ROWS = 500;
const CONTACT_KEYS = /(email|phone|mobile|whatsapp|contact)/i;
const NUMERIC = new Set(["int", "num", "lpa", "pct"]);

/** Keeps the requested layout only when the result fits it. */
export function fitLayout(plan, rows, columns) {
  const kind = plan.kind === "kpis" && rows.length === 1 && columns.length <= 10 ? "kpis" : "table";
  const c = plan.chart;
  const byKey = new Map(columns.map((col) => [col.key, col]));
  const ok = c && rows.length > 1 && byKey.has(c.label) && c.values.length && c.values.every((v) => NUMERIC.has(byKey.get(v)?.type)) &&
    // A pie divides one non-negative measure across at most 10 rows.
    (c.type !== "pie" || (c.values.length === 1 && rows.length <= 10 && rows.every((r) => !(Number(r[c.values[0]]) < 0))));
  return { kind, chart: ok ? c : null };
}
const ACRONYMS = { usn: "USN", ctc: "CTC", lpa: "LPA", cgpa: "CGPA", sgpa: "SGPA", pct: "%", id: "ID" };

/** Column labels and types for a designer-written query, from its names and values. */
export function inferColumns(fields, rows) {
  return (fields ?? []).map((f) => {
    const key = f.name;
    const values = rows.map((r) => r[key]).filter((v) => v !== null && v !== undefined && v !== "");
    const numeric = values.length > 0 && values.every((v) => typeof v !== "boolean" && !Number.isNaN(Number(v)) && !/^\d{4}-\d{2}-\d{2}/.test(String(v)));
    const dates = values.length > 0 && values.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v)));
    const type = dates ? "date" : !numeric ? "text"
      : /(pct|percent|percentage|rate|share)$/i.test(key) ? "pct"
      : /(lpa|ctc|package|salary)/i.test(key) ? "lpa"
      : values.every((v) => Number.isInteger(Number(v))) ? "int" : "num";
    const label = key.split(/_+/).filter(Boolean).map((w, i) => ACRONYMS[w.toLowerCase()] ?? (i ? w : w[0].toUpperCase() + w.slice(1))).join(" ") || key;
    return { key, label, type };
  });
}

let columnCache = null;
/** The friday views and columns the contact-safe role can read, for the report designer. */
async function fridayColumns(client, contacts = false) {
  const role = contacts ? "dsu_friday_reader" : "dsu_friday_safe";
  if (columnCache?.role === role && columnCache.at > Date.now() - 600000) return columnCache.text;
  const { rows } = await client.query(
    `SELECT c.table_name, string_agg(c.column_name || ' ' || c.data_type, ', ' ORDER BY c.ordinal_position) AS cols
     FROM information_schema.columns c
     WHERE c.table_schema = 'friday'
       AND has_column_privilege($1, format('friday.%I', c.table_name), c.column_name, 'SELECT')
     GROUP BY c.table_name ORDER BY c.table_name`, [role]);
  const values = (await client.query(
    `SELECT (SELECT string_agg(b, ', ' ORDER BY b) FROM (SELECT DISTINCT batch b FROM friday.students WHERE batch IS NOT NULL) x) AS batches,
            (SELECT string_agg(b, ', ' ORDER BY b) FROM (SELECT DISTINCT batch b FROM friday.drives WHERE batch IS NOT NULL) x) AS drive_batches,
            (SELECT string_agg(d, '; ' ORDER BY d) FROM (SELECT DISTINCT coalesce(department_name, department) d FROM friday.students WHERE coalesce(department_name, department) IS NOT NULL) x) AS branches,
            (SELECT count(*) FROM friday.drives) AS drives, (SELECT count(drive_date) FROM friday.drives) AS dated_drives`,
  ).catch(() => ({ rows: [{}] }))).rows[0] ?? {};
  const text = [
    ...rows.map((r) => `- ${r.table_name}(${r.cols})`),
    `Student batches present: ${values.batches ?? "none"}. Batches with drives: ${values.drive_batches ?? "none"}.`,
    `Branches (coalesce(department_name, department)): ${String(values.branches ?? "none").slice(0, 3000)}.`,
    `Drives with a drive_date: ${values.dated_drives ?? 0} of ${values.drives ?? 0}.${Number(values.dated_drives ?? 0) < Number(values.drives ?? 0) / 2 ? " Most drives have no date, so do not plan sections over time (by month or week)." : ""}`,
  ].join("\n");
  columnCache = { at: Date.now(), role, text };
  return text;
}

/** The passing-out years a document covers: the plan's, or the batches its sections were read for. */
const batchesOf = (spec) => [...new Set([
  ...(Array.isArray(spec.batches) ? spec.batches : []),
  ...(spec.sections ?? []).map((s) => s.params?.batch).filter(Boolean),
].map(String).filter((b) => /^20\d{2}$/.test(b)))].sort();

async function finish(spec, sections, format, analysis = null) {
  const doc = {
    title: spec.title,
    subtitle: spec.subtitle,
    batches: batchesOf(spec),
    analysis,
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
  ...(spec.batches?.length ? { batches: spec.batches } : {}),
  ...(spec.request ? { request: spec.request } : {}),
  sections: spec.sections.map((s) => (s.query ? { query: s.query, title: s.title, display: s.display, ...(s.chart ? { chart: s.chart } : {}) } : { dataset: s.dataset, params: s.params ?? {} })),
  contacts: plans.some((p) => p.contacts),
});

/** An officer's on-request document. spec = { title, subtitle?, format, sections:[{dataset, params, title?, note?, chart?}], includeContacts } */
/**
 * An officer's on-request document. Either an explicit spec
 * { title, subtitle?, format, sections:[...], includeContacts } or a question
 * { request, format, includeContacts }: the report designer plans the data
 * (standard sections + its own read-only queries), the data is fetched live,
 * and the analyst writes the answer from it before the file is built.
 */
export async function generateDocument(pool, actor, input, { env = process.env, request = fetch } = {}) {
  let spec = input;
  let columns = null;
  const question = input.request?.trim() || null;
  if (question) {
    columns = await withActor(pool, actor, async (client) => {
      await requireOfficer(client);
      return fridayColumns(client, input.includeContacts === true);
    });
    const plan = await planFromRequest({ env, request, question, format: input.format, today: istToday(), columns, contacts: input.includeContacts === true })
      .catch((error) => { throw httpError(error.statusCode ?? 502, "DOCUMENT_PLAN_FAILED", error.message); });
    spec = { ...input, ...plan };
  }
  if (!spec.sections?.length) throw httpError(400, "NO_SECTIONS", "Add at least one section.");
  if (spec.sections.length > MAX_SECTIONS) throw httpError(400, "TOO_MANY_SECTIONS", `Use at most ${MAX_SECTIONS} sections.`);
  const plans = spec.sections.map((s) => planSection(s, spec.includeContacts));
  const failures = [];
  let sections = await withActor(pool, actor, async (client) => {
    const access = await requireOfficer(client);
    return readSections(client, plans, failures, { actor, access });
  });
  if (question && failures.length) {
    // One repair round: the model sees the database's error and corrects its query.
    const fixed = (await Promise.all(failures.map((f) =>
      repairSection({ env, request, question, columns, section: f.plan.source, error: f.error })))).filter(Boolean);
    if (fixed.length) {
      const again = await withActor(pool, actor, async (client) =>
        readSections(client, fixed.map((s) => planSection(s, spec.includeContacts)), [], { actor, access: await requireOfficer(client) }));
      const order = new Map(plans.map((p, i) => [p.title, i]));
      sections = [...sections, ...again].sort((a, b) => (order.get(a.title) ?? 99) - (order.get(b.title) ?? 99));
    }
  }
  if (!sections.length) throw httpError(422, "NO_DATA", "None of the data for this report could be read. Rephrase the request or name the batch.");
  let analysis = null, analysisError = null;
  if (question) {
    try {
      analysis = await analyse({ env, request, question, sections });
    } catch (error) {
      analysisError = error.message;
    }
  }
  const { doc, file, filename } = await finish(spec, sections, spec.format, analysis);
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
    ...(question ? { analysis, ...(analysisError ? { analysisError } : {}) } : {}),
  };
}

async function requireOfficer(client) {
  const access = (await client.query("SELECT placement.officer_access() AS access").catch((e) => { throw databaseError(e); })).rows[0]?.access;
  if (!access) throw httpError(403, "OFFICER_REQUIRED", "Placement Officer access is required.");
  return access;
}

/** A scheduled (shared) update, made by the server with no signed-in user. Returns the ids saved. */
export async function generateScheduled(pool, { kind, spec, formats, start, end, env = process.env, request = fetch }) {
  const plans = spec.sections.map((s) => planSection(s, false));
  const sections = await workerTransaction(pool, (client) => readSections(client, plans));
  // A written summary when the analyst is configured; the update still goes out without one.
  const analysis = documentAiConfigured(env)
    ? await analyse({ env, request, question: `${spec.title}: summarise what happened and the current placement position.`, sections }).catch(() => null)
    : null;
  const ids = [];
  for (const format of formats) {
    const { file, filename } = await finish(spec, sections, format, analysis);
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
