import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Late registrants get the scheduled round in their calendar; cancelling clears
// it; criteria changes, invitations and a student's own withdrawal are told.
// Synthetic data only.
test("drive changes reach the people they affect", { timeout: 240000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 3 }, () => randomUUID());
  const students = Array.from({ length: 3 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `q${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `QC-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [id, JSON.stringify({ email: `qc${i}@dsu.example.in` })]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "officer" ? officer : users[Number(token.slice(1))] }) });
  t.after(async () => { await app.close(); });
  const request = (method, url, who, payload) =>
    app.inject({ method, url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, ...(payload ? { payload } : {}) });
  const act = async (action, payload) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, 200, `${action}: ${response.body}`);
    return response.json();
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published,registration_deadline,submitted_by)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Aptitude','Interview'],'upcoming',true,current_date+7,$2) RETURNING id`, [company, officer])).rows[0].id;
  const told = async (i, prefix) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 AND title LIKE $2", [users[i], prefix + "%"])).rows;
  const mailed = async (i, prefix) => (await db.query("SELECT 1 FROM placement.update_mail WHERE student_id=$1 AND subject LIKE $2", [students[i], prefix + "%"])).rows.length;
  const calendar = async (i) => (await db.query("SELECT 1 FROM student.calendar_events WHERE user_id=$1 AND round_schedule_id IS NOT NULL", [users[i]])).rows.length;

  // 4. An invitation is told and emailed.
  await act("interest.record", { drive_id: drive, student_ids: [students[2]], state: "invited" });
  assert.equal((await told(2, "Invited to apply: Acme, Analyst")).length, 1);
  assert.equal(await mailed(2, "Invited to apply"), 1);
  await act("interest.record", { drive_id: drive, student_ids: [students[2]], state: "invited" });
  assert.equal((await told(2, "Invited to apply")).length, 1, "recording it again does not repeat the notice");

  // 1. Round 1 is scheduled with one student registered; a student added later gets it too.
  await act("registration.add", { drive_id: drive, student_ids: [students[0]], override_interest: true });
  const day = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const scheduled = await request("POST", `/placement/drives/${drive}/rounds/1`, "officer", { starts_at: `${day}T10:00`, ends_at: `${day}T11:00`, mode: "on-campus", venue: "Hall A" });
  assert.equal(scheduled.statusCode, 200, scheduled.body);
  await act("registration.add", { drive_id: drive, student_ids: [students[1]], override_interest: true });
  assert.equal(await calendar(1), 1, "the late registrant has the round in their calendar");

  // 3. Tightening the criteria tells registered students.
  await db.query("UPDATE placement.drives SET min_cgpa=8 WHERE id=$1", [drive]);
  assert.match((await told(0, "Drive updated"))[0].body, /eligibility criteria/);

  // 5. A student's own withdrawal reaches the officer who posted the drive.
  const withdrawn = await request("POST", `/student/opportunities/${drive}/withdraw`, "s1", { confirmed: true });
  assert.equal(withdrawn.statusCode, 200, withdrawn.body);
  const [officerNotice] = (await db.query("SELECT title,href FROM erp.notifications WHERE recipient=$1 AND kind='student_withdrew'", [officer])).rows;
  assert.deepEqual(officerNotice, { title: "QC-1 withdrew: Acme, Analyst", href: `/placement/drives/${drive}#students-list` });

  // 6. An officer's withdrawal is emailed.
  await act("registration.add", { drive_id: drive, student_ids: [students[2]], override_interest: true });
  const r2 = (await db.query("SELECT id FROM placement.registrations WHERE drive_id=$1 AND student_id=$2", [drive, students[2]])).rows[0].id;
  await act("registration.withdraw", { drive_id: drive, registration_ids: [r2] });
  assert.equal(await mailed(2, "Application withdrawn"), 1);

  // 2. Cancelling clears the round from calendars; reopening restores it.
  assert.equal(await calendar(0), 1);
  await db.query("UPDATE placement.drives SET status='cancelled' WHERE id=$1", [drive]);
  assert.equal(await calendar(0), 0);
  await db.query("UPDATE placement.drives SET status='upcoming' WHERE id=$1", [drive]);
  assert.equal(await calendar(0), 1);
});
