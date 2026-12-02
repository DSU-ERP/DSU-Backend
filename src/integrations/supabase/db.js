import pg from "pg";
import { readFileSync } from "node:fs";
import { isPrivateDatabaseHost } from "../../platform/database/private-host.js";

// Return SQL DATE values as their literal YYYY-MM-DD text. pg's default turns
// them into local-midnight Date objects, which shifts the day in non-UTC zones
// (e.g. IST) and made registration-deadline comparisons always false.
pg.types.setTypeParser(1082, (value) => value);

export function createPool(url, env = process.env) {
  if (!url) throw new Error("Database connection is not configured");
  // URL sslmode parameters can override pg's verified TLS configuration.
  const parsed = new URL(url);
  for (const key of ["sslmode", "sslcert", "sslkey", "sslrootcert"])
    parsed.searchParams.delete(key);
  const useTls = env.DATABASE_SSL !== "false";
  if (!useTls && !isPrivateDatabaseHost(parsed.hostname))
    throw new Error("TLS is required for remote databases");
  const pool = new pg.Pool({
    connectionString: parsed.toString(),
    ssl: useTls
      ? {
          rejectUnauthorized: true,
          ...(env.DATABASE_CA_PATH
            ? { ca: readFileSync(env.DATABASE_CA_PATH, "utf8") }
            : {}),
        }
      : false,
    max: Number(env.DATABASE_POOL_MAX || 5),
    // Detect connections silently dropped by NAT/Supavisor before a request
    // picks them up, instead of paying a failed query plus a cross-region reconnect.
    keepAlive: true,
    connectionTimeoutMillis: Number(env.DATABASE_CONNECTION_TIMEOUT_MS || 5000),
    // The database is in another region (Seoul) from the API (Singapore), so a
    // new TLS connection costs several round trips. Keep idle ones for 5 minutes
    // so bursts of page loads reuse them instead of reconnecting.
    idleTimeoutMillis: Number(env.DATABASE_IDLE_TIMEOUT_MS || 300000),
    statement_timeout: Number(env.DATABASE_STATEMENT_TIMEOUT_MS || 15000),
    query_timeout: Number(env.DATABASE_QUERY_TIMEOUT_MS || 20000),
    application_name: "dsu-backend",
  });
  pool.on("error", (error) =>
    console.error(
      JSON.stringify({
        event: "idle_database_connection_error",
        code: error.code || "DATABASE_ERROR",
      }),
    ),
  );
  return pool;
}

/**
 * Checks out a client and keeps an error listener on it while it is in use.
 * pg-pool removes its own listener during checkout, so a connection reset
 * (read ECONNRESET from Supabase or the network) would otherwise be an
 * unhandled 'error' event and stop the whole server. A broken connection is
 * released with its error, which makes the pool discard it instead of reusing it.
 * fn receives the client and discard(error) to mark the connection unusable.
 */
export async function useClient(pool, fn) {
  const client = await pool.connect();
  let broken = null;
  const discard = (error) => {
    broken ??= error || new Error("Database connection discarded");
  };
  const onError = (error) => {
    discard(error);
    console.error(
      JSON.stringify({ event: "database_connection_error", code: error?.code || "DATABASE_ERROR" }),
    );
  };
  client.on?.("error", onError);
  try {
    return await fn(client, discard);
  } finally {
    client.removeListener?.("error", onError);
    client.release(broken ?? undefined);
  }
}

const literal = (value) => pg.escapeLiteral(String(value));

/**
 * Runs fn inside a transaction scoped to the actor.
 *
 * The database is in another region (Seoul, ~80 ms away), so every round trip
 * counts. BEGIN, both transaction-local settings and an optional `prelude`
 * SELECT go to the server as ONE simple-protocol batch: one round trip instead
 * of three. Values are inlined with pg.escapeLiteral (no parameters exist in the
 * simple protocol). `prelude(literal)` returns a single SELECT statement; its
 * rows are passed to fn as the second argument.
 */
export async function withActor(
  pool,
  actorId,
  fn,
  { repeatableRead = false, prelude = null } = {},
) {
  return useClient(pool, async (client, discard) => {
    try {
      const preludeSql = prelude ? prelude(literal) : null;
      const claims = JSON.stringify({ sub: actorId, role: "authenticated" });
      const batch =
        (repeatableRead ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN") +
        `; SELECT set_config('app.user_id', ${literal(actorId)}, true), set_config('request.jwt.claims', ${literal(claims)}, true)` +
        (preludeSql ? `; ${preludeSql}` : "");
      const setup = await client.query(batch);
      let preludeRows;
      if (preludeSql)
        // pg returns one result per statement. Test doubles that answer a
        // batch with a single result get the prelude as its own query.
        preludeRows = Array.isArray(setup)
          ? setup.at(-1).rows
          : (await client.query(preludeSql)).rows;
      const result = await (prelude ? fn(client, preludeRows) : fn(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // A rollback that cannot run (the connection is gone) must not hide the
      // original error, and that connection must never return to the pool.
      await client.query("ROLLBACK").catch(discard);
      throw error;
    }
  });
}
