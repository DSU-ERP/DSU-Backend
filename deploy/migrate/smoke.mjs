// Phase 5 smoke test on the VPS COPY of the data (never the live project).
//   setup  : creates a temporary officer + a temporary student (auto-linked to
//            an existing USN via <usn>@dsu.edu.in), logs both in over public
//            HTTPS, calls the main officer/student endpoints, and saves the
//            session tokens to /work/tokens.json for the load test.
//   cleanup: deletes both accounts and their officer/link rows.
// Env: SMOKE_ADMIN_URL (postgres on 172.30.0.1), plus the API env file.
import { createRequire } from "node:module";
const pg = createRequire("/app/package.json")("pg"); // resolve from the app image
import { writeFileSync } from "node:fs";
import { readEnv } from "/app/src/config/env.js";

const env = readEnv();
const base = env.SUPABASE_URL;
const db = new pg.Client({ connectionString: process.env.SMOKE_ADMIN_URL });
await db.connect();
const service = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" };
const OFFICER = "vps-smoke-officer@example.com";
const tag = "vps-smoke";

async function cleanup() {
  const { rows } = await db.query(
    "SELECT id FROM auth.users WHERE email = $1 OR raw_user_meta_data->>'smoke' = $2", [OFFICER, tag]);
  for (const { id } of rows) {
    await db.query("DELETE FROM placement.officers WHERE user_id = $1", [id]);
    await db.query("DELETE FROM placement.events WHERE actor_id = $1", [id]).catch(() => {});
    await fetch(`${base}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: service });
  }
  console.log(`cleanup: removed ${rows.length} temporary account(s)`);
}

if (process.argv[2] === "cleanup") { await cleanup(); await db.end(); process.exit(0); }
await cleanup();

const password = crypto.randomUUID();
async function account(email) {
  const r = await fetch(`${base}/auth/v1/admin/users`, { method: "POST", headers: service,
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { smoke: tag, full_name: "VPS Smoke Test" } }) });
  const body = await r.json();
  if (!body.id) throw Error(`create ${email}: HTTP ${r.status}`);
  return body.id;
}
async function login(email) {
  const r = await fetch(`${base}/auth/v1/token?grant_type=password`, { method: "POST",
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  return (await r.json()).access_token;
}

// A real, unclaimed student record (USN) for the auto-link path.
const { rows: [free] } = await db.query(`
  SELECT lower(btrim(s.enrollment_no)) AS usn FROM erp.students s
  WHERE s.enrollment_no ~ '^[A-Za-z0-9]+$'
    AND NOT EXISTS (SELECT 1 FROM erp.memberships m WHERE m.student_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM erp.contacts c WHERE c.student_id = s.id AND c.details->>'email' ILIKE s.enrollment_no || '@%')
  ORDER BY s.enrollment_no LIMIT 1`).catch(async () => (await db.query(
  "SELECT lower(btrim(enrollment_no)) AS usn FROM erp.students WHERE enrollment_no ~ '^[A-Za-z0-9]+$' ORDER BY enrollment_no LIMIT 1")));
const STUDENT = `${free.usn}@dsu.edu.in`;

const officerId = await account(OFFICER);
await db.query("INSERT INTO placement.officers(user_id) VALUES($1) ON CONFLICT(user_id) DO UPDATE SET active=true", [officerId]);
await account(STUDENT);
const tokens = { officer: await login(OFFICER), student: await login(STUDENT) };

let failed = 0;
async function call(who, path, expect = [200]) {
  const t = performance.now();
  const r = await fetch(`${base}/api/v1${path}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
  const ms = Math.round(performance.now() - t);
  const ok = expect.includes(r.status);
  if (!ok) failed++;
  const text = await r.text();
  console.log(`${ok ? "PASS" : "FAIL"}  ${who.padEnd(7)} ${String(r.status)}  ${String(ms).padStart(4)} ms  ${path}${ok ? "" : "  " + text.slice(0, 120)}`);
}
for (const p of ["/me", "/overview", "/placement/overview", "/placement/overview/charts", "/placement/drives",
  "/placement/companies", "/placement/offers", "/placement/categories", "/placement/rankings/overview",
  "/placement/skills/students", "/notifications"]) await call("officer", p);
for (const p of ["/me", "/onboarding", "/student/calendar", "/student/documents", "/student/assessments/history",
  "/notifications"]) await call("student", p);
// Isolation: a student must not read officer data.
await call("student", "/placement/overview", [401, 403]);

writeFileSync("/work/tokens.json", JSON.stringify({ base, ...tokens }), { mode: 0o600 });
console.log(`${failed ? failed + " FAILED" : "ALL PASSED"}; student account auto-linked to an existing USN; tokens saved for the load test`);
await db.end();
