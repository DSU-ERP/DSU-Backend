import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Officers can correct mistakes: undo a round result, reinstate a withdrawn
// application, restore a released offer, fix a package. A student who withdrew
// can apply again while registration is open. Synthetic data only.
test("officers correct round results, withdrawals and offers", { timeout: 300000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 4 }, () => randomUUID());
  const students = Array.from({ length: 4 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `c${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `COR-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [id, JSON.stringify({ email: `cor${i}@dsu.example.in` })]);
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
  const student = (method, url, who, payload) =>
    app.inject({ method, url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, ...(payload ? { payload } : {}) });
  const company = async (name) => (await db.query("INSERT INTO placement.companies(name) VALUES($1) RETURNING id", [name])).rows[0].id;
  const drive = async (name, pkg, rounds = ["Aptitude", "Interview"]) => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published,registration_deadline)
     VALUES($1,'Engineer',$2,'2026-27','2027',$3,'ongoing',true,now()+interval '7 days') RETURNING id`, [await company(name), pkg, rounds])).rows[0].id;
  const reg = async (d, i) => (await db.query("SELECT * FROM placement.registrations WHERE drive_id=$1 AND student_id=$2", [d, students[i]])).rows[0];
  const told = async (i, prefix) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 AND title LIKE $2", [users[i], prefix + "%"])).rows;
  const mailed = async (i, prefix) => (await db.query("SELECT 1 FROM placement.update_mail WHERE student_id=$1 AND subject LIKE $2", [students[i], prefix + "%"])).rows.length;
  const events = async (action) => (await db.query("SELECT details FROM placement.events WHERE action=$1 ORDER BY created_at", [action])).rows;
  const reason = "Company sheet had the wrong USN";

  // 1. A wrong "fail" is undone: the student awaits that round again and is told.
  const a = await drive("Acme", 8);
  await act("registration.add", { drive_id: a, student_ids: [students[0], students[1]], override_interest: true });
  const r0 = await reg(a, 0), r1 = await reg(a, 1);
  await act("round.record", { drive_id: a, registration_ids: [r0.id, r1.id], round: 1, result: "pass" });
  await act("round.record", { drive_id: a, registration_ids: [r0.id], round: 2, result: "fail" });
  assert.equal((await reg(a, 0)).status, "rejected");
  await act("correct.result", { registration_ids: [r0.id], reason: "no" }, 400); // a reason is required
  await act("correct.result", { registration_ids: [r0.id], reason });
  assert.deepEqual([(await reg(a, 0)).status, (await reg(a, 0)).current_round], ["in-progress", 2]);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.round_results WHERE registration_id=$1", [r0.id])).rows[0].n, 1);
  assert.equal((await told(0, "Round result corrected")).length, 1);
  assert.equal(await mailed(0, "Round result corrected"), 1);
  const [undo] = await events("correct.result");
  assert.deepEqual([undo.details.reason, undo.details.removed.result, undo.details.removed.round], [reason, "fail", 2]);
  // Now the real result can be recorded.
  await act("round.record", { drive_id: a, registration_ids: [r0.id], round: 2, result: "pass" });
  assert.equal((await reg(a, 0)).status, "selected");
  // Undoing round 1 puts a student back to 'registered'.
  await act("correct.result", { registration_ids: [r1.id], reason });
  assert.deepEqual([(await reg(a, 1)).status, (await reg(a, 1)).current_round], ["registered", 1]);
  await act("correct.result", { registration_ids: [r1.id], reason }, 409); // nothing left to undo

  // 2. A withdrawn student is reinstated where they were: by an officer correction,
  //    by being re-added, or by applying again while registration is open.
  await act("round.record", { drive_id: a, registration_ids: [r1.id], round: 1, result: "pass" });
  await act("registration.withdraw", { drive_id: a, registration_ids: [r1.id] });
  assert.equal((await reg(a, 1)).status, "withdrawn");
  await act("correct.reinstate", { registration_ids: [r1.id], reason });
  assert.equal((await reg(a, 1)).status, "in-progress");
  assert.equal((await told(1, "Application reinstated")).length, 1);
  await act("correct.reinstate", { registration_ids: [r1.id], reason }, 409); // not withdrawn
  await act("registration.withdraw", { drive_id: a, registration_ids: [r1.id] });
  await act("registration.add", { drive_id: a, student_ids: [students[1]], override_interest: true });
  assert.equal((await reg(a, 1)).status, "in-progress", "re-adding a withdrawn student reinstates them");

  const own = await drive("SelfCo", 6);
  const applied = await student("POST", `/student/opportunities/${own}/apply`, "s2", { confirmed: true, consent: true });
  assert.ok([200, 201].includes(applied.statusCode), applied.body);
  assert.equal((await student("POST", `/student/opportunities/${own}/withdraw`, "s2", { confirmed: true })).statusCode, 200);
  const again = await student("POST", `/student/opportunities/${own}/apply`, "s2", { confirmed: true, consent: true });
  assert.ok([200, 201].includes(again.statusCode), again.body);
  assert.equal(again.json().data.reapplied, true);
  assert.equal((await reg(own, 2)).status, "registered");
  // After the deadline the student cannot re-apply; an officer can still reinstate.
  assert.equal((await student("POST", `/student/opportunities/${own}/withdraw`, "s2", { confirmed: true })).statusCode, 200);
  await db.query("UPDATE placement.drives SET registration_deadline=current_date-1 WHERE id=$1", [own]);
  assert.equal((await student("POST", `/student/opportunities/${own}/apply`, "s2", { confirmed: true, consent: true })).statusCode, 409);
  await act("correct.reinstate", { registration_ids: [(await reg(own, 2)).id], reason });
  assert.equal((await reg(own, 2)).status, "registered");

  // 3. A released offer is restored; a package typo is fixed before the student answers.
  const low = await drive("LowCo", 4, ["Interview"]), high = await drive("HighCo", 12, ["Interview"]);
  for (const d of [low, high]) {
    await act("registration.add", { drive_id: d, student_ids: [students[3]], override_interest: true });
    const r = await reg(d, 3);
    await act("round.record", { drive_id: d, registration_ids: [r.id], round: 1, result: "pass" });
    await act("offer.create", { drive_id: d, registration_ids: [r.id] });
  }
  const offerOn = async (d) => (await db.query("SELECT o.* FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id WHERE r.drive_id=$1", [d])).rows[0];
  let highOffer = await offerOn(high);
  await act("correct.package", { id: highOffer.id, revision: highOffer.revision, package_lpa: 14, reason });
  highOffer = await offerOn(high);
  assert.equal(Number(highOffer.package_lpa), 14);
  assert.equal((await told(3, "Offer updated")).length, 1);
  const answered = await student("POST", `/student/offers/${highOffer.id}/respond`, "s3", { decision: "accept", revision: highOffer.revision, confirmed: true });
  assert.equal(answered.statusCode, 200, answered.body);
  let lowOffer = await offerOn(low);
  assert.equal(lowOffer.status, "released");
  assert.equal((await reg(low, 3)).status, "withdrawn");
  // A released application is restored through its offer, not reinstated on its own.
  await act("correct.reinstate", { registration_ids: [(await reg(low, 3)).id], reason }, 409);
  await act("correct.offer", { id: lowOffer.id, revision: lowOffer.revision, reason });
  lowOffer = await offerOn(low);
  assert.deepEqual([lowOffer.status, lowOffer.released_by], ["offered", null]);
  assert.equal((await reg(low, 3)).status, "placed");
  assert.equal((await told(3, "Offer restored")).length, 1);
  // An answered offer's package is not edited.
  highOffer = await offerOn(high);
  await act("correct.package", { id: highOffer.id, revision: highOffer.revision, package_lpa: 15, reason }, 409);
  // Undoing a result is refused while the student holds an offer on the drive.
  await act("correct.result", { registration_ids: [(await reg(high, 3)).id], reason }, 409);

  // The normal flow is still guarded: a rejected student cannot be moved directly.
  await act("round.record", { drive_id: a, registration_ids: [r1.id], round: 2, result: "fail" });
  await assert.rejects(db.query("UPDATE placement.registrations SET status='in-progress' WHERE id=$1", [r1.id]), /cannot move from rejected/);
});
