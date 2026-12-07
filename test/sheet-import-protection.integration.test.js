import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { testDatabase } from "./helpers/database.js";
import { HEADERS } from "../src/modules/imports/csv.js";
import { importStudents } from "../src/modules/imports/importer.js";

const csv = (rows) =>
  Readable.from([
    [HEADERS.join(","), ...rows.map((r) => HEADERS.map((h) => r[h] ?? "").join(","))].join("\n"),
  ]);
const row = (usn, extra = {}) => ({
  enrollmentNo: usn, studentFullName: `Student ${usn}`, departmentShortName: "CSE",
  cgpa: "7.1", currentBacklog: "2", totalBacklog: "3", email: `${usn.toLowerCase()}@dsu.edu.in`,
  phoneStudent1: "9000000001", fatherName: "Parent", ...extra,
});

async function run(db, batch, rows, options) {
  await db.query("BEGIN");
  const summary = await importStudents(db, csv(rows), batch, null, options);
  await db.query("COMMIT");
  return summary;
}
async function state(db, usn) {
  const { rows } = await db.query(
    `SELECT s.source_batch,s.full_name,s.sheet_synced_at IS NOT NULL synced,a.cgpa::text,a.current_backlog,a.total_backlog,c.details
       FROM erp.students s JOIN erp.academics a ON a.student_id=s.id JOIN erp.contacts c ON c.student_id=s.id WHERE s.enrollment_no=$1`,
    [usn],
  );
  return rows[0];
}

test("ERP import keeps placement-sheet values until an operator replaces them", async () => {
  const { db } = await testDatabase();
  const q = { query: (sql, values) => db.query(sql, values) };
  await run(q, "2027", [row("1SHEET01"), row("1PLAIN01")]);

  // The placement-cell sheet moved the student to 2026 and updated grades and contacts.
  await db.query(`UPDATE erp.students SET source_batch='2026',sheet_synced_at=now() WHERE enrollment_no='1SHEET01'`);
  await db.query(`UPDATE erp.academics SET cgpa=8.4,current_backlog=0,total_backlog=1
                    WHERE student_id=(SELECT id FROM erp.students WHERE enrollment_no='1SHEET01')`);
  await db.query(`UPDATE erp.contacts SET details=details||'{"email":"new@gmail.com","phoneStudent1":"9888888888"}'
                    WHERE student_id=(SELECT id FROM erp.students WHERE enrollment_no='1SHEET01')`);

  // Re-running an older ERP export with a changed row: sheet fields stay, the rest updates.
  const summary = await run(q, "2027", [
    row("1SHEET01", { studentFullName: "Renamed Student", attendance: "", fatherName: "Guardian" }),
    row("1PLAIN01", { cgpa: "6.9" }),
  ]);
  assert.equal(summary.sheetProtected, 1);
  const kept = await state(db, "1SHEET01");
  assert.equal(kept.source_batch, "2026");
  assert.equal(kept.full_name, "Renamed Student");
  assert.equal(kept.cgpa, "8.4");
  assert.equal(kept.current_backlog, 0);
  assert.equal(kept.total_backlog, 1);
  assert.equal(kept.details.email, "new@gmail.com");
  assert.equal(kept.details.phoneStudent1, "9888888888");
  assert.equal(kept.details.fatherName, "Guardian");
  assert.equal(kept.synced, true);
  // Students the sheet never touched still take every ERP value.
  const plain = await state(db, "1PLAIN01");
  assert.equal(plain.cgpa, "6.9");
  assert.equal(plain.source_batch, "2027");

  // The operator flag hands the fields back to the ERP export, even for an unchanged row.
  const replaced = await run(q, "2027", [
    row("1SHEET01", { studentFullName: "Renamed Student", attendance: "", fatherName: "Guardian" }),
  ], { replaceSheetValues: true });
  assert.equal(replaced.updated, 1);
  const back = await state(db, "1SHEET01");
  assert.equal(back.source_batch, "2027");
  assert.equal(back.cgpa, "7.1");
  assert.equal(back.current_backlog, 2);
  assert.equal(back.details.email, "1sheet01@dsu.edu.in");
  assert.equal(back.synced, false);
  await db.close();
});
