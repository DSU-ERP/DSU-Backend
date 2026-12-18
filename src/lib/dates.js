// Dates people read are dd/mm/yyyy across the platform, in India time
// (UTC+5:30, no daylight saving). Mirrors the website's helpers: shift the
// instant by +5:30 and read the UTC parts. API JSON, SQL and other machine
// values stay ISO; use these only for text a person reads.

const IST_MS = 330 * 60000;
const DAY_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (n) => String(n).padStart(2, "0");

function istParts(value) {
  if (value === null || value === undefined || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return null;
  return new Date(ms + IST_MS);
}

/** dd/mm/yyyy. A plain 'yyyy-mm-dd' is that calendar day; an instant is its India-time day. */
export function formatDate(value, fallback = "—") {
  if (typeof value === "string" && value.length === 10) {
    const m = DAY_ONLY.exec(value);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  const d = istParts(value);
  return d ? `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}` : fallback;
}

/** "dd/mm/yyyy, h:mm am" in India time. */
export function formatDateTime(value, fallback = "—") {
  const d = istParts(value);
  if (!d) return fallback;
  const h = d.getUTCHours();
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}, ${h % 12 || 12}:${pad(d.getUTCMinutes())} ${h < 12 ? "am" : "pm"}`;
}
