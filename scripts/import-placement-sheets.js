// Operator-only import of the placement cell's student / Placed Details / Internship
// offer sheets (CSV exports). Dry run (rolled back) unless --apply is given.
//
//   npm run placement:sheets -- --dir <folder> [--apply] [--report <file>]
//        [--batches 2026,2027] [--students 2026=<file>] [--placed 2026=<file>] [--interns 2026=<file>]
//
// See docs/PLACEMENT_DATA.md ("Placement-cell sheets") for what it changes.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPool } from "../src/integrations/supabase/db.js";
import { discoverSheets, importPlacementSheets, readSheets } from "../src/modules/imports/placementSheets.js";

const USAGE = "Usage: npm run placement:sheets -- --dir <folder> [--apply] [--report <file>] [--batches 2026,2027] [--students|--placed|--interns <batch>=<file>]";

export function parseArgs(argv) {
  const opts = { dir: null, apply: false, report: null, batches: ["2026", "2027"], overrides: { students: {}, placed: {}, interns: {} } };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value. ${USAGE}`); return v; };
    if (a === "--apply") opts.apply = true;
    else if (a === "--dir") opts.dir = next();
    else if (a === "--report") opts.report = next();
    else if (a === "--batches") opts.batches = next().split(",").map((s) => s.trim()).filter(Boolean);
    else if (["--students", "--placed", "--interns"].includes(a)) {
      const m = /^(20\d{2})=(.+)$/.exec(next());
      if (!m) throw new Error(`${a} expects <batch>=<file>. ${USAGE}`);
      opts.overrides[a.slice(2)][m[1]] = m[2];
    } else throw new Error(`Unknown argument ${a}. ${USAGE}`);
  }
  if (!opts.batches.length || opts.batches.some((b) => !/^20\d{2}$/.test(b))) throw new Error(`--batches must be years like 2026,2027. ${USAGE}`);
  if (!opts.dir && !opts.batches.every((b) => opts.overrides.students[b] && opts.overrides.placed[b])) throw new Error(USAGE);
  return opts;
}

/** Run against an open client (a pool client in the CLI, PGlite in tests). */
export async function run(client, opts, log = console.log) {
  const files = discoverSheets(opts.dir, opts.batches, opts.overrides);
  const { payload, sha256 } = readSheets(files);
  await client.query("BEGIN");
  try {
    const { summary, unresolved, backup } = await importPlacementSheets(client, payload, { apply: opts.apply, sha256 });
    let report = null;
    if (opts.apply) {
      report = resolve(opts.report || join("state", "placement-sheet-import", `${new Date().toISOString().replace(/[:.]/g, "-")}.json`));
      mkdirSync(dirname(report), { recursive: true, mode: 0o700 });
      // Backup + unresolved list hold personal data: owner-only where the OS supports it.
      writeFileSync(report, JSON.stringify({ at: new Date().toISOString(), sha256, files, summary, unresolved, backup }), { mode: 0o600, flag: "wx" });
      await client.query("COMMIT");
    } else await client.query("ROLLBACK");
    // USNs only: names, emails and phones never reach the console.
    log(JSON.stringify({ applied: opts.apply, sha256, report, ...summary, unresolved }, null, 1));
    return { summary, unresolved, report };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let opts;
  // Arguments and sheet files are checked before any database connection.
  try { opts = parseArgs(process.argv.slice(2)); discoverSheets(opts.dir, opts.batches, opts.overrides); }
  catch (e) { console.error(e.message); process.exit(1); }
  let pool, client;
  try {
    pool = createPool(process.env.DATABASE_ADMIN_URL);
    client = await pool.connect();
    await run(client, opts);
  } catch (e) {
    console.error("Sheet import failed, nothing saved:", e.code || "", e.message);
    process.exitCode = 1;
  } finally {
    client?.release();
    await pool?.end();
  }
}
