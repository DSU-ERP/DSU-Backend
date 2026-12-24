import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";
import { driveRecord, highestRank, opportunityEligibility } from "../src/modules/students/opportunities.js";

// One officer, two signed-in students (a, b) and a few more students without
// accounts, all in batch 2027 and eligible for the drives created here.
async function setup(t) {
  const { db, pool } = await testDatabase();
  const officer = randomUUID(), userA = randomUUID(), userB = randomUUID();
  const students = Array.from({ length: 6 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now()),($2,'a@x.invalid',now()),($3,'b@x.invalid',now())", [officer, userA, userB]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `USN-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
  }
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2),($3,'student',$4)", [userA, students[0], userB, students[1]]);
  for (const id of students.slice(0, 2)) await completeOnboarding(db, id);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { officer, a: userA, b: userB }[token] }) });
  t.after(async () => { await app.close(); });
  const act = async (action, payload, expected = 200) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, expected, `${action}: ${response.body}`);
    return response.json();
  };
  const call = (method, path, who, payload) =>
    app.inject({ method, url: "/api/v1" + path, headers: { authorization: "Bearer " + who }, ...(payload ? { payload } : {}) });
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async ({ title = "Drive", pkg = 8, status = "upcoming", rounds = ["Aptitude", "Interview"], type = "full-time" } = {}) =>
    (await db.query(
      `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,employment_type,published)
       VALUES($1,$2,$3,'2026-27','2027',$4,$5,$6,true) RETURNING *`,
      [company, title, pkg, rounds, status, type],
    )).rows[0];
  const register = async (driveId, studentId, status = "registered") =>
    (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status,consent_at) VALUES($1,$2,$3,now()) RETURNING *", [driveId, studentId, status])).rows[0];
  const offer = async (registrationId, pkg = 8, status = "offered") => {
    await db.query("ALTER TABLE placement.offers DISABLE TRIGGER offer_notice");
    const row = (await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,$2,$3) RETURNING *", [registrationId, pkg, status])).rows[0];
    await db.query("ALTER TABLE placement.offers ENABLE TRIGGER offer_notice");
    return row;
  };
  const statusOf = async (registrationId) =>
    (await db.query("SELECT status FROM placement.registrations WHERE id=$1", [registrationId])).rows[0].status;
  return { db, app, act, call, officer, students, company, drive, register, offer, statusOf };
}

test("registration status only moves along the placement process", { timeout: 180000 }, async (t) => {
  const { db, students, drive, register, offer, statusOf } = await setup(t);
  const d = await drive();
  const move = (id, status) => db.query("UPDATE placement.registrations SET status=$2 WHERE id=$1", [id, status]);
  const illegal = (id, status) => assert.rejects(move(id, status), (error) => error.code === "PT409" && /cannot move/i.test(error.message), `${status} should be refused`);

  // Sheet imports insert finished registrations directly: inserts are not checked.
  const imported = await register(d.id, students[0], "placed");
  await offer(imported.id);
  assert.equal(await statusOf(imported.id), "placed");

  const r = await register(d.id, students[1]);
  await illegal(r.id, "placed");
  await move(r.id, "registered"); // unchanged status is always allowed
  await move(r.id, "in-progress");
  await move(r.id, "in-progress");
  await illegal(r.id, "registered");
  await move(r.id, "selected");
  await illegal(r.id, "rejected");
  await illegal(r.id, "in-progress");
  await move(r.id, "placed");
  await illegal(r.id, "withdrawn");
  await illegal(r.id, "rejected");

  // placed -> selected only once the registration has no active offer.
  await illegal(imported.id, "selected");
  await db.query("UPDATE placement.offers SET status='declined' WHERE registration_id=$1", [imported.id]);
  await move(imported.id, "selected");

  // Rejected and withdrawn registrations are final.
  const rejected = await register(d.id, students[2], "rejected");
  for (const status of ["registered", "in-progress", "selected", "placed", "withdrawn"]) await illegal(rejected.id, status);
  const withdrawn = await register(d.id, students[3], "withdrawn");
  for (const status of ["registered", "in-progress", "selected", "placed", "rejected"]) await illegal(withdrawn.id, status);

  // registered -> selected (single-round drive), -> rejected, -> withdrawn.
  for (const [i, status] of [[4, "selected"], [5, "rejected"]]) {
    const row = await register(d.id, students[i]);
    await move(row.id, status);
  }
  await move((await db.query("SELECT id FROM placement.registrations WHERE student_id=$1", [students[4]])).rows[0].id, "withdrawn");
});

test("drive.save keeps status and other fields that the update leaves out", { timeout: 180000 }, async (t) => {
  const { act, company } = await setup(t);
  const base = { company_id: company, title: "Graduate engineer", package_lpa: "8", academic_year: "2026-27", batch: "2027",
    min_cgpa: "7", max_backlogs: "0", rounds: ["Aptitude", "HR"] };
  let drive = (await act("drive.save", base)).data;
  assert.equal(drive.status, "upcoming", "a new drive starts upcoming");
  drive = (await act("drive.save", { ...base, id: drive.id, revision: drive.revision, status: "completed", description: "Campus hiring",
    drive_date: "2027-01-20", registration_deadline: "2027-01-10", branches: ["CSE"] })).data;
  assert.equal(drive.status, "completed");
  // An edit that does not mention these keys must not reopen the drive or clear them.
  drive = (await act("drive.save", { ...base, id: drive.id, revision: drive.revision, title: "Graduate engineer (2027)" })).data;
  assert.equal(drive.title, "Graduate engineer (2027)");
  assert.equal(drive.status, "completed");
  assert.equal(drive.description, "Campus hiring");
  assert.equal(drive.drive_date, "2027-01-20");
  assert.equal(drive.registration_deadline, "2027-01-10");
  assert.deepEqual(drive.branches, ["CSE"]);
  // Explicit values still apply, including reopening and clearing.
  drive = (await act("drive.save", { ...base, id: drive.id, revision: drive.revision, status: "cancelled" })).data;
  assert.equal(drive.status, "cancelled");
  // Moving back reopens the drive and needs a reason.
  assert.match((await act("drive.save", { ...base, id: drive.id, revision: drive.revision, status: "upcoming" }, 409)).error.message, /Give a reason for reopening/);
  drive = (await act("drive.save", { ...base, id: drive.id, revision: drive.revision, status: "upcoming", reopen_reason: "Company rescheduled", description: "", drive_date: "", registration_deadline: "", branches: [] })).data;
  assert.equal(drive.status, "upcoming");
  assert.equal(drive.description, "");
  assert.equal(drive.drive_date, null);
  assert.equal(drive.registration_deadline, null);
  assert.deepEqual(drive.branches, []);
});

test("a declined or revoked offer returns the registration to selected", { timeout: 180000 }, async (t) => {
  const { db, act, call, students, drive, register, offer, statusOf } = await setup(t);
  const d = await drive({ rounds: ["Interview"] });
  const reg = await register(d.id, students[0]);
  await act("round.record", { drive_id: d.id, registration_ids: [reg.id], round: 1, result: "pass" });
  await act("offer.create", { drive_id: d.id, registration_ids: [reg.id] });
  assert.equal(await statusOf(reg.id), "placed");
  const offerRow = async () => (await db.query("SELECT * FROM placement.offers WHERE registration_id=$1", [reg.id])).rows[0];
  const notices = async () => Number((await db.query("SELECT count(*) n FROM student.notifications n JOIN erp.memberships m ON m.user_id=n.user_id WHERE m.student_id=$1 AND (n.title LIKE 'You have been selected%' OR n.title LIKE 'Offer from%')", [students[0]])).rows[0].n);
  const before = await notices();

  let o = await offerRow();
  await act("offer.decide", { id: o.id, revision: o.revision, status: "declined" });
  assert.equal(await statusOf(reg.id), "selected");
  assert.equal(await notices(), before, "returning to selected is not announced as a new selection");

  // Registration counts agree with offer counts: dashboard, drive report and placement report.
  const pipeline = (await call("GET", "/student/dashboard", "a")).json().data.pipeline;
  assert.equal(pipeline.placed, 0);
  assert.equal(pipeline.selected, 1);
  const driveCounts = (await call("GET", "/placement/drive?id=" + d.id, "officer")).json().data.counts;
  assert.equal(driveCounts.placed, driveCounts.active_offers);
  assert.equal(driveCounts.placed, 0);
  const report = (await db.query("SELECT placement.report('{\"batch\":\"2027\"}') r")).rows[0].r;
  const placedRegistrations = Number((await db.query("SELECT count(DISTINCT r.student_id) n FROM placement.registrations r JOIN placement.drives d ON d.id=r.drive_id WHERE r.status='placed' AND d.batch='2027'")).rows[0].n);
  assert.equal(report.summary.placed, placedRegistrations);
  assert.equal(report.summary.placed, 0);

  // The officer can make a new offer on the same registration; the student hears about it.
  await act("offer.create", { drive_id: d.id, registration_ids: [reg.id], package_lpa: "9" });
  assert.equal(await statusOf(reg.id), "placed");
  o = await offerRow();
  assert.equal(o.status, "offered");
  assert.equal(Number(o.package_lpa), 9);
  assert.equal(await notices(), before + 1);
  const after = (await call("GET", "/placement/drive?id=" + d.id, "officer")).json().data.counts;
  assert.equal(after.placed, 1);
  assert.equal(after.active_offers, 1);

  // Accepted then revoked: back to selected, and now the officer can withdraw.
  await act("offer.decide", { id: o.id, revision: o.revision, status: "accepted" });
  o = await offerRow();
  await act("offer.decide", { id: o.id, revision: o.revision, status: "revoked" });
  assert.equal(await statusOf(reg.id), "selected");
  await act("registration.withdraw", { drive_id: d.id, registration_ids: [reg.id] });
  assert.equal(await statusOf(reg.id), "withdrawn");

  // The migration's data fix: 'placed' without an offered/accepted offer -> 'selected'.
  const migration = readFileSync(new URL("../supabase/migrations/202612080003_lost_offer_reopens_selection.sql", import.meta.url), "utf8");
  const dataFix = migration.match(/^UPDATE placement\.registrations r SET status='selected'[\s\S]*?;/m)[0];
  const imported = await drive({ title: "Imported (recorded)", status: "completed" });
  const kept = await register(imported.id, students[1], "placed");
  await offer(kept.id, 6, "offered");
  const keptAccepted = await register(imported.id, students[2], "placed");
  await offer(keptAccepted.id, 6, "accepted");
  const declined = await register(imported.id, students[3], "placed");
  await offer(declined.id, 6, "declined");
  const noOffer = await register(imported.id, students[4], "placed");
  const quiet = await notices();
  await db.query(dataFix);
  assert.equal(await statusOf(kept.id), "placed");
  assert.equal(await statusOf(keptAccepted.id), "placed");
  assert.equal(await statusOf(declined.id), "selected");
  assert.equal(await statusOf(noOffer.id), "selected");
  assert.equal(await notices(), quiet);
});

test("company.save keeps active and contact fields that the update leaves out", { timeout: 180000 }, async (t) => {
  const { act } = await setup(t);
  let company = (await act("company.save", { name: "Beta Labs", short_name: "Beta", industry: "Software", website: "https://beta.example",
    hr_name: "Ravi", hr_email: "hr@beta.example", hr_phone: "+91 90000 00000", active: false })).data;
  assert.equal(company.active, false);
  company = (await act("company.save", { id: company.id, revision: company.revision, name: "Beta Labs Pvt" })).data;
  assert.equal(company.name, "Beta Labs Pvt");
  assert.equal(company.active, false, "an edit must not reactivate a deactivated company");
  assert.deepEqual([company.short_name, company.industry, company.website, company.hr_name, company.hr_email, company.hr_phone],
    ["Beta", "Software", "https://beta.example", "Ravi", "hr@beta.example", "+91 90000 00000"]);
  company = (await act("company.save", { id: company.id, revision: company.revision, name: "Beta Labs Pvt", active: true, hr_phone: "", website: null })).data;
  assert.equal(company.active, true);
  assert.equal(company.hr_phone, null);
  assert.equal(company.website, null);
  assert.equal(company.hr_name, "Ravi");
  const fresh = (await act("company.save", { name: "Gamma" })).data;
  assert.equal(fresh.active, true, "new companies are active unless told otherwise");
});

test("officers can close registrations on a cancelled drive but not run it", { timeout: 180000 }, async (t) => {
  const { act, students, drive, register, statusOf } = await setup(t);
  const cancelled = await drive({ status: "cancelled", rounds: ["Interview"] });
  const open = await register(cancelled.id, students[0]);
  const chosen = await register(cancelled.id, students[1], "selected");
  await act("round.record", { drive_id: cancelled.id, registration_ids: [open.id], round: 1, result: "pass" }, 409);
  await act("offer.create", { drive_id: cancelled.id, registration_ids: [chosen.id] }, 409);
  await act("registration.withdraw", { drive_id: cancelled.id, registration_ids: [open.id, chosen.id] });
  assert.equal(await statusOf(open.id), "withdrawn");
  assert.equal(await statusOf(chosen.id), "withdrawn");
  // Results still arrive after the drive day: rounds stay open on completed drives.
  const completed = await drive({ status: "completed", rounds: ["Interview"] });
  const late = await register(completed.id, students[2]);
  await act("round.record", { drive_id: completed.id, registration_ids: [late.id], round: 1, result: "pass" });
  assert.equal(await statusOf(late.id), "selected");
});

test("deleting a drive closes its open change requests", { timeout: 180000 }, async (t) => {
  const { db, act, officer, company, drive } = await setup(t);
  const author = randomUUID();
  const request = async (driveId, status) => {
    const id = (await db.query("INSERT INTO company.drive_requests(company_id,kind,drive_id,title,created_by) VALUES($1,'change',$2,'Changed title',$3) RETURNING id", [company, driveId, author])).rows[0].id;
    if (status !== "draft") await db.query("UPDATE company.drive_requests SET status='submitted',submitted_at=now() WHERE id=$1", [id]);
    if (status === "returned") await db.query("UPDATE company.drive_requests SET status='returned',review_comment='Fix it' WHERE id=$1", [id]);
    return id;
  };
  const remove = async (d) => act("drive.delete", { id: d.id, revision: d.revision, confirmation: d.title });
  const cases = [];
  for (const status of ["submitted", "draft", "returned"]) {
    const d = await drive({ title: `Drive with a ${status} change` });
    cases.push({ d, id: await request(d.id, status) });
  }
  const officerNotice = async (id) => (await db.query("SELECT read_at FROM erp.notifications WHERE audience='officer' AND entity_type='drive_request' AND entity_id=$1", [id])).rows;
  assert.equal((await officerNotice(cases[0].id))[0].read_at, null);
  for (const { d, id } of cases) {
    await remove(d);
    assert.equal((await db.query("SELECT count(*)::int n FROM placement.drives WHERE id=$1", [d.id])).rows[0].n, 0);
    const row = (await db.query("SELECT * FROM company.drive_requests WHERE id=$1", [id])).rows[0];
    assert.equal(row.status, "rejected");
    assert.equal(row.drive_id, null);
    assert.equal(row.review_comment, "The drive was deleted.");
    assert.equal(row.reviewed_by, officer);
    assert.ok(row.reviewed_at);
  }
  // The officers' "review this request" notice is resolved, as when a request is reviewed.
  assert.ok((await officerNotice(cases[0].id))[0].read_at);
  // Decided requests are left as they were.
  const d = await drive({ title: "Drive with an approved change" });
  const approved = await request(d.id, "submitted");
  await db.query("UPDATE company.drive_requests SET status='approved',review_comment='Looks good' WHERE id=$1", [approved]);
  await remove(d);
  const row = (await db.query("SELECT status,review_comment FROM company.drive_requests WHERE id=$1", [approved])).rows[0];
  assert.deepEqual({ ...row }, { status: "approved", review_comment: "Looks good" });
});

test("officers and students withdraw under one rule", { timeout: 180000 }, async (t) => {
  const { db, act, call, students, drive, register, offer, statusOf } = await setup(t);
  const studentWithdraw = (driveId, who) => call("POST", `/student/opportunities/${driveId}/withdraw`, who, { confirmed: true });
  // Rule: registered, in-progress or selected, with no offered/accepted offer. Drive status does not matter.
  const cancelled = await drive({ title: "Cancelled", status: "cancelled" });
  const mine = await register(cancelled.id, students[0], "in-progress");
  assert.equal((await studentWithdraw(cancelled.id, "a")).statusCode, 200);
  assert.equal(await statusOf(mine.id), "withdrawn");
  const theirs = await register(cancelled.id, students[2], "selected");
  await act("registration.withdraw", { drive_id: cancelled.id, registration_ids: [theirs.id] });
  assert.equal(await statusOf(theirs.id), "withdrawn");

  // A selected registration that still holds an active offer (e.g. imported that way) cannot be withdrawn by either path.
  const offered = await drive({ title: "Offered" });
  const a = await register(offered.id, students[0], "selected");
  await offer(a.id, 8, "offered");
  const officerSide = await register(offered.id, students[3], "selected");
  await offer(officerSide.id, 8, "accepted");
  const refused = await studentWithdraw(offered.id, "a");
  assert.equal(refused.statusCode, 409);
  assert.equal(await statusOf(a.id), "selected");
  await act("registration.withdraw", { drive_id: offered.id, registration_ids: [officerSide.id] }, 409);
  assert.equal(await statusOf(officerSide.id), "selected");
  // Neither path withdraws a placed, rejected or already withdrawn registration.
  const done = await drive({ title: "Done" });
  for (const [i, status] of [[1, "placed"], [4, "rejected"], [5, "withdrawn"]]) {
    const row = await register(done.id, students[i], status);
    await act("registration.withdraw", { drive_id: done.id, registration_ids: [row.id] }, 409);
  }
  assert.equal((await studentWithdraw(done.id, "b")).statusCode, 409);
  // The rule is one SQL definition, shared by both paths.
  const rule = (await db.query("SELECT r.status,placement.withdrawable(r) ok FROM placement.registrations r ORDER BY r.status")).rows;
  assert.deepEqual(rule.filter((r) => r.ok).map((r) => r.status), []);
});

test("the student view and SQL apply the same upward-only package rule", { timeout: 180000 }, async (t) => {
  const { db, students, drive, register, offer } = await setup(t);
  const packages = [0.5, 2.5, 5, 5.01, 7.5, 10, 10.01, 12, 15, 15.01, 50];
  // One student per offer package, plus one with no offer and one with only an internship offer.
  const holders = [];
  for (const [i, pkg] of packages.entries()) {
    const id = randomUUID();
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `OFFER-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    const past = await drive({ title: `Past ${pkg}`, pkg, status: "completed" });
    await offer((await register(past.id, id, "placed")).id, pkg, i % 2 ? "accepted" : "offered");
    holders.push(id);
  }
  const intern = await drive({ title: "Internship", pkg: 50, status: "completed", type: "internship" });
  await offer((await register(intern.id, students[1], "placed")).id, 50);
  holders.push(students[0], students[1]);
  const official = { cgpa: "8.50", current_backlog: 0, attendance: "90", department_short_name: "CSE" };
  const upward = /A new placement must be in a higher category/;
  let compared = 0;
  for (const pkg of packages) {
    const next = await drive({ title: `Next ${pkg}`, pkg });
    const sql = new Map((await db.query("SELECT student_id,reason FROM placement.candidates($1)", [next.id])).rows.map((r) => [r.student_id, r.reason]));
    const record = await driveRecord(db, next.id);
    for (const id of holders) {
      const blockedInSql = sql.get(id) === "Upward-only placement rule";
      const blockedInJs = opportunityEligibility(official, record, await highestRank(db, id)).gaps.some((g) => upward.test(g));
      assert.equal(blockedInJs, blockedInSql, `student ${id} on a ${pkg} LPA drive`);
      compared++;
    }
    assert.equal(sql.get(students[0]), null, "no offer: never blocked");
    assert.equal(sql.get(students[1]), null, "an internship offer never blocks");
  }
  assert.equal(compared, packages.length * holders.length);
  // Internship drives are open to placed students, in SQL and in the student view.
  const internship = await drive({ title: "Summer internship", pkg: 3, type: "internship" });
  const reasons = new Map((await db.query("SELECT student_id,reason FROM placement.candidates($1)", [internship.id])).rows.map((r) => [r.student_id, r.reason]));
  const internshipRecord = await driveRecord(db, internship.id);
  for (const id of holders) {
    assert.equal(reasons.get(id), null, `placed student ${id} may apply to an internship`);
    assert.ok(!opportunityEligibility(official, internshipRecord, await highestRank(db, id)).gaps.some((g) => upward.test(g)));
  }
  // A student who cannot apply reads a full sentence with their own figures.
  const dream = await drive({ title: "Dream role", pkg: 8 });
  const sentence = async (code, who) => (await db.query("SELECT placement.reason_sentence($1,$2,$3) s", [code, dream.id, who])).rows[0].s;
  assert.match(await sentence("Upward-only placement rule", holders[packages.indexOf(7.5)]), /active offer of 7\.5 LPA \(Dream category\).*this drive \(8 LPA\) is Dream\. Internship drives are open to you\./);
  await db.query("UPDATE placement.drives SET min_cgpa=9, max_backlogs=0, branches='{ECE}', min_attendance=95 WHERE id=$1", [dream.id]);
  assert.match(await sentence("CGPA requirement", holders[0]), /needs a CGPA of 9(\.0+)? or above; your CGPA is 8\.5/);
  assert.match(await sentence("Branch requirement", holders[0]), /open only to ECE; your branch is CSE\./);
  assert.match(await sentence("Attendance requirement", holders[0]), /attendance of 95% or above; your attendance is 90(\.0+)?%/);
  assert.match(await sentence("Not in the drive audience", holders[0]), /for the 2027 passing-out batch; you are in the 2027 batch/);
  // The student view has no thresholds of its own: it needs the SQL rank of the drive.
  assert.throws(() => opportunityEligibility(official, { min_cgpa: "0", max_backlogs: 0, branches: [], package_lpa: "8", published: true, status: "upcoming" }, 0), /package_rank/);
});
