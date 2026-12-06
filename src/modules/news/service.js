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

export async function newsState(pool) {
  await expireStale(pool);
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM placement.news_reports
      WHERE id = (SELECT id FROM placement.news_reports WHERE status='ready' ORDER BY finished_at DESC LIMIT 1)
         OR id = (SELECT id FROM placement.news_reports ORDER BY started_at DESC LIMIT 1)`,
  );
  const latest = rows.reduce((a, r) => (!a || r.started_at > a.started_at ? r : a), null);
  const report = rows.filter((r) => r.status === "ready").sort((a, b) => b.finished_at - a.finished_at)[0] || null;
  return {
    report,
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

/** Starts today's automatic report unless another instance already has. Returns { done } (the run) or null. */
export async function startDaily(pool, deps) {
  const today = istDate(deps.now ?? new Date());
  const { rows } = await pool.query(
    `INSERT INTO placement.news_reports(kind, report_date) VALUES ('daily', $1)
      ON CONFLICT (report_date) WHERE kind='daily' DO NOTHING RETURNING id`,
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
  const recent = await pool.query(
    `SELECT id FROM placement.news_reports
      WHERE status='running' OR (status='ready' AND finished_at > now() - make_interval(mins => $1))
      ORDER BY started_at DESC LIMIT 1`,
    [REFRESH_COOLDOWN_MINUTES],
  );
  if (recent.rows[0]) return { id: recent.rows[0].id, started: false, done: null };
  const { rows } = await pool.query(
    "INSERT INTO placement.news_reports(kind, report_date, requested_by) VALUES ('manual', $1, $2) RETURNING id",
    [istDate(deps.now ?? new Date()), actor],
  );
  return { id: rows[0].id, started: true, done: run(pool, rows[0].id, deps) };
}
