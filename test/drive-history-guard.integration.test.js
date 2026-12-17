import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";

// A drive with registrations keeps its history: nobody, the Chief included,
// can delete it (or its company). Synthetic data only.
test("drives with registrations cannot be deleted", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const poster = randomUUID(), chief = randomUUID(), student = randomUUID();
  for (const id of [poster, chief]) await db.query("INSERT INTO auth.users(id) VALUES($1)", [id]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [poster]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'full')", [chief]);
  await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash) VALUES($1,'HIST-1','HIST-1','2027','h')", [student]);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 }, verify: async (token) => ({ id: token === "chief" ? chief : poster }) });
  t.after(() => app.close());
  const act = (who, action, payload) => app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer " + who }, payload: { payload, requestId: randomUUID() } });
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (title) => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,submitted_by)
     VALUES($1,$2,8,'2026-27','2027',ARRAY['Interview'],'upcoming',$3) RETURNING id,revision,title`, [company, title, poster])).rows[0];
  const used = await drive("Analyst");
  await db.query("INSERT INTO placement.registrations(drive_id,student_id) VALUES($1,$2)", [used.id, student]);
  const empty = await drive("Support");

  // Neither the poster nor the Chief can delete it; the message says to cancel instead.
  for (const who of ["poster", "chief"]) {
    const refused = await act(who, "drive.delete", { id: used.id, revision: used.revision, confirmation: used.title });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(refused.json().error.message, /has 1 registered student\. Cancel the drive instead/);
  }
  // Deleting the company would remove the drive too, so it is refused as well.
  assert.equal((await act("chief", "company.delete", { id: company })).statusCode, 409);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.registrations WHERE drive_id=$1", [used.id])).rows[0].n, 1);

  // The drives list offers Delete only for the drive without registrations.
  const list = (await app.inject({ url: "/api/v1/placement/drives?status=all", headers: { authorization: "Bearer chief" } })).json().data.rows;
  assert.equal(list.find((d) => d.id === used.id).can_delete, false);
  assert.equal(list.find((d) => d.id === empty.id).can_delete, true);

  // A drive without registrations is deleted as before.
  const deleted = await act("poster", "drive.delete", { id: empty.id, revision: empty.revision, confirmation: empty.title });
  assert.equal(deleted.statusCode, 200, deleted.body);
});
