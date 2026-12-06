import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { isInsightsRead } from "../src/modules/portal/insights-access.js";

test("isInsightsRead: departments, batch, and branch/search-filtered overview", () => {
  assert.equal(isInsightsRead("departments"), true);
  assert.equal(isInsightsRead("batch", { batch: "2027" }), true);
  assert.equal(isInsightsRead("overview", { batch: "2027" }), false);
  assert.equal(isInsightsRead("overview", { department: "CSE" }), true);
  assert.equal(isInsightsRead("overview_charts", { search: "x" }), true);
  assert.equal(isInsightsRead("overview_charts", { search: "  " }), false);
  assert.equal(isInsightsRead("drives", { department: "CSE" }), false);
});

test("standard (Placement) officers keep officer tools but not Insights", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [full, standard]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);
  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "full" ? full : standard }),
  });
  t.after(() => app.close());
  const status = async (path, who) =>
    (await app.inject({ url: `/api/v1/${path}`, headers: { authorization: `Bearer ${who}` } })).statusCode;

  const session = async (who) =>
    (await app.inject({ url: "/api/v1/session", headers: { authorization: `Bearer ${who}` } })).json().data;
  assert.equal((await session("full")).officerAccess, "full");
  assert.deepEqual(await session("standard"), { role: "placement_officer", home: "/placement", onboardingRequired: false, officerAccess: "standard" });

  for (const path of ["placement/departments", "placement/batch", "placement/overview?department=CSE",
    "placement/overview?search=a", "placement/overview/charts?department=CSE", "placement/overview/charts?search=a"]) {
    assert.equal(await status(path, "standard"), 403, path);
    assert.equal(await status(path, "full"), 200, path);
  }
  // Home (batch only) and ordinary officer tools stay open to both.
  for (const path of ["placement/overview?batch=2027", "placement/overview/charts?batch=2027", "placement/drives", "placement/session"])
    for (const who of ["standard", "full"]) assert.equal(await status(path, who), 200, `${who} ${path}`);
});
