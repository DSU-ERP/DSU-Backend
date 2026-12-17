import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { opportunityEligibility } from "../src/modules/students/opportunities.js";
import { testDatabase } from "./helpers/database.js";

test("publishing a drive notifies only students who meet every criterion", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  const users = {};
  async function student(key, { cgpa, backlogs = 0, attendance = 90, dept = "CSE", batch = "2027", linked = true }) {
    const id = randomUUID();
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$3,$4,'h',$5)", [id, "USN-" + key, "Student " + key, batch, dept]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,$2,$3,$4)", [id, cgpa, backlogs, attendance]);
    if (linked) {
      users[key] = randomUUID();
      await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[key], key + "@x.invalid"]);
      await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[key], id]);
    }
    return id;
  }
  await student("top", { cgpa: 9.1 });
  await student("edge", { cgpa: 8.0 });
  await student("low", { cgpa: 7.2 });
  await student("arrears", { cgpa: 9.0, backlogs: 2 });
  await student("absent", { cgpa: 9.0, attendance: 60 });
  await student("mech", { cgpa: 9.0, dept: "ME" });
  await student("senior", { cgpa: 9.5, batch: "2026" });
  await student("unlinked", { cgpa: 9.5, linked: false });
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 }, verify: async () => ({ id: officer }) });
  t.after(() => app.close());
  const act = (action, payload) => app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer o" }, payload: { payload, requestId: randomUUID() } });
  const company = (await act("company.save", { name: "Acme" })).json().data;
  const notified = async (kind = "New drive") => (await db.query("SELECT u.email FROM student.notifications n JOIN auth.users u ON u.id=n.user_id WHERE n.href LIKE '/student/placement?drive=%' AND n.title LIKE $1 ORDER BY 1", [kind + "%"])).rows.map((r) => r.email.split("@")[0]);
  const fields = { company_id: company.id, title: "Graduate engineer", package_lpa: "8", academic_year: "2026-27", batch: "2027", min_cgpa: "8", max_backlogs: "0", branches: ["CSE"], min_attendance: "75", rounds: ["Interview"] };

  // A draft (unpublished) drive notifies nobody.
  const draft = (await act("drive.save", { ...fields, published: false })).json().data;
  assert.equal(draft.min_attendance, 75);
  assert.deepEqual(await notified(), []);

  // Publishing notifies only batch 2027 CSE students with CGPA ≥ 8, 0 backlogs, attendance ≥ 75 and an account.
  const live = (await act("drive.save", { ...fields, id: draft.id, revision: draft.revision, published: true })).json().data;
  assert.deepEqual(await notified(), ["edge", "top"]);
  const note = (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1", [users.top])).rows[0];
  assert.match(note.title, /New drive for you: Acme, Graduate engineer/);
  assert.match(note.body, /You meet the eligibility criteria/);

  // Saving again does not repeat "New drive"; a changed detail tells those already told what changed.
  const resaved = (await act("drive.save", { ...fields, id: live.id, revision: live.revision, published: true, title: "Graduate engineer II" })).json().data;
  assert.deepEqual(await notified(), ["edge", "top"]);
  assert.deepEqual(await notified("Drive updated"), ["edge", "top"]);
  assert.match((await db.query("SELECT body FROM student.notifications WHERE user_id=$1 AND title LIKE 'Drive updated%'", [users.top])).rows[0].body, /Changed: role/);
  // Relaxing CGPA reaches only the newly eligible student.
  const relaxed = (await act("drive.save", { ...fields, id: live.id, revision: resaved.revision, published: true, min_cgpa: "7" })).json().data;
  assert.deepEqual(await notified(), ["edge", "low", "top"]);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.drive_notices WHERE drive_id=$1", [live.id])).rows[0].n, 3);

  // The officer's drive page reports eligible and notified counts.
  const report = (await app.inject({ url: "/api/v1/placement/drive?id=" + live.id, headers: { authorization: "Bearer o" } })).json().data;
  assert.equal(report.counts.notified, 3);
  assert.equal(report.counts.eligible, 4); // includes the eligible student without an account yet
  // Each figure opens a list of exactly the students it counts.
  const listed = async (pool) => (await app.inject({ url: `/api/v1/placement/drive?id=${live.id}&pool=${pool}`, headers: { authorization: "Bearer o" } })).json().data.pagination.total;
  for (const [figure, pool] of [["eligible", "all-eligible"], ["notified", "notified"], ["placed", "placed"], ["registered", "registered"], ["selected", "selected"]])
    assert.equal(await listed(pool), Number(report.counts[figure]), `${figure} figure matches its list`);

  // Tightening CGPA tells the students who no longer qualify, and forgets their notice...
  const tightened = (await act("drive.save", { ...fields, id: live.id, revision: relaxed.revision, published: true, min_cgpa: "8.5" })).json().data;
  assert.deepEqual(await notified("No longer eligible"), ["edge", "low"]);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.drive_notices WHERE drive_id=$1", [live.id])).rows[0].n, 1);
  // ...so relaxing it again reaches them afresh.
  const again = (await act("drive.save", { ...fields, id: live.id, revision: tightened.revision, published: true, min_cgpa: "7" })).json().data;
  assert.deepEqual(await notified(), ["edge", "edge", "low", "low", "top"]);
  // Unpublishing tells everyone who was told, once.
  const withdrawn = (await act("drive.save", { ...fields, id: live.id, revision: again.revision, published: false, min_cgpa: "7" })).json().data;
  assert.deepEqual(await notified("Drive withdrawn"), ["edge", "low", "top"]);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.drive_notices WHERE drive_id=$1", [live.id])).rows[0].n, 0);

  // Bad attendance input is a clear validation error.
  const bad = await act("drive.save", { ...fields, id: live.id, revision: withdrawn.revision, min_attendance: "120" });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error.message, /attendance/);

  // Student-side eligibility explains the attendance rule.
  const gaps = opportunityEligibility({ cgpa: "9.00", current_backlog: 0, attendance: "60", department_short_name: "CSE" },
    { min_cgpa: "8", max_backlogs: 0, min_attendance: "75", branches: [], package_lpa: "8", package_rank: 2, published: true, status: "upcoming", registration_deadline: null }, 0, "2026-10-19").gaps;
  assert.deepEqual(gaps, ["Requires attendance of 75% or above."]);
});

test("a hand-picked audience keeps the drive's batch and publishing notifies only the picked students", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  const users = {};
  const ids = {};
  for (const [key, batch] of [["a", "2026"], ["b", "2026"], ["c", "2026"], ["picked", "2027"]]) {
    ids[key] = randomUUID();
    users[key] = randomUUID();
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$3,$4,'h','CSE')", [ids[key], "USN-" + key, "Student " + key, batch]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,9,0,95)", [ids[key]]);
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[key], key + "@x.invalid"]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[key], ids[key]]);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 }, verify: async () => ({ id: officer }) });
  t.after(() => app.close());
  const act = (action, payload) => app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer o" }, payload: { payload, requestId: randomUUID() } });
  const notified = async () => (await db.query("SELECT u.email FROM student.notifications n JOIN auth.users u ON u.id=n.user_id WHERE n.href LIKE '/student/placement?drive=%' ORDER BY 1")).rows.map((r) => r.email.split("@")[0]);
  const company = (await act("company.save", { name: "Acme" })).json().data;
  const fields = { company_id: company.id, title: "QA drive", package_lpa: "6", academic_year: "2025-26", batch: "2026", min_cgpa: "0", max_backlogs: "100", branches: [], rounds: ["Online test"] };
  const draft = (await act("drive.save", { ...fields, published: false })).json().data;

  const saved = await app.inject({ method: "POST", url: `/api/v1/placement/drives/${draft.id}/audience`, headers: { authorization: "Bearer o" },
    payload: { mode: "selected", add: [ids.picked] } });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.deepEqual(saved.json().data, { audience: 1, notified: 0 }, "an unpublished drive notifies nobody");
  const drive = (await db.query("SELECT batch,min_cgpa,max_backlogs,branches,audience_mode,published FROM placement.drives WHERE id=$1", [draft.id])).rows[0];
  assert.deepEqual([drive.batch, Number(drive.min_cgpa), drive.max_backlogs, drive.branches, drive.audience_mode, drive.published],
    ["2026", 0, 100, [], true, false], "the drive's batch and eligibility fields are unchanged");

  // Publishing from the drive form (which resends batch 2026 and open filters)
  // reaches only the hand-picked student, never the three matching 2026 students.
  const current = (await db.query("SELECT revision FROM placement.drives WHERE id=$1", [draft.id])).rows[0];
  const published = await act("drive.save", { ...fields, id: draft.id, revision: current.revision, published: true });
  assert.equal(published.statusCode, 200, published.body);
  assert.deepEqual(await notified(), ["picked"]);
  assert.match((await db.query("SELECT body FROM student.notifications WHERE user_id=$1", [users.picked])).rows[0].body, /selected you/);
  assert.equal((await db.query("SELECT batch FROM placement.drives WHERE id=$1", [draft.id])).rows[0].batch, "2026");
});
