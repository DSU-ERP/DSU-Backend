import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { addDays, cohortLabel, cohortYear, isDay, istToday, period, weekStart } from "../src/modules/performance/periods.js";
import { achievement, leaderboard } from "../src/modules/performance/service.js";
import { cleanAnalysis } from "../src/modules/performance/reports.js";

test("periods: IST weeks, months and academic-year cohorts", () => {
  assert.equal(weekStart("2026-12-10"), "2026-12-07");
  assert.equal(weekStart("2026-12-13"), "2026-12-07");
  assert.equal(weekStart("2026-12-07"), "2026-12-07");
  assert.equal(cohortYear("2026-05-31"), 2025);
  assert.equal(cohortYear("2026-06-01"), 2026);
  assert.equal(cohortLabel(2026), "2026-27");
  assert.deepEqual(period("month", "2026-03-15"), { kind: "month", from: "2026-03-01", to: "2026-03-31", label: "2026-03", previous: { from: "2026-02-01", to: "2026-02-28" } });
  assert.equal(period("year", "2027-01-02").from, "2026-06-01");
  assert.equal(isDay("2026-02-30"), false);
  assert.equal(isDay("2026-02-28"), true);
  assert.equal(istToday(new Date("2026-12-09T19:00:00Z")), "2026-12-10");
});

test("leaderboard: ties share a place, small cohorts are not ranked on ratio", () => {
  const o = (id, m, r, a) => ({ id, name: id, metrics: { approached: 0, converted: 0, placed: 0, followUpsDue: 0, followUpsMissed: 0, ...m }, ratio: r, achievement: a });
  const board = leaderboard([
    o("A", { approached: 3, converted: 1, placed: 2 }, { value: 33.3, ranked: true }, { percent: 50 }),
    o("B", { approached: 1, converted: 1 }, { value: 100, ranked: false }, null),
    o("C", {}, null, null),
  ]);
  assert.deepEqual(board.converted.map((r) => [r.name, r.rank]), [["A", 1], ["B", 1]]);
  assert.deepEqual(board.ratio.map((r) => r.name), ["A"]);
  assert.deepEqual(board.placed.map((r) => r.name), ["A"]);
  assert.equal(board.best[0].name, "A");
  assert.ok(!board.best.some((r) => r.name === "C"));
  assert.deepEqual(achievement({ companies: 4, offers: 0, placed: 2 }, { converted: 8, offers: 3, placed: 1 }), { percent: 75, raw: 125 });
  assert.equal(achievement({ companies: 0, offers: 0, placed: 0 }, { converted: 1 }), null);
});

test("analysis: only officers in the report, trimmed", () => {
  const clean = cleanAnalysis(
    { overview: " Good   week ", officers: [{ officer_id: "a", assessment: "x", recommendations: ["r1", "", "r2"] }, { officer_id: "ghost", assessment: "y", recommendations: [] }, { officer_id: "a", assessment: "dup", recommendations: [] }], team_recommendations: ["t"] },
    { officers: [{ id: "a", name: "Asha" }] },
  );
  assert.deepEqual(clean, { overview: "Good week", officers: [{ officerId: "a", name: "Asha", assessment: "x", recommendations: ["r1", "r2"] }], teamRecommendations: ["t"] });
});

test("Outreach, team view and weekly report", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const chief = randomUUID(), asha = randomUUID(), ravi = randomUUID(), student = randomUUID();
  await db.query(
    `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES($1,'chief@x.in','{"full_name":"Chief"}'),($2,'asha@x.in','{"full_name":"Asha"}'),
       ($3,'ravi@x.in','{"full_name":"Ravi"}'),($4,'s@x.in','{}')`,
    [chief, asha, ravi, student],
  );
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [chief]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard')", [asha, ravi]);
  const company = async (name) => (await db.query("INSERT INTO placement.companies(name) VALUES($1) RETURNING id", [name])).rows[0].id;
  const [x, y, z, w, v] = [await company("Xeno"), await company("Yotta"), await company("Zeta"), await company("Wave"), await company("Vega")];
  const today = istToday();
  const year = cohortYear(today);

  const calls = [];
  const fakeAi = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    const record = JSON.parse(body.messages[1].content.replace(/^<record>\n|\n<\/record>$/g, ""));
    const officers = record.officers.map((o) => ({ officer_id: o.id, assessment: `${o.name} converted ${o.week.converted}.`, recommendations: ["Follow up."] }));
    officers.push({ officer_id: randomUUID(), assessment: "made up", recommendations: [] });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ overview: "Summary.", officers, team_recommendations: ["Keep going."] }) } }], usage: { cost: 0.002 } });
  };
  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000, OPENROUTER_API_KEY: "test-key" },
    verify: async (token) => ({ id: { chief, asha, ravi, student }[token] }),
    newsRequest: fakeAi,
  });
  t.after(() => app.close());
  const call = async (method, url, who, payload) => {
    const r = await app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });
    return { status: r.statusCode, body: r.json() };
  };

  // Only officers have an outreach log; only the Chief sees the team.
  assert.equal((await call("GET", "placement/outreach", "student")).status, 403);
  for (const url of ["placement/team", `placement/team/officers/${asha}`, "placement/team/reports"])
    assert.equal((await call("GET", url, "asha")).status, 403, url);
  assert.equal((await call("POST", `placement/team/targets/${asha}`, "asha", { cohort: year, companies: 1, offers: 1, placed: 1 })).status, 403);
  assert.equal((await call("POST", "placement/team/reports", "ravi", {})).status, 403);

  // Asha approaches three companies; Ravi cannot take one of hers.
  const made = {};
  for (const [name, id] of [["x", x], ["y", y], ["z", z]]) {
    const r = await call("POST", "placement/outreach", "asha", { companyId: id, followUpOn: addDays(today, 2) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    made[name] = r.body.data;
  }
  assert.equal(made.x.status, "approached");
  assert.equal(made.x.cohortYear, year);
  const taken = await call("POST", "placement/outreach", "ravi", { companyId: x });
  assert.equal(taken.status, 409);
  assert.equal(taken.body.error.code, "OUTREACH_TAKEN");
  assert.doesNotMatch(JSON.stringify(taken.body), /Asha/);
  assert.equal((await call("GET", `placement/outreach/${made.x.id}`, "ravi")).status, 404);
  assert.equal((await call("POST", `placement/outreach/${made.x.id}`, "ravi", { revision: 1, status: "responded" })).status, 404);

  // Ravi converts Wave by hand.
  const wave = (await call("POST", "placement/outreach", "ravi", {
    companyId: w, status: "interested", channel: "meeting", recruiterName: "Meera", recruiterEmail: "meera@wave.in", requirements: "20 SDE interns",
  })).body.data;
  assert.deepEqual([wave.respondedOn, wave.interestedOn, wave.recruiterName, wave.requirements], [today, today, "Meera", "20 SDE interns"]);
  assert.equal((await call("POST", "placement/outreach", "ravi", { companyId: v, recruiterEmail: "not-an-email" })).status, 400);
  const conv = await call("POST", `placement/outreach/${wave.id}`, "ravi", { revision: 1, status: "converted" });
  assert.equal(conv.status, 200);
  assert.equal(conv.body.data.convertedOn, today);

  // Rejecting needs a reason; stale revisions are refused.
  assert.equal((await call("POST", `placement/outreach/${made.x.id}`, "asha", { revision: 1, status: "rejected" })).status, 400);
  const lost = await call("POST", `placement/outreach/${made.x.id}`, "asha", { revision: 1, status: "rejected", rejectionReason: "Hiring freeze", contacted: true });
  assert.equal(lost.status, 200);
  assert.equal(lost.body.data.rejectionReason, "Hiring freeze");
  assert.equal(lost.body.data.followUpOn, null);
  assert.ok(lost.body.data.activity.some((a) => a.kind === "contact"));
  assert.equal((await call("POST", `placement/outreach/${made.x.id}`, "asha", { revision: 1, notes: "late" })).status, 409);

  const zr = await call("POST", `placement/outreach/${made.z.id}`, "asha", { revision: 1, status: "responded", contacted: true, channel: "email", recruiterName: "Kiran", recruiterPhone: "99999" });
  assert.equal(zr.status, 200);
  assert.equal(zr.body.data.respondedOn, today);
  assert.ok(zr.body.data.activity.some((a) => a.kind === "contact" && a.channel === "email"));
  assert.ok(zr.body.data.activity.some((a) => a.kind === "recruiter"));

  // A drive for Yotta this cohort converts Asha's entry and credits its offers once per student.
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds) VALUES($1,'Yotta SDE',10,$2,$3,ARRAY['Interview']) RETURNING id`,
    [y, cohortLabel(year), String(year + 1)],
  )).rows[0].id;
  const studentRow = async (usn) => (await db.query(
    `INSERT INTO erp.students(enrollment_no,full_name,department_name,department_short_name,course_name,course_short_name,status,source_batch,source_hash)
     VALUES($1,$1,'Computer Science','CSE','Bachelor of Technology','BTECH','Studying',$2,'seed') RETURNING id`, [usn, String(year + 1)])).rows[0].id;
  for (const usn of ["U1", "U2"]) {
    const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [drive, await studentRow(usn)])).rows[0].id;
    await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,10,'accepted')", [reg]);
  }
  // A company that already had a drive cannot be logged as a new approach.
  await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,created_at) VALUES($1,'Vega',5,$2,$3,ARRAY['Interview'],now() - interval '3 days')`,
    [v, cohortLabel(year), String(year + 1)],
  );
  assert.equal((await call("POST", "placement/outreach", "ravi", { companyId: v })).body.error.code, "OUTREACH_ALREADY_HIRING");

  // A follow-up that fell due without contact is missed, even after it is moved.
  await db.query("UPDATE placement.outreach SET approached_on=$2 WHERE id=$1", [made.z.id, addDays(today, -10)]);
  await db.query(
    "INSERT INTO placement.outreach_activity(outreach_id,actor_id,kind,on_date,due_on) VALUES($1,$2,'follow_up',$3,$4)",
    [made.z.id, asha, addDays(today, -10), addDays(today, -1)],
  );

  // Asha's own page: her numbers only.
  const mine = (await call("GET", "placement/outreach", "asha")).body.data;
  assert.equal(mine.access, "standard");
  assert.deepEqual(mine.entries.map((e) => e.company).sort(), ["Xeno", "Yotta", "Zeta"]);
  assert.equal(mine.entries.find((e) => e.company === "Yotta").status, "converted");
  assert.equal(mine.summary.year.metrics.converted, 1);
  assert.equal(mine.summary.year.metrics.placed, 2);
  assert.equal(mine.summary.year.metrics.followUpsMissed, 1);
  assert.deepEqual([mine.summary.year.metrics.responded, mine.summary.year.metrics.interested, mine.summary.year.metrics.drives], [2, 1, 1]);
  assert.equal(mine.hiring[0].company, "Yotta");
  assert.equal(mine.hiring[0].packageLpa, 10);
  assert.ok(mine.companies.find((c) => c.id === w).taken);
  assert.ok(!mine.companies.find((c) => c.id === w).mine);
  assert.doesNotMatch(JSON.stringify(mine), /Ravi|ravi@x\.in/);

  // The Chief: targets, team view, leaderboard, drill-down.
  assert.equal((await call("POST", `placement/team/targets/${asha}`, "chief", { cohort: year, companies: 2, offers: 4, placed: 4 })).status, 200);
  const team = (await call("GET", "placement/team?period=year", "chief")).body.data;
  const a = team.officers.find((o) => o.id === asha), r = team.officers.find((o) => o.id === ravi);
  assert.deepEqual([a.metrics.approached, a.metrics.converted, a.metrics.rejected, a.metrics.placed], [3, 1, 1, 2]);
  assert.equal(a.ratio.value, 33.3);
  assert.equal(r.ratio.ranked, false);
  assert.equal(a.achievement.percent, 50);
  assert.deepEqual(team.leaderboard.ratio.map((e) => e.name), ["Asha"]);
  assert.deepEqual(team.leaderboard.converted.map((e) => [e.name, e.rank]), [["Asha", 1], ["Ravi", 1]]);
  assert.equal(team.department.converted, 2);
  assert.equal(team.department.placed, 2);
  const week = (await call("GET", "placement/team?period=week", "chief")).body.data;
  assert.equal(week.period.from, weekStart(today));
  // Monthly and weekly targets: kept with the year's, compared with that period's numbers.
  assert.equal(a.periodAchievement, null, "a year view has no period target");
  assert.equal(week.officers.find((o) => o.id === asha).periodAchievement, null, "no weekly target set yet");
  assert.equal((await call("POST", `placement/team/targets/${asha}`, "chief", { cohort: year, companies: 2, offers: 4, placed: 4,
    month: { companies: 2, offers: 0, placed: 0 }, week: { companies: 1, offers: 0, placed: 0 } })).status, 200);
  assert.equal((await call("POST", `placement/team/targets/${asha}`, "chief", { cohort: year, companies: 2, offers: 4, placed: 4, week: { companies: -1, offers: 0, placed: 0 } })).status, 400);
  const weekly = (await call("GET", "placement/team?period=week", "chief")).body.data.officers.find((o) => o.id === asha);
  assert.deepEqual([weekly.target.week, weekly.target.month], [{ companies: 1, offers: 0, placed: 0 }, { companies: 2, offers: 0, placed: 0 }]);
  assert.equal(weekly.periodAchievement.percent, Math.min(100, weekly.metrics.converted * 100));
  const monthly = (await call("GET", "placement/team?period=month", "chief")).body.data.officers.find((o) => o.id === asha);
  assert.equal(monthly.periodAchievement.percent, Math.min(100, (monthly.metrics.converted / 2) * 100));
  assert.equal((await call("GET", "placement/team?period=year", "chief")).body.data.officers.find((o) => o.id === asha).achievement.percent, 50, "the year's achievement is unchanged");
  const drill = (await call("GET", `placement/team/officers/${asha}`, "chief")).body.data;
  assert.equal(drill.entries.length, 3);
  assert.ok(drill.activity.length >= 5);
  assert.equal(drill.trend.length, 8);

  // The Chief can reassign; juniors cannot.
  assert.equal((await call("POST", `placement/outreach/${made.z.id}`, "asha", { revision: 2, officerId: ravi })).status, 403);
  assert.equal((await call("POST", `placement/outreach/${made.z.id}`, "chief", { revision: 2, officerId: ravi })).body.data.officerId, ravi);

  // Weekly report for this week: built in the background, analysis only for real officers.
  const started = await call("POST", "placement/team/reports", "chief", { weekStart: today });
  assert.equal(started.status, 202);
  let report;
  for (let i = 0; i < 100; i++) {
    report = (await call("GET", `placement/team/reports/${started.body.data.id}`, "chief")).body.data;
    if (report.status !== "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(report.status, "ready", JSON.stringify(report.error));
  assert.equal(report.weekStart, weekStart(today));
  assert.equal(report.data.officers.find((o) => o.id === asha).lost[0].reason, "Hiring freeze");
  assert.equal(report.analysis.officers.length, report.data.officers.length);
  assert.equal(report.analysis.overview, "Summary.");
  assert.equal(calls.length, 1);
  const list = (await call("GET", "placement/team/reports", "chief")).body.data;
  assert.equal(list.reports.length, 1);

  // Reminders: one bell notification per due follow-up, never repeated.
  await db.query("UPDATE placement.outreach SET follow_up_on=$2 WHERE id=$1", [made.z.id, today]);
  const remind = async () => {
    const c = await pool.connect();
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.sync_worker','on',true)");
    const n = (await c.query("SELECT placement.send_outreach_reminders($1) AS n", [today])).rows[0].n;
    await c.query("COMMIT");
    return n;
  };
  assert.equal(await remind(), 1);
  assert.equal(await remind(), 0);
  const bell = (await db.query("SELECT recipient, title, href FROM erp.notifications WHERE kind='outreach_follow_up'")).rows;
  assert.deepEqual(bell, [{ recipient: ravi, title: "Follow up with Zeta", href: "/placement/outreach" }]);

  // FRIDAY: the Chief sees every officer's outreach, a junior only their own.
  const friday = async (who, sql) => {
    const r = await app.inject({ method: "POST", url: "/api/v1/placement/friday/query", headers: { authorization: `Bearer ${who}` }, payload: { sql } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().data.rows;
  };
  const allOutreach = await friday("chief", "SELECT officer, company, status FROM outreach ORDER BY company");
  assert.deepEqual(allOutreach.map((o) => o.company), ["Wave", "Xeno", "Yotta", "Zeta"]);
  assert.ok(allOutreach.some((o) => o.officer === "Asha") && allOutreach.some((o) => o.officer === "Ravi"));
  assert.deepEqual((await friday("asha", "SELECT company FROM outreach ORDER BY company")).map((o) => o.company), ["Xeno", "Yotta"]);
  assert.deepEqual((await friday("asha", "SELECT name FROM officers")).map((o) => o.name), ["Asha"]);
  assert.equal((await friday("asha", "SELECT count(*)::int AS n FROM team_reports"))[0].n, 0);
  assert.ok((await friday("chief", "SELECT count(*)::int AS n FROM team_reports"))[0].n >= 1);
  assert.equal((await friday("chief", "SELECT count(*)::int AS n FROM officer_targets"))[0].n, 1);

  // Hidden accounts (internal testing logins) disappear from every list.
  await db.query("UPDATE placement.officers SET hidden = true WHERE user_id = $1", [chief]);
  const hiddenTeam = (await call("GET", "placement/team?period=year", "chief")).body.data;
  assert.ok(!hiddenTeam.officers.some((o) => o.id === chief));
  assert.ok(hiddenTeam.officers.some((o) => o.id === asha));
  assert.ok(!(await friday("chief", "SELECT name FROM officers")).some((o) => o.name === "Chief"));
  assert.equal((await call("GET", "placement/outreach", "chief")).body.data.me.name, "Chief");

  // Mistakes: the owner may remove an entry on the day it was logged.
  assert.equal((await call("POST", `placement/outreach/${made.y.id}/delete`, "ravi", {})).status, 404);
  assert.equal((await call("POST", `placement/outreach/${made.y.id}/delete`, "asha", {})).status, 200);
});
