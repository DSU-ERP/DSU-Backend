import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";

// Synthetic data only. Covers: drives on hold, the companies list (new or
// existing, ranges, selects), selected students after a drive ends, backlogs,
// "eligible for a drive", offer letters and the student's Insights.
const day = (n) => new Date(Date.now() + n * 864e5 + 5.5 * 3600e3).toISOString().slice(0, 10);
const now = new Date(Date.now() + 5.5 * 3600e3);
const year = now.getUTCMonth() >= 5 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
const academic = (y) => `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
const PDF = Buffer.from("%PDF-1.4\nsynthetic letter").toString("base64");

async function setup(t) {
  const { db, pool } = await testDatabase();
  const officer = randomUUID(), chief = randomUUID(), other = randomUUID();
  for (const [id, access] of [[officer, "standard"], [chief, "full"], [other, "standard"]]) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [id, `${id}@x.invalid`]);
    await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,$2)", [id, access]);
  }
  // CGPA and backlogs: 0 qualifies for everything, 1 has a backlog, 2 a low CGPA, 3 is in another branch.
  const facts = [[9, 0, "CSE"], [8, 2, "CSE"], [5.5, 0, "CSE"], [8.5, 0, "ECE"]];
  const users = facts.map(() => randomUUID()), students = facts.map(() => randomUUID());
  for (const [i, [cgpa, backlogs, branch]] of facts.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `s${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$3,'2027','h',$4)", [students[i], `SYN-${i}`, `Synthetic ${i}`, branch]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,$2,$3,90)", [students[i], cgpa, backlogs]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], students[i]]);
    await completeOnboarding(db, students[i]);
  }
  const ids = { officer, chief, other, ...Object.fromEntries(users.map((u, i) => [`s${i}`, u])) };
  const stored = new Map();
  const storage = {
    configured: true,
    upload: async (bucket, path, buffer) => void stored.set(`${bucket}/${path}`, buffer),
    remove: async (bucket, path) => void stored.delete(`${bucket}/${path}`),
    signedUrl: async (bucket, path) => ({ url: `https://files.invalid/${bucket}/${path}`, expiresIn: 300 }),
  };
  const app = await buildApp({ pool, storage, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 5000 },
    verify: async (token) => ({ id: ids[token] }) });
  t.after(() => app.close());
  const call = async (who, method, url, payload, expected = 200) => {
    const r = await app.inject({ method, url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, payload });
    assert.equal(r.statusCode, expected, `${method} ${url}: ${r.body}`);
    return r.json().data ?? r.json().error;
  };
  const act = (action, payload, expected = 200, who = "officer") => call(who, "POST", `/placement/actions/${action}`, { payload, requestId: randomUUID() }, expected);
  const read = (path, who = "officer") => call(who, "GET", `/placement/${path}`);
  const drive = (values) => act("drive.save", { package_lpa: 8, academic_year: academic(year), batch: "2027", min_cgpa: 6, max_backlogs: 0,
    rounds: ["Aptitude"], status: "upcoming", drive_date: day(10), registration_deadline: day(5), published: true, branches: [], ...values });
  const revision = async (id) => (await db.query("SELECT revision FROM placement.drives WHERE id=$1", [id])).rows[0].revision;
  const told = async (i, prefix) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 AND title LIKE $2||'%'", [users[i], prefix])).rows;
  const slot = { starts_at: `${day(6)}T10:00`, ends_at: `${day(6)}T12:00`, mode: "on-campus", venue: "Block A" };
  const register = (id, ...who) => act("registration.add", { drive_id: id, student_ids: who.map((i) => students[i]), override_interest: true });
  const registration = async (id, i) => (await db.query("SELECT id FROM placement.registrations WHERE drive_id=$1 AND student_id=$2", [id, students[i]])).rows[0].id;
  const pass = async (id, ...who) => act("round.record", { drive_id: id, round: 1, result: "pass", registration_ids: await Promise.all(who.map((i) => registration(id, i))) });
  const finish = async (id, status = "completed") => db.query("UPDATE placement.drives SET status=$2,revision=revision+1 WHERE id=$1", [id, status]);
  return { db, students, users, stored, call, act, read, drive, revision, told, slot, register, registration, pass, finish };
}

test("a drive on hold stays visible but nothing moves until it resumes", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const draft = await x.drive({ company_name: "Orbit", title: "Draft role", published: false });
  assert.match((await x.act("drive.hold", { id: draft.id, revision: await x.revision(draft.id) }, 409)).message, /draft/);

  const drive = await x.drive({ company_name: "Orbit", title: "Engineer" });
  await x.register(drive.id, 0);
  await x.act("drive.hold", { id: drive.id, revision: 999 }, 409);
  const held = await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id), reason: "Company asked to wait" });
  assert.ok(held.held_at);
  assert.equal(held.notified, 1);
  assert.equal((await x.told(0, "Drive on hold")).length, 1);
  assert.equal((await x.told(3, "Drive on hold")).length, 0, "only applicants are told");
  assert.match((await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) }, 409)).message, /already on hold/);

  assert.equal((await x.told(3, "No longer eligible")).length, 0);

  // The officer sees why; the reason never reaches the student.
  const page = await x.read(`drive?id=${drive.id}`);
  assert.equal(page.hold.reason, "Company asked to wait");
  const seen = await x.call("s3", "GET", `/student/opportunities/${drive.id}`);
  assert.equal(seen.eligibility.eligible, false);
  assert.ok(seen.held_at);
  assert.ok(seen.eligibility.gaps.some((g) => /on hold/.test(g)));
  assert.equal(JSON.stringify(seen).includes("Company asked to wait"), false);
  assert.match((await x.call("s3", "POST", `/student/opportunities/${drive.id}/apply`, { confirmed: true, consent: true }, 409)).message, /on hold/);

  // Officers cannot register, schedule, record or complete.
  assert.match((await x.act("registration.add", { drive_id: drive.id, student_ids: [x.students[3]], override_interest: true }, 409)).message, /on hold/);
  assert.match((await x.call("officer", "POST", `/placement/drives/${drive.id}/rounds/1`, x.slot, 409)).message, /on hold/);
  assert.match((await x.act("round.record", { drive_id: drive.id, round: 1, result: "pass", registration_ids: [await x.registration(drive.id, 0)] }, 409)).message, /on hold/);

  const list = async (status) => (await x.read(`drives?status=${status}`)).rows.map((r) => r.title);
  assert.deepEqual(await list("on-hold"), ["Engineer"]);
  assert.deepEqual(await list("in-progress"), ["Draft role"]);
  const states = Object.fromEntries((await x.read("overview?batch=2027")).drive_statuses.map((s) => [s.status, s.count]));
  assert.deepEqual(states, { "in-progress": 1, completed: 0, "on-hold": 1, cancelled: 0 });

  // Editing the paused drive tells nobody it is new; resuming reopens everything.
  assert.equal((await x.told(3, "New drive")).length, 1);
  const resumed = await x.act("drive.resume", { id: drive.id, revision: await x.revision(drive.id) });
  assert.equal(resumed.held_at, null);
  assert.equal((await x.told(0, "Drive resumed")).length, 1);
  await x.call("s3", "POST", `/student/opportunities/${drive.id}/apply`, { confirmed: true, consent: true });
  await x.pass(drive.id, 0);

  // Completing a held drive ends the hold.
  await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) });
  await x.finish(drive.id);
  assert.equal((await x.db.query("SELECT held_at FROM placement.drives WHERE id=$1", [drive.id])).rows[0].held_at, null);
  assert.match((await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) }, 409)).message, /completed/);
});

test("cancelling a drive ends the offers still waiting for an answer, and refuses to undo confirmed ones", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const values = { package_lpa: 8, academic_year: academic(year), batch: "2027", min_cgpa: 6, max_backlogs: 0, rounds: ["Aptitude"], branches: [], published: true };
  const cancel = async (d, expected = 200) => x.act("drive.save", { ...values, id: d.id, company_id: d.company_id, title: d.title, package_lpa: d.package_lpa, revision: await x.revision(d.id), status: "cancelled" }, expected);
  const offered = async (d, ...who) => {
    await x.register(d.id, ...who);
    await x.pass(d.id, ...who);
    await x.act("offer.create", { drive_id: d.id, registration_ids: await Promise.all(who.map((i) => x.registration(d.id, i))) });
  };
  const offer = async (d, i) => (await x.db.query("SELECT o.* FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id WHERE r.drive_id=$1 AND r.student_id=$2", [d.id, x.students[i]])).rows[0];
  const answer = (i, o, expected) => x.call(`s${i}`, "POST", `/student/offers/${o.id}/respond`, { decision: "accept", revision: o.revision, confirmed: true }, expected);

  const low = await x.drive({ company_name: "Low", title: "Analyst", package_lpa: 4 });
  await offered(low, 0);
  const high = await x.drive({ company_name: "High", title: "Engineer" });
  await offered(high, 0, 3);
  await cancel(high);
  const ended = await offer(high, 0);
  assert.equal(ended.status, "revoked");
  assert.equal((await x.db.query("SELECT status FROM placement.registrations WHERE id=$1", [ended.registration_id])).rows[0].status, "selected");
  for (const i of [0, 3]) assert.match((await x.told(i, "Offer revoked"))[0].body, /drive was cancelled/);
  assert.equal((await answer(0, ended, 409)).code !== undefined, true);
  assert.equal((await offer(low, 0)).status, "offered", "an offer from another company is untouched");
  await assert.rejects(x.db.query("UPDATE placement.offers SET status='offered' WHERE id=$1", [ended.id]), /cancelled/);

  // An accepted offer is a confirmed placement: it must be revoked on purpose first.
  const sure = await x.drive({ company_name: "Sure", title: "Developer" });
  await offered(sure, 0, 3);
  await answer(0, await offer(sure, 0), 200);
  assert.match((await cancel(sure, 409)).message, /1 student has a confirmed offer/);
  assert.equal((await offer(sure, 3)).status, "offered", "a refused cancellation changes nothing");
  const kept = await offer(sure, 0);
  await x.act("offer.decide", { id: kept.id, revision: kept.revision, status: "revoked" });
  await cancel(sure);
  assert.equal((await offer(sure, 3)).status, "revoked");
});

test("a drive on hold also pauses its offers and gives the time back", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const drive = await x.drive({ company_name: "Orbit", title: "Engineer", min_cgpa: 5 });
  await x.register(drive.id, 0, 2, 3);
  const [offeredReg, withdrawnReg, selectedReg] = [await x.registration(drive.id, 0), await x.registration(drive.id, 2), await x.registration(drive.id, 3)];
  await x.pass(drive.id, 0, 3);
  await x.act("offer.create", { drive_id: drive.id, registration_ids: [offeredReg] });
  await x.act("registration.withdraw", { drive_id: drive.id, registration_ids: [withdrawnReg] });
  const mine = async () => (await x.call("s0", "GET", "/student/placement-record")).offers[0];
  const answer = async (expected) => { const o = await mine(); return x.call("s0", "POST", `/student/offers/${o.id}/respond`, { decision: "accept", revision: o.revision, confirmed: true }, expected); };

  const held = await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) });
  assert.equal(held.notified, 2, "the selected student and the one with an open offer");
  assert.match((await x.told(0, "Drive on hold"))[0].body, /reply-by date/);
  assert.match((await x.act("offer.create", { drive_id: drive.id, registration_ids: [selectedReg] }, 409)).message, /on hold/);
  assert.match((await x.act("correct.reinstate", { registration_ids: [withdrawnReg], reason: "Asked to return" }, 409)).message, /on hold/);
  assert.match((await answer(409)).message, /on hold/);
  assert.deepEqual([(await mine()).can_respond, (await mine()).on_hold], [false, true]);

  // Three days into the hold the reply-by date passes: nothing expires, and resuming gives the three days back.
  await x.db.query("UPDATE placement.drives SET held_at=held_at-interval '3 days' WHERE id=$1", [drive.id]);
  await x.db.query("UPDATE placement.offers SET respond_by=$1", [day(-1)]);
  assert.equal((await x.db.query("SELECT placement.expire_offers() AS n")).rows[0].n, 0);
  await x.act("drive.resume", { id: drive.id, revision: await x.revision(drive.id) });
  assert.equal((await mine()).respond_by.slice(0, 10), day(2));
  await answer(200);

  // Officers can still end an offer while the drive is paused.
  await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) });
  const o = await mine();
  await x.act("offer.decide", { id: o.id, revision: o.revision, status: "revoked" });
});

test("only the owner or the Chief can pause a drive of an owned company", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const drive = await x.drive({ company_name: "Owned Co", title: "Analyst" });
  const owner = (await x.db.query("SELECT current_owner_id id FROM placement.company_owners WHERE company_id=$1", [drive.company_id])).rows[0]?.id;
  assert.ok(owner, "the first poster owns the company");
  const refused = await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) }, 403, "other");
  assert.match(refused.message, /owns this company/);
  await x.act("drive.hold", { id: drive.id, revision: await x.revision(drive.id) }, 200, "chief");
  await x.act("drive.resume", { id: drive.id, revision: await x.revision(drive.id) }, 200, "chief");
});

test("an officer can record an internship stipend", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const paid = await x.drive({ company_name: "Pays interns", title: "Intern", package_lpa: 0.5, employment_type: "internship", stipend_monthly: "25000" });
  const kept = await x.act("drive.save", { ...paid, stipend_monthly: undefined, revision: await x.revision(paid.id), description: "More" });
  assert.equal(Number(kept.stipend_monthly), 25000, "a form without the field leaves it alone");
  await x.act("drive.save", { ...paid, stipend_monthly: "-5", revision: await x.revision(paid.id) }, 400);
  assert.deepEqual((await x.read("companies")).rows.filter((r) => r.name === "Pays interns").map((r) => [Number(r.stipend_min), Number(r.stipend_max)]), [[25000, 25000]]);
});

test("companies list, arrivals, selected students, backlogs and drive eligibility", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const first = await x.drive({ company_name: "Returning", title: "Role A (recorded)", academic_year: academic(year - 1), package_lpa: 6, location: "Bengaluru", drive_date: day(-300), registration_deadline: day(-305) });
  await x.drive({ company_id: first.company_id, title: "Role B", package_lpa: 12, location: "Hyderabad", drive_date: day(20) });
  await x.drive({ company_id: first.company_id, title: "Intern", package_lpa: 0.5, employment_type: "internship", drive_date: day(15) });
  const fresh = await x.drive({ company_name: "Newcomer", title: "Tester", branches: ["CSE"], min_cgpa: 7 });
  const past = await x.drive({ company_name: "Long ago", title: "Old role", academic_year: academic(year - 2), min_cgpa: 9.5 });
  await x.db.query("INSERT INTO placement.companies(name) VALUES('Never came')");

  const rows = Object.fromEntries((await x.read("companies")).rows.map((r) => [r.name, r]));
  assert.deepEqual(["Returning", "Newcomer", "Long ago", "Never came"].map((n) => rows[n].arrival), ["existing", "new", "existing", null]);
  const r = rows.Returning;
  assert.deepEqual([r.role, r.more_roles, r.location, r.more_locations], ["Role B", 2, "Hyderabad", 1]);
  assert.deepEqual([Number(r.package_min), Number(r.package_max)], [6, 12], "an internship's stand-in package is not CTC");
  assert.equal(r.drives, 3);
  assert.ok(r.owner);
  assert.equal("openings" in r, false);
  assert.equal((await x.read(`company?id=${fresh.company_id}`)).arrival, "new");

  // Both kinds of officer see the same office-wide figures.
  for (const who of ["officer", "chief"])
    assert.deepEqual((await x.read("overview?batch=2027", who)).arrivals, { year: academic(year), total: 2, new: 1, existing: 1, all_time: 3 });

  // Selected students appear once the drive is completed.
  await x.register(fresh.id, 0);
  await x.pass(fresh.id, 0);
  assert.equal((await x.read(`selected-students?id=${fresh.id}`)).rows.length, 0, "empty while the drive runs");
  assert.equal((await x.read("companies?search=Newcomer")).rows[0].selected, 1);
  await x.finish(fresh.id);
  const chosen = await x.read(`selected-students?id=${fresh.id}`);
  assert.deepEqual(chosen.rows.map((s) => [s.usn, s.title]), [["SYN-0", "Tester"]]);
  assert.equal((await x.read(`selected-students?company=${fresh.company_id}`)).pagination.total, 1);
  assert.equal((await x.read(`selected-students?company=${past.company_id}`)).rows.length, 0);
  await x.call("officer", "GET", "/placement/selected-students", undefined, 400);

  const ranking = await x.read("rankings?kind=academic&show=all");
  assert.deepEqual(Object.fromEntries(ranking.rows.map((s) => [s.usn, s.backlogs])), { "SYN-0": 0, "SYN-1": 2, "SYN-2": 0, "SYN-3": 0 });

  // 0 and 3 meet a drive's criteria; 1 has backlogs and 2 a low CGPA.
  const charts = await x.read("overview/charts?batch=2027");
  assert.equal(charts.kpis.driveEligible, 2);
  assert.deepEqual(charts.departments.map((d) => [d.department, d.total, d.driveEligible, d.eligible, d.placed]), [["CSE", 3, 1, 2, 0], ["ECE", 1, 1, 1, 0]]);
});

test("offer letters are asked for until uploaded, and insights follow new drives", { timeout: 300000 }, async (t) => {
  const x = await setup(t);
  const older = await x.drive({ company_name: "Before", title: "Before release" });
  await x.db.query("UPDATE placement.drives SET track_eligible=false WHERE id=$1", [older.id]);
  const drive = await x.drive({ company_name: "Nova", title: "Engineer", branches: ["CSE", "ECE"] });
  const missed = await x.drive({ company_name: "Comet", title: "Analyst" });

  // Eligible for both new drives; not told about the one before the release.
  let mine = await x.call("s0", "GET", "/student/insights");
  assert.deepEqual([mine.eligible, mine.applied, mine.selected], [2, 0, 0]);
  assert.deepEqual(mine.drives.map((d) => d.company).sort(), ["Comet", "Nova"]);
  assert.equal((await x.call("s2", "GET", "/student/insights")).eligible, 0);

  await x.register(drive.id, 0);
  await x.pass(drive.id, 0);
  await x.act("offer.create", { drive_id: drive.id, registration_ids: [await x.registration(drive.id, 0)] });
  mine = await x.call("s0", "GET", "/student/insights");
  assert.deepEqual([mine.eligible, mine.applied, mine.selected], [2, 1, 1]);
  // Holding an offer now blocks Comet, but the student was eligible for it: it stays after an edit.
  await x.act("drive.save", { ...missed, revision: await x.revision(missed.id), description: "More detail" });
  assert.equal((await x.call("s0", "GET", "/student/insights")).eligible, 2);
  // Tightened criteria drop whoever no longer meets them.
  assert.equal((await x.call("s3", "GET", "/student/insights")).eligible, 2);
  await x.act("drive.save", { ...missed, revision: await x.revision(missed.id), min_cgpa: 8.8 });
  assert.equal((await x.call("s3", "GET", "/student/insights")).eligible, 1);

  const offer = (await x.call("s0", "GET", "/student/placement-record")).offers[0];
  assert.equal(offer.letter.due, true);
  const due = async (who = "s0") => (await x.call(who, "GET", "/student/dashboard")).lettersDue;
  assert.deepEqual((await due()).map((d) => d.company), ["Nova"]);
  assert.deepEqual(await due("s1"), []);

  const upload = (who, data, expected) => x.call(who, "POST", `/student/offers/${offer.id}/letter`, { filename: "letter.pdf", data }, expected);
  await upload("s0", Buffer.from("not a pdf").toString("base64"), 400);
  await upload("s1", PDF, 404);
  assert.equal(x.stored.size, 0, "a refused upload leaves no file behind");
  const saved = await upload("s0", PDF, 200);
  assert.deepEqual(await due(), []);
  await upload("s0", PDF, 200);
  assert.equal(x.stored.size, 1, "replacing deletes the earlier file");
  await x.call("s0", "GET", `/files/${saved.fileId}/link`, undefined, 404);

  // The officer opens it; another student cannot.
  const [shown] = (await x.read(`student?id=${x.students[0]}`)).offers;
  assert.equal(shown.drive_status, "in-progress");
  assert.equal(shown.letter.filename, "letter.pdf");
  await x.call("officer", "GET", `/files/${shown.letter.file_id}/link`);
  await x.call("s1", "GET", `/files/${shown.letter.file_id}/link`, undefined, 404);
  assert.equal((await x.read("offers")).rows[0].drive_status, "in-progress");

  // Made again after being revoked: the new offer needs its own letter.
  const state = (await x.db.query("SELECT id,revision FROM placement.offers WHERE id=$1", [offer.id])).rows[0];
  await x.act("offer.decide", { id: state.id, revision: state.revision, status: "revoked" });
  assert.deepEqual(await due(), []);
  await upload("s0", PDF, 409);
  await x.act("offer.create", { drive_id: drive.id, registration_ids: [await x.registration(drive.id, 0)] });
  assert.equal((await due()).length, 1);

  // Imported offers (no reply-by date) are never asked for one.
  await x.db.query("UPDATE placement.offers SET respond_by=NULL WHERE id=$1", [offer.id]);
  assert.deepEqual(await due(), []);
});
