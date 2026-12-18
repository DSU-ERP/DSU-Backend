import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Each drive's notices go to the dashboard, by email, or both, as the officers
// choose; students cannot be added to drafts; a drive can bring a new company
// into the directory. Synthetic data only.
test("drive notice channels, drafts and new companies", { timeout: 300000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 3 }, () => randomUUID());
  const students = Array.from({ length: 3 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `ch${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `CH-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [id, JSON.stringify({ email: `ch${i}@dsu.example.in` })]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async () => ({ id: officer }) });
  t.after(async () => { await app.close(); });
  const act = async (action, payload, expected = 200) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, expected, `${action}: ${response.body}`);
    return response.json();
  };
  const base = { title: "Engineer", package_lpa: 8, academic_year: "2026-27", batch: "2027", min_cgpa: 6, max_backlogs: 0, rounds: ["Interview"], status: "upcoming" };
  const inApp = async (i, d, title = "Registered for") => (await db.query("SELECT count(*)::int n FROM student.notifications WHERE user_id=$1 AND href LIKE '%'||$2 AND title LIKE $3||'%'", [users[i], d, title])).rows[0].n;
  const mailed = async (i, d, title = "Registered for") => (await db.query("SELECT count(*)::int n FROM placement.update_mail WHERE student_id=$1 AND href LIKE '%'||$2 AND subject LIKE $3||'%'", [students[i], d, title])).rows[0].n;

  // A new company is typed in the drive form: it is created, active, with the drive.
  const made = (await act("drive.save", { ...base, company_name: "  Nimbus Labs ", published: false })).data;
  const nimbus = (await db.query("SELECT id,name,active FROM placement.companies WHERE lower(name)='nimbus labs'")).rows;
  assert.deepEqual(nimbus.map((c) => [c.name, c.active]), [["Nimbus Labs", true]]);
  assert.equal(made.company_id, nimbus[0].id);
  // The same name again (any case) reuses the company.
  await act("drive.save", { ...base, title: "Analyst", company_name: "NIMBUS LABS" });
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.companies WHERE lower(name)='nimbus labs'")).rows[0].n, 1);
  await act("drive.save", { ...base, company_name: "" }, 400);
  await act("drive.save", { ...base, company_name: "Acme", notify_via: "pigeon" }, 400);

  // Students cannot be added to a draft; once published they can.
  const add = (d, i, expected) => act("registration.add", { drive_id: d, student_ids: [students[i]], override_interest: true }, expected);
  await add(made.id, 0, 409);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.registrations WHERE drive_id=$1", [made.id])).rows[0].n, 0);

  // Channels: both (the default), dashboard only, email only.
  const publish = async (notify_via) => {
    const d = (await act("drive.save", { ...base, company_name: "Acme", title: "Role " + notify_via, published: true, ...(notify_via === "default" ? {} : { notify_via }) })).data;
    assert.equal(d.published, true);
    return d.id;
  };
  const both = await publish("default"), app_ = await publish("app"), email = await publish("email");
  assert.equal((await db.query("SELECT notify_via FROM placement.drives WHERE id=$1", [both])).rows[0].notify_via, "both");
  await add(both, 0); await add(app_, 1); await add(email, 2);
  assert.deepEqual([await inApp(0, both), await mailed(0, both)], [1, 1], "both: dashboard and email");
  assert.deepEqual([await inApp(1, app_), await mailed(1, app_)], [1, 0], "app: dashboard only");
  assert.deepEqual([await inApp(2, email), await mailed(2, email)], [0, 1], "email: email only");
  // A student who turned emails off still gets an email-only drive's notices in the dashboard.
  await db.query("INSERT INTO student.mail_preferences(student_id,placement_updates) VALUES($1,false)", [students[1]]);
  await add(email, 1);
  assert.deepEqual([await inApp(1, email), await mailed(1, email)], [1, 0]);
  await db.query("DELETE FROM student.mail_preferences WHERE student_id=$1", [students[1]]);
  // The channel can be changed later; it applies to the next notice.
  const row = (await db.query("SELECT revision,company_id FROM placement.drives WHERE id=$1", [app_])).rows[0];
  await act("drive.save", { ...base, id: app_, revision: row.revision, company_id: row.company_id, title: "Role app", notify_via: "both" });
  const reg = (await db.query("SELECT id FROM placement.registrations WHERE drive_id=$1", [app_])).rows[0].id;
  await act("round.record", { drive_id: app_, registration_ids: [reg], round: 1, result: "pass" });
  assert.deepEqual([await inApp(1, app_, "You have been selected"), await mailed(1, app_, "You have been selected")], [1, 1]);
  // Announcements follow the channel too: an email-only drive's "New drive for you" is not in the dashboard.
  assert.deepEqual([await inApp(0, email, "New drive for you"), await mailed(0, email, "New drive for you")], [0, 1]);
  assert.deepEqual([await inApp(0, both, "New drive for you"), await mailed(0, both, "New drive for you")], [1, 1]);
});
