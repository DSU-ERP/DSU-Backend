import { timingSafeEqual } from "node:crypto";
export function httpError(statusCode, code, message) {
  // `expose` marks messages written for end users (safe to return on 4xx).
  return Object.assign(new Error(message), { statusCode, code, expose: true });
}
// Missing relation/function/column/schema: the code is newer than the database.
const pendingMigrationCodes = new Set(["42P01", "42883", "42703", "3F000"]);
export function isPendingMigration(error) {
  return pendingMigrationCodes.has(error?.code);
}
export function sameSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function databaseError(error) {
  const statuses = {
    PT400: 400,
    PT401: 401,
    PT403: 403,
    PT404: 404,
    PT409: 409,
    PT413: 413,
    PT429: 429,
  };
  const status = statuses[error.code];
  if (!status) return error;
  // A database function may name a precise reason in HINT (e.g. APPROVAL_REQUIRED).
  const code = typeof error.hint === "string" && /^[A-Z][A-Z_]{2,40}$/.test(error.hint) ? error.hint : error.code;
  const out = httpError(status, code, error.message);
  // DETAIL carries the id of the record the reason is about (never user data).
  if (typeof error.detail === "string" && /^[0-9a-f-]{36}$/i.test(error.detail)) out.subject = error.detail;
  return out;
}
