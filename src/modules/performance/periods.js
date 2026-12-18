// IST calendar helpers for officer performance. Days are 'YYYY-MM-DD' strings
// in India time. A week runs Monday to Sunday; an academic year (the
// acquisition cohort) runs 1 June to 31 May and is named by its start year.

import { formatDate } from "../../lib/dates.js";

const DAY_MS = 86400000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function istToday(now = new Date()) {
  return new Date(now.getTime() + 330 * 60000).toISOString().slice(0, 10);
}

/** True for a real calendar day ('2026-02-30' is not). */
export function isDay(value) {
  if (typeof value !== "string" || !ISO_DAY.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

export function weekStart(day) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((dow + 6) % 7));
}

export function cohortYear(day) {
  const [y, m] = day.split("-").map(Number);
  return m >= 6 ? y : y - 1;
}

export const cohortLabel = (year) => `${year}-${String((year + 1) % 100).padStart(2, "0")}`;

/**
 * The period containing `day`, and the one before it.
 * week/month are date windows; year is the acquisition cohort.
 */
export function period(kind, day) {
  if (kind === "week") {
    const from = weekStart(day);
    return { kind, from, to: addDays(from, 6), label: `Week of ${formatDate(from)}`, previous: { from: addDays(from, -7), to: addDays(from, -1) } };
  }
  if (kind === "month") {
    const [y, m] = day.split("-").map(Number);
    const from = `${y}-${String(m).padStart(2, "0")}-01`;
    const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const prevFrom = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
    return { kind, from, to: addDays(next, -1), label: from.slice(0, 7), previous: { from: prevFrom, to: addDays(from, -1) } };
  }
  if (kind === "year") {
    const year = cohortYear(day);
    return {
      kind, cohort: year, from: `${year}-06-01`, to: `${year + 1}-05-31`, label: cohortLabel(year),
      previous: { cohort: year - 1, from: `${year - 1}-06-01`, to: `${year}-05-31` },
    };
  }
  throw new Error(`Unknown period ${kind}`);
}
