import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";

// The officer who posted a drive, and the Chief, can delete it, even with
// registered students; those students are told the drive was removed.
// Other officers cannot. Synthetic data only.
test("posters and the Chief delete drives; registered students are told", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const poster = randomUUID(), chief = randomUUID(), other = randomUUID(), user = randomUUID(), student = randomUUID();
  for (const id of [poster, chief, other, user]) await db.query("INSERT INTO auth.users(id) VALUES($1)", [id]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard')", [poster, other]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'full')", [chief]);
  await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash) VALUES($1,'DEL-1','DEL-1','2027','h')", [student]);
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [user, student]);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { poster, chief, other }[token] }) });
  t.after(() => app.close());
  const act = (who, action, payload) => app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer " + who }, payload: { payload, requestId: randomUUID() } });
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (title) => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,submitted_by)
     VALUES($1,$2,8,'2026-27','2027',ARRAY['Interview'],'upcoming',$3) RETURNING id,revision,title`, [company, title, poster])).rows[0];
  const used = await drive("Analyst");
  await db.query("INSERT INTO placement.registrations(drive_id,student_id) VALUES($1,$2)", [used.id, student]);
  const empty = await drive("Support");

  // The list offers Delete to the poster and the Chief, on every drive; not to other officers.
  const canDelete = async (who) => Object.fromEntries((await app.inject({ url: "/api/v1/placement/drives?status=all", headers: { authorization: "Bearer " + who } }))
    .json().data.rows.map((d) => [d.title, d.can_delete]));
  assert.deepEqual(await canDelete("poster"), { Analyst: true, Support: true });
  assert.deepEqual(await canDelete("chief"), { Analyst: true, Support: true });
  assert.deepEqual(await canDelete("other"), { Analyst: false, Support: false });
  assert.equal((await act("other", "drive.delete", { id: used.id, revision: used.revision, confirmation: used.title })).statusCode, 403);

  // Deleting a drive with a registered student tells the student, then removes the records.
  const deleted = await act("poster", "drive.delete", { id: used.id, revision: used.revision, confirmation: used.title });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.registrations WHERE drive_id=$1", [used.id])).rows[0].n, 0);
  assert.deepEqual((await db.query("SELECT title FROM student.notifications WHERE user_id=$1", [user])).rows, [{ title: "Drive removed: Acme, Analyst" }]);
  assert.equal((await act("chief", "drive.delete", { id: empty.id, revision: empty.revision, confirmation: empty.title })).statusCode, 200);
});
