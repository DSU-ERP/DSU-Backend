import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { DATASETS } from "../src/modules/documents/datasets.js";
import { testDatabase } from "./helpers/database.js";

// Synthetic data only. Covers: offer totals over every page, stipend-only
// internships left out of package figures, no 0 LPA full-time offers, saved
// featured projects that GitHub pins, one LeetCode link everywhere, and officers seeing every linked platform.
async function setup(t) {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'full')", [officer]);
  const users = [0, 1, 2, 3].map(() => randomUUID()), students = users.map(() => randomUUID());
  for (const i of users.keys()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `s${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name,department_name) VALUES($1,$2,$3,'2027','h','CSE','CSE')", [students[i], `SYN-${i}`, `Synthetic ${i}`]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8,0,90)", [students[i]]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], students[i]]);
  }
  const ids = { officer, ...Object.fromEntries(users.map((u, i) => [`s${i}`, u])) };
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 5000 }, verify: async (token) => ({ id: ids[token] }) });
  t.after(() => app.close());
  const call = async (who, method, url, payload, expected = 200) => {
    const r = await app.inject({ method, url: "/api/v1" + url, headers: { authorization: "Bearer " + who }, payload });
    assert.equal(r.statusCode, expected, `${method} ${url}: ${r.body}`);
    return r.json().data ?? r.json().error;
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Orbit') RETURNING id")).rows[0].id;
  const drive = async (type, lpa) => (await db.query(
    "INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,employment_type) VALUES($1,$2,$3,'2026-27','2027',ARRAY['Interview'],$4) RETURNING id",
    [company, `${type} role`, lpa, type])).rows[0].id;
  const selected = async (driveId, i, status = "selected") => (await db.query(
    "INSERT INTO placement.registrations(drive_id,student_id,status,current_round) VALUES($1,$2,$3,2) RETURNING id", [driveId, students[i], status])).rows[0].id;
  const offer = async (driveId, i, lpa, status) => db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,$2,$3)", [await selected(driveId, i, "placed"), lpa, status]);
  return { db, students, call, drive, selected, offer };
}

test("offer totals count every page; internships are reported apart from salaries", { timeout: 120000 }, async (t) => {
  const x = await setup(t);
  const job = await x.drive("full-time", 6), intern = await x.drive("internship", 0);
  await x.db.query("UPDATE placement.drives SET stipend_monthly=40000 WHERE id=$1", [intern]);
  await x.offer(job, 0, 6, "accepted");
  await x.offer(job, 1, 8, "offered");
  await x.offer(job, 2, 10, "declined");
  await x.offer(intern, 3, 0, "offered");
  // Imported with this student's own stipend: 25,000 a month is stored as 3 LPA.
  await x.offer(intern, 0, 3, "offered");

  const page = await x.call("officer", "GET", "/placement/offers?limit=1");
  assert.equal(page.rows.length, 1);
  assert.deepEqual(page.summary, { offers: 5, accepted: 1, active: 4 });
  const accepted = await x.call("officer", "GET", "/placement/offers?limit=1&status=accepted");
  assert.deepEqual(accepted.summary, { offers: 1, accepted: 1, active: 1 }, "totals follow the filters");
  const only = await x.call("officer", "GET", "/placement/offers?package=internship");
  assert.deepEqual(only.rows.map((r) => [r.category, r.employment_type, Number(r.stipend)]).sort((a, b) => a[2] - b[2]),
    [["internship", "internship", 25000], ["internship", "internship", 40000]]);
  assert.equal((await x.call("officer", "GET", "/placement/offers?package=regular")).rows.length, 0, "a stipend is never a Regular package");

  const report = (await x.db.query(`SELECT placement.report('{"batch":"2027"}') AS r`)).rows[0].r;
  const cse = report.departments.find((d) => d.department === "CSE");
  assert.deepEqual([cse.minimum, cse.highest, cse.average, cse.median].map(Number), [6, 8, 7, 7]);
  assert.deepEqual([report.summary.average, report.summary.median, report.summary.highest].map(Number), [7, 7, 8]);
  assert.equal(Number(report.companies[0].average), 7);
  assert.deepEqual([cse.offers, cse.placed, Number(cse.dream_share)], [4, 3, 100], "internships still count as offers and placements");
  assert.deepEqual(Object.fromEntries(report.categories.map((c) => [c.category, c.offers])), { regular: 0, dream: 2, "super-dream": 0, mega: 0, internship: 2 });
  const { departments, ...totals } = report.internships;
  assert.deepEqual(Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Number(v)])), { offers: 2, students: 2, average: 32500, median: 32500, highest: 40000 });
  assert.deepEqual(departments.map((d) => [d.department, d.offers, Number(d.average)]), [["CSE", 2, 32500]]);

  const multiple = (await x.call("officer", "GET", "/placement/multiple-offers")).rows[0];
  assert.deepEqual([Number(multiple.highest), multiple.current_category], [6, "dream"]);

  const rows = async (name) => (await x.db.query(DATASETS[name].sql, ["2027"])).rows;
  const stats = (await rows("package_stats"))[0];
  assert.deepEqual([stats.minimum, stats.median, stats.average, stats.offers].map(Number), [6, 7, 7, 2]);
  const summary = (await rows("summary"))[0];
  assert.deepEqual([summary.average, summary.median, summary.total_offers].map(Number), [7, 7, 4]);
  // The report designer reads offers as a role that sees no contact details.
  await x.db.query("SET ROLE dsu_friday_safe");
  const interns = await rows("internship_stats").then((r) => r[0]).finally(() => x.db.query("RESET ROLE"));
  assert.deepEqual([interns.offers, interns.students, interns.average, interns.highest].map(Number), [2, 2, 32500, 40000]);
  assert.deepEqual((await rows("highest_packages")).map((r) => [Number(r.ctc), Number(r.offers)]), [[8, 2]]);
  const bands = (await rows("package_categories"))[0];
  assert.deepEqual([bands.regular, bands.dream, bands.internship, bands.total].map(Number), [0, 2, 2, 4]);
});

test("a full-time offer needs a package above 0; a stipend-only internship does not", { timeout: 120000 }, async (t) => {
  const x = await setup(t);
  const make = (driveId, reg, lpa, expected) => x.call("officer", "POST", "/placement/actions/offer.create",
    { payload: { drive_id: driveId, registration_ids: [reg], package_lpa: lpa }, requestId: randomUUID() }, expected);
  const job = await x.drive("full-time", 6), intern = await x.drive("internship", 0);
  const jobReg = await x.selected(job, 0), internReg = await x.selected(intern, 1);
  assert.match((await make(job, jobReg, 0, 400)).message, /above 0 LPA/);
  await make(job, jobReg, 6);
  await make(intern, internReg, 0);
  // An offer already recorded at 0 can still be answered; only a new 0 is refused.
  await assert.rejects(x.db.query("UPDATE placement.offers SET package_lpa=0 WHERE package_lpa=6"), /above 0 LPA/);
  await x.db.query("UPDATE placement.offers SET status='accepted' WHERE package_lpa=0");
});

test("saved featured projects are returned even when GitHub pins them", { timeout: 120000 }, async (t) => {
  const x = await setup(t);
  const account = (await x.db.query(
    "INSERT INTO student.platform_accounts(student_id,platform,state,handle,profile_url,auth_method,ownership,sync_status) VALUES($1,'github','linked','syn','https://github.com/syn','github_pat','platform_verified','completed') RETURNING id", [x.students[0]])).rows[0].id;
  for (let i = 1; i <= 32; i++)
    await x.db.query("INSERT INTO student.github_repositories(account_id,student_id,repo_id,name,full_name,url,pinned,pin_order) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [account, x.students[0], i, `r${i}`, `syn/r${i}`, `https://github.com/syn/r${i}`, i <= 2, i <= 2 ? i : null]);
  await x.call("s0", "POST", "/student/skills/featured", { repoIds: [1, 5, 6] });
  const { github } = await x.call("s0", "GET", "/student/skills/profile");
  assert.deepEqual(github.featured.map((f) => [f.repo.repoId, f.source]), [["1", "github_pinned"], ["2", "github_pinned"], ["5", "student_selected"]]);
  assert.deepEqual(github.selected, ["1", "5", "6"], "a pin must not hide or drop a saved choice");
  assert.equal(github.repositories.length, 32);
  assert.equal(github.repositoryCount, 32);
});

test("a LeetCode link entered in one place shows in the other", { timeout: 120000 }, async (t) => {
  const x = await setup(t);
  const profile = () => x.call("s0", "GET", "/student/profile");
  const card = async () => (await x.call("s0", "GET", "/student/skills/profile")).accounts.find((a) => a.platform === "leetcode");
  const save = async (details, expected, revision) => x.call("s0", "POST", "/student/profile",
    { details: { fullName: "Synthetic 0", ...details }, revision: revision ?? (await profile()).revision, complete: true }, expected);

  // Career links first: the skills profile has it, queued to sync.
  await save({ leetcode: "https://leetcode.com/syn_one", portfolio: "https://example.com/" });
  assert.deepEqual([(await card()).handle, (await card()).syncStatus], ["syn_one", "pending"]);
  assert.deepEqual((await profile()).linked, ["leetcode"]);
  // Saving something else does not relink or restart the sync.
  await x.db.query("UPDATE student.platform_accounts SET sync_status='completed'");
  await save({ leetcode: "https://leetcode.com/u/syn_one/", portfolio: "https://example.com/two" });
  assert.equal((await card()).syncStatus, "completed");

  // Skills profile next: the career links follow, and a page left open cannot put the old link back.
  const stale = (await profile()).revision;
  await x.call("s0", "POST", "/student/skills/platforms/leetcode", { action: "link", value: "syn_two" });
  const after = await profile();
  assert.deepEqual([after.details.leetcode, after.details.portfolio], ["https://leetcode.com/u/syn_two/", "https://example.com/two"]);
  await save({ leetcode: "https://leetcode.com/u/syn_one/" }, 409, stale);
  assert.equal((await card()).handle, "syn_two");

  // A link that is not a LeetCode profile is refused and nothing is saved.
  assert.match((await save({ leetcode: "https://leetcode.com/problems/two-sum" }, 400)).message, /LeetCode profile link/);
  assert.equal((await profile()).details.leetcode, "https://leetcode.com/u/syn_two/");
  // A student with no career links yet is still answered.
  assert.deepEqual((await x.call("s1", "GET", "/student/profile")).linked, []);
});

test("in the placement portal officers see every linked platform, with no way to hide it", { timeout: 120000 }, async (t) => {
  const previous = process.env.STUDENT_PORTAL_SCOPE;
  process.env.STUDENT_PORTAL_SCOPE = "placement";
  t.after(() => { process.env.STUDENT_PORTAL_SCOPE = previous; });
  const x = await setup(t);
  const officer = async (i) => (await x.call("officer", "GET", `/placement/students/${x.students[i]}/profile`)).skills;
  await x.call("s0", "POST", "/student/skills/platforms/leetcode", { action: "link", value: "syn_one" });
  assert.equal((await officer(0)).accounts.find((a) => a.platform === "leetcode").handle, "syn_one");
  for (const [url, body] of [["/student/skills/platforms/leetcode", { action: "visibility", visible: false }],
    ["/student/skills/onboarding", { action: "visibility", visibility: { platforms: false, projects: false, activity: false, summary: false }, revision: 1 }]])
    assert.equal((await x.call("s0", "POST", url, body, 409)).code, "ALWAYS_SHARED");

  // Accounts hidden before this change are shown by the migration.
  await x.db.query("INSERT INTO student.platform_accounts(student_id,platform,state,handle,profile_url,auth_method,ownership,visible,sync_status) VALUES($1,'github','linked','syn','https://github.com/syn','github_pat','platform_verified',false,'completed')", [x.students[1]]);
  await x.db.query(`INSERT INTO student.skill_profiles(student_id,visibility) VALUES($1,'{"platforms":false,"projects":false,"activity":false,"summary":false}')`, [x.students[1]]);
  await x.db.query("INSERT INTO student.skill_profiles(student_id) VALUES($1)", [x.students[2]]);
  assert.equal((await officer(1)).accounts.length, 0);
  await x.db.exec(readFileSync(new URL("../supabase/migrations/202612240003_officers_see_linked_platforms.sql", import.meta.url), "utf8"));
  const shown = await officer(1);
  assert.equal(shown.accounts[0].handle, "syn");
  assert.deepEqual(shown.visibility, { platforms: true, projects: true, activity: true, summary: true });
  const own = await x.call("s1", "GET", "/student/skills/profile");
  assert.deepEqual([own.onboarding.consented, own.onboarding.consentedAt], [true, null], "no agreement date is made up");
  assert.equal((await x.db.query("SELECT consent_version FROM student.skill_profiles WHERE student_id=$1", [x.students[2]])).rows[0].consent_version, null, "nothing linked, nothing changed");
});
