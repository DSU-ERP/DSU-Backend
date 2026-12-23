import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { withActor } from "../src/integrations/supabase/db.js";
import { testDatabase } from "./helpers/database.js";

// Row policies must look the officer up once per query, never once per row.
test("officer row checks run once per query and still decide who sees what", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  t.after(() => pool.end());
  const officer = randomUUID(), former = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [officer, former, student]);
  await db.query("INSERT INTO placement.officers(user_id,active) VALUES($1,true),($2,false)", [officer, former]);
  await db.query(`INSERT INTO erp.students(id,enrollment_no,full_name,department_name,department_short_name,course_name,current_semester,source_batch,source_hash)
    SELECT gen_random_uuid(),'SYN'||n,'Synthetic '||n,'Computer Science','CS','B.Tech','6','2027','fixture' FROM generate_series(1,500) n`);

  const policies = (await db.query(`SELECT schemaname||'.'||tablename||' '||policyname AS name, coalesce(qual,'')||' '||coalesce(with_check,'') AS body
    FROM pg_policies WHERE coalesce(qual,'')||coalesce(with_check,'') ~ '(authorized|import_context_allowed)\\(\\)'`)).rows;
  assert.ok(policies.length > 30, "the officer policies are still there");
  for (const p of policies) {
    const calls = p.body.match(/(authorized|import_context_allowed)\(\)/g).length;
    const once = p.body.match(/SELECT (placement\.)?authorized\(\)|SELECT (erp\.)?import_context_allowed\(\)/g)?.length ?? 0;
    assert.equal(once, calls, `${p.name} checks every row`);
  }

  // The same people see the same rows, read as the officer role itself.
  const visible = async (who) => {
    await db.exec("BEGIN");
    try {
      await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify(who ? { sub: who } : {})]);
      await db.exec("SET LOCAL ROLE dsu_placement");
      return (await db.query("SELECT count(*)::int n FROM erp.students")).rows[0].n;
    } finally { await db.exec("ROLLBACK"); }
  };
  assert.equal(await visible(officer), 500);
  assert.equal(await visible(former), 0, "an officer who was switched off sees nobody");
  assert.equal(await visible(student), 0);
  assert.equal(await visible(null), 0);

  // Writes stay blocked too.
  await db.exec("BEGIN");
  await db.query("SELECT set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: student })]);
  await db.exec("SET LOCAL ROLE dsu_placement");
  await assert.rejects(db.query("INSERT INTO placement.companies(name) VALUES('Blocked')"), /row-level security/);
  await db.exec("ROLLBACK");
  await assert.rejects(withActor(pool, student, (c) => c.query("SELECT public.dsu_placement_read('companies','{}'::jsonb)")));

  // Running the migration again changes nothing.
  const bodies = async () => JSON.stringify((await db.query("SELECT schemaname,tablename,policyname,qual,with_check FROM pg_policies ORDER BY 1,2,3")).rows);
  const before = await bodies();
  await db.exec(await readFile(new URL("../supabase/migrations/202612230001_fast_officer_checks.sql", import.meta.url), "utf8"));
  assert.equal(await bodies(), before);
  assert.equal((await db.query("SELECT count(*)::int n FROM pg_indexes WHERE indexname='placement_drive_company'")).rows[0].n, 1);
});
