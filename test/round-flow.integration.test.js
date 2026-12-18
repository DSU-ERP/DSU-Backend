import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Rounds run in order: published drives only, round N+1 after round N is
// completed; round 1 can register the interested and tell the rest; completing
// a round marks everyone not on the pass list as not selected; posters and the
// Chief can remove a student; Excel shortlists are read. Synthetic data only.
test("round flow: order, completion, round 1 options, removal, Excel", { timeout: 300000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID(), other = randomUUID();
  const users = Array.from({ length: 5 }, () => randomUUID());
  const students = Array.from({ length: 5 }, () => randomUUID());
  for (const [id, mail] of [[officer, "o@x.invalid"], [other, "p@x.invalid"]]) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [id, mail]);
    await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [id]);
  }
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `rf${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `RF-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [id, JSON.stringify({ email: `rf${i}@dsu.example.in` })]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "other" ? other : officer }) });
  t.after(async () => { await app.close(); });
  const post = (url, payload, who = "officer") => app.inject({ method: "POST", url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, payload });
  const act = async (action, payload, expected = 200) => {
    const r = await post("/placement/actions/" + action, { payload, requestId: randomUUID() });
    assert.equal(r.statusCode, expected, `${action}: ${r.body}`);
    return r.json().data;
  };
  const day = (n) => new Date(Date.now() + n * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
  const slot = (n, extra = {}) => ({ starts_at: `${day(n)}T10:00`, ends_at: `${day(n)}T12:00`, mode: "on-campus", venue: "Block A", ...extra });
  const told = async (i, prefix) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 AND title LIKE $2||'%'", [users[i], prefix])).rows;
  const mailed = async (i, prefix) => (await db.query("SELECT count(*)::int n FROM placement.update_mail WHERE student_id=$1 AND subject LIKE $2||'%'", [students[i], prefix])).rows[0].n;

  const drive = await act("drive.save", { company_name: "Orbit", title: "Engineer", package_lpa: 8, academic_year: "2026-27", batch: "2027",
    min_cgpa: 6, max_backlogs: 0, rounds: ["Aptitude", "Interview"], status: "upcoming", drive_date: day(10), registration_deadline: day(5), published: false });

  // A draft cannot have rounds scheduled.
  assert.equal((await post(`/placement/drives/${drive.id}/rounds/1`, slot(6))).statusCode, 409);
  const fresh = (await db.query("SELECT revision FROM placement.drives WHERE id=$1", [drive.id])).rows[0];
  await act("drive.save", { ...drive, revision: fresh.revision, rounds: ["Aptitude", "Interview"], published: true });

  // Students 0-2 registered (0,1 by the officer; 2 marked interested), 3 and 4 have not applied.
  await act("registration.add", { drive_id: drive.id, student_ids: [students[0], students[1]], override_interest: true });
  await act("interest.record", { drive_id: drive.id, student_ids: [students[2]], state: "interested" });

  // Round 2 cannot be scheduled before round 1 is complete.
  const early = await post(`/placement/drives/${drive.id}/rounds/2`, slot(8));
  assert.equal(early.statusCode, 409);
  assert.match(early.json().error.message, /Complete Aptitude/);

  // Round 1: register the interested and tell the eligible who have not applied.
  const r1 = await post(`/placement/drives/${drive.id}/rounds/1`, slot(6, { register_interested: true, notify_unapplied: true }));
  assert.equal(r1.statusCode, 200, r1.body);
  assert.equal(r1.json().data.notified, 3, "students 0-2 await round 1");
  assert.equal(r1.json().data.told_unapplied, 2);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.registrations WHERE drive_id=$1", [drive.id])).rows[0].n, 3);
  const [eligible] = await told(3, "You are eligible");
  assert.match(eligible.body, new RegExp(`${day(10).split("-").reverse().join("/")}`), "drive date in dd/mm/yyyy");
  assert.match(eligible.body, /Aptitude is on \d{2}\/\d{2}\/\d{4}, /);
  assert.equal((await told(0, "Round scheduled")).length, 1);
  assert.match((await told(0, "Round scheduled"))[0].body, /^\d{2}\/\d{2}\/\d{4}, /);

  // Plan shows the state of each round.
  const plan = (await app.inject({ url: `/api/v1/placement/drives/${drive.id}/rounds`, headers: { authorization: "Bearer officer" } })).json().data;
  assert.deepEqual(plan.map((r) => [r.completed, r.previousComplete]), [[false, true], [false, false]]);

  // Excel shortlist: student 0 passed.
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet("Shortlist").addRows([["USN", "Name"], ["RF-0", "x"]]);
  const sheet = await post("/placement/sheets/read", { name: "list.xlsx", data: Buffer.from(await wb.xlsx.writeBuffer()).toString("base64") });
  assert.equal(sheet.statusCode, 200, sheet.body);
  assert.match(sheet.json().data.text, /RF-0/);
  assert.equal((await post("/placement/sheets/read", { name: "x.xlsx", data: Buffer.from("not a zip").toString("base64") })).statusCode, 400);

  // Complete round 1: 0 passes; 1 and 2 are not selected and hear by dashboard only.
  const done = await post(`/placement/drives/${drive.id}/rounds/1/shortlist`, { usns: ["RF-0"], apply: true, complete: true, notify_via: "app" });
  assert.equal(done.statusCode, 200, done.body);
  assert.deepEqual([(await told(1, "Not shortlisted")).length, await mailed(1, "Not shortlisted")], [1, 0]);
  assert.deepEqual([(await told(0, "Shortlisted for Interview")).length, await mailed(0, "Shortlisted for Interview")], [1, 1], "the pass notice follows the drive (both)");
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.round_completions WHERE drive_id=$1 AND round_number=1", [drive.id])).rows[0].n, 1);
  // Now round 2 can be scheduled.
  assert.equal((await post(`/placement/drives/${drive.id}/rounds/2`, slot(8))).statusCode, 200);
  // Round 2 cannot be completed while student 0 has no result.
  assert.equal((await post(`/placement/drives/${drive.id}/rounds/2/complete`, {})).statusCode, 409);

  // Round 1 "Select all registered": each registered student awaiting round 1 is told once.
  const second = await act("drive.save", { company_name: "Kite", title: "Analyst", package_lpa: 9, academic_year: "2026-27", batch: "2027",
    min_cgpa: 6, max_backlogs: 0, rounds: ["Test", "HR"], status: "upcoming", drive_date: day(12), registration_deadline: day(6), published: true });
  await act("registration.add", { drive_id: second.id, student_ids: [students[2], students[3]], override_interest: true });
  const pick = await post(`/placement/drives/${second.id}/rounds/1/select-registered`, {});
  assert.equal(pick.statusCode, 200, pick.body);
  assert.equal(pick.json().data.selected, 2);
  assert.equal((await post(`/placement/drives/${second.id}/rounds/1/select-registered`, {})).json().data.selected, 0, "told once");
  assert.equal((await told(2, "Selected for Test")).length, 1);
  const plan2 = (await app.inject({ method: "GET", url: `/api/v1/placement/drives/${second.id}/rounds`, headers: { authorization: "Bearer officer" } })).json().data;
  assert.deepEqual([plan2[0].registeredWaiting, plan2[0].registeredSelected], [0, 2]);
  // Running a drive counts as outreach: the poster gets a converted record for that company and year.
  const auto = (await db.query("SELECT o.officer_id, o.status, o.automatic FROM placement.outreach o JOIN placement.companies c ON c.id=o.company_id WHERE c.name='Kite'")).rows;
  assert.deepEqual(auto.map((r) => [r.officer_id, r.status, r.automatic]), [[officer, "approached", true]]);
  // Nobody passes round 1: completing it closes the drive, so round 2 cannot be scheduled.
  const before = (await db.query("SELECT count(*)::int n FROM student.notifications WHERE title LIKE 'Drive updated%'")).rows[0].n;
  const none = await post(`/placement/drives/${second.id}/rounds/1/shortlist`, { usns: [], complete: true, apply: true });
  assert.equal(none.statusCode, 200, none.body);
  assert.equal(none.json().data.closed, true);
  assert.equal((await db.query("SELECT status FROM placement.drives WHERE id=$1", [second.id])).rows[0].status, "completed");
  assert.equal((await post(`/placement/drives/${second.id}/rounds/2`, slot(9))).statusCode, 409);
  assert.equal((await db.query("SELECT count(*)::int n FROM student.notifications WHERE title LIKE 'Drive updated%'")).rows[0].n, before, "closing is quiet");

  // Removal: another officer cannot; the poster can, and the student is told.
  const reg = (await db.query("SELECT id FROM placement.registrations WHERE drive_id=$1 AND student_id=$2", [drive.id, students[1]])).rows[0].id;
  assert.equal((await post(`/placement/registrations/${reg}/remove`, {}, "other")).statusCode, 403);
  assert.equal((await post(`/placement/registrations/${reg}/remove`, {})).statusCode, 200);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.registrations WHERE id=$1", [reg])).rows[0].n, 0);
  assert.equal((await told(1, "Removed from drive")).length, 1);
  const listed = async (i) => (await db.query("SELECT count(*)::int n FROM placement.candidates($1) WHERE student_id=$2", [drive.id, students[i]])).rows[0].n;
  const sees = async (i) => (await db.query("SELECT placement.student_sees_drive($1,$2) v", [drive.id, students[i]])).rows[0].v;
  assert.deepEqual([await listed(1), await sees(1)], [0, false], "a removed applicant is off the drive");

  // A student who never applied can be removed too: off the list, cannot see it, not told.
  assert.equal(await listed(4), 1);
  const notApplied = `/placement/drives/${drive.id}/students/${students[4]}/remove`;
  assert.equal((await post(notApplied, {}, "other")).statusCode, 403);
  const removed = await post(notApplied, {});
  assert.equal(removed.statusCode, 200, removed.body);
  assert.equal(removed.json().data.hadApplication, false);
  assert.deepEqual([await listed(4), await sees(4)], [0, false]);
  assert.equal((await told(4, "Removed from drive")).length, 0, "never engaged: not told");
  // "Add student" brings them back.
  await act("registration.add", { drive_id: drive.id, student_ids: [students[4]], override_interest: true });
  assert.deepEqual([await listed(4), await sees(4)], [1, true]);
});
