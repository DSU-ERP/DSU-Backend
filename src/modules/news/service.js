// Stores News reports and runs them. A run is started by inserting a 'running'
// row; the generator then fills it in. Runs left 'running' by a restart are
// marked failed after STALE_MINUTES so a new one can start.
import { generateNewsReport, istDate } from "./generator.js";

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
    running: latest?.status === "running" ? { id: latest.id, startedAt: latest.started_at } : null,
    lastError: latest?.status === "failed" ? latest.error : null,
  };
}

async function run(pool, id, deps) {
  try {
    const result = await generateNewsReport(deps);
    await pool.query(
      `UPDATE placement.news_reports SET status='ready', finished_at=now(), summary=$2, items=$3::jsonb, sources=$4::jsonb, cost_usd=$5
        WHERE id=$1 AND status='running'`,
      [id, result.summary, JSON.stringify(result.items), JSON.stringify(result.sources), result.cost.toFixed(5)],
    );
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
