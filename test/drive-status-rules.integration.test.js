import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { testDatabase } from "./helpers/database.js";

// Drive status moves forward; reopening needs a reason; on an owned company only
// the owner or the Chief cancels, reopens or unpublishes. Synthetic data only.
test("drive status follows forward-only and owner rules", { timeout: 120000 }, async () => {
  const { db } = await testDatabase();
  const owner = randomUUID(), other = randomUUID(), chief = randomUUID();
  for (const id of [owner, other, chief]) await db.query("INSERT INTO auth.users(id) VALUES($1)", [id]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard')", [owner, other]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'full')", [chief]);
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const free = (await db.query("INSERT INTO placement.companies(name) VALUES('Free') RETURNING id")).rows[0].id;
  const drive = async (companyId) => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Interview'],'upcoming',true) RETURNING id`, [companyId])).rows[0].id;
  // Runs one statement as an officer, as the API does (claims and reopen reason are transaction-local).
  const as = async (who, sql, params, reason = "") => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claims',$1,true), set_config('placement.reopen_reason',$2,true)", [JSON.stringify({ sub: who }), reason]);
      await db.query(sql, params);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  };
  const setStatus = (who, id, status, reason) => as(who, "UPDATE placement.drives SET status=$2 WHERE id=$1", [id, status], reason);
  const statusOf = async (id) => (await db.query("SELECT status FROM placement.drives WHERE id=$1", [id])).rows[0].status;

  // New drives start as upcoming or ongoing.
  await assert.rejects(as(other, `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status)
    VALUES($1,'X',8,'2026-27','2027',ARRAY['I'],'completed')`, [free]), /starts as Upcoming or Ongoing/);

  // Forward moves need nothing; going back needs a reason and is recorded.
  const a = await drive(free);
  await setStatus(other, a, "ongoing");
  await setStatus(other, a, "completed");
  await assert.rejects(setStatus(other, a, "ongoing"), /Give a reason for reopening/);
  await setStatus(other, a, "ongoing", "Company added a second interview day");
  assert.equal(await statusOf(a), "ongoing");
  const [reopen] = (await db.query("SELECT details FROM placement.events WHERE action='drive.reopen' AND drive_id=$1", [a])).rows;
  assert.deepEqual([reopen.details.from, reopen.details.to], ["completed", "ongoing"]);

  // On an owned company another officer cannot cancel, reopen or unpublish; the owner and the Chief can.
  const b = await drive(company);
  await db.query("INSERT INTO placement.company_owners(company_id,original_owner_id,current_owner_id,acquired_on,acquired_cohort) VALUES($1,$2,$2,current_date,2026) ON CONFLICT (company_id) DO UPDATE SET current_owner_id=$2", [company, owner]);
  await setStatus(other, b, "ongoing"); // forward moves stay open to any officer
  await assert.rejects(setStatus(other, b, "cancelled"), /who owns this company, or the Chief Placement Officer can cancel/);
  await assert.rejects(as(other, "UPDATE placement.drives SET published=false WHERE id=$1", [b]), /can unpublish/);
  await setStatus(owner, b, "cancelled");
  await assert.rejects(setStatus(other, b, "ongoing", "Reopen please"), /can reopen/);
  // A cancelled drive cannot be published until reopened.
  await as(chief, "UPDATE placement.drives SET published=false WHERE id=$1", [b]);
  await assert.rejects(as(owner, "UPDATE placement.drives SET published=true WHERE id=$1", [b]), /Reopen it before publishing/);
  await setStatus(chief, b, "upcoming", "Company confirmed new dates");
  await as(owner, "UPDATE placement.drives SET published=true WHERE id=$1", [b]);

  // System writes (no signed-in officer) are not checked here.
  await db.query("UPDATE placement.drives SET status='completed' WHERE id=$1", [b]);
  await db.query("UPDATE placement.drives SET status='upcoming' WHERE id=$1", [b]);
  assert.equal(await statusOf(b), "upcoming");
});
