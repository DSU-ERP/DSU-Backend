import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";

// A company is deleted by its owner or the Chief, with everything under it.
// Synthetic data only.
test("the owner and the Chief delete a company with everything under it; other officers cannot", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const owner = randomUUID(), chief = randomUUID(), other = randomUUID(), user = randomUUID(), student = randomUUID();
  await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES($1,'o@x.in','{"full_name":"Asha"}'),($2,'c@x.in','{"full_name":"Chief"}'),
    ($3,'r@x.in','{"full_name":"Ravi"}'),($4,'s@x.in','{}')`, [owner, chief, other, user]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard'),($3,'full')", [owner, other, chief]);
  await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash) VALUES($1,'DEL-1','DEL-1','2027','h')", [student]);
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [user, student]);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { owner, chief, other }[token] }) });
  t.after(() => app.close());
  const headers = (who) => ({ authorization: "Bearer " + who });
  const act = async (who, action, payload) => {
    const r = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: headers(who), payload: { payload, requestId: randomUUID() } });
    return { status: r.statusCode, body: r.json() };
  };
  const list = async (who) => Object.fromEntries((await app.inject({ url: "/api/v1/placement/companies", headers: headers(who) })).json().data.rows.map((c) => [c.name, c]));
  const remove = async (who, name) => {
    const c = (await db.query("SELECT id,revision FROM placement.companies WHERE name=$1", [name])).rows[0];
    return act(who, "company.delete", { id: c.id, revision: c.revision, confirmation: name });
  };
  const count = async (sql, args) => (await db.query(`SELECT count(*)::int n FROM ${sql}`, args)).rows[0].n;
  const company = async (name) => {
    const r = await act("owner", "company.save", { name });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.data.id;
  };
  const drive = async (id, title, by) => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,submitted_by)
     VALUES($1,$2,8,'2026-27','2027',ARRAY['Interview'],'upcoming',$3) RETURNING id`, [id, title, by])).rows[0].id;

  const acme = await company("Acme"), kept = await company("Kept");
  const mine = await drive(acme, "Analyst", owner), theirs = await drive(acme, "Support", other);
  await drive(acme, "Imported", null);
  const keptDrive = await drive(kept, "Engineer", other);
  for (const d of [mine, theirs]) await db.query("INSERT INTO placement.registrations(drive_id,student_id) VALUES($1,$2)", [d, student]);
  await db.query(`INSERT INTO company.drive_requests(company_id,kind,status,title,package_lpa,rounds,created_by) VALUES($1,'new','submitted','Tester',7,ARRAY['Interview'],$2)`, [acme, owner]);
  const asked = await act("other", "drive.save", { company_id: acme, title: "Asked", package_lpa: "9", academic_year: "2026-27", batch: "2027", min_cgpa: "6", max_backlogs: "0", rounds: ["Interview"], published: true });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(await count("placement.publish_requests WHERE company_id=$1", [acme]), 1);
  await db.query("INSERT INTO placement.ownership_handovers(company_id,from_officer,to_officer) VALUES($1,$2,$3)", [acme, owner, other]);

  // The list offers Delete to the owner and the Chief, and says what would go.
  for (const [who, expected] of [["owner", true], ["chief", true], ["other", false]]) assert.equal((await list(who)).Acme.can_delete, expected, who);
  assert.deepEqual([(await list("owner")).Acme.drive_total, (await list("owner")).Acme.student_total], [4, 1]);
  const page = (await app.inject({ url: `/api/v1/placement/company?id=${acme}`, headers: headers("other") })).json().data;
  assert.equal(page.can_delete, false);

  const refused = await remove("other", "Acme");
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /Only Asha, who owns Acme, or the Chief Placement Officer/);
  assert.equal(await count("placement.drives WHERE company_id=$1", [acme]), 4, "nothing was removed");
  // Owning the company does not allow deleting a colleague's single drive, and ownership history stays locked.
  assert.equal((await act("owner", "drive.delete", { id: theirs, revision: 1, confirmation: "Support" })).status, 403);
  await assert.rejects(db.query("DELETE FROM placement.company_owners WHERE company_id=$1", [acme]), /cannot be changed or deleted/);

  const deleted = await remove("owner", "Acme");
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  for (const table of ["placement.drives", "placement.company_owners", "placement.publish_requests", "placement.ownership_handovers", "company.drive_requests"])
    assert.equal(await count(`${table} WHERE company_id=$1`, [acme]), 0, table);
  assert.equal(await count("placement.registrations", []), 0);
  assert.deepEqual((await db.query("SELECT title FROM student.notifications WHERE user_id=$1 ORDER BY title", [user])).rows.map((r) => r.title),
    ["Drive removed: Acme, Analyst", "Drive removed: Acme, Support"]);
  assert.equal(await count("placement.drives WHERE id=$1", [keptDrive]), 1, "other companies are untouched");

  // The Chief deletes any company; one without an owner is the Chief's alone.
  assert.equal((await remove("chief", "Kept")).status, 200);
  await db.query("INSERT INTO placement.companies(name) VALUES('Unowned')");
  assert.equal((await remove("other", "Unowned")).status, 403);
  assert.equal((await remove("chief", "Unowned")).status, 200);
  // The name can be registered again afterwards.
  await company("Acme");
});
