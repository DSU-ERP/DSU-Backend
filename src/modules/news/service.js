// Stores News reports and runs them. A run is started by inserting a 'running'
// row; the generator then fills it in. Runs left 'running' by a restart are
// marked failed after STALE_MINUTES so a new one can start.
import { generateNewsReport, istDate, summarize } from "./generator.js";
import { collectSources } from "./sources.js";

export const STALE_MINUTES = 10;
// A manual refresh within this window returns the report already being made
// or just made, so repeated clicks cost nothing.
export const REFRESH_COOLDOWN_MINUTES = 10;

const COLUMNS = "id,kind,report_date,status,started_at,finished_at,summary,items,sources,error";

export async function expireStale(pool) {
  await pool.query(
    `UPDATE placement.news_reports SET status='failed', finished_at=now(), error='The report did not finish. Try again.'
      WHERE status='running' AND started_at < now() - make_interval(mins => $1)`,
    [STALE_MINUTES],
  );
}

// Every finished report is kept; officers can open earlier ones from this list.
export const HISTORY_LIMIT = 60;

/**
 * The newest finished report (or the one asked for by id), the list of
 * earlier finished reports, and whether a new one is being made.
 */
export async function newsState(pool, { reportId = null } = {}) {
  await expireStale(pool);
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM placement.news_reports
      WHERE id = (SELECT id FROM placement.news_reports WHERE status='ready' ORDER BY finished_at DESC LIMIT 1)
         OR id = (SELECT id FROM placement.news_reports ORDER BY started_at DESC LIMIT 1)
         OR (id = $1::uuid AND status='ready')`,
    [reportId],
  );
  const latest = rows.reduce((a, r) => (!a || r.started_at > a.started_at ? r : a), null);
  const newest = rows.filter((r) => r.status === "ready").sort((a, b) => b.finished_at - a.finished_at)[0] || null;
  const chosen = reportId ? rows.find((r) => r.id === reportId && r.status === "ready") || null : null;
  const history = (
    await pool.query(
      `SELECT id, kind, report_date, finished_at, jsonb_array_length(items) AS items
         FROM placement.news_reports WHERE status='ready'
        ORDER BY finished_at DESC LIMIT $1`,
      [HISTORY_LIMIT],
    )
  ).rows;
  return {
    report: chosen || newest,
    latestId: newest?.id ?? null,
    history,
    openings: await openings(pool),
    inbox: (await pool.query("SELECT last_run_at, last_error FROM placement.news_jobs WHERE name='inbox'")).rows[0] ?? null,
    running: latest?.status === "running" ? { id: latest.id, startedAt: latest.started_at } : null,
    lastError: latest?.status === "failed" ? latest.error : null,
  };
}

// An opening that lists no deadline stays on the list this long after a
// search last found it.
export const UNDATED_DAYS = 30;
// The most openings one page load returns.
export const OPENINGS_LIMIT = 600;

const OPEN_SQL = `(o.deadline >= (now() AT TIME ZONE 'Asia/Kolkata')::date
     OR (o.deadline IS NULL AND o.last_seen_at > now() - make_interval(days => ${UNDATED_DAYS})))`;

/** Openings that are still open (hidden ones included, flagged), soonest deadline first. */
export async function openings(pool) {
  const { rows } = await pool.query(
    `SELECT o.id, o.url, o.title, o.organizer, o.category, o.location, o.mode,
            to_char(o.deadline, 'YYYY-MM-DD') AS deadline, o.eligibility, o.summary,
            o.first_seen_at, o.last_seen_at, o.times_seen, o.hidden_at IS NOT NULL AS hidden,
            o.source, o.pending, o.origin
       FROM placement.news_openings o
      WHERE ${OPEN_SQL}
      ORDER BY o.deadline ASC NULLS LAST, o.first_seen_at DESC
      LIMIT $1`,
    [OPENINGS_LIMIT],
  );
  return rows;
}

/**
 * Changes how an opening is listed: hidden (true/false) and, for one waiting
 * for review, approved (listed) or rejected (hidden). False when there is no such opening.
 */
export async function reviewOpening(pool, id, { hidden, approve }, actor) {
  const hide = approve === false ? true : approve === true ? false : hidden;
  const { rowCount } = await pool.query(
    `UPDATE placement.news_openings
        SET hidden_at = CASE WHEN $2::boolean IS NULL THEN hidden_at WHEN $2 THEN coalesce(hidden_at, now()) END,
            hidden_by = CASE WHEN $2::boolean IS NULL THEN hidden_by WHEN $2 THEN $3::uuid END,
            pending = CASE WHEN $4::boolean IS NULL THEN pending ELSE false END
      WHERE id = $1`,
    [id, hide ?? null, actor, approve ?? null],
  );
  return rowCount > 0;
}
export const setOpeningHidden = (pool, id, hidden, actor) => reviewOpening(pool, id, { hidden }, actor);

/**
 * Saves openings: a link seen before keeps its row, its details refreshed (a
 * new value replaces an old one; a missing one keeps the old) and counted as
 * seen again. An officer adding an opening shows it again if it was hidden;
 * one from an email waits for review unless it was already listed.
 * Returns how many openings are new.
 */
export async function saveOpenings(pool, items, { source = "web", pending = false, origin = null, addedBy = null, reportId = null } = {}) {
  if (!items.length) return 0;
  const rows = items.map((i) => ({ ...i, source: i.source || source, company_id: i.company_id ?? null }));
  const { rows: saved } = await pool.query(
    `INSERT INTO placement.news_openings AS o
       (url, title, organizer, category, location, mode, deadline, eligibility, summary, first_report_id,
        source, pending, origin, added_by, company_id)
     SELECT i.url, i.title, i.organizer, i.category, i.location, i.mode, i.deadline::date, i.eligibility, coalesce(i.summary, ''), $2::uuid,
            i.source, $3, $4, $5::uuid, i.company_id
       FROM jsonb_to_recordset($1::jsonb) AS i(
         title text, organizer text, category text, location text, mode text, deadline text,
         eligibility text, summary text, url text, source text, company_id uuid)
     ON CONFLICT (url) DO UPDATE SET
       title = EXCLUDED.title,
       organizer = coalesce(EXCLUDED.organizer, o.organizer),
       category = EXCLUDED.category,
       location = coalesce(EXCLUDED.location, o.location),
       mode = CASE WHEN EXCLUDED.mode = 'unknown' THEN o.mode ELSE EXCLUDED.mode END,
       deadline = coalesce(EXCLUDED.deadline, o.deadline),
       eligibility = coalesce(EXCLUDED.eligibility, o.eligibility),
       summary = CASE WHEN EXCLUDED.summary = '' THEN o.summary ELSE EXCLUDED.summary END,
       company_id = coalesce(o.company_id, EXCLUDED.company_id),
       pending = o.pending AND EXCLUDED.pending,
       hidden_at = CASE WHEN EXCLUDED.source = 'officer' THEN NULL ELSE o.hidden_at END,
       hidden_by = CASE WHEN EXCLUDED.source = 'officer' THEN NULL ELSE o.hidden_by END,
       last_seen_at = now(),
       times_seen = o.times_seen + 1
     RETURNING (xmax = 0) AS inserted`,
    [JSON.stringify(rows), reportId, pending, origin, addedBy],
  );
  return saved.filter((r) => r.inserted).length;
}

async function run(pool, id, deps) {
  try {
    // Each run continues the rotation of searches from where the last one stopped.
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM placement.news_reports WHERE id <> $1", [id]);
    const [web, structured] = await Promise.allSettled([
      generateNewsReport({ ...deps, rotation: deps.rotation ?? rows[0].n }),
      (deps.collectSources ?? collectSources)(pool, deps),
    ]);
    const sources = structured.status === "fulfilled" ? structured.value : { items: [], failed: ["sources"] };
    if (web.status === "rejected" && !sources.items.length) throw web.reason;
    const found = web.status === "fulfilled" ? web.value : { items: [], sources: [], cost: 0 };
    const seen = new Set(found.items.map((i) => i.url));
    const items = [...found.items.map((i) => ({ ...i, source: "web" })), ...sources.items.filter((i) => !seen.has(i.url) && seen.add(i.url))];
    const notes = [];
    if (web.status === "rejected") notes.push("The web search failed this time; only job boards and contest lists were read.");
    else if (/searches failed/.test(found.summary)) notes.push(found.summary.slice(found.summary.indexOf(".") + 2));
    if (sources.failed?.length) notes.push(`Not reachable this time: ${sources.failed.join(", ")}.`);
    const summary = [summarize(items), ...notes].join(" ");
    const updated = await pool.query(
      `UPDATE placement.news_reports SET status='ready', finished_at=now(), summary=$2, items=$3::jsonb, sources=$4::jsonb, cost_usd=$5
        WHERE id=$1 AND status='running' RETURNING id`,
      [id, summary, JSON.stringify(items), JSON.stringify(found.sources), found.cost.toFixed(5)],
    );
    if (updated.rows.length) await saveOpenings(pool, items, { reportId: id });
  } catch (error) {
    const message = String(error?.message || "The report could not be made.").slice(0, 300);
    await pool
      .query("UPDATE placement.news_reports SET status='failed', finished_at=now(), error=$2 WHERE id=$1 AND status='running'", [id, message])
      .catch(() => {});
    console.error(JSON.stringify({ event: "news_report_failed", status: error?.status, message }));
  }
}

/**
 * Starts today's automatic report unless another instance already has, or
 * restarts it when today's run failed (or was left running by a restart).
 * Returns { done } (the run) or null.
 */
export async function startDaily(pool, deps) {
  const today = istDate(deps.now ?? new Date());
  await expireStale(pool);
  // The unique daily row admits one run per day; a failed one is reused for
  // the retry. Concurrent instances serialise on that row, so one restarts it.
  const { rows } = await pool.query(
    `INSERT INTO placement.news_reports(kind, report_date) VALUES ('daily', $1)
      ON CONFLICT (report_date) WHERE kind='daily' DO UPDATE
        SET status='running', started_at=now(), finished_at=NULL, summary=NULL,
            items='[]'::jsonb, sources='[]'::jsonb, error=NULL, cost_usd=NULL
        WHERE placement.news_reports.status='failed'
      RETURNING id`,
    [today],
  );
  return rows[0] ? { done: run(pool, rows[0].id, deps) } : null;
}

/**
 * Starts a manual report unless one is running or finished within the
 * cooldown. Returns { id, started } and, when started, the run promise.
 */
export async function startManual(pool, actor, deps) {
  await expireStale(pool);
  const recentSql = `SELECT id FROM placement.news_reports
      WHERE status='running' OR (status='ready' AND finished_at > now() - make_interval(mins => $1))
      ORDER BY started_at DESC LIMIT 1`;
  // One statement checks and inserts; the one-running-manual index makes a
  // concurrent second insert a no-op, so two clicks start one run.
  const { rows } = await pool.query(
    `INSERT INTO placement.news_reports(kind, report_date, requested_by)
      SELECT 'manual', $2, $3 WHERE NOT EXISTS(${recentSql})
      ON CONFLICT (kind) WHERE kind='manual' AND status='running' DO NOTHING RETURNING id`,
    [REFRESH_COOLDOWN_MINUTES, istDate(deps.now ?? new Date()), actor],
  );
  if (rows[0]) return { id: rows[0].id, started: true, done: run(pool, rows[0].id, deps) };
  const recent = await pool.query(recentSql, [REFRESH_COOLDOWN_MINUTES]);
  return { id: recent.rows[0]?.id ?? null, started: false, done: null };
}
