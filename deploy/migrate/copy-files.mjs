// Copies every Storage object listed in /work/objects.tsv (bucket<TAB>name)
// from the live Supabase project to the self-hosted Storage, keeping the same
// bucket and path so files.objects rows still point at them. Read-only on the
// live side. Run inside the API image (it has the backend's storage client):
//   LIVE_URL, LIVE_KEY: live project URL + service role key (never printed)
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readEnv } from "/app/src/config/env.js";
import { createStorage } from "/app/src/modules/files/storage.js";

const target = createStorage(readEnv());
const live = process.env.LIVE_URL.replace(/\/$/, "") + "/storage/v1";
const headers = { apikey: process.env.LIVE_KEY, authorization: `Bearer ${process.env.LIVE_KEY}` };
const encode = (p) => p.split("/").map(encodeURIComponent).join("/");
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 12);

await target.ensureBuckets();
const rows = readFileSync("/work/objects.tsv", "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
let copied = 0;
for (const [bucket, name] of rows) {
  const res = await fetch(`${live}/object/authenticated/${bucket}/${encode(name)}`, { headers });
  if (!res.ok) { console.log(`FAIL download ${bucket}/<${name.length} chars> HTTP ${res.status}`); process.exitCode = 1; continue; }
  const bytes = Buffer.from(await res.arrayBuffer());
  // Re-running is safe: remove any earlier copy first (upload refuses overwrite).
  await target.remove(bucket, name);
  await target.upload(bucket, name, bytes);
  const back = Buffer.from(await (await fetch((await target.signedUrl(bucket, name)).url)).arrayBuffer());
  const same = back.equals(bytes);
  console.log(`${same ? "OK  " : "FAIL"} ${bucket}: ${bytes.length} bytes, sha256 ${sha(bytes)} ${same ? "verified" : "MISMATCH"}`);
  if (same) copied++; else process.exitCode = 1;
}
console.log(`Copied ${copied} of ${rows.length} objects.`);
