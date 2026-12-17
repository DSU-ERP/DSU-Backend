import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// The dashboard's "Open deadlines" and "Coming up" list only drives the
// student can see: never a draft, another batch's drive or a closed one.
// Synthetic data only.
test("dashboard deadlines list only drives the student can see", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const user = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'d@x.invalid',now())", [user]);
  await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,'DASH-1','DASH-1','2027','h','CSE')", [student]);
  await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [student]);
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [user, student]);
  await completeOnboarding(db, student);
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (title, published, batch = "2027") => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published,registration_deadline)
     VALUES($1,$2,8,'2026-27',$3,ARRAY['Interview'],'upcoming',$4,current_date+3) RETURNING id`, [company, title, batch, published])).rows[0].id;
  const visible = await drive("Published", true);
  await drive("Draft", false);
  await drive("Other batch", true, "2026");
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 }, verify: async () => ({ id: user }) });
  t.after(() => app.close());
  const response = await app.inject({ url: "/api/v1/student/dashboard", headers: { authorization: "Bearer s" } });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().data.deadlines.map((d) => d.id), [visible]);
});
