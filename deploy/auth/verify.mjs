// End-to-end check of self-hosted Auth + Storage, run inside the API image:
//   docker compose run --rm -v $PWD/auth/verify.mjs:/app/verify.mjs:ro api-1 node verify.mjs
// Creates a throwaway user and PDF, proves the backend accepts the login
// token and serves a signed download, then deletes both. Prints no secrets.
import { readEnv } from "/app/src/config/env.js";
import { authVerifier } from "/app/src/modules/identity/auth.js";
import { createStorage } from "/app/src/modules/files/storage.js";
import { randomUUID } from "node:crypto";

const env = readEnv();
const base = env.SUPABASE_URL;
const service = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` };
const ok = (label, value) => console.log(`${value ? "PASS" : "FAIL"}  ${label}`) || (value || (process.exitCode = 1));
const json = async (path, init = {}) => {
  const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", ...init.headers } });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const jwks = await json("/auth/v1/.well-known/jwks.json");
ok(`JWKS published (${jwks.body?.keys?.map((k) => k.alg).join(", ")})`, jwks.body?.keys?.some((k) => k.alg === "ES256" && !k.d));

const email = `vps-check-${randomUUID().slice(0, 8)}@example.com`;
const password = randomUUID();
const created = await json("/auth/v1/admin/users", { method: "POST", headers: service, body: JSON.stringify({ email, password, email_confirm: true }) });
ok("admin can create a user", created.status === 200 && created.body?.id);
const userId = created.body?.id;

try {
  const login = await json("/auth/v1/token?grant_type=password", {
    method: "POST", headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY }, body: JSON.stringify({ email, password }),
  });
  const token = login.body?.access_token;
  ok("password login returns a session", login.status === 200 && token && login.body?.refresh_token);
  const header = JSON.parse(Buffer.from(token.split(".")[0], "base64url"));
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  ok(`token signed ES256 (kid present), issuer ${claims.iss}`, header.alg === "ES256" && header.kid && claims.iss === `${base}/auth/v1`);

  const verify = authVerifier(env);
  ok("backend accepts the token (JWKS check)", (await verify(token)).id === userId);
  const forged = token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA");
  ok("backend rejects a tampered token", await verify(forged).then(() => false, (e) => e.statusCode === 401));
  const wrong = await json("/auth/v1/token?grant_type=password", {
    method: "POST", headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY }, body: JSON.stringify({ email, password: "wrong-password" }),
  });
  ok("wrong password rejected", wrong.status === 400);

  const storage = createStorage(env);
  const created2 = await storage.ensureBuckets();
  ok(`private buckets ready (created now: ${created2.join(", ") || "none"})`, true);
  const pdf = Buffer.from("%PDF-1.4\n% DSU VPS storage check\n%%EOF\n");
  const path = `check/${userId}/${randomUUID()}.pdf`;
  await storage.upload("resumes", path, pdf);
  ok("PDF upload", true);
  const { url } = await storage.signedUrl("resumes", path, "check.pdf");
  const download = await fetch(url);
  const bytes = Buffer.from(await download.arrayBuffer());
  ok(`signed link downloads the same file (${download.headers.get("content-disposition")})`, download.status === 200 && bytes.equals(pdf));
  const unsigned = await fetch(`${base}/storage/v1/object/resumes/${path}`);
  ok(`file is private without a link (HTTP ${unsigned.status})`, unsigned.status >= 400);
  const tampered = new URL(url); tampered.searchParams.set("token", "x" + tampered.searchParams.get("token").slice(1));
  ok(`tampered link refused (HTTP ${(await fetch(tampered)).status})`, (await fetch(tampered)).status >= 400);
  await storage.remove("resumes", path);
  ok("file removed", (await fetch(url)).status >= 400);
} finally {
  if (userId) {
    const del = await fetch(`${base}/auth/v1/admin/users/${userId}`, { method: "DELETE", headers: service });
    ok("test user deleted", del.status === 200);
  }
}
