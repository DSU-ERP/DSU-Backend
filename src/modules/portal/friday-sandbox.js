// Runs SQL written by an officer or by the model (FRIDAY lookups and
// documents) without trusting it. See migration 202612140002:
// * the query executes inside friday_exec.run_reader / run_safe, SECURITY
//   DEFINER functions owned by the FRIDAY roles, where PostgreSQL refuses any
//   change of role, so it keeps only that role's read access;
// * the officer is identified to the views by a friday_exec.viewers row for
//   this transaction, written before the transaction turns read-only.

/**
 * Prepares the current transaction: records the viewer (when there is one),
 * then makes it read-only with a statement timeout. Call before any query of
 * the officer's SQL.
 */
export async function enterFridaySandbox(client, { actor = null, access = null, timeout = "8s" } = {}) {
  if (actor)
    await client.query(
      "INSERT INTO friday_exec.viewers(txid, user_id, access) VALUES (txid_current(), $1, $2) ON CONFLICT (txid) DO NOTHING",
      [actor, access],
    );
  await client.query("SET LOCAL transaction_read_only = on");
  await client.query(`SET LOCAL statement_timeout = '${/^\d{1,3}s$/.test(timeout) ? timeout : "8s"}'`);
  await client.query("SET LOCAL search_path = friday, pg_catalog");
}

/**
 * One SELECT, as plain objects in column order. role "safe" cannot read
 * student contact columns; "reader" can.
 */
export async function runFridaySelect(client, sql, { role = "reader", maxRows = 200 } = {}) {
  const fn = role === "safe" ? "friday_exec.run_safe" : "friday_exec.run_reader";
  const { rows } = await client.query(`SELECT r AS row FROM ${fn}($1, $2) AS r`, [sql, maxRows]);
  const list = rows.map((x) => (typeof x.row === "string" ? JSON.parse(x.row) : x.row));
  return { rows: list, columns: list.length ? Object.keys(list[0]) : [] };
}
