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
  };
  await add("U1", 1.5, "M");
  await add("U2", 7.9, "F");
  await add("U3", 9.1, null);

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
  // Students and signed-out users cannot use it.
  assert.equal((await ask("student", "SELECT 1")).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/placement/friday/query", payload: { sql: "SELECT 1" } })).statusCode, 401);
});
