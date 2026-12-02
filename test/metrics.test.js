import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { metricsAllowed } from "../src/platform/http/metrics.js";

const env = { SERVICE_TOKEN: "a".repeat(64) };
const pool = {
  end: async () => {},
  totalCount: 3, idleCount: 2, waitingCount: 0,
  connect: async () => ({ release() {}, query: async () => ({ rows: [] }) }),
};

test("/metrics serves route-pattern metrics to the private network only", async (t) => {
  const app = await buildApp({ env, pool, verify: async () => ({ id: "b3c3a760-94ab-4542-8bcb-9c40e87ed165" }), logger: false });
  t.after(() => app.close());

  await app.inject({ url: "/api/v1/placement/some-student-specific-value" }); // 401, unauthenticated
  const scraped = await app.inject({ url: "/metrics", remoteAddress: "172.30.0.20" });
  assert.equal(scraped.statusCode, 200);
  assert.match(scraped.headers["content-type"], /text\/plain/);
  const body = scraped.body;
  assert.match(body, /dsu_http_request_duration_seconds_count\{route="\/api\/v1\/placement\/:resource",method="GET",status="401"\} 1/);
  assert.ok(!body.includes("some-student-specific-value"), "raw URLs never become labels");
  assert.match(body, /dsu_db_pool_connections\{state="idle"\} 2/);
  assert.match(body, /nodejs_eventloop_lag_seconds/);
  assert.ok(!/route="\/metrics"|route="\/health/.test(body), "scrapes and health checks are not counted");

  for (const blocked of [
    { remoteAddress: "8.8.8.8" },
    { remoteAddress: "172.30.0.2", headers: { "x-forwarded-for": "203.0.113.9" } }, // came through Caddy
  ]) assert.equal((await app.inject({ url: "/metrics", ...blocked })).statusCode, 404);
});

test("metricsAllowed accepts direct private connections only", () => {
  const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });
  assert.equal(metricsAllowed(req("172.30.0.9")), true);
  assert.equal(metricsAllowed(req("::ffff:10.0.0.4")), true);
  assert.equal(metricsAllowed(req("127.0.0.1")), true);
  assert.equal(metricsAllowed(req("89.251.29.98")), false);
  assert.equal(metricsAllowed(req("172.30.0.9", { forwarded: "for=1.2.3.4" })), false);
  assert.equal(metricsAllowed(req(undefined)), false);
});
