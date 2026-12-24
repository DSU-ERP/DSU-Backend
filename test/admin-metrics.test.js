import test from "node:test";
import assert from "node:assert/strict";
import { CHARTS, RANGES, STATS, createMetricsReader, sitesPattern } from "../src/modules/ops/metrics.js";

const answer = (result) => new Response(JSON.stringify({ status: "success", data: { result } }), { status: 200 });

test("the metrics reader sends only the fixed queries and names series from their labels", async () => {
  const calls = [];
  const reader = createMetricsReader({
    url: "http://victoriametrics:8428/",
    now: () => 1_800_000_000_000,
    fetch: async (url) => {
      const u = new URL(url);
      calls.push(u);
      if (u.pathname === "/api/v1/query") return answer([{ metric: {}, value: [1800000000, "42.5"] }]);
      return answer([{ metric: { host: "erp.example" }, values: [[1799996400, "1"], [1799996430, "NaN"]] }]);
    },
  });
  const snap = await reader.snapshot("1h");
  assert.equal(snap.stats.length, STATS.length);
  assert.equal(snap.stats[0].value, 42.5);
  assert.equal(snap.charts.length, CHARTS.length);
  const sites = snap.charts.find((c) => c.key === "sites");
  assert.equal(sites.series[0].name, "erp.example");
  assert.deepEqual(sites.series[0].points, [[1799996400, 1], [1799996430, null]], "non-numbers become gaps");
  const known = new Set([...STATS.map((s) => s.query), ...CHARTS.flatMap((c) => c.lines.map(([q]) => q.replace("__SITES__", "(erp|api)[.][^:]+")))]);
  assert.ok(calls.every((u) => u.host === "victoriametrics:8428" && known.has(u.searchParams.get("query"))));
  const range = calls.find((u) => u.pathname === "/api/v1/query_range");
  assert.equal(Number(range.searchParams.get("end")) - Number(range.searchParams.get("start")), RANGES["1h"][0]);
  assert.equal(range.searchParams.get("step"), String(RANGES["1h"][1]));
});

test("the metrics reader caches for 15 s, keeps going when one query fails and rejects unknown ranges", async () => {
  let clock = 1_800_000_000_000;
  let count = 0;
  const reader = createMetricsReader({
    url: "http://vm:8428",
    now: () => clock,
    fetch: async (url) => {
      count++;
      if (url.includes("pg_up")) return new Response("down", { status: 502 });
      return answer([]);
    },
  });
  const first = await reader.snapshot("6h");
  const used = count;
  await reader.snapshot("6h");
  assert.equal(count, used, "served from cache");
  clock += 16000;
  await reader.snapshot("6h");
  assert.ok(count > used, "refreshed after 15 s");
  assert.equal(first.stats.find((s) => s.key === "pg").error, true);
  assert.equal(first.stats.find((s) => s.key === "cpu").value, null);
  assert.equal((await reader.snapshot("bogus")).range, "1h");
  assert.equal(createMetricsReader({}).configured, false);
});

test("the sites chart covers only the ERP's own hostnames", () => {
  assert.equal(sitesPattern("https://api.89-251-29-98.sslip.io"), "(erp|api)[.]89-251-29-98[.]sslip[.]io");
  assert.equal(sitesPattern("https://api.erp.dsu.edu.in"), "(erp|api)[.]erp[.]dsu[.]edu[.]in");
  assert.equal(sitesPattern(undefined), "(erp|api)[.][^:]+");
});

test("the headline numbers cover who is online, emails sent and remaining, and bandwidth", () => {
  const by = (key) => STATS.find((s) => s.key === key);
  assert.deepEqual([...new Set(STATS.map((s) => s.group))], ["Online now", "Email", "Bandwidth used", "Server and services"]);
  assert.equal(new Set(STATS.map((s) => s.key)).size, STATS.length);
  assert.match(by("online_students").query, /role="student"/);
  assert.match(by("online_officers").query, /role="officer"/);
  assert.match(by("mail_sent").query, /dsu_mail_sent_today/);
  assert.match(by("mail_left").query, /dsu_mail_daily_limit - dsu_mail_sent_today, 0\) \* \(1 - dsu_mail_exhausted\)/);
  for (const key of ["net_day", "net_month", "net_out", "net_in"]) {
    assert.equal(by(key).unit, "bytes");
    assert.match(by(key).query, /device!~"lo\|veth/, "traffic inside the server is not counted");
  }
});
