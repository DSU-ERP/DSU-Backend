// Temporary accounts for the Phase 5 load test, on the VPS COPY only.
//   node loadtest-users.mjs setup 100 3   -> 100 students (each linked to a
//        different real USN record) + 3 officers; tokens to /work/tokens.json
//   node loadtest-users.mjs cleanup       -> deletes every account it created
// Env: SMOKE_ADMIN_URL (postgres on 172.30.0.1) + the API env file.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { readEnv } from "/app/src/config/env.js";

const pg = createRequire("/app/package.json")("pg");
const env = readEnv();
const base = env.SUPABASE_URL;
const TAG = "vps-smoke";
const db = new pg.Client({ connectionString: process.env.SMOKE_ADMIN_URL });
await db.connect();
const service = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" };

async function cleanup() {
  const { rows } = await db.query("SELECT id FROM auth.users WHERE raw_user_meta_data->>'smoke' = $1 OR email = 'vps-smoke-officer@example.com'", [TAG]);
  const ids = rows.map((r) => r.id);
  if (ids.length) {
    // Rows the accounts created while testing (memberships, officer grants,
    // notifications, drafts...) cascade or are removed explicitly here.
    await db.query("DELETE FROM erp.memberships WHERE user_id = ANY($1)", [ids]);
    await db.query("DELETE FROM placement.officers WHERE user_id = ANY($1)", [ids]);
  }
  for (const id of ids) await fetch(`${base}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: service });
  console.log(`cleanup: removed ${ids.length} temporary account(s)`);
}

if (process.argv[2] !== "setup") { await cleanup(); await db.end(); process.exit(0); }
await cleanup();
const students = Number(process.argv[3] || 100), officers = Number(process.argv[4] || 3);
const password = crypto.randomUUID();

async function create(email) {
  const r = await fetch(`${base}/auth/v1/admin/users`, { method: "POST", headers: service,
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { smoke: TAG } }) });
  const b = await r.json();
  if (!b.id) throw Error(`create account: HTTP ${r.status}`);
  return b.id;
}
async function login(email) {
  const r = await fetch(`${base}/auth/v1/token?grant_type=password`, { method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  const b = await r.json();
  if (!b.access_token) throw Error(`login: HTTP ${r.status}`);
  return b.access_token;
}

const { rows: records } = await db.query(`
  SELECT s.id, lower(btrim(s.enrollment_no)) AS usn FROM erp.students s
  WHERE s.enrollment_no ~ '^[A-Za-z0-9]+$' AND NOT EXISTS (SELECT 1 FROM erp.memberships m WHERE m.student_id = s.id)
  ORDER BY random() LIMIT $1`, [students]);
const tokens = { base, students: [], officers: [] };
for (const rec of records) {
  const email = `${rec.usn}@dsu.edu.in`;
  const id = await create(email);
  await db.query("INSERT INTO erp.memberships(user_id, role, student_id) VALUES ($1, 'student', $2)", [id, rec.id]);
  tokens.students.push(await login(email));
}
for (let i = 1; i <= officers; i++) {
  const email = `vps-smoke-officer${i}@example.com`;
  const id = await create(email);
  await db.query("INSERT INTO placement.officers(user_id) VALUES ($1)", [id]);
  tokens.officers.push(await login(email));
}
writeFileSync("/work/tokens.json", JSON.stringify(tokens), { mode: 0o644 });
console.log(`setup: ${tokens.students.length} students + ${tokens.officers.length} officers logged in (tokens valid 1 hour)`);
await db.end();
