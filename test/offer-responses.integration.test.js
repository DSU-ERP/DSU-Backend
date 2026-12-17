import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";
import { createOfferClock } from "../src/modules/students/offer-clock.js";

// Students accept or decline their own offers; accepting a higher-category
// offer releases lower ones; unanswered offers expire. Synthetic data only.
test("students answer offers, acceptance releases lower offers and unanswered offers expire", { timeout: 240000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = Array.from({ length: 3 }, () => randomUUID());
  const students = Array.from({ length: 3 }, () => randomUUID());
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `f${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$2,'2027','h','CSE')", [id, `OFR-${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "officer" ? officer : users[Number(token.slice(1))] }) });
  t.after(async () => { await app.close(); });
  const request = (method, url, who, payload) =>
    app.inject({ method, url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, ...(payload ? { payload } : {}) });
  const act = async (action, payload, expected = 200) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, expected, `${action}: ${response.body}`);
    return response.json();
  };
  const company = async (name) => (await db.query("INSERT INTO placement.companies(name) VALUES($1) RETURNING id", [name])).rows[0].id;
  const drive = async (name, pkg, type = "full-time") => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,employment_type,published)
     VALUES($1,'Engineer',$2,'2026-27','2027',ARRAY['Interview'],'ongoing',$3,false) RETURNING id`, [await company(name), pkg, type])).rows[0].id;
  // Register, pass the only round and make an offer through the officer's actions.
  const offerFor = async (driveId, i, extra = {}) => {
    const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now()) RETURNING id", [driveId, students[i]])).rows[0].id;
    await act("round.record", { drive_id: driveId, registration_ids: [reg], round: 1, result: "pass" });
    await act("offer.create", { drive_id: driveId, registration_ids: [reg], ...extra });
    return reg;
  };
  const record = async (who) => (await request("GET", "/student/placement-record", who)).json().data;
  const offerIn = async (who, name) => (await record(who)).offers.find((o) => o.company === name);
  const respond = (who, offer, decision, revision = offer.revision) =>
    request("POST", `/student/offers/${offer.id}/respond`, who, { decision, revision, confirmed: true });
  const status = async (reg) => (await db.query("SELECT status FROM placement.registrations WHERE id=$1", [reg])).rows[0].status;
  const told = async (i) => (await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1 ORDER BY created_at,title", [users[i]])).rows;
  const officerTold = async () => (await db.query("SELECT title,body FROM erp.notifications WHERE audience='officer' AND recipient=$1 ORDER BY created_at,title", [officer])).rows;
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

  // Student 0 holds a 4 LPA (Regular) offer, then gets an 8 LPA (Dream) offer and an internship.
  const regular = await offerFor(await drive("LowCo", 4), 0);
  const dream = await offerFor(await drive("MidCo", 8), 0, { respond_by: "2099-01-01" }).catch(() => null);
  assert.equal(dream, null, "a reply-by date over 60 days away is refused");
  const midDrive = (await db.query("SELECT d.id FROM placement.drives d JOIN placement.companies c ON c.id=d.company_id WHERE c.name='MidCo'")).rows[0].id;
  const midReg = (await db.query("SELECT id FROM placement.registrations WHERE drive_id=$1", [midDrive])).rows[0].id;
  await act("offer.create", { drive_id: midDrive, registration_ids: [midReg] });
  const intern = await offerFor(await drive("InternCo", 1, "internship"), 0);

  const mid = await offerIn("s0", "MidCo");
  assert.deepEqual([mid.status, mid.can_respond, mid.respond_by.slice(0, 10)], ["offered", true, new Date(Date.parse(today) + 7 * 86400e3).toISOString().slice(0, 10)]);
  assert.deepEqual(mid.releases, ["LowCo (4 LPA)"], "the student is told up front what accepting would release");
  assert.deepEqual((await offerIn("s0", "InternCo")).releases, [], "accepting an internship releases nothing");

  // Only the student who holds the offer can answer it, with the current revision.
  assert.equal((await respond("s1", mid, "accept")).statusCode, 404);
  assert.equal((await respond("s0", mid, "accept", mid.revision + 5)).statusCode, 409);

  // Accepting the Dream offer releases the Regular one; its application ends.
  const accepted = await respond("s0", mid, "accept");
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json().data, { status: "accepted", released: 1 });
  const low = await offerIn("s0", "LowCo");
  assert.deepEqual([low.status, low.released_for], ["released", "MidCo"]);
  assert.equal(await status(regular), "withdrawn");
  assert.equal((await offerIn("s0", "InternCo")).status, "offered", "internship offers are never released");
  const notices = await told(0);
  assert.ok(notices.some((n) => n.title === "Earlier offer released" && /LowCo \(4 LPA\)/.test(n.body)));
  assert.ok(!notices.some((n) => n.title.startsWith("Application withdrawn")), "the release notice explains the ended application");
  assert.ok(!notices.some((n) => n.title.startsWith("Offer acceptance recorded")), "no 'recorded' notice for the student's own answer");
  assert.ok((await officerTold()).some((n) => /^OFR-0 accepted the offer: MidCo/.test(n.title) && /1 lower offer/.test(n.body)));
  assert.ok((await officerTold()).some((n) => n.title === "Offer released: LowCo, Engineer"));
  assert.equal((await respond("s0", await offerIn("s0", "MidCo"), "decline")).statusCode, 409, "an answered offer cannot be answered again");
  // The upward-only rule now counts only the accepted Dream offer.
  assert.equal(Number((await db.query("SELECT placement.offer_rank($1) r", [students[0]])).rows[0].r), 2);

  // Declining returns the application to 'selected' so the officer can reissue it.
  const declinedReg = await offerFor(await drive("DeclineCo", 12), 1);
  const declined = await respond("s1", await offerIn("s1", "DeclineCo"), "decline");
  assert.equal(declined.statusCode, 200, declined.body);
  assert.equal(await status(declinedReg), "selected");
  assert.ok((await officerTold()).some((n) => /^OFR-1 declined the offer: DeclineCo/.test(n.title)));

  // An offer not answered in time expires and the application returns to 'selected'.
  const lateReg = await offerFor(await drive("LateCo", 6), 2);
  await db.query("UPDATE placement.offers SET respond_by=current_date-2 WHERE registration_id=$1", [lateReg]);
  const late = await offerIn("s2", "LateCo");
  assert.equal(late.can_respond, false);
  assert.match((await respond("s2", late, "accept")).json().error.message, /reply-by date for this offer has passed/);
  const clock = createOfferClock({ pool, log: () => {} });
  assert.equal(await clock.tick(), 1);
  assert.equal(await clock.tick(), 0, "each offer expires once");
  assert.equal((await offerIn("s2", "LateCo")).status, "expired");
  assert.equal(await status(lateReg), "selected");
  assert.ok((await told(2)).some((n) => n.title === "Offer expired: LateCo, Engineer"));
  // The officer can reissue an expired offer with a new reply-by date; the student hears about it.
  const lateDrive = (await db.query("SELECT drive_id FROM placement.registrations WHERE id=$1", [lateReg])).rows[0].drive_id;
  await act("offer.create", { drive_id: lateDrive, registration_ids: [lateReg], respond_by: today });
  const reissued = await offerIn("s2", "LateCo");
  assert.deepEqual([reissued.status, reissued.respond_by.slice(0, 10), reissued.can_respond], ["offered", today, true]);
  assert.equal((await told(2)).filter((n) => n.title === "Offer from LateCo: Engineer").length, 2);
  // Expired and released offers cannot be decided by the officer either.
  const lowRow = (await db.query("SELECT id,revision FROM placement.offers WHERE registration_id=$1", [regular])).rows[0];
  await act("offer.decide", { id: lowRow.id, revision: lowRow.revision, status: "accepted" }, 409);
  // An imported offer (no reply-by date) is read-only for the student; the officer records decisions.
  const importedReg = await offerFor(await drive("SheetCo", 9), 1);
  await db.query("UPDATE placement.offers SET respond_by=NULL WHERE registration_id=$1", [importedReg]);
  const imported = await offerIn("s1", "SheetCo");
  assert.deepEqual([imported.can_respond, imported.recorded_by_office], [false, true]);
  assert.match((await respond("s1", imported, "decline")).json().error.message, /recorded by the placement office/);
  assert.equal((await offerIn("s1", "SheetCo")).status, "offered");
  await act("offer.decide", { id: imported.id, revision: imported.revision, status: "accepted" });
  void intern;
});
