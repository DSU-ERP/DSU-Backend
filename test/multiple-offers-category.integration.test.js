import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";

test("multiple offers: filter students by an active offer's category", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (lpa) => (await db.query(
    "INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds) VALUES($1,$2,$3,'2025-26','2026',ARRAY['Interview']) RETURNING id",
    [company, `Role ${lpa}`, lpa],
  )).rows[0].id;
  const student = async (usn) => (await db.query(
    `INSERT INTO erp.students(enrollment_no,full_name,department_name,department_short_name,course_name,course_short_name,status,source_batch,source_hash)
     VALUES($1,$1,'Computer Science','CSE','Bachelor of Technology','BTECH','Studying','2026','seed') RETURNING id`, [usn])).rows[0].id;
  const offer = async (studentId, driveId, lpa, status = "accepted") => {
    const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [driveId, studentId])).rows[0].id;
    await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,$2,$3)", [reg, lpa, status]);
  };
  const [low, mid, high] = [await drive(4), await drive(9), await drive(30)];
  const a = await student("A1"), b = await student("B1");
  await offer(a, low, 4); await offer(a, high, 30);          // regular + mega
  await offer(b, low, 4); await offer(b, mid, 9, "declined"); // regular + (declined) other category

  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async () => ({ id: officer }),
  });
  t.after(() => app.close());
  const usns = async (q) => {
    const r = await app.inject({ method: "GET", url: `/api/v1/placement/multiple-offers${q}`, headers: { authorization: "Bearer x" } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().data.rows.map((row) => row.usn).sort();
  };
  assert.deepEqual(await usns(""), ["A1", "B1"]);
  assert.deepEqual(await usns("?package=regular"), ["A1", "B1"]);
  assert.deepEqual(await usns("?package=mega"), ["A1"]);
  // A declined offer does not make a student match its category.
  const declinedCategory = (await db.query("SELECT placement.package_category(9) AS c")).rows[0].c;
  assert.deepEqual(await usns(`?package=${declinedCategory}`), declinedCategory === "regular" ? ["A1", "B1"] : []);
  // The full history is still listed for a matching student.
  const r = await app.inject({ method: "GET", url: "/api/v1/placement/multiple-offers?package=mega", headers: { authorization: "Bearer x" } });
  assert.equal(r.json().data.rows[0].history.length, 2);
});
