import test from "node:test";
import assert from "node:assert/strict";
import { testDatabase } from "./helpers/database.js";
import { DATASETS } from "../src/modules/documents/datasets.js";

// The placement rate is eligible students placed / placement-eligible students,
// the officer Home's figure, in the placement report (FRIDAY's answers, Insights,
// Reports) and in FRIDAY's documents alike. An ineligible student with an offer
// counts as placed but never enters the rate.
test("placement rate is measured against eligible students everywhere", { timeout: 120000 }, async () => {
  const { db } = await testDatabase();
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    "INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds) VALUES($1,'Engineer',6,'2025-26','2026',ARRAY['Interview']) RETURNING id",
    [company])).rows[0].id;
  const add = async (usn, dept, cgpa, placed) => {
    const id = (await db.query(
      "INSERT INTO erp.students(enrollment_no,full_name,department_short_name,department_name,source_batch,source_hash) VALUES($1,$2,$3,$3,'2026','h') RETURNING id",
      [usn, `Student ${usn}`, dept])).rows[0].id;
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,$2,0)", [id, cgpa]);
    if (placed) {
      const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [drive, id])).rows[0].id;
      await db.query("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,6,'offered')", [reg]);
    }
  };
  await add("A1", "CSE", 9, true); // eligible, placed
  await add("B1", "CSE", 8, false); // eligible, unplaced
  await add("C1", "CSE", 6, true); // not eligible (below 6.75), placed
  await add("D1", "ME", 7.5, true); // eligible, placed
  await add("E1", "ME", 5, false); // not eligible, unplaced

  // 5 students, 3 eligible, 3 placed, 2 of them eligible: 2 / 3 = 66.67%, not 3 / 5.
  const report = (await db.query("SELECT placement.report($1::jsonb) AS r", [JSON.stringify({ batch: "2026" })])).rows[0].r;
  const s = report.summary;
  assert.deepEqual([s.students, s.eligible, s.placed, s.eligible_placed, s.eligible_unplaced], [5, 3, 3, 2, 1]);
  assert.equal(Number(s.placement_percentage), 66.67);
  assert.equal(Number(s.overall_percentage), 60);
  const dept = Object.fromEntries(report.departments.map((d) => [d.department, d]));
  assert.deepEqual([dept.CSE.total, dept.CSE.eligible, dept.CSE.placed, dept.CSE.eligible_placed, Number(dept.CSE.placement_percentage)], [3, 2, 2, 1, 50]);
  assert.deepEqual([dept.ME.eligible, dept.ME.eligible_placed, Number(dept.ME.placement_percentage)], [1, 1, 100]);

  // FRIDAY's document datasets quote the same rate.
  const summary = (await db.query(DATASETS.summary.sql, ["2026"])).rows[0];
  assert.deepEqual([Number(summary.registered), Number(summary.eligible), Number(summary.placed), Number(summary.placed_eligible)], [5, 3, 3, 2]);
  assert.equal(Number(summary.placement_rate), 66.67);
  const branches = Object.fromEntries((await db.query(DATASETS.branch_status.sql, ["2026"])).rows.map((r) => [r.branch, r]));
  assert.equal(Number(branches.Total.placed_pct), 66.67);
  assert.equal(Number(branches.CSE.placed_pct), 50);
  assert.equal(Number(branches.CSE.placed_eligible), 1);
});
