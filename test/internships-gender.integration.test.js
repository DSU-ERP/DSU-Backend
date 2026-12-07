import test from "node:test";
import assert from "node:assert/strict";
import { testDatabase } from "./helpers/database.js";

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("internship offers do not block later drives, and students can be filtered by gender", async () => {
  const { db } = await testDatabase();
  const student = async (n, gender) => {
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,department_short_name,source_batch,source_hash) VALUES($1,$2,$3,'CSE','2026','h')", [id(n), `USN${n}`, `Student ${n}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,8.2,0)", [id(n)]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [id(n), gender === undefined ? {} : { gender }]);
  };
  await student(1, "M");
  await student(2, "F");
  await student(3, undefined);
  await student(4, "M");

  const count = async (q) => (await db.query("SELECT count(*)::int n FROM placement.cohort($1::jsonb)", [q])).rows[0].n;
  assert.equal(await count({ batch: "2026", gender: "male" }), 2);
  assert.equal(await count({ batch: "2026", gender: "female" }), 1);
  assert.equal(await count({ batch: "2026", gender: "other" }), 1); // no gender recorded, as the batch report counts it
  assert.equal(await count({ batch: "2026", gender: "unknown-value" }), 0);
  assert.equal(await count({ batch: "2026" }), 4);

  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (title, pkg, type) =>
    (await db.query(
      `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,employment_type)
       VALUES($1,$2,$3,'2025-26','2026',ARRAY['Interview'],'completed',$4) RETURNING id`,
      [company, title, pkg, type],
    )).rows[0].id;
  const offer = async (driveId, studentId, pkg) => {
    const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [driveId, studentId])).rows[0].id;
    await db.query("ALTER TABLE placement.offers DISABLE TRIGGER offer_notice");
    await db.query("INSERT INTO placement.offers(registration_id,package_lpa) VALUES($1,$2)", [reg, pkg]);
    await db.query("ALTER TABLE placement.offers ENABLE TRIGGER offer_notice");
  };
  // Student 1: only an internship (stored as stipend x 12 = 4.8). Student 4: a 4.8 LPA full-time offer.
  await offer(await drive("Intern", 4.8, "internship"), id(1), 4.8);
  await offer(await drive("Job", 4.8, "full-time"), id(4), 4.8);
  const regular = await drive("Next regular drive", 4, "full-time");
  await db.query("UPDATE placement.drives SET status='upcoming' WHERE id=$1", [regular]);
  const rows = new Map((await db.query("SELECT student_id,eligible,reason FROM placement.candidates($1)", [regular])).rows.map((r) => [r.student_id, r]));
  assert.equal(rows.get(id(1)).eligible, true, "an internship offer must not block a regular drive");
  assert.equal(rows.get(id(4)).eligible, false, "a full-time offer still applies the upward-only rule");
  assert.equal(rows.get(id(4)).reason, "Upward-only placement rule");
  await db.close();
});
