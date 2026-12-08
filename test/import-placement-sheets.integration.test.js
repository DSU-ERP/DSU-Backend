import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { testDatabase } from "./helpers/database.js";
import { parseArgs, run } from "../scripts/import-placement-sheets.js";
import { companyKey, discoverSheets, internshipLpa } from "../src/modules/imports/placementSheets.js";

// Synthetic sheets only: fake names, USNs and contacts.
const FIXTURES = fileURLToPath(new URL("./fixtures/placement-sheets/", import.meta.url));
const quiet = () => {};

async function seed(db) {
  const student = async (usn, batch, dept, academics, details) => {
    const { rows } = await db.query(
      `INSERT INTO erp.students(enrollment_no,full_name,department_name,department_short_name,course_name,course_short_name,status,source_batch,source_hash)
       VALUES($1,$2,$3,$4,'Bachelor of Technology','BTECH','Studying',$5,'seed') RETURNING id`,
      [usn, `Seed ${usn}`, dept[0], dept[1], batch],
    );
    await db.query("INSERT INTO erp.academics(student_id,cgpa,total_backlog,current_backlog) VALUES($1,$2,$3,$4)", [rows[0].id, ...academics]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [rows[0].id, JSON.stringify(details)]);
    return rows[0].id;
  };
  const CSE = ["Computer Science and Engineering", "CSE"], ISE = ["Information Science and Engineering", "ISE"];
  await student("1DS22CS001", "2027", CSE, [7.0, 0, 0], { email: "1ds22cs001@dsu.edu.in", phoneStudent1: "9000000001", fatherName: "Parent" });
  await student("1DS22CS002", "2026", CSE, [6.0, 3, 2], { email: "old@example.net" });
  const is3 = await student("1DS22IS003", "2026", ISE, [7.7, 0, 0], { email: "1ds22is003@dsu.edu.in", phoneStudent1: "9111111111" });
  await student("1DS23CS004", "2027", CSE, [8.0, 0, 0], { email: "1ds23cs004@dsu.edu.in" });
  await student("1DS21ME099", "2025", ["Mechanical Engineering", "ME"], [6.0, 0, 0], { email: "x@dsu.edu.in" });
  // Companies the officers already created, spelled differently from the sheets.
  for (const name of ["Skillovilla", "MuSigma", "KPMG ServiceNow"]) await db.query("INSERT INTO placement.companies(name) VALUES($1)", [name]);
  // An officer-run drive with an offer for 1DS22IS003 at Acme Systems (12 LPA).
  const acme = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme Systems') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status) VALUES($1,'Acme Systems SDE',12,'2025-26','2026',ARRAY['Interview'],'completed') RETURNING id`,
    [acme])).rows[0].id;
  const reg = (await db.query("INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') RETURNING id", [drive, is3])).rows[0].id;
  await db.query("INSERT INTO placement.offers(registration_id,package_lpa) VALUES($1,12)", [reg]);
}

async function snapshot(db) {
  const tables = ["erp.students", "erp.academics", "erp.contacts", "erp.import_runs", "placement.companies", "placement.drives", "placement.registrations", "placement.offers", "placement.events"];
  const out = {};
  for (const t of tables) out[t] = (await db.query(`SELECT md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) h,count(*)::int n FROM ${t} x`)).rows[0];
  return out;
}
const student = async (db, usn) => (await db.query(
  `SELECT s.source_batch,s.sheet_synced_at IS NOT NULL synced,s.department_short_name dept,a.cgpa::float cgpa,a.total_backlog tb,a.current_backlog cb,c.details
     FROM erp.students s JOIN erp.academics a ON a.student_id=s.id JOIN erp.contacts c ON c.student_id=s.id WHERE s.enrollment_no=$1`, [usn])).rows[0];
const offers = async (db) => (await db.query(
  `SELECT s.enrollment_no usn,c.name company,d.title,d.employment_type,d.published,d.status drive_status,r.status reg,o.status offer,o.package_lpa::float lpa
     FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id JOIN placement.drives d ON d.id=r.drive_id
     JOIN placement.companies c ON c.id=d.company_id JOIN erp.students s ON s.id=r.student_id ORDER BY 1,3`)).rows;

test("company key ignores case, spaces and punctuation only", () => {
  assert.equal(companyKey("SKILLO VILLA"), companyKey("Skillovilla"));
  assert.equal(companyKey("MU Sigma"), companyKey("MuSigma"));
  assert.equal(companyKey("KPMG Service NOW"), companyKey("KPMG ServiceNow"));
  assert.equal(companyKey("Zeta Corp."), companyKey("ZETA CORP"));
  assert.notEqual(companyKey("Acme Systems"), companyKey("Acme"));
  assert.equal(internshipLpa(25000), 3);
  assert.equal(internshipLpa(15000), 1.8);
  assert.equal(internshipLpa(12345), 1.48);
});

test("missing sheets and bad arguments fail with a clear message", () => {
  assert.throws(() => discoverSheets(FIXTURES, ["2026", "2028"]), /Missing required sheet\(s\): students 2028.*placed 2028/);
  assert.throws(() => parseArgs(["--dir"]), /needs a value/);
  assert.throws(() => parseArgs(["--placed", "2026"]), /<batch>=<file>/);
  assert.throws(() => parseArgs([]), /Usage/);
  const files = discoverSheets(FIXTURES, ["2026", "2027"]);
  assert.equal(files.interns["2027"], undefined);
  assert.match(files.interns["2026"], /Internship offer/);
});

test("placement-cell sheets: dry run, apply, idempotent re-run, officer offers kept", async () => {
  const { db } = await testDatabase();
  const client = { query: (sql, values) => db.query(sql, values) };
  await seed(db);
  const out = mkdtempSync(join(tmpdir(), "sheet-import-"));
  try {
    const notices = async () => (await db.query("SELECT count(*)::int n FROM erp.notifications")).rows[0].n;
    const seededNotices = await notices(); // the officer's seeded offer announced itself
    // ---- Dry run changes nothing and writes no report.
    const before = await snapshot(db);
    const dry = await run(client, parseArgs(["--dir", FIXTURES, "--report", join(out, "dry.json")]), quiet);
    assert.deepEqual(await snapshot(db), before);
    assert.equal(dry.report, null);
    assert.deepEqual(readdirSync(out), []);
    assert.equal(dry.summary.students["2026"].added, 1);
    assert.equal((await db.query("SELECT tgenabled FROM pg_trigger WHERE tgname='offer_notice'")).rows[0].tgenabled, "O");

    // ---- Apply.
    const report = join(out, "run1.json");
    const first = await run(client, parseArgs(["--dir", FIXTURES, "--apply", "--report", report]), quiet);
    const s26 = first.summary.students["2026"], s27 = first.summary.students["2027"];
    assert.deepEqual([s26.rows, s26.matched, s26.moved, s26.added, s26.skipped], [5, 3, 1, 1, 1]);
    assert.deepEqual([s27.matched, s27.added, s27.skipped], [1, 0, 1]);
    assert.equal(first.summary.sheetSynced, 5);
    assert.deepEqual(first.unresolved.conflictingDuplicates, ["2027:1DS23CS005"]);
    assert.deepEqual(first.unresolved.notAddedNoNameOrDepartment, ["2026:1DS22ZZ010"]);
    assert.deepEqual(first.unresolved.notFoundForOffer, ["2026:1NOTEXIST1"]);
    assert.deepEqual(first.unresolved.invalidPackage, ["2026:1DS22CS002"]);

    const a = await student(db, "1DS22CS001");
    assert.equal(a.source_batch, "2026");
    assert.equal(a.synced, true);
    assert.deepEqual([a.cgpa, a.tb, a.cb], [8.25, 1, 0]);
    // The official college email stays; the sheet's email is stored beside it.
    assert.equal(a.details.email, "1ds22cs001@dsu.edu.in");
    assert.equal(a.details.personalEmail, "asha.test@example.com");
    assert.equal(a.details.phoneStudent1, "9000000001");
    assert.equal(a.details.fatherName, "Parent");
    const b = await student(db, "1DS22CS002");
    assert.equal(b.details.email, "bharat.new@example.org");
    assert.deepEqual([b.cgpa, b.tb, b.cb], [7.5, 3, 2]); // blank sheet backlogs keep the stored ones
    const c = await student(db, "1DS22IS003");
    assert.deepEqual([c.cgpa, c.tb, c.cb], [7.7, 2, 1]); // CGPA 11 in the sheet is ignored
    assert.deepEqual(c.details, { email: "1ds22is003@dsu.edu.in", phoneStudent1: "9111111111" });
    const added = await student(db, "1DS22CS009");
    assert.deepEqual([added.source_batch, added.dept, added.synced, added.cgpa], ["2026", "CSE", true, 6.9]);
    assert.equal(added.details.email, "dev.synthetic@example.com");
    assert.equal((await student(db, "1DS21ME099")).synced, false);
    assert.equal((await db.query("SELECT count(*)::int n FROM erp.students WHERE enrollment_no IN ('1DS22ZZ010','1DS23CS005')")).rows[0].n, 0);

    // Companies are matched ignoring case/spaces/punctuation: only Zeta Corp is new
    // (Foo Widgets has no known student, so neither company nor drive is created).
    assert.equal(first.summary.newCompanies, 1);
    assert.deepEqual((await db.query("SELECT name FROM placement.companies ORDER BY name")).rows.map((r) => r.name),
      ["Acme Systems", "KPMG ServiceNow", "MuSigma", "Skillovilla", "Zeta Corp"]);

    const got = await offers(db);
    const pick = (usn, type) => got.filter((o) => o.usn === usn && (type ? o.employment_type === type : true));
    assert.deepEqual(pick("1DS22CS001", "full-time").map((o) => [o.company, o.title, o.lpa, o.reg, o.offer, o.published, o.drive_status]),
      [["Skillovilla", "Skillovilla · 6.5 LPA (recorded)", 6.5, "placed", "offered", false, "completed"]]);
    const mu = got.filter((o) => o.company === "MuSigma");
    assert.deepEqual(mu.map((o) => [o.usn, o.lpa, o.employment_type, o.title]), [
      ["1DS22CS002", 8, "internship-ppo", "MuSigma · 8 LPA (recorded)"],
      ["1DS22CS009", 8, "internship-ppo", "MuSigma · 8 LPA (recorded)"],
    ]);
    assert.deepEqual(pick("1DS23CS004").map((o) => [o.company, o.lpa]), [["KPMG ServiceNow", 4.5]]);
    // Internships: monthly stipend x 12 in LPA, registration 'placed'; a blank stipend uses the drive's.
    const interns = got.filter((o) => o.employment_type === "internship").map((o) => [o.usn, o.company, o.lpa, o.reg, o.offer]);
    assert.deepEqual(interns, [
      ["1DS22CS001", "Zeta Corp", 2.4, "placed", "offered"],
      ["1DS22CS002", "Zeta Corp", 2.4, "placed", "offered"],
      ["1DS22IS003", "Zeta Corp", 1.8, "placed", "offered"],
    ]);
    // The officer's Acme offer is untouched and no recorded duplicate was made.
    assert.deepEqual(pick("1DS22IS003").filter((o) => o.company === "Acme Systems").map((o) => [o.title, o.lpa]), [["Acme Systems SDE", 12]]);
    assert.equal(first.summary.placements["2026-placed"].officerOffer, 1);
    assert.equal(first.summary.placements["2026-placed"].duplicateRows, 1);
    assert.equal((await db.query("SELECT count(*)::int n FROM placement.drives WHERE title LIKE 'Acme%(recorded)'")).rows[0].n, 0);

    // Audit trail and report.
    assert.equal((await db.query("SELECT count(*)::int n FROM erp.import_runs WHERE summary->>'source'='placement-cell sheets'")).rows[0].n, 2);
    assert.equal((await db.query("SELECT count(*)::int n FROM placement.events WHERE action='operator.sheet-import'")).rows[0].n, 1);
    assert.equal((await db.query("SELECT tgenabled FROM pg_trigger WHERE tgname='offer_notice'")).rows[0].tgenabled, "O");
    assert.equal(await notices(), seededNotices); // recorded offers are not announced
    const saved = JSON.parse(readFileSync(report, "utf8"));
    assert.equal(saved.backup.students.length, 4);
    assert.deepEqual(saved.unresolved, first.unresolved);
    if (process.platform !== "win32") assert.equal(statSync(report).mode & 0o777, 0o600);

    // ---- Officers act on recorded offers between runs.
    const regOf = async (usn, title) => (await db.query(
      `SELECT r.id FROM placement.registrations r JOIN placement.drives d ON d.id=r.drive_id JOIN erp.students s ON s.id=r.student_id
        WHERE s.enrollment_no=$1 AND d.title=$2`, [usn, title])).rows[0].id;
    // Declined internship: registration legally returns to 'selected'.
    const declined = await regOf("1DS22CS002", "Zeta Corp · internship (recorded)");
    await db.query("UPDATE placement.offers SET status='declined' WHERE registration_id=$1", [declined]);
    await db.query("UPDATE placement.registrations SET status='selected' WHERE id=$1", [declined]);
    // Revoked then reissued at 9 LPA (revision bumps): registration left at 'selected'.
    const reissued = await regOf("1DS22CS009", "MuSigma · 8 LPA (recorded)");
    await db.query("UPDATE placement.offers SET status='revoked' WHERE registration_id=$1", [reissued]);
    await db.query("UPDATE placement.registrations SET status='selected' WHERE id=$1", [reissued]);
    await db.query("UPDATE placement.offers SET status='offered',package_lpa=9,revision=revision+1 WHERE registration_id=$1", [reissued]);

    // ---- Re-run: no duplicates, no illegal transitions, officer decisions kept.
    const counts = async () => (await db.query(
      "SELECT (SELECT count(*) FROM placement.companies)::int c,(SELECT count(*) FROM placement.drives)::int d,(SELECT count(*) FROM placement.registrations)::int r,(SELECT count(*) FROM placement.offers)::int o,(SELECT count(*) FROM erp.students)::int s")).rows[0];
    const mid = await counts();
    const second = await run(client, parseArgs(["--dir", FIXTURES, "--apply", "--report", join(out, "run2.json")]), quiet);
    assert.deepEqual(await counts(), mid);
    assert.equal(second.summary.newCompanies, 0);
    assert.equal(second.summary.students["2026"].added, 0);
    assert.equal(second.summary.students["2026"].moved, 0);
    const p = second.summary.placements;
    assert.deepEqual([p["2026-placed"].drives, p["2026-placed"].registrations, p["2026-placed"].offers, p["2026-interns"].offers], [0, 0, 0, 0]);
    assert.equal(p["2026-interns"].kept, 1);       // declined offer: stays 'selected'
    assert.equal(p["2026-interns"].offersKept, 1);
    assert.equal(p["2026-placed"].upgraded, 1);    // reissued offer: selected -> placed
    assert.equal(p["2026-placed"].offersKept, 1);
    const after = await offers(db);
    assert.deepEqual(after.filter((o) => o.usn === "1DS22CS002" && o.employment_type === "internship").map((o) => [o.reg, o.offer, o.lpa]), [["selected", "declined", 2.4]]);
    assert.deepEqual(after.filter((o) => o.usn === "1DS22CS009").map((o) => [o.reg, o.offer, o.lpa]), [["placed", "offered", 9]]);
    assert.deepEqual(after.filter((o) => o.company === "Acme Systems").map((o) => [o.usn, o.lpa]), [["1DS22IS003", 12]]);
  } finally {
    rmSync(out, { recursive: true, force: true });
    await db.close();
  }
});
