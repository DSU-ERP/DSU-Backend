import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// A student registered by the placement office is told in the app and by
// email; a student's own application and direct writes send nothing.
// Synthetic data only.
test("students registered by an officer are notified and emailed", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 5 }, () => randomUUID());
  const students = Array.from({ length: 5 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `s${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `REG-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [id, JSON.stringify({ email: `reg${i}@dsu.example.in` })]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "officer" ? officer : users[Number(token.slice(1))] }) });
  t.after(async () => { await app.close(); });
  const act = async (action, payload) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, 200, `${action}: ${response.body}`);
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published,registration_deadline)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Aptitude'],'upcoming',true,now()+interval '7 days') RETURNING id`, [company])).rows[0].id;
  const notices = async (i) => (await db.query("SELECT title,href FROM student.notifications WHERE user_id=$1 AND title LIKE 'Registered for %'", [users[i]])).rows;
  const mails = async (i) => (await db.query("SELECT subject FROM placement.update_mail WHERE student_id=$1 AND subject LIKE 'Registered for %'", [students[i]])).rows;

  // One student added by name, without an Interested response.
  await act("registration.add", { drive_id: drive, student_ids: [students[0]], override_interest: true });
  assert.deepEqual(await notices(0), [{ title: "Registered for Acme, Analyst", href: `/student/placement?drive=${drive}` }]);
  assert.equal((await mails(0)).length, 1);

  // Bulk registration and "register all interested" notify each student too.
  await act("registration.add", { drive_id: drive, student_ids: [students[1]], override_interest: true });
  await act("interest.record", { drive_id: drive, student_ids: [students[2]], state: "interested" });
  await act("registration.interested", { drive_id: drive });
  for (const i of [1, 2]) {
    assert.equal((await notices(i)).length, 1, `student ${i} notified`);
    assert.equal((await mails(i)).length, 1, `student ${i} emailed`);
  }

  // A student's own application sends nothing.
  const own = await app.inject({ method: "POST", url: `/api/v1/student/opportunities/${drive}/apply`, headers: { authorization: "Bearer s3" }, payload: { confirmed: true, consent: true } });
  assert.ok([200, 201].includes(own.statusCode), own.body);
  assert.equal((await notices(3)).length, 0);

  // A direct database write (imports, fixtures) sends nothing.
  await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now())", [drive, students[4]]);
  assert.equal((await notices(4)).length, 0);

  // An officer-registered student has not shared their profile yet; the notice asks them to.
  const view = async (who) => (await app.inject({ url: `/api/v1/student/opportunities/${drive}`, headers: { authorization: "Bearer " + who } })).json().data.application;
  assert.equal((await view("s0")).shared, false);
  assert.equal((await view("s3")).shared, true, "a student's own application is shared");
  const body = (await db.query("SELECT body FROM student.notifications WHERE user_id=$1 AND title LIKE 'Registered for %'", [users[0]])).rows[0].body;
  assert.match(body, /confirm sharing your profile/);
  const share = (who, payload) => app.inject({ method: "POST", url: `/api/v1/student/opportunities/${drive}/share`, headers: { authorization: "Bearer " + who }, payload });
  assert.equal((await share("s0", { consent: false })).statusCode, 400);
  const shared = await share("s0", { consent: true });
  assert.equal(shared.statusCode, 200, shared.body);
  assert.equal((await view("s0")).shared, true);
  assert.deepEqual((await share("s0", { consent: true })).json().data, { alreadyShared: true });
  // A student who is not registered cannot share.
  const other = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Support',8,'2026-27','2027',ARRAY['HR'],'upcoming',true) RETURNING id`, [company])).rows[0].id;
  assert.equal((await app.inject({ method: "POST", url: `/api/v1/student/opportunities/${other}/share`, headers: { authorization: "Bearer s1" }, payload: { consent: true } })).statusCode, 404);
});
