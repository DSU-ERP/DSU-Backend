import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Every step of an application reaches the student: round results, a
// withdrawal by the placement office and offer decisions. Synthetic data only.
test("students are told every round result, withdrawal and offer decision", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 5 }, () => randomUUID());
  const students = Array.from({ length: 5 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `s${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `NOTE-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "officer" ? officer : users[Number(token.slice(1))] }) });
  t.after(async () => { await app.close(); });
  const act = async (action, payload, expected = 200) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, expected, `${action}: ${response.body}`);
    return response.json();
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Aptitude','Technical','HR'],'ongoing',false) RETURNING id`, [company])).rows[0].id;
  const reg = [];
  for (const id of students) reg.push((await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now()) RETURNING id", [drive, id])).rows[0].id);
  const titles = async (i) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 ORDER BY created_at,title", [users[i]])).rows;
  const round = (ids, n, result, remarks = "") => act("round.record", { drive_id: drive, registration_ids: ids.map((i) => reg[i]), round: n, result, remarks });

  // Round 1: three pass, one fails, one is absent. Remarks are never sent to students.
  await round([0, 1, 2], 1, "pass", "Strong quant");
  await round([3], 1, "fail", "Private remark");
  await round([4], 1, "absent");
  for (const i of [0, 1, 2]) {
    const [notice] = await titles(i);
    assert.equal(notice.title, "Shortlisted for Technical: Acme, Analyst");
    assert.match(notice.body, /You cleared Aptitude\. The next round is Technical\./);
    assert.doesNotMatch(notice.body, /Strong quant/);
  }
  assert.equal((await titles(3))[0].title, "Not shortlisted after Aptitude: Acme");
  assert.doesNotMatch((await titles(3))[0].body, /Private remark/);
  assert.equal((await titles(4))[0].title, "Marked absent for Aptitude: Acme");

  // Rounds 2 and 3: the final pass is announced once, as a selection.
  await round([0, 1], 2, "pass");
  await round([2], 2, "fail");
  await round([0, 1], 3, "pass");
  assert.deepEqual((await titles(0)).map((n) => n.title.split(":")[0]),
    ["Shortlisted for Technical", "Shortlisted for HR", "You have been selected"]);
  assert.equal((await titles(2)).at(-1).title, "Not shortlisted after Technical: Acme");

  // A withdrawal by the placement office is announced; a student's own withdrawal is not.
  const other = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Support',4,'2026-27','2027',ARRAY['Interview'],'ongoing',false) RETURNING id`, [company])).rows[0].id;
  const mine = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now()),($1,$3,now()) RETURNING id", [other, students[3], students[4]])).rows;
  await act("registration.withdraw", { drive_id: other, registration_ids: [mine[0].id] });
  assert.equal((await titles(3)).at(-1).title, "Application withdrawn: Acme, Support");
  const before = (await titles(4)).length;
  await db.query("UPDATE placement.drives SET published=true WHERE id=$1", [other]);
  const own = await app.inject({ method: "POST", url: `/api/v1/student/opportunities/${other}/withdraw`, headers: { authorization: "Bearer s4" }, payload: { confirmed: true } });
  assert.equal(own.statusCode, 200, own.body);
  assert.equal((await titles(4)).filter((n) => n.title.startsWith("Application withdrawn")).length, 0, "no notice for the student's own withdrawal");
  assert.ok((await titles(4)).length >= before);

  // Offer decisions recorded by the placement office reach the student.
  await act("offer.create", { drive_id: drive, registration_ids: [reg[0], reg[1]] });
  const offerOf = async (i) => (await db.query(
    "SELECT o.id,o.revision FROM placement.offers o WHERE o.registration_id=$1", [reg[i]])).rows[0];
  assert.ok((await titles(0)).some((n) => n.title === "Offer from Acme: Analyst"));
  let o = await offerOf(0);
  await act("offer.decide", { id: o.id, revision: o.revision, status: "accepted" });
  assert.equal((await titles(0)).at(-1).title, "Offer acceptance recorded: Acme, Analyst");
  o = await offerOf(0);
  await act("offer.decide", { id: o.id, revision: o.revision, status: "revoked" });
  assert.equal((await titles(0)).at(-1).title, "Offer revoked: Acme, Analyst");
  assert.match((await titles(0)).at(-1).body, /8 LPA offer was revoked/);
  o = await offerOf(1);
  await act("offer.decide", { id: o.id, revision: o.revision, status: "declined" });
  assert.equal((await titles(1)).at(-1).title, "Offer decline recorded: Acme, Analyst");
});
