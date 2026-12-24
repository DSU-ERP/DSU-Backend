import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { niceMax } from "../src/modules/documents/render.js";
import { runDue } from "../src/modules/documents/scheduler.js";

const MAGIC = { pdf: "%PDF-", pptx: "PK", xlsx: "PK" };

test("niceMax rounds axis tops to clean steps", () => {
  assert.equal(niceMax(700), 800);
  assert.equal(niceMax(372), 400);
  assert.equal(niceMax(9.4), 10);
  assert.equal(niceMax(1), 1);
});

test("FRIDAY documents: officers only, contact-safe by default, owned, audited, scheduled", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [full, standard, student]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);

  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const zero = (await db.query("INSERT INTO placement.companies(name) VALUES('Nobody Hired') RETURNING id")).rows[0].id;
  const drive = async (companyId, lpa, type = "full-time") => (await db.query(
    "INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,employment_type) VALUES($1,$2,$3,'2025-26','2026',ARRAY['Interview'],$4) RETURNING id",
    [companyId, `Role ${lpa}`, lpa, type])).rows[0].id;
  const add = async (usn, dept, cgpa) => {
    const id = (await db.query(
      "INSERT INTO erp.students(enrollment_no,full_name,department_short_name,department_name,source_batch,source_hash) VALUES($1,$2,$3,$4,'2026','h') RETURNING id",
      [usn, `Student ${usn}`, dept, dept === "CSE" ? "Computer Science & Engineering" : "Mechanical Engineering"])).rows[0].id;
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,$2,0)", [id, cgpa]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [id, { email: `${usn}@example.test`, phoneStudent1: "9000000000" }]);
    return id;
  };
  const offer = async (driveId, studentId, lpa) => {
    const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [driveId, studentId])).rows[0].id;
    await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,$2,'offered')", [reg, lpa]);
  };
  const [d4, d12, intern] = [await drive(company, 4), await drive(company, 12), await drive(company, 3, "internship")];
  await drive(zero, 20);
  const a = await add("A1", "CSE", 9);
  const b = await add("B1", "CSE", 8);
  const c = await add("C1", "ME", 7.5);
  await add("D1", "ME", 8.2); // eligible, unplaced
  await offer(d4, a, 4);
  await offer(d12, b, 12);
  await offer(intern, c, 3); // internship offers count, but in a category of their own

  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { full, standard, student }[token] }),
  });
  t.after(() => app.close());
  const call = (who, method, url, payload) =>
    app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });
  const sections = [
    { dataset: "summary", params: { batch: "2026" } },
    { dataset: "branch_status", params: { batch: "2026" } },
    { dataset: "package_categories", params: { batch: "2026" } },
    { dataset: "zero_select_companies", params: { batch: "2026" } },
    { dataset: "selected_students", params: { batch: "2026" } },
    { dataset: "unplaced_eligible", params: { batch: "2026" } },
  ];
  const download = async (who, id) => {
    const res = await call(who, "GET", `/placement/documents/${id}`);
    return res.statusCode === 200 ? { ...res.json().data, buffer: Buffer.from(res.json().data.base64, "base64") } : res;
  };

  // Every format, for both officer levels.
  const made = {};
  for (const [who, format] of [["full", "pdf"], ["full", "pptx"], ["standard", "xlsx"]]) {
    const res = await call(who, "POST", "/placement/documents", { title: "Batch 2026 status", format, sections });
    assert.equal(res.statusCode, 200, res.body);
    const doc = res.json().data;
    assert.equal(doc.includesContacts, false);
    assert.match(doc.filename, new RegExp(`^Batch-2026-status-\\d{4}-\\d{2}-\\d{2}\\.${format}$`));
    const file = await download(who, doc.id);
    assert.equal(file.buffer.subarray(0, MAGIC[format].length).toString("latin1"), MAGIC[format]);
    assert.equal(file.size, file.buffer.length);
    made[format] = doc;
  }

  // The Excel matches the database and the overview rules: totals, categories, internships counted, no contacts.
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load((await download("standard", made.xlsx.id)).buffer);
  const sheet = (prefix) => wb.worksheets.find((w) => w.name.startsWith(prefix));
  const rowsOf = (ws) => {
    const head = ws.getRow(3).values.slice(1);
    const out = [];
    ws.eachRow((row, n) => { if (n > 3) out.push(Object.fromEntries(head.map((h, i) => [h, row.values[i + 1] ?? null]))); });
    return out;
  };
  const status = rowsOf(sheet("Placement status by branch"));
  const total = status.find((r) => r.Branch === "Total");
  assert.deepEqual([total.Registered, total.Eligible, total["Total offers"], total["Students placed"], total["Eligible students placed"], total["Placement rate (eligible)"]], [4, 4, 3, 3, 3, 0.75]);
  const cats = rowsOf(sheet("Offers by package category")).find((r) => r.Branch === "Total");
  assert.deepEqual([cats["Regular (up to 5 LPA)"], cats["Super Dream (10-15 LPA)"], cats.Total], [1, 1, 3]);
  assert.deepEqual(rowsOf(sheet("Zero-select companies")).map((r) => r.Company), ["Nobody Hired"]);
  const placed = rowsOf(sheet("Students placed"));
  assert.deepEqual(placed.map((r) => r.USN), ["B1", "A1", "C1"]);
  assert.deepEqual(placed.map((r) => r.Category), ["Super Dream", "Regular", "Internship"]);
  assert.ok(!("Email" in placed[0]) && !("Phone" in placed[0]));
  assert.deepEqual(rowsOf(sheet("Eligible students")).map((r) => r.USN).sort(), ["D1"]);

  // Contacts only when asked, and then flagged on the document.
  const withContacts = await call("full", "POST", "/placement/documents", {
    title: "Unplaced with contacts", format: "xlsx", includeContacts: true,
    sections: [{ dataset: "unplaced_eligible", params: { batch: "2026", branch: "ME" } }],
  });
  assert.equal(withContacts.statusCode, 200, withContacts.body);
  assert.equal(withContacts.json().data.includesContacts, true);
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load((await download("full", withContacts.json().data.id)).buffer);
  const contactRows = rowsOf(wb2.worksheets[1]);
  assert.deepEqual(contactRows.map((r) => [r.USN, r.Email]).sort(), [["D1", "D1@example.test"]]);

  // The contact-safe role cannot read contact columns at all.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE dsu_friday_safe");
    await assert.rejects(client.query("SELECT phone FROM friday.students"), (e) => e.code === "42501");
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE dsu_friday_safe");
    assert.equal((await client.query("SELECT count(*)::int n FROM friday.students WHERE batch = '2026'")).rows[0].n, 4);
    await client.query("ROLLBACK");
    // The existing FRIDAY reader can read offer categories once offers exist (was 42501).
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE dsu_friday_reader");
    const cats = (await client.query("SELECT package_category, count(*)::int n FROM friday.offers GROUP BY 1 ORDER BY 1")).rows;
    assert.deepEqual(cats, [{ package_category: "internship", n: 1 }, { package_category: "regular", n: 1 }, { package_category: "super-dream", n: 1 }]);
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }

  // Students are refused; officers see only their own on-request documents.
  assert.equal((await call("student", "POST", "/placement/documents", { title: "x", format: "pdf", sections })).statusCode, 403);
  assert.deepEqual((await call("student", "GET", "/placement/documents")).json().data, []);
  assert.equal((await download("student", made.pdf.id)).statusCode, 404);
  assert.equal((await download("standard", made.pdf.id)).statusCode, 404);
  const mine = (await call("standard", "GET", "/placement/documents")).json().data;
  assert.deepEqual(mine.map((d) => d.id), [made.xlsx.id]);
  assert.equal((await call("standard", "POST", `/placement/documents/${made.pdf.id}/delete`)).statusCode, 404);
  assert.equal((await call("full", "POST", `/placement/documents/${made.pdf.id}/delete`)).statusCode, 200);
  assert.equal((await download("full", made.pdf.id)).statusCode, 404);

  // Bad requests come back as 400s FRIDAY can act on.
  assert.equal((await call("full", "POST", "/placement/documents", { title: "x", format: "pdf", sections: [{ dataset: "summary" }] })).statusCode, 400);
  assert.equal((await call("full", "POST", "/placement/documents", { title: "x", format: "doc", sections })).statusCode, 400);
  assert.equal((await call("full", "POST", "/placement/documents", { title: "x", format: "pdf", sections: [{ dataset: "nope" }] })).statusCode, 400);

  // Audit: who generated what, and whether contacts were included.
  const audit = (await db.query("SELECT actor_id, details FROM placement.events WHERE action = 'document.generate' ORDER BY id")).rows;
  assert.equal(audit.length, 4);
  assert.equal(audit.filter((e) => e.details.contacts).length, 1);
  assert.equal(audit.find((e) => e.details.contacts).actor_id, full);
  assert.ok((await db.query("SELECT 1 FROM placement.events WHERE action = 'document.download'")).rowCount > 0);

  // Officers cannot fake scheduled documents.
  const fake = await pool.connect();
  try {
    await assert.rejects(fake.query(
      "SELECT placement.save_document('daily','pdf','x','x.pdf','application/pdf','\\x25'::bytea,$1,'{}',false,NULL,NULL)",
      [createHash("sha256").update("x").digest("hex")]), (e) => e.code === "PT403");
  } finally {
    fake.release();
  }

  // Scheduler: Monday 09:00 IST makes yesterday's daily (2) and last week's weekly (3), once.
  const monday = new Date("2026-12-14T03:30:00Z");
  const env = { DOCUMENT_BATCHES: "2026" };
  const first = await runDue(pool, { env, now: monday });
  assert.deepEqual(first.map((m) => [m.kind, m.start, m.ids.length]), [["daily", "2026-12-13", 2], ["weekly", "2026-12-07", 3]]);
  assert.deepEqual(await runDue(pool, { env, now: monday }), []);
  assert.deepEqual(await runDue(pool, { env, now: new Date("2026-12-14T01:00:00Z") }), []); // before 8 AM IST
  for (const who of ["full", "standard"]) {
    const list = (await call(who, "GET", "/placement/documents")).json().data.filter((d) => !d.mine);
    assert.deepEqual(list.map((d) => `${d.kind}:${d.format}`).sort(), ["daily:pdf", "daily:xlsx", "weekly:pdf", "weekly:pptx", "weekly:xlsx"]);
    const pptx = await download(who, list.find((d) => d.format === "pptx").id);
    assert.equal(pptx.buffer.subarray(0, 2).toString("latin1"), "PK");
  }
  const bell = (await db.query("SELECT recipient, kind, href FROM erp.notifications WHERE kind LIKE 'document.%' ORDER BY kind, recipient")).rows;
  assert.equal(bell.length, 4); // 2 officers x (daily, weekly)
  assert.ok(bell.every((n) => n.href === "/placement/documents"));
});

test("a question is planned, fetched live and analysed; invented numbers and identifiers never get through", { timeout: 180000 }, async () => {
  const { generateDocument } = await import("../src/modules/documents/service.js");
  const { groundText } = await import("../src/modules/documents/ai.js");
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    "INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds) VALUES($1,'SDE',12,'2025-26','2026',ARRAY['I']) RETURNING id", [company])).rows[0].id;
  for (const [usn, gender, placed] of [["G1", "M", true], ["G2", "F", true], ["G3", "F", false]]) {
    const id = (await db.query(
      "INSERT INTO erp.students(enrollment_no,full_name,department_short_name,source_batch,source_hash) VALUES($1,$2,'CSE','2026','h') RETURNING id", [usn, `Secret Name ${usn}`])).rows[0].id;
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,8,0)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [id, { gender, phoneStudent1: "9000000000" }]);
    if (placed) {
      const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [drive, id])).rows[0].id;
      await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,12,'offered')", [reg]);
    }
  }

  const calls = [];
  const reply = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }) });
  const request = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    assert.deepEqual(body.provider, { data_collection: "deny" });
    if (body.response_format.json_schema.name === "document_plan") {
      assert.match(body.messages[0].content, /students\(.*gender/); // live column list
      assert.doesNotMatch(body.messages[0].content, /- students\([^)]*\b(phone|whatsapp|father_mobile|personal_email|email)\b/); // student contacts hidden
      const q = (title, sql, display = "table", label = null, values = null) => ({ title, sql, display, label_column: label, value_columns: values });
      return reply({
        title: "Placement summary · 2026 batch", subtitle: null,
        sections: [
          q("Headline figures", "SELECT count(*) AS registered, count(*) FILTER (WHERE placement_eligible) AS eligible FROM students WHERE batch = '2026'", "kpis"),
          q("Placement by gender",
            "SELECT s.gender, count(*) AS students, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM offers o WHERE o.student_id = s.id AND o.active)) AS placed FROM students s WHERE s.batch = '2026' GROUP BY 1 ORDER BY 1",
            "bar", "gender", ["students", "placed"]),
          q("Names", "SELECT usn, name FROM students", "bar", "name", ["usn"]),
          q("Broken", "SELECT nope FROM students"),
          q("Contacts", "SELECT phone FROM students"),
          q("Sneaky", "DELETE FROM students"),
        ],
      });
    }
    if (body.response_format.json_schema.name === "query_fix") {
      assert.match(body.messages[1].content, /Database error: .*(nope|phone|permission)/);
      // Fixes the broken one; gives up on the contacts one.
      return reply({ sql: /nope/.test(body.messages[1].content) ? "SELECT count(*) AS students FROM students WHERE batch = '2026'" : null });
    }
    const user = body.messages[1].content;
    assert.doesNotMatch(user, /Secret Name|G1|G2|9000000000/); // no identifiers reach the analyst
    assert.match(user, /Placement by gender/);
    return reply({
      headline: "2 of 3 registered students are placed.",
      summary: ["All 2 offers are at 12 LPA.", "The placement rate is 99.9 percent."],
      findings: ["Female students: 1 of 2 placed.", "Average CTC is 12 LPA."],
      concerns: [], recommendations: ["Engage the remaining unplaced eligible students."],
    });
  };

  const out = await generateDocument(pool, officer, { request: "summarise 2026 placements", format: "pdf", includeContacts: false }, {
    env: { OPENROUTER_DOCUMENT_API_KEY: "test" }, request,
  });
  // plan + 2 repairs (broken, contacts) + analysis
  assert.equal(calls.length, 4);
  // The DELETE never runs; the broken query is repaired; the contact query stays out; names run but never reach the analyst.
  assert.deepEqual(out.sections.map((s) => s.title), ["Headline figures", "Placement by gender", "Names", "Broken"]);
  assert.equal(out.analysis.headline, "2 of 3 registered students are placed.");
  assert.deepEqual(out.analysis.summary, ["All 2 offers are at 12 LPA."]); // 99.9 is not in the data: dropped
  assert.equal(out.analysis.findings.length, 2);
  const saved = (await db.query("SELECT bytes, spec FROM placement.documents WHERE id = $1", [out.id])).rows[0];
  assert.equal(saved.spec.request, "summarise 2026 placements");
  assert.equal(saved.spec.sections[0].display, "kpis");
  assert.equal(Buffer.from(saved.bytes).subarray(0, 5).toString("latin1"), "%PDF-");

  assert.equal(groundText("Placed 1,331 students in 2026 (3 branches)", new Set(["1331"])), true);
  assert.equal(groundText("Placed 1,332 students", new Set(["1331"])), false);
});

test("layouts are kept only when the query result fits them", async () => {
  const { fitLayout } = await import("../src/modules/documents/service.js");
  const cols = [{ key: "branch", type: "text" }, { key: "placed", type: "int" }, { key: "note", type: "text" }];
  const rows = [{ branch: "A", placed: 1 }, { branch: "B", placed: 2 }];
  assert.deepEqual(fitLayout({ kind: "table", chart: { type: "bar", label: "branch", values: ["placed"] } }, rows, cols).chart, { type: "bar", label: "branch", values: ["placed"] });
  assert.equal(fitLayout({ kind: "table", chart: { type: "bar", label: "branch", values: ["note"] } }, rows, cols).chart, null); // not numeric
  assert.equal(fitLayout({ kind: "table", chart: { type: "bar", label: "missing", values: ["placed"] } }, rows, cols).chart, null);
  assert.equal(fitLayout({ kind: "kpis" }, rows, cols).kind, "table"); // two rows are not headline figures
  assert.equal(fitLayout({ kind: "kpis" }, rows.slice(0, 1), cols).kind, "kpis");
});
