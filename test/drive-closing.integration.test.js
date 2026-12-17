import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { testDatabase } from "./helpers/database.js";

// Registration closes on the drive date when no deadline is set, and the
// responsible officer is reminded to close drives whose date has passed.
// Synthetic data only.
test("drives close on time", { timeout: 120000 }, async () => {
  const { db } = await testDatabase();
  const owner = randomUUID(), poster = randomUUID();
  for (const id of [owner, poster]) await db.query("INSERT INTO auth.users(id) VALUES($1)", [id]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard')", [owner, poster]);
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = async (title, date, extra = "") => (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,drive_date,submitted_by${extra ? "," + extra.split("=")[0] : ""})
     VALUES($1,$2,8,'2026-27','2027',ARRAY['Interview'],'upcoming',$3::date,$4${extra ? ",'" + extra.split("=")[1] + "'" : ""}) RETURNING id, registration_deadline`,
    [company, title, date, poster])).rows[0];

  // The deadline defaults to the drive date; a set deadline is kept.
  const today = (await db.query("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date AS d")).rows[0].d;
  const iso = (d) => new Date(d).toISOString().slice(0, 10);
  const day = (n) => new Date(Date.parse(iso(today)) + n * 86400e3).toISOString().slice(0, 10);
  const future = await drive("Future", day(10));
  assert.equal(iso(future.registration_deadline), day(10));
  const set = await drive("Set", day(10), `registration_deadline=${day(5)}`);
  assert.equal(iso(set.registration_deadline), day(5));
  await db.query("UPDATE placement.drives SET registration_deadline=NULL WHERE id=$1", [set.id]);
  assert.equal(iso((await db.query("SELECT registration_deadline FROM placement.drives WHERE id=$1", [set.id])).rows[0].registration_deadline), day(10));

  // A drive two days past its date is still open: its poster is reminded, once a week.
  const past = await drive("Past", day(-3));
  await drive("Yesterday", day(-1));
  const remind = async () => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.sync_worker','on',true)");
    const n = (await db.query("SELECT placement.send_closing_reminders($1::date) n", [day(0)])).rows[0].n;
    await db.query("COMMIT");
    return n;
  };
  assert.equal(await remind(), 1);
  assert.equal(await remind(), 0, "not again the same week");
  const [notice] = (await db.query("SELECT recipient, title, href FROM erp.notifications WHERE kind='drive_close_reminder'")).rows;
  assert.deepEqual(notice, { recipient: poster, title: "Close the drive: Acme, Past", href: `/placement/drives/${past.id}` });
  // The company owner is reminded instead of the poster once someone owns the company.
  await db.query("UPDATE placement.drive_close_reminders SET sent_at=now()-interval '8 days'");
  await db.query("INSERT INTO placement.company_owners(company_id,original_owner_id,current_owner_id,acquired_on,acquired_cohort) VALUES($1,$2,$2,current_date,2026)", [company, owner]);
  assert.equal(await remind(), 1);
  assert.equal((await db.query("SELECT recipient FROM erp.notifications WHERE kind='drive_close_reminder' ORDER BY created_at DESC, id DESC LIMIT 1")).rows[0].recipient, owner);
  // Completed drives are not reminded; only the worker can send reminders.
  await db.query("UPDATE placement.drives SET status='completed' WHERE id=$1", [past.id]);
  await db.query("UPDATE placement.drive_close_reminders SET sent_at=now()-interval '8 days'");
  assert.equal(await remind(), 0);
  await assert.rejects(db.query("SELECT placement.send_closing_reminders(current_date)"), /worker only/);
});
