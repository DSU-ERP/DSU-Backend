// Officer performance: the company outreach log, metrics, the Chief's team
// view and leaderboard. Every function takes a client already inside
// withActor; routes decide who may call what (juniors: their own rows only).
import { httpError } from "../../platform/http/errors.js";
import { addDays, cohortLabel, cohortYear, istToday, period, weekStart } from "./periods.js";

// Smallest cohort that can be ranked on conversion ratio: 1 of 1 is not 100%.
export const MIN_COHORT = 3;
export const OPEN = ["approached", "responded", "interested"];

export async function officerAccess(client) {
  return (await client.query("SELECT placement.officer_access() AS access")).rows[0]?.access ?? null;
}

export async function people(client) {
  // Hidden accounts (internal testing logins) are never listed, not even to themselves.
  const { rows } = await client.query("SELECT user_id AS id, name, email, access, active FROM placement.officer_people() WHERE NOT hidden ORDER BY lower(name)");
  return rows;
}

const ROW_SQL = `SELECT e.id, e.company_id AS "companyId", e.company_name AS company, e.company_industry AS industry, e.officer_id AS "officerId",
  e.cohort_year AS "cohortYear", e.eff_status AS status, e.status AS "recordedStatus",
  e.approached_on::text AS "approachedOn", e.eff_converted_on::text AS "convertedOn", e.rejected_on::text AS "rejectedOn",
  e.rejection_reason AS "rejectionReason", e.follow_up_on::text AS "followUpOn", e.expected_hiring_on::text AS "expectedHiringOn",
  e.last_contact_on::text AS "lastContactOn", e.first_drive_on::text AS "firstDriveOn", e.notes, e.revision,
  e.responded_on::text AS "respondedOn", e.interested_on::text AS "interestedOn",
  e.recruiter_name AS "recruiterName", e.recruiter_role AS "recruiterRole", e.recruiter_email AS "recruiterEmail",
  e.recruiter_phone AS "recruiterPhone", e.requirements, e.drives,
  e.company_hr_name AS "companyHrName", e.company_hr_email AS "companyHrEmail", e.company_hr_phone AS "companyHrPhone",
  e.updated_at AS "updatedAt"
  FROM placement.outreach_effective e`;

/** Outreach rows for some officers in one cohort, newest activity first. */
export async function outreachRows(client, officerIds, cohort) {
  const { rows } = await client.query(
    `${ROW_SQL} WHERE e.officer_id = ANY($1::uuid[]) AND e.cohort_year = $2
     ORDER BY CASE WHEN e.eff_status IN ('approached','responded','interested') THEN 0 ELSE 1 END, e.follow_up_on NULLS LAST, e.updated_at DESC`,
    [officerIds, cohort],
  );
  return rows;
}

async function outreachRow(client, id) {
  return (await client.query(`${ROW_SQL} WHERE e.id = $1`, [id])).rows[0] ?? null;
}

export async function activity(client, outreachIds, limit = 400) {
  if (!outreachIds.length) return [];
  const { rows } = await client.query(
    `SELECT a.id::text, a.outreach_id AS "outreachId", a.kind, a.on_date::text AS "onDate", a.due_on::text AS "dueOn",
       a.from_status AS "fromStatus", a.to_status AS "toStatus", a.note, a.channel, a.created_at AS "createdAt", a.actor_id AS "actorId"
     FROM placement.outreach_activity a WHERE a.outreach_id = ANY($1::uuid[]) ORDER BY a.id DESC LIMIT $2`,
    [outreachIds, limit],
  );
  return rows;
}

/**
 * Per-officer numbers for a date window ({from, to}) or a cohort ({cohort}).
 * Window: counts by the day each thing happened; the conversion cohort is the
 * companies approached in the window. Cohort: everything in that academic year.
 */
export async function metrics(client, officerIds, { from, to, cohort = null }, today) {
  const empty = () => ({ approached: 0, responded: 0, interested: 0, drives: 0, followUpsOverdue: 0, followUpsPending: 0, converted: 0, rejected: 0, pending: 0, cohortConverted: 0, offers: 0, placed: 0, followUpsDue: 0, followUpsMissed: 0, assisted: 0, leadsGiven: 0 });
  const out = new Map(officerIds.map((id) => [id, empty()]));
  if (!officerIds.length) return out;
  const set = (rows) => rows.forEach((r) => Object.assign(out.get(r.officer_id) ?? {}, Object.fromEntries(Object.entries(r).filter(([k]) => k !== "officer_id"))));

  const companies = cohort == null
    ? await client.query(
        `SELECT officer_id,
           count(*) FILTER (WHERE new_business AND approached_on BETWEEN $2 AND $3)::int AS approached,
           count(*) FILTER (WHERE new_business AND eff_converted_on BETWEEN $2 AND $3)::int AS converted,
           count(*) FILTER (WHERE new_business AND eff_status = 'rejected' AND rejected_on BETWEEN $2 AND $3)::int AS rejected,
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested') AND approached_on <= $3)::int AS pending,
           count(*) FILTER (WHERE new_business AND approached_on BETWEEN $2 AND $3 AND eff_converted_on <= $4)::int AS "cohortConverted",
           count(*) FILTER (WHERE new_business AND approached_on BETWEEN $2 AND $3 AND eff_responded_on <= $4)::int AS responded,
           count(*) FILTER (WHERE new_business AND approached_on BETWEEN $2 AND $3 AND eff_interested_on <= $4)::int AS interested,
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested') AND follow_up_on < $4)::int AS "followUpsOverdue",
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested') AND follow_up_on >= $4)::int AS "followUpsPending"
         FROM placement.outreach_effective WHERE officer_id = ANY($1::uuid[]) GROUP BY officer_id`,
        [officerIds, from, to, today],
      )
    : await client.query(
        `SELECT officer_id, count(*) FILTER (WHERE new_business)::int AS approached,
           count(*) FILTER (WHERE new_business AND eff_status = 'converted')::int AS converted,
           count(*) FILTER (WHERE new_business AND eff_status = 'rejected')::int AS rejected,
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested'))::int AS pending,
           count(*) FILTER (WHERE new_business AND eff_status = 'converted')::int AS "cohortConverted",
           count(*) FILTER (WHERE new_business AND eff_responded_on IS NOT NULL)::int AS responded,
           count(*) FILTER (WHERE new_business AND eff_interested_on IS NOT NULL)::int AS interested,
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested') AND follow_up_on < $3)::int AS "followUpsOverdue",
           count(*) FILTER (WHERE eff_status IN ('approached','responded','interested') AND follow_up_on >= $3)::int AS "followUpsPending"
         FROM placement.outreach_effective WHERE officer_id = ANY($1::uuid[]) AND cohort_year = $2 GROUP BY officer_id`,
        [officerIds, cohort, today],
      );
  set(companies.rows);

  const offers = cohort == null
    ? await client.query(
        `SELECT officer_id, count(*)::int AS offers,
           count(DISTINCT student_id) FILTER (WHERE status IN ('offered','accepted'))::int AS placed
         FROM placement.outreach_offers WHERE officer_id = ANY($1::uuid[]) AND offered_on BETWEEN $2 AND $3 GROUP BY officer_id`,
        [officerIds, from, to],
      )
    : await client.query(
        `SELECT officer_id, count(*)::int AS offers,
           count(DISTINCT student_id) FILTER (WHERE status IN ('offered','accepted'))::int AS placed
         FROM placement.outreach_offers WHERE officer_id = ANY($1::uuid[]) AND cohort_year = $2 GROUP BY officer_id`,
        [officerIds, cohort],
      );
  set(offers.rows);

  // Drives for the officer's companies, added after the approach (each drive once).
  const drives = await client.query(
    `SELECT e.officer_id, count(DISTINCT d.id)::int AS drives
     FROM placement.outreach_effective e JOIN placement.outreach_company_drives d ON d.company_id = e.company_id
       AND d.cohort_year = e.cohort_year AND d.status <> 'cancelled' AND d.created_on >= e.approached_on
     WHERE e.officer_id = ANY($1::uuid[]) AND ${cohort == null ? "d.created_on BETWEEN $2 AND $3" : "e.cohort_year = $2"}
     GROUP BY e.officer_id`,
    cohort == null ? [officerIds, from, to] : [officerIds, cohort],
  );
  set(drives.rows);

  // Assisted recruitment: live drives an officer brought for a company someone
  // else acquired. Credited separately; never a new acquisition.
  const assisted = await client.query(
    `SELECT submitted_by AS officer_id, count(*)::int AS assisted
     FROM placement.outreach_company_drives
     WHERE submitted_by = ANY($1::uuid[]) AND lead_owner_id IS NOT NULL AND lead_owner_id <> submitted_by
       AND published AND status <> 'cancelled' AND ${cohort == null ? "created_on BETWEEN $2 AND $3" : "cohort_year = $2"}
     GROUP BY submitted_by`,
    cohort == null ? [officerIds, from, to] : [officerIds, cohort],
  );
  set(assisted.rows);

  // Leads given: live drives other officers brought for companies this officer acquired.
  const given = await client.query(
    `SELECT lead_owner_id AS officer_id, count(*)::int AS "leadsGiven"
     FROM placement.outreach_company_drives
     WHERE lead_owner_id = ANY($1::uuid[]) AND submitted_by IS NOT NULL AND submitted_by <> lead_owner_id
       AND published AND status <> 'cancelled' AND ${cohort == null ? "created_on BETWEEN $2 AND $3" : "cohort_year = $2"}
     GROUP BY lead_owner_id`,
    cohort == null ? [officerIds, from, to] : [officerIds, cohort],
  );
  set(given.rows);

  const follow = await followUps(client, officerIds, from, to, today);
  for (const f of follow) {
    const m = out.get(f.officer_id);
    if (!m) continue;
    m.followUpsDue++;
    if (f.missed) m.followUpsMissed++;
  }
  return out;
}

/**
 * Follow-ups that fell due in [from, to] before today. A follow-up moved to a
 * different date before it fell due is replaced, not counted; one is missed
 * when nobody logged contact between setting it and its date, and the company
 * was still open on that date.
 */
export async function followUps(client, officerIds, from, to, today) {
  const { rows } = await client.query(
    `WITH f AS (
       SELECT DISTINCT ON (a.outreach_id, a.due_on) a.id, a.outreach_id, a.due_on
       FROM placement.outreach_activity a
       WHERE a.kind = 'follow_up' AND a.due_on BETWEEN $2 AND $3 AND a.due_on < $4
         AND NOT EXISTS (SELECT 1 FROM placement.outreach_activity n
           WHERE n.outreach_id = a.outreach_id AND n.kind = 'follow_up' AND n.id > a.id
             AND n.on_date <= a.due_on AND n.due_on IS DISTINCT FROM a.due_on)
       ORDER BY a.outreach_id, a.due_on, a.id)
     SELECT o.officer_id, o.id AS "outreachId", o.company_name AS company, f.due_on::text AS "dueOn",
       NOT EXISTS (SELECT 1 FROM placement.outreach_activity x
         WHERE x.outreach_id = f.outreach_id AND x.kind IN ('contact','status') AND x.id > f.id AND x.on_date <= f.due_on)
       AND NOT (coalesce(o.eff_converted_on <= f.due_on, false) OR (o.eff_status = 'rejected' AND o.rejected_on <= f.due_on)) AS missed
     FROM f JOIN placement.outreach_effective o ON o.id = f.outreach_id
     WHERE o.officer_id = ANY($1::uuid[]) ORDER BY f.due_on`,
    [officerIds, from, to, today],
  );
  return rows;
}

/** Students placed across officers, counted once each (department totals). */
async function distinctPlaced(client, officerIds, { from, to, cohort = null }) {
  const { rows } = await client.query(
    cohort == null
      ? `SELECT count(DISTINCT student_id)::int AS n FROM placement.outreach_offers
         WHERE officer_id = ANY($1::uuid[]) AND status IN ('offered','accepted') AND offered_on BETWEEN $2 AND $3`
      : `SELECT count(DISTINCT student_id)::int AS n FROM placement.outreach_offers
         WHERE officer_id = ANY($1::uuid[]) AND status IN ('offered','accepted') AND cohort_year = $2`,
    cohort == null ? [officerIds, from, to] : [officerIds, cohort],
  );
  return rows[0].n;
}

export async function targets(client, officerIds, cohort) {
  const { rows } = await client.query(
    `SELECT officer_id, companies, offers, placed, month_companies, month_offers, month_placed,
            week_companies, week_offers, week_placed, updated_at AS "updatedAt" FROM placement.officer_targets
     WHERE officer_id = ANY($1::uuid[]) AND cohort_year = $2`,
    [officerIds, cohort],
  );
  // Monthly and weekly targets apply to every month / week of the academic year.
  return new Map(rows.map((r) => [r.officer_id, {
    companies: r.companies, offers: r.offers, placed: r.placed,
    month: { companies: r.month_companies, offers: r.month_offers, placed: r.month_placed },
    week: { companies: r.week_companies, offers: r.week_offers, placed: r.week_placed },
    updatedAt: r.updatedAt,
  }]));
}

/** Achievement against the year's target: the mean of each set target, each capped at 100%. */
export function achievement(target, yearMetrics) {
  if (!target) return null;
  const parts = [
    [target.companies, yearMetrics.converted],
    [target.offers, yearMetrics.offers],
    [target.placed, yearMetrics.placed],
  ].filter(([t]) => t > 0);
  if (!parts.length) return null;
  const capped = parts.reduce((s, [t, a]) => s + Math.min(a / t, 1), 0) / parts.length;
  const raw = parts.reduce((s, [t, a]) => s + a / t, 0) / parts.length;
  return { percent: Math.round(capped * 1000) / 10, raw: Math.round(raw * 1000) / 10 };
}

export function ratio(m) {
  if (!m.approached) return null;
  return { value: Math.round((m.cohortConverted / m.approached) * 1000) / 10, converted: m.cohortConverted, approached: m.approached, ranked: m.approached >= MIN_COHORT };
}

/** Ranks with ties sharing a place; zero or missing values are not ranked. */
function rank(list, value) {
  const scored = list.map((o) => ({ o, v: value(o) })).filter((x) => x.v != null && x.v > 0);
  scored.sort((a, b) => b.v - a.v || a.o.name.localeCompare(b.o.name));
  let place = 0, last = null;
  return scored.map((x, i) => {
    if (x.v !== last) { place = i + 1; last = x.v; }
    return { officerId: x.o.id, name: x.o.name, value: x.v, rank: place };
  });
}

/**
 * Leaderboard categories for one period. "Best performer" weighs companies
 * converted (40), students placed (30), a ranked conversion ratio (20) and
 * follow-up discipline (10), each against the best in the team.
 */
export function leaderboard(officers) {
  const max = (f) => Math.max(0, ...officers.map(f));
  const maxConv = max((o) => o.metrics.converted), maxPlaced = max((o) => o.metrics.placed);
  const best = officers.map((o) => {
    const m = o.metrics;
    const active = m.approached + m.converted + m.placed + m.followUpsDue > 0;
    if (!active) return { ...o, score: 0 };
    const r = o.ratio?.ranked ? o.ratio.value / 100 : 0;
    const discipline = m.followUpsDue ? 1 - m.followUpsMissed / m.followUpsDue : 1;
    const score = 40 * (maxConv ? m.converted / maxConv : 0) + 30 * (maxPlaced ? m.placed / maxPlaced : 0) + 20 * r + 10 * discipline;
    return { ...o, score: Math.round(score * 10) / 10 };
  });
  return {
    best: rank(best, (o) => o.score),
    ratio: rank(officers, (o) => (o.ratio?.ranked ? o.ratio.value : null)),
    converted: rank(officers, (o) => o.metrics.converted),
    placed: rank(officers, (o) => o.metrics.placed),
    assisted: rank(officers, (o) => o.metrics.assisted),
    target: rank(officers, (o) => o.achievement?.percent ?? null),
  };
}

function department(officers, placedDistinct) {
  const sum = (f) => officers.reduce((s, o) => s + f(o.metrics), 0);
  const d = {
    approached: sum((m) => m.approached), converted: sum((m) => m.converted), rejected: sum((m) => m.rejected),
    responded: sum((m) => m.responded), interested: sum((m) => m.interested), drives: sum((m) => m.drives),
    followUpsOverdue: sum((m) => m.followUpsOverdue), followUpsPending: sum((m) => m.followUpsPending),
    pending: sum((m) => m.pending), cohortConverted: sum((m) => m.cohortConverted), offers: sum((m) => m.offers), assisted: sum((m) => m.assisted), leadsGiven: sum((m) => m.leadsGiven),
    placed: placedDistinct, followUpsDue: sum((m) => m.followUpsDue), followUpsMissed: sum((m) => m.followUpsMissed),
  };
  return { ...d, ratio: ratio(d) };
}

/** Everything the Chief's Team page shows for one period. */
export async function teamView(client, { kind = "week", day, today = istToday() }) {
  const p = period(kind, day);
  const list = await people(client);
  const ids = list.map((o) => o.id);
  const scope = p.kind === "year" ? { cohort: p.cohort, from: p.from, to: p.to } : { from: p.from, to: p.to };
  const prevScope = p.previous;
  const year = cohortYear(p.kind === "year" ? p.from : p.to);
  const [now, before, yearM, tg, placedNow, placedBefore] = await Promise.all([
    metrics(client, ids, scope, today),
    metrics(client, ids, prevScope, today),
    metrics(client, ids, { cohort: year, from: `${year}-06-01`, to: `${year + 1}-05-31` }, today),
    targets(client, ids, year),
    distinctPlaced(client, ids, scope),
    distinctPlaced(client, ids, prevScope),
  ]);
  const officers = list
    .map((o) => {
      const m = now.get(o.id), y = yearM.get(o.id);
      const t = tg.get(o.id) ?? null;
      return {
        ...o, metrics: m, previous: before.get(o.id), ratio: ratio(m), yearMetrics: y,
        target: t, achievement: achievement(t, y),
        // This week's or month's numbers against the weekly / monthly target.
        periodAchievement: p.kind === "week" || p.kind === "month" ? achievement(t?.[p.kind], m) : null,
      };
    })
    // Former officers stay only while they have records in the period.
    .filter((o) => o.active || o.metrics.approached + o.metrics.converted + o.metrics.offers + o.yearMetrics.approached > 0);
  const totals = department(officers, placedNow);
  const previousTotals = department(officers.map((o) => ({ metrics: o.previous })), placedBefore);
  return {
    period: { kind: p.kind, from: p.from, to: p.to, label: p.label, cohort: year, cohortLabel: cohortLabel(year) },
    previous: p.previous,
    minCohort: MIN_COHORT,
    officers,
    department: totals,
    previousDepartment: previousTotals,
    leaderboard: leaderboard(officers),
  };
}

/** Follow-ups, expected hiring dates and drives coming up for some officers. */
export async function upcoming(client, officerIds, today, days = 21) {
  const until = addDays(today, days);
  const [follow, hiring, drives] = await Promise.all([
    client.query(
      `SELECT e.id AS "outreachId", e.officer_id AS "officerId", e.company_name AS company, e.follow_up_on::text AS date,
         e.follow_up_on < $2 AS overdue
       FROM placement.outreach_effective e
       WHERE e.officer_id = ANY($1::uuid[]) AND e.eff_status IN ('approached','responded','interested') AND e.follow_up_on <= $3
       ORDER BY e.follow_up_on`,
      [officerIds, today, until],
    ),
    client.query(
      `SELECT e.id AS "outreachId", e.officer_id AS "officerId", e.company_name AS company, e.expected_hiring_on::text AS date, e.eff_status AS status
       FROM placement.outreach_effective e
       WHERE e.officer_id = ANY($1::uuid[]) AND e.eff_status <> 'rejected' AND e.expected_hiring_on BETWEEN $2 AND $3
       ORDER BY e.expected_hiring_on`,
      [officerIds, today, until],
    ),
    client.query(
      `SELECT DISTINCT d.id AS "driveId", e.officer_id AS "officerId", e.company_name AS company, d.title, d.drive_date::text AS date,
         d.registration_deadline::text AS "registrationDeadline", d.status
       FROM placement.outreach_effective e JOIN placement.outreach_company_drives d ON d.company_id = e.company_id
         AND d.cohort_year = e.cohort_year AND d.status IN ('upcoming','ongoing')
       WHERE e.officer_id = ANY($1::uuid[]) AND (d.drive_date IS NULL OR d.drive_date BETWEEN $2 AND $3)
       ORDER BY 5 NULLS LAST`,
      [officerIds, today, until],
    ),
  ]);
  return { followUps: follow.rows, hiring: hiring.rows, drives: drives.rows };
}

/** The officers' companies hiring now: converted, with an upcoming or ongoing drive, and its requirements. */
export async function hiringNow(client, officerIds) {
  const { rows } = await client.query(
    `SELECT d.id AS "driveId", e.id AS "outreachId", e.officer_id AS "officerId", e.company_name AS company, d.title, d.status,
       d.drive_date::text AS "driveDate", d.registration_deadline::text AS "registrationDeadline", d.package_lpa::float AS "packageLpa",
       d.branches, d.min_cgpa::float AS "minCgpa", d.max_backlogs AS "maxBacklogs", e.requirements
     FROM placement.outreach_effective e JOIN placement.outreach_company_drives d ON d.company_id = e.company_id
       AND d.cohort_year = e.cohort_year AND d.created_on >= e.approached_on AND d.status IN ('upcoming','ongoing')
     WHERE e.officer_id = ANY($1::uuid[]) ORDER BY d.drive_date NULLS LAST, e.company_name`,
    [officerIds],
  );
  return rows;
}

/** One officer's own numbers: this week, month and year against the one before. */
export async function officerSummary(client, officerId, today = istToday()) {
  const out = {};
  for (const kind of ["week", "month", "year"]) {
    const p = period(kind, today);
    const scope = kind === "year" ? { cohort: p.cohort, from: p.from, to: p.to } : { from: p.from, to: p.to };
    const prev = kind === "year" ? { cohort: p.previous.cohort, from: p.previous.from, to: p.previous.to } : p.previous;
    const [m, b] = await Promise.all([metrics(client, [officerId], scope, today), metrics(client, [officerId], prev, today)]);
    out[kind] = { from: p.from, to: p.to, label: p.label, metrics: m.get(officerId), previous: b.get(officerId), ratio: ratio(m.get(officerId)) };
  }
  const year = cohortYear(today);
  const target = (await targets(client, [officerId], year)).get(officerId) ?? null;
  out.week.achievement = achievement(target?.week, out.week.metrics);
  out.month.achievement = achievement(target?.month, out.month.metrics);
  return { ...out, target, achievement: achievement(target, out.year.metrics), cohort: year, cohortLabel: cohortLabel(year) };
}

/** Converted and approached per week for the last `weeks` weeks (drill-down chart). */
export async function weeklyTrend(client, officerId, today, weeks = 8) {
  const start = weekStart(today);
  const out = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const from = addDays(start, -7 * i);
    const m = (await metrics(client, [officerId], { from, to: addDays(from, 6) }, today)).get(officerId);
    out.push({ weekStart: from, approached: m.approached, converted: m.converted, rejected: m.rejected, placed: m.placed, offers: m.offers });
  }
  return out;
}

/**
 * Companies to pick from when logging an approach: marked when another officer
 * handles them this cohort, or when someone else owns them permanently.
 */
export async function companyChoices(client, officerId, cohort) {
  const { rows } = await client.query(
    `SELECT c.id, c.name, o.officer_id = $1 AS mine, (o.id IS NOT NULL OR (c.owner_id IS NOT NULL AND c.owner_id <> $1)) AS taken,
       coalesce(c.owner_id = $1, false) AS "ownedByMe", c.owner_id IS NOT NULL AS owned,
       EXISTS (SELECT 1 FROM placement.outreach_company_drives d WHERE d.company_id = c.id AND d.status <> 'cancelled'
               AND d.cohort_year = $2) AS "hasDrive"
     FROM placement.outreach_companies c LEFT JOIN placement.outreach o ON o.company_id = c.id AND o.cohort_year = $2
     WHERE c.active ORDER BY lower(c.name)`,
    [officerId, cohort],
  );
  return rows;
}

const RECRUITER = [["recruiterName", "recruiter_name"], ["recruiterRole", "recruiter_role"], ["recruiterEmail", "recruiter_email"], ["recruiterPhone", "recruiter_phone"]];
const STAGE = { approached: 0, responded: 1, interested: 2, converted: 3, rejected: -1 };

const log = (client, row) =>
  client.query(
    `INSERT INTO placement.outreach_activity(outreach_id, actor_id, kind, on_date, due_on, from_status, to_status, note, channel)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [row.id, row.actor, row.kind, row.on, row.due ?? null, row.from ?? null, row.to ?? null, row.note ?? null, row.channel ?? null],
  );

export async function createOutreach(client, actor, access, body, today = istToday()) {
  const officerId = body.officerId && access === "full" ? body.officerId : actor;
  const cohort = body.cohortYear ?? cohortYear(today);
  const approachedOn = body.approachedOn ?? today;
  if (approachedOn > today) throw httpError(400, "OUTREACH_FUTURE", "The approach date cannot be in the future.");
  if (body.followUpOn && body.followUpOn < today) throw httpError(400, "OUTREACH_FOLLOW_UP_PAST", "Pick a follow-up date from today on.");
  const officer = await client.query("SELECT 1 FROM placement.officer_people() WHERE user_id = $1 AND active", [officerId]);
  if (!officer.rowCount) throw httpError(400, "OUTREACH_OFFICER", "That officer is not active.");
  const company = await client.query("SELECT 1 FROM placement.outreach_companies WHERE id = $1", [body.companyId]);
  if (!company.rowCount) throw httpError(404, "OUTREACH_COMPANY", "That company no longer exists.");
  // A drive that already existed before the approach is not this officer's conversion.
  const before = await client.query(
    `SELECT 1 FROM placement.outreach_company_drives WHERE company_id = $1 AND status <> 'cancelled' AND cohort_year = $2
       AND created_on < $3 LIMIT 1`,
    [body.companyId, cohort, approachedOn],
  );
  if (before.rowCount)
    throw httpError(409, "OUTREACH_ALREADY_HIRING", `This company already has a ${cohortLabel(cohort)} drive, so it cannot be logged as a new approach.`);
  const status = body.status ?? "approached";
  const inserted = await client.query(
    `INSERT INTO placement.outreach(company_id, officer_id, cohort_year, status, approached_on, follow_up_on, expected_hiring_on, notes, last_contact_on,
       responded_on, interested_on, recruiter_name, recruiter_role, recruiter_email, recruiter_phone, requirements)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$5,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT (company_id, cohort_year) DO NOTHING RETURNING id`,
    [body.companyId, officerId, cohort, status, approachedOn, body.followUpOn ?? null, body.expectedHiringOn ?? null, body.notes ?? null,
     STAGE[status] >= 1 ? approachedOn : null, STAGE[status] >= 2 ? approachedOn : null,
     body.recruiterName || null, body.recruiterRole || null, body.recruiterEmail || null, body.recruiterPhone || null, body.requirements || null],
  );
  if (!inserted.rowCount) {
    const owner = (await client.query("SELECT officer_id FROM placement.outreach WHERE company_id = $1 AND cohort_year = $2", [body.companyId, cohort])).rows[0];
    throw httpError(409, "OUTREACH_TAKEN",
      owner?.officer_id === officerId
        ? `This company is already in the ${cohortLabel(cohort)} outreach log.`
        : `Another officer is already handling this company for ${cohortLabel(cohort)}.`);
  }
  const id = inserted.rows[0].id;
  await log(client, { id, actor, kind: "created", on: approachedOn, to: status, note: body.notes, channel: body.channel });
  if (body.followUpOn) await log(client, { id, actor, kind: "follow_up", on: today, due: body.followUpOn });
  if (body.expectedHiringOn) await log(client, { id, actor, kind: "hiring_date", on: today, due: body.expectedHiringOn });
  return outreachRow(client, id);
}

export async function getOutreach(client, actor, access, id) {
  const row = await outreachRow(client, id);
  if (!row || (access !== "full" && row.officerId !== actor)) throw httpError(404, "OUTREACH_NOT_FOUND", "That outreach entry does not exist.");
  return { ...row, activity: await activity(client, [id], 200) };
}

export async function updateOutreach(client, actor, access, id, body, today = istToday()) {
  const current = (await client.query(
    `SELECT id, officer_id, status, revision, notes, rejection_reason, converted_on::text, rejected_on::text,
       follow_up_on::text, expected_hiring_on::text, last_contact_on::text, responded_on::text, interested_on::text,
       recruiter_name, recruiter_role, recruiter_email, recruiter_phone, requirements FROM placement.outreach WHERE id = $1 FOR UPDATE`,
    [id],
  )).rows[0];
  if (!current || (access !== "full" && current.officer_id !== actor)) throw httpError(404, "OUTREACH_NOT_FOUND", "That outreach entry does not exist.");
  if (current.revision !== body.revision) throw httpError(409, "OUTREACH_STALE", "Someone changed this entry. Reload and try again.");
  const row = { ...current };
  if (body.contacted) {
    row.last_contact_on = today;
    await log(client, { id, actor, kind: "contact", on: today, note: body.contactNote ?? null, channel: body.channel ?? null });
  }
  if (body.status && body.status !== current.status) {
    if (body.status === "rejected" && !body.rejectionReason?.trim())
      throw httpError(400, "OUTREACH_REASON", "Say why the company did not convert.");
    row.status = body.status;
    row.converted_on = body.status === "converted" ? today : null;
    row.rejected_on = body.status === "rejected" ? today : null;
    row.rejection_reason = body.status === "rejected" ? body.rejectionReason.trim() : null;
    // Reaching a stage records the first day it was reached (earlier stages too).
    if (STAGE[body.status] >= 1) row.responded_on ??= today;
    if (STAGE[body.status] >= 2) row.interested_on ??= today;
    if (!OPEN.includes(body.status)) row.follow_up_on = null;
    await log(client, { id, actor, kind: "status", on: today, from: current.status, to: body.status, note: row.rejection_reason });
  } else if (body.rejectionReason !== undefined && current.status === "rejected") {
    if (!body.rejectionReason?.trim()) throw httpError(400, "OUTREACH_REASON", "Say why the company did not convert.");
    row.rejection_reason = body.rejectionReason.trim();
  }
  if (body.followUpOn !== undefined && body.followUpOn !== current.follow_up_on) {
    if (body.followUpOn && body.followUpOn < today) throw httpError(400, "OUTREACH_FOLLOW_UP_PAST", "Pick a follow-up date from today on.");
    if (body.followUpOn && !OPEN.includes(row.status)) throw httpError(400, "OUTREACH_CLOSED", "Reopen the company before planning a follow-up.");
    row.follow_up_on = body.followUpOn;
    await log(client, { id, actor, kind: "follow_up", on: today, due: body.followUpOn });
  }
  if (body.expectedHiringOn !== undefined && body.expectedHiringOn !== current.expected_hiring_on) {
    row.expected_hiring_on = body.expectedHiringOn;
    await log(client, { id, actor, kind: "hiring_date", on: today, due: body.expectedHiringOn });
  }
  const recruiterChanged = RECRUITER.filter(([k, col]) => body[k] !== undefined && (body[k] || null) !== current[col]);
  if (recruiterChanged.length) {
    for (const [k, col] of recruiterChanged) row[col] = body[k] || null;
    await log(client, { id, actor, kind: "recruiter", on: today, note: [row.recruiter_name, row.recruiter_role].filter(Boolean).join(", ") || null });
  }
  if (body.requirements !== undefined && (body.requirements || null) !== current.requirements) {
    row.requirements = body.requirements || null;
    await log(client, { id, actor, kind: "requirements", on: today, note: row.requirements });
  }
  if (body.notes !== undefined && body.notes !== current.notes) {
    row.notes = body.notes;
    await log(client, { id, actor, kind: "note", on: today, note: body.notes });
  }
  if (body.officerId && body.officerId !== current.officer_id) {
    if (access !== "full") throw httpError(403, "OUTREACH_REASSIGN", "Only the Chief Placement Officer can reassign a company.");
    const ok = await client.query("SELECT 1 FROM placement.officer_people() WHERE user_id = $1 AND active", [body.officerId]);
    if (!ok.rowCount) throw httpError(400, "OUTREACH_OFFICER", "That officer is not active.");
    row.officer_id = body.officerId;
    await log(client, { id, actor, kind: "reassigned", on: today, note: null });
  }
  await client.query(
    `UPDATE placement.outreach SET status=$2, converted_on=$3, rejected_on=$4, rejection_reason=$5, follow_up_on=$6,
       expected_hiring_on=$7, last_contact_on=$8, notes=$9, officer_id=$10, responded_on=$11, interested_on=$12,
       recruiter_name=$13, recruiter_role=$14, recruiter_email=$15, recruiter_phone=$16, requirements=$17,
       revision=revision+1, updated_at=now() WHERE id=$1`,
    [id, row.status, row.converted_on, row.rejected_on, row.rejection_reason, row.follow_up_on, row.expected_hiring_on, row.last_contact_on, row.notes, row.officer_id,
     row.responded_on, row.interested_on, row.recruiter_name, row.recruiter_role, row.recruiter_email, row.recruiter_phone, row.requirements],
  );
  return getOutreach(client, actor, access, id);
}

/** Removes a mistaken entry: the owner on the day it was logged, or the Chief. */
export async function deleteOutreach(client, actor, access, id, today = istToday()) {
  const row = (await client.query(
    "SELECT officer_id, ((created_at AT TIME ZONE 'UTC') + interval '5 hours 30 minutes')::date::text AS created FROM placement.outreach WHERE id = $1 FOR UPDATE",
    [id],
  )).rows[0];
  if (!row || (access !== "full" && row.officer_id !== actor)) throw httpError(404, "OUTREACH_NOT_FOUND", "That outreach entry does not exist.");
  if (access !== "full" && row.created !== today)
    throw httpError(403, "OUTREACH_DELETE", "Entries can only be removed on the day they were logged. Mark it rejected instead.");
  await client.query("DELETE FROM placement.outreach WHERE id = $1", [id]);
}

export async function setTarget(client, actor, officerId, cohort, t) {
  const ok = await client.query("SELECT 1 FROM placement.officer_people() WHERE user_id = $1", [officerId]);
  if (!ok.rowCount) throw httpError(404, "TARGET_OFFICER", "That officer does not exist.");
  await client.query(
    `INSERT INTO placement.officer_targets(officer_id, cohort_year, companies, offers, placed, set_by,
       month_companies, month_offers, month_placed, week_companies, week_offers, week_placed)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (officer_id, cohort_year) DO UPDATE SET companies=$3, offers=$4, placed=$5, set_by=$6,
       month_companies=$7, month_offers=$8, month_placed=$9, week_companies=$10, week_offers=$11, week_placed=$12, updated_at=now()`,
    [officerId, cohort, t.companies, t.offers, t.placed, actor,
     t.month?.companies ?? 0, t.month?.offers ?? 0, t.month?.placed ?? 0,
     t.week?.companies ?? 0, t.week?.offers ?? 0, t.week?.placed ?? 0],
  );
}
