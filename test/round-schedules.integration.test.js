import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Officers schedule each round; students awaiting it are told and get it in
// their calendar; venue and link reach only those students. Synthetic data only.
test("round schedules reach the students awaiting the round and follow them", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 3 }, () => randomUUID());
  const students = Array.from({ length: 3 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `r${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `SCH-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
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
    assert.equal(response.statusCode, 200, response.body);
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Aptitude','Technical','HR'],'ongoing',true) RETURNING id`, [company])).rows[0].id;
  const reg = [];
  for (const id of students) reg.push((await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now()) RETURNING id", [drive, id])).rows[0].id);
  const notices = async (i) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 ORDER BY created_at,title", [users[i]])).rows;
  const calendar = async (i) => (await db.query("SELECT title,location,starts_at FROM student.calendar_events WHERE user_id=$1 AND round_schedule_id IS NOT NULL ORDER BY starts_at", [users[i]])).rows;
  const day = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const schedule = (round, body, who = "officer") => request("POST", `/placement/drives/${drive}/rounds/${round}`, who, body);

  // Clear checks with readable messages; students cannot schedule.
  assert.equal((await schedule(1, { starts_at: `${day}T10:00`, ends_at: `${day}T11:00`, mode: "online" })).json().error.message,
    "Enter the meeting link (starting with https://) for an online round.");
  assert.equal((await schedule(1, { starts_at: `${day}T10:00`, ends_at: `${day}T09:00`, mode: "on-campus", venue: "Hall A" })).json().error.message,
    "The end time must be after the start time.");
  assert.equal((await schedule(9, { starts_at: `${day}T10:00`, ends_at: `${day}T11:00`, mode: "on-campus", venue: "Hall A" })).statusCode, 400);
  assert.equal((await schedule(1, { starts_at: `${day}T10:00`, ends_at: `${day}T11:00`, mode: "on-campus", venue: "Hall A" }, "s0")).statusCode, 403);

  // Round 1 scheduled: all three are told and get a calendar entry at 10:00 India time.
  const first = await schedule(1, { starts_at: `${day}T10:00`, ends_at: `${day}T11:30`, mode: "on-campus", venue: "Hall A", instructions: "Bring your ID card." });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().data.notified, 3);
  for (const i of [0, 1, 2]) {
    assert.equal((await notices(i)).at(-1).title, "Round scheduled: Aptitude, Acme, Analyst");
    assert.match((await notices(i)).at(-1).body, /10:00 AM to 11:30 AM, on campus at Hall A/);
    const [entry] = await calendar(i);
    assert.equal(entry.location, "Hall A");
    assert.equal(new Date(entry.starts_at).toISOString(), new Date(`${day}T04:30:00Z`).toISOString());
  }
  // Moving it is announced with the old slot; the calendar moves too.
  const plan = (await request("GET", `/placement/drives/${drive}/rounds`, "officer")).json().data;
  assert.deepEqual(plan.map((r) => [r.round, r.awaiting]), [[1, 3], [2, 0], [3, 0]]);
  const moved = await schedule(1, { starts_at: `${day}T14:00`, ends_at: `${day}T15:00`, mode: "on-campus", venue: "Hall B", revision: plan[0].schedule.revision });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.match((await notices(0)).at(-1).title, /^Schedule changed: Aptitude/);
  assert.match((await notices(0)).at(-1).body, /It was .*10:00 AM/);
  assert.equal((await calendar(0))[0].location, "Hall B");
  assert.equal((await schedule(1, { starts_at: `${day}T14:00`, ends_at: `${day}T15:00`, mode: "on-campus", venue: "Hall B", revision: 1 })).statusCode, 409, "stale revision");

  // Round 2 can be scheduled only once round 1 is complete (the complete flow is in round-flow.integration.test.js);
  // here round 1 is marked complete directly so round 2 can be scheduled while one student still awaits round 1.
  assert.equal((await schedule(2, { starts_at: `${day}T16:00`, ends_at: `${day}T17:00`, mode: "online", meeting_link: "https://meet.example.invalid/abc" })).statusCode, 409);
  await db.query("INSERT INTO placement.round_completions(drive_id,round_number,completed_by) VALUES($1,1,$2)", [drive, officer]);
  // Round 2 (online) is scheduled before results; clearing round 1 brings it to the student at once.
  const second = await schedule(2, { starts_at: `${day}T16:00`, ends_at: `${day}T17:00`, mode: "online", meeting_link: "https://meet.example.invalid/abc" });
  assert.equal(second.json().data.notified, 0, "nobody awaits round 2 yet");
  await act("round.record", { drive_id: drive, registration_ids: [reg[0]], round: 1, result: "pass" });
  await act("round.record", { drive_id: drive, registration_ids: [reg[1]], round: 1, result: "fail" });
  assert.match((await notices(0)).at(-1).body, /It is on .*04:00 PM to 05:00 PM, online/);
  assert.deepEqual((await calendar(0)).map((e) => e.location), ["Online"], "round 1 entry replaced by round 2");
  assert.deepEqual(await calendar(1), [], "not shortlisted: no upcoming entries");
  assert.equal((await calendar(2)).length, 1, "still awaiting round 1");

  // The meeting link is shown only to the student awaiting that round.
  const view = async (who) => (await request("GET", `/student/opportunities/${drive}`, who)).json().data.schedules;
  const mine = (await view("s0")).find((r) => r.round === 2);
  assert.deepEqual([mine.yours, mine.meeting_link], [true, "https://meet.example.invalid/abc"]);
  const theirs = (await view("s2")).find((r) => r.round === 2);
  assert.deepEqual([theirs.yours, theirs.meeting_link, theirs.venue], [false, null, null]);

  // Cancelling tells the students awaiting it and clears their calendars.
  const current = (await request("GET", `/placement/drives/${drive}/rounds`, "officer")).json().data[1].schedule;
  const cancelled = await schedule(2, { cancel: true, revision: current.revision });
  assert.equal(cancelled.json().data.notified, 1);
  assert.match((await notices(0)).at(-1).title, /^Round schedule cancelled: Technical/);
  assert.deepEqual(await calendar(0), []);

  // A company's shortlist: preview the match, then apply it through round.record.
  const shortlist = (round, body) => request("POST", `/placement/drives/${drive}/rounds/${round}/shortlist`, "officer", body);
  const preview = (await shortlist(1, { usns: ["sch-2", "NOPE-1", "SCH-1", " "] })).json();
  assert.equal(preview.error?.code, "VALIDATION_ERROR", "blank entries are refused");
  const matched = (await shortlist(1, { usns: ["sch-2", "NOPE-1", "SCH-1"] })).json().data;
  assert.deepEqual([matched.applied, matched.pass.map((r) => r.usn), matched.rest.length, matched.notAwaiting.map((r) => r.usn), matched.unknown],
    [false, ["SCH-2"], 0, ["SCH-1"], ["NOPE-1"]]);
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.round_results WHERE round_number=1")).rows[0].n, 2, "a preview records nothing");
  assert.equal((await shortlist(1, { usns: ["NOPE-1"], apply: true })).statusCode, 409);
  const applied = await shortlist(1, { usns: ["SCH-2"], apply: true });
  assert.equal(applied.statusCode, 200, applied.body);
  assert.match((await notices(2)).at(-1).title, /^Shortlisted for Technical/);
  // Round 2: the listed student clears it and the rest are marked not shortlisted.
  const second2 = (await shortlist(2, { usns: ["SCH-2"], rest: "fail", apply: true })).json().data;
  assert.deepEqual(second2.recorded, { pass: 1, fail: 1 });
  assert.match((await notices(0)).at(-1).title, /^Not shortlisted after Technical/);
  assert.equal((await request("POST", `/placement/drives/${drive}/rounds/1/shortlist`, "s0", { usns: ["SCH-0"] })).statusCode, 403);
});
