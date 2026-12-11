// Scheduled placement updates, shared with every officer and announced in the
// bell (no email):
// * daily, from 8 AM IST: yesterday's activity (PDF + Excel);
// * weekly, from Monday 8 AM IST: last Monday-Sunday (PDF + PowerPoint + Excel).
// A missed run catches up on the next tick; each period is made once.
// Documents older than 90 days are removed. Off with DOCUMENT_SCHEDULE=off.
import { workerTransaction } from "../intelligence/sync.js";
import { addDays, istToday, weekStart } from "../performance/periods.js";
import { generateScheduled } from "./service.js";

const CHECK_MS = 10 * 60 * 1000;
const istHourNow = (now = new Date()) => new Date(now.getTime() + 330 * 60000).getUTCHours();
const pretty = (day) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** Batches still being placed: those with drives in the last ~13 months (at most 3), or DOCUMENT_BATCHES. */
export async function activeBatches(pool, env = process.env) {
  const fixed = String(env.DOCUMENT_BATCHES ?? "").split(",").map((s) => s.trim()).filter((s) => /^20\d{2}$/.test(s));
  if (fixed.length) return fixed.slice(0, 3);
  return workerTransaction(pool, async (client) => {
    await client.query("SET LOCAL ROLE dsu_friday_safe");
    const { rows } = await client.query(
      `SELECT DISTINCT batch FROM friday.drives
       WHERE batch ~ '^20[0-9]{2}$' AND coalesce(drive_date, created_at::date) > current_date - 400
       ORDER BY batch LIMIT 3`);
    return rows.map((r) => r.batch);
  });
}

const batchSections = (batches, extra = []) =>
  batches.flatMap((batch) => [
    { dataset: "summary", params: { batch } },
    { dataset: "branch_status", params: { batch } },
    ...extra.map((dataset) => ({ dataset, params: { batch } })),
  ]);

export function dailySpec(day, today, batches) {
  return {
    title: `Daily placement update · ${pretty(day)}`,
    subtitle: `Activity on ${pretty(day)}, with batch status as of ${pretty(today)}`,
    sections: [
      { dataset: "period_kpis", params: { from: day, to: day }, title: `What happened on ${pretty(day)}` },
      { dataset: "period_offers", params: { from: day, to: day } },
      { dataset: "period_drives", params: { from: day, to: day } },
      { dataset: "upcoming_drives", params: { to: today } },
      ...batchSections(batches),
    ],
  };
}

export function weeklySpec(from, to, today, batches) {
  return {
    title: `Weekly placement update · ${pretty(from)} to ${pretty(to)}`,
    subtitle: `Week of ${pretty(from)}, with batch status as of ${pretty(today)}`,
    sections: [
      { dataset: "period_kpis", params: { from, to }, title: `This week at a glance` },
      { dataset: "period_offers", params: { from, to } },
      { dataset: "period_drives", params: { from, to } },
      { dataset: "upcoming_drives", params: { to: today } },
      ...batchSections(batches, ["package_categories"]),
    ],
  };
}

const exists = (pool, kind, start) =>
  workerTransaction(pool, async (client) =>
    (await client.query("SELECT placement.has_scheduled_document($1, $2) AS made", [kind, start])).rows[0].made);

const announce = (pool, kind, title, body) =>
  workerTransaction(pool, (client) => client.query("SELECT placement.announce_document($1, $2, $3)", [kind, title, body]));

/** One pass: makes whatever is due. Exported for tests. */
export async function runDue(pool, { env = process.env, now = new Date() } = {}) {
  const today = istToday(now);
  const made = [];
  if (istHourNow(now) < 8) return made;
  const batches = await activeBatches(pool, env);

  const day = addDays(today, -1);
  if (!(await exists(pool, "daily", day))) {
    const spec = dailySpec(day, today, batches);
    const ids = await generateScheduled(pool, { kind: "daily", spec, formats: ["pdf", "xlsx"], start: day, end: day, env });
    if (ids.length) {
      await announce(pool, "daily", "Daily placement update is ready", `${spec.title} (PDF and Excel) is in Reports.`);
      made.push({ kind: "daily", start: day, ids });
    }
  }

  const from = addDays(weekStart(today), -7);
  if (!(await exists(pool, "weekly", from))) {
    const spec = weeklySpec(from, addDays(from, 6), today, batches);
    const ids = await generateScheduled(pool, { kind: "weekly", spec, formats: ["pdf", "pptx", "xlsx"], start: from, end: addDays(from, 6), env });
    if (ids.length) {
      await announce(pool, "weekly", "Weekly placement update is ready", `${spec.title} (PDF, PowerPoint and Excel) is in Reports.`);
      made.push({ kind: "weekly", start: from, ids });
    }
  }
  return made;
}

export function createDocumentScheduler({ pool, env = process.env }) {
  let timer = null;
  let running = null;
  let prunedOn = null;
  const tick = async () => {
    if (running) return;
    running = (async () => {
      try {
        const made = await runDue(pool, { env });
        for (const m of made) console.log(JSON.stringify({ event: "scheduled_document", kind: m.kind, start: m.start, files: m.ids.length }));
        const today = istToday();
        if (prunedOn !== today) {
          await workerTransaction(pool, (client) => client.query("SELECT placement.prune_documents()"));
          prunedOn = today;
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "scheduled_document_failed", code: error?.code, message: String(error?.message ?? "").slice(0, 200) }));
      }
    })();
    await running;
    running = null;
  };
  return {
    start() {
      setTimeout(() => void tick(), 90000 + Math.random() * 30000).unref();
      timer = setInterval(() => void tick(), CHECK_MS);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
