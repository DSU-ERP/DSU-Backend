import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { cleanFridaySql } from "../src/modules/portal/friday-query.js";

test("cleanFridaySql accepts one SELECT/WITH and rejects everything else", () => {
  assert.equal(cleanFridaySql("  SELECT 1;  "), "SELECT 1");
  assert.equal(cleanFridaySql("with x as (select 1) select * from x"), "with x as (select 1) select * from x");
  for (const bad of ["", "DELETE FROM friday.students", "select 1; drop table x", "update x set y=1", "  ;"])
    assert.throws(() => cleanFridaySql(bad), (e) => e.statusCode === 400, bad);
});

test("FRIDAY query runs read-only over the friday views for officers only", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [full, standard, student]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);
  const add = async (usn, cgpa, gender) => {
    const { rows } = await db.query(
      "INSERT INTO erp.students(enrollment_no,full_name,department_short_name,source_batch,source_hash) VALUES($1,$2,'CSE','2026','h') RETURNING id",
      [usn, `Student ${usn}`],
    );
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,fees_paid) VALUES($1,$2,0,5000)", [rows[0].id, cgpa]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [rows[0].id, { gender, phoneStudent1: "9000000000" }]);
    return rows[0].id;
  };
  const u1 = await add("U1", 1.5, "M");
  const u2 = await add("U2", 7.9, "F");
  const u3 = await add("U3", 9.1, null);

  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { full, standard, student }[token] }),
  });
  t.after(() => app.close());
  const ask = (who, sql) =>
    app.inject({ method: "POST", url: "/api/v1/placement/friday/query", headers: { authorization: `Bearer ${who}` }, payload: { sql } });

  // Both officer roles can ask; a CGPA ceiling, gender and contact fields all work.
  for (const who of ["full", "standard"]) {
    const res = await ask(who, "SELECT usn, name, cgpa, gender, phone FROM students WHERE batch='2026' AND department='CSE' AND cgpa < 2 ORDER BY usn");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json().data;
    assert.deepEqual(body.columns, ["usn", "name", "cgpa", "gender", "phone"]);
    assert.equal(body.rowCount, 1);
    assert.equal(body.rows[0].usn, "U1");
    assert.equal(body.rows[0].gender, "male");
    assert.equal(body.truncated, false);
  }
  const other = (await ask("full", "SELECT usn FROM friday.students WHERE gender IS NULL")).json().data;
  assert.deepEqual(other.rows.map((r) => r.usn), ["U3"]);
  const categories = (await ask("full", "SELECT cgpa_category, count(*)::int n FROM students GROUP BY 1 ORDER BY 1")).json().data;
  assert.deepEqual(categories.rows, [{ cgpa_category: "advanced", n: 1 }, { cgpa_category: "medium", n: 1 }, { cgpa_category: "needs-improvement", n: 1 }]);

  // Base tables, fees, auth data and writes are out of reach.
  for (const sql of ["SELECT * FROM erp.academics", "SELECT fees_paid FROM students", "SELECT * FROM auth.users",
    "SELECT * FROM placement.officers", "WITH d AS (DELETE FROM placement.companies RETURNING 1) SELECT * FROM d"]) {
    const res = await ask("full", sql);
    assert.equal(res.statusCode, 400, sql);
  }
  assert.equal((await ask("full", "DROP TABLE erp.students")).statusCode, 400);
  assert.equal((await db.query("SELECT count(*)::int n FROM erp.students")).rows[0].n, 3);
  // Row cap.
  const many = (await ask("full", "SELECT g FROM generate_series(1,500) g")).json().data;
  assert.equal(many.rowCount, 200);
  assert.equal(many.truncated, true);
  // The students list filters by gender (as FRIDAY's find_students calls it).
  const list = async (gender) => app.inject({ method: "GET", url: `/api/v1/placement/students?batch=2026&gender=${gender}&sort=usn&direction=asc&limit=10`, headers: { authorization: "Bearer full" } });
  for (const [gender, usns] of [["other", ["U3"]], ["male", ["U1"]], ["female", ["U2"]]]) {
    const res = await list(gender);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data.rows.map((r) => r.usn), usns, gender);
    assert.equal(res.json().data.pagination.total, usns.length);
  }
  assert.equal((await list("x")).statusCode, 400);
  // Skills and platform views follow the officer profile page's visibility rules.
  const profile = (id, consent, visibility) => db.query(
    "INSERT INTO student.skill_profiles(student_id,onboarding_version,onboarding_completed_at,identity_confirmed_at,consent_version,consented_at,visibility) VALUES($1,2,now(),now(),$2,now(),$3)",
    [id, consent, visibility]);
  await profile(u2, 1, { platforms: true, projects: true, activity: true, summary: true });
  await profile(u3, 1, { platforms: false, projects: false, activity: true, summary: true });
  await profile(u1, null, {});
  const account = async (id, platform, handle, visible = true) => (await db.query(
    `INSERT INTO student.platform_accounts(student_id,platform,state,handle,profile_url,auth_method,ownership,visible,sync_status,last_synced_at,sync_error)
     VALUES($1,$2,'linked',$3,'https://example.com/'||$3,'public_api','platform_verified',$4,'completed',now(),'secret provider detail') RETURNING id`,
    [id, platform, handle, visible])).rows[0].id;
  const metric = (acc, id, platform, key, value) => db.query(
    "INSERT INTO student.platform_metrics(account_id,metric,student_id,platform,value,verification,method) VALUES($1,$2,$3,$4,$5,'platform_verified','test')",
    [acc, key, id, platform, JSON.stringify(value)]);
  const gh2 = await account(u2, "github", "u2-gh");
  for (const [key, value] of [["repos.public", 12], ["languages.top", [{ language: "Python", bytes: 900, share: 90 }, { language: "Go", bytes: 100, share: 10 }]],
    ["contributions.total_12m", 340], ["activity.current_streak", 5], ["activity.calendar", { days: [{ date: "2026-12-01", count: 3 }] }],
    ["contributions.lines_added_52w", { value: 5000, counted: 2, eligible: 2, pending: 0 }]])
    await metric(gh2, u2, "github", key, value);
  for (let i = 1; i <= 8; i++)
    await db.query(
      "INSERT INTO student.github_repositories(account_id,repo_id,student_id,full_name,name,url,primary_language,stars,recommendation_score) VALUES($1,$2,$3,$4,$5,$6,'Python',$7,$7)",
      [gh2, i, u2, `u2-gh/repo${i}`, `repo${i}`, `https://github.com/u2-gh/repo${i}`, i]);
  await db.query("INSERT INTO student.featured_projects(student_id,position,account_id,repo_id) VALUES($1,1,$2,1)", [u2, gh2]);
  const lc2 = await account(u2, "leetcode", "u2-lc");
  await metric(lc2, u2, "leetcode", "problems.solved", 420);
  await metric(lc2, u2, "leetcode", "problems.hard", 40);
  const hidden = await account(u2, "kaggle", "u2-kaggle", false);
  await metric(hidden, u2, "kaggle", "competitions", 3);
  await db.query(
    "INSERT INTO student.platform_credentials(account_id,kind,key_id,access_cipher) VALUES($1,'github_user_token','k1','ciphertext')", [gh2]);
  await db.query(
    "INSERT INTO student.oauth_states(state_hash,user_id,student_id,verifier_cipher,expires_at) VALUES($1,$2,$3,'cipher',now()+interval '1 hour')",
    ["s".repeat(40), student, u2]);
  // U3 shares activity only: platforms and projects are hidden.
  const gh3 = await account(u3, "github", "u3-gh");
  await metric(gh3, u3, "github", "repos.public", 99);
  await metric(gh3, u3, "github", "contributions.total_12m", 150);
  await db.query(
    "INSERT INTO student.github_repositories(account_id,repo_id,student_id,full_name,name,url) VALUES($1,100,$2,'u3-gh/secret','secret','https://github.com/u3-gh/secret')",
    [gh3, u3]);
  // U1 has not consented (onboarding unfinished): only platform and state.
  const gh1 = await account(u1, "github", "u1-gh");
  await metric(gh1, u1, "github", "contributions.total_12m", 999);

  for (const who of ["full", "standard"]) {
    const res = await ask(who, `SELECT s.usn, g.handle, g.contributions_12m, g.public_repos, g.top_languages, g.lines_added_52w
      FROM github_stats g JOIN students s ON s.id=g.student_id
      WHERE s.batch='2026' AND s.department='CSE' AND g.contributions_12m>100 ORDER BY s.usn`);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().data.rows, [
      { usn: "U2", handle: "u2-gh", contributions_12m: 340, public_repos: 12, top_languages: ["Python", "Go"], lines_added_52w: 5000 },
      { usn: "U3", handle: null, contributions_12m: 150, public_repos: null, top_languages: [], lines_added_52w: null },
    ]);
  }
  const rows = async (sql) => {
    const res = await ask("standard", sql);
    assert.equal(res.statusCode, 200, `${sql}\n${res.body}`);
    return res.json().data.rows;
  };
  assert.deepEqual(await rows(`SELECT s.usn, k.skill_status, k.consented, k.shares_platforms, k.shares_projects, k.shares_activity
    FROM skill_profiles k JOIN students s ON s.id=k.student_id ORDER BY s.usn`), [
    { usn: "U1", skill_status: "incomplete", consented: false, shares_platforms: true, shares_projects: true, shares_activity: true },
    { usn: "U2", skill_status: "incomplete", consented: true, shares_platforms: true, shares_projects: true, shares_activity: true },
    { usn: "U3", skill_status: "incomplete", consented: true, shares_platforms: false, shares_projects: false, shares_activity: true },
  ]);
  // Hidden accounts are absent; unshared accounts show only platform and state.
  assert.deepEqual(await rows(`SELECT s.usn, a.platform, a.state, a.details_shared, a.handle, a.profile_url, a.sync_status
    FROM platform_accounts a JOIN students s ON s.id=a.student_id ORDER BY s.usn, a.platform`), [
    { usn: "U1", platform: "github", state: "linked", details_shared: false, handle: null, profile_url: null, sync_status: null },
    { usn: "U2", platform: "github", state: "linked", details_shared: true, handle: "u2-gh", profile_url: "https://example.com/u2-gh", sync_status: "completed" },
    { usn: "U2", platform: "leetcode", state: "linked", details_shared: true, handle: "u2-lc", profile_url: "https://example.com/u2-lc", sync_status: "completed" },
    { usn: "U3", platform: "github", state: "linked", details_shared: false, handle: null, profile_url: null, sync_status: null },
  ]);
  assert.deepEqual(await rows(`SELECT s.usn, m.platform, m.metric, m.section, m.value_number
    FROM platform_metrics m JOIN students s ON s.id=m.student_id ORDER BY s.usn, m.platform, m.metric`), [
    { usn: "U2", platform: "github", metric: "activity.current_streak", section: "activity", value_number: 5 },
    { usn: "U2", platform: "github", metric: "contributions.lines_added_52w", section: "activity", value_number: 5000 },
    { usn: "U2", platform: "github", metric: "contributions.total_12m", section: "activity", value_number: 340 },
    { usn: "U2", platform: "github", metric: "languages.top", section: "platforms", value_number: null },
    { usn: "U2", platform: "github", metric: "repos.public", section: "platforms", value_number: 12 },
    { usn: "U2", platform: "leetcode", metric: "problems.hard", section: "platforms", value_number: 40 },
    { usn: "U2", platform: "leetcode", metric: "problems.solved", section: "platforms", value_number: 420 },
    { usn: "U3", platform: "github", metric: "contributions.total_12m", section: "activity", value_number: 150 },
  ]);
  assert.deepEqual(await rows("SELECT label FROM platform_metrics WHERE metric='repos.public'"), [{ label: "Public repositories" }]);
  assert.deepEqual(await rows(`SELECT s.usn, l.problems_solved, l.hard_solved FROM leetcode_stats l JOIN students s ON s.id=l.student_id
    ORDER BY l.problems_solved DESC`), [{ usn: "U2", problems_solved: 420, hard_solved: 40 }]);
  // Projects: only what the profile page shows (top 6 plus featured), never URLs or U3's hidden repos.
  const projects = await rows("SELECT student_id, name, list_position, featured_position FROM github_projects ORDER BY name");
  assert.ok(projects.every((p) => p.student_id === u2));
  assert.deepEqual(projects.map((p) => [p.name, p.list_position, p.featured_position]), [
    ["repo1", null, 1], ["repo3", 6, null], ["repo4", 5, null], ["repo5", 4, null], ["repo6", 3, null], ["repo7", 2, null], ["repo8", 1, null],
  ]);
  for (const sql of ["SELECT url FROM github_projects", "SELECT sync_error FROM platform_accounts", "SELECT * FROM student.platform_accounts",
    "SELECT * FROM student.platform_credentials", "SELECT * FROM student.oauth_states", "SELECT * FROM student.platform_snapshots",
    "SELECT * FROM student.platform_metrics", "SELECT * FROM student.github_repositories", "SELECT * FROM student.skill_profiles"]) {
    const res = await ask("full", sql);
    assert.equal(res.statusCode, 400, sql);
  }
  const everything = JSON.stringify(await rows(`SELECT (SELECT json_agg(a) FROM platform_accounts a) a, (SELECT json_agg(m) FROM platform_metrics m) m,
    (SELECT json_agg(p) FROM github_projects p) p, (SELECT json_agg(g) FROM github_stats g) g`));
  for (const secret of ["ciphertext", "secret provider detail", "u2-kaggle", "2026-12-01", "u1-gh", "u3-gh", "https://github.com"])
    assert.ok(!everything.includes(secret), secret);

  // The query cannot leave the FRIDAY role (security audit 2026-12-12): role
  // switches are refused inside the sandbox function, directly or nested.
  for (const sql of [
    "SELECT set_config('role', 'dsu_api', true) AS r",
    "SELECT set_config('role', 'dsu_api', false) AS r, (SELECT count(*) FROM erp.academics) n",
    "SELECT query_to_xml('SET ROLE dsu_api', false, false, '') AS x",
    "SELECT query_to_xml('SELECT * FROM erp.academics', false, false, '') AS x",
    "SELECT query_to_xml('select set_config(''role'',''dsu_api'',true)', false, false, '') AS x",
    "SELECT * FROM friday_exec.viewers",
    "SELECT r FROM friday_exec.run_safe('SELECT 1', 5) r",
  ]) {
    const res = await ask("full", sql);
    assert.equal(res.statusCode, 400, `${sql}\n${res.body}`);
  }
  // Forging the officer identity changes nothing: the views read the viewer row.
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Synthetic Outreach Co') RETURNING id")).rows[0].id;
  await db.query("INSERT INTO placement.outreach(company_id, officer_id, cohort_year, approached_on) VALUES($1,$2,2026,current_date)", [company, full]);
  const forged = await ask("standard", `SELECT o.company, set_config('app.user_id', '${full}', true) AS a,
    set_config('request.jwt.claims', '{"sub":"${full}"}', true) AS b FROM outreach o`);
  assert.equal(forged.statusCode, 200, forged.body);
  assert.equal(forged.json().data.rowCount, 0);
  const forged2 = await ask("standard", `WITH f AS (SELECT set_config('app.user_id', '${full}', true)) SELECT o.company FROM f, outreach o`);
  assert.equal(forged2.json().data?.rowCount ?? 0, 0);
  assert.equal((await ask("full", "SELECT company FROM outreach")).json().data.rowCount, 1);
  assert.equal((await ask("standard", "SELECT name FROM officers")).json().data.rowCount, 1);

  // Students and signed-out users cannot use it.
  assert.equal((await ask("student", "SELECT 1")).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/placement/friday/query", payload: { sql: "SELECT 1" } })).statusCode, 401);
});
