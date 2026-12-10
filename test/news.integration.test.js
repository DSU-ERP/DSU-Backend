import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { SEARCHES_PER_RUN, allowedLinks, cleanItems, generateNewsReport, normalizeUrl, searchesFor } from "../src/modules/news/generator.js";
import { UNDATED_DAYS, startDaily, startManual } from "../src/modules/news/service.js";

const item = (over = {}) => ({
  title: "Smart India Hackathon", organizer: "AICTE", category: "hackathon", location: "India", mode: "hybrid",
  deadline: "2099-01-31", eligibility: "B.Tech students", summary: "National hackathon.", url: "https://sih.gov.in/apply", ...over,
});
const annotations = [
  { type: "url_citation", url_citation: { url: "https://sih.gov.in/apply", title: "SIH", content: "Register at https://sih.gov.in/apply. Also see https://example.org/contest." } },
];

/** Fake OpenRouter: answers each search with the given items and citations. */
function fakeOpenRouter(items = [item()], { status = 200, calls = [] } = {}) {
  return async (url, init) => {
    calls.push(JSON.parse(init.body));
    if (status !== 200) return new Response("{}", { status });
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ items }), annotations } }],
      usage: { cost: 0.004 },
    });
  };
}

test("links: only pages the search returned, or links printed inside them", () => {
  const { allowed, sources } = allowedLinks(annotations);
  assert.ok(allowed.has("https://sih.gov.in/apply"));
  assert.ok(allowed.has("https://example.org/contest"));
  assert.deepEqual(sources, [{ url: "https://sih.gov.in/apply", title: "SIH" }]);
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
  assert.equal(normalizeUrl("https://user:pw@x.com/"), null);
  const kept = cleanItems([
    item(),
    item({ url: "https://made-up.example/job" }),
    item({ url: "https://example.org/contest#top", title: "<b>Contest</b>" }),
    item({ deadline: "2020-01-01", url: "https://sih.gov.in/apply" }),
    item({ deadline: "soon", category: "nonsense" }),
    item({ deadline: "2099-03-01T23:59:00+05:30" }),
  ], allowed, "2026-12-06");
  assert.equal(kept[3].deadline, "2099-03-01");
  assert.deepEqual(kept.map((i) => i.url), ["https://sih.gov.in/apply", "https://example.org/contest", "https://sih.gov.in/apply", "https://sih.gov.in/apply"]);
  assert.equal(kept[1].title, "Contest");
  assert.equal(kept[2].deadline, null);
  assert.equal(kept[2].category, "other");
});

test("report: merges searches, removes duplicates, survives one failed search", async () => {
  const calls = [];
  const report = await generateNewsReport({ env: { OPENROUTER_API_KEY: "k" }, request: fakeOpenRouter([item()], { calls }) });
  assert.equal(calls.length, SEARCHES_PER_RUN);
  assert.ok(calls.every((c) => c.plugins[0].id === "web"));
  assert.equal(report.items.length, 1);
  assert.match(report.summary, /1 open opportunity: 1 hackathons/);
  assert.equal(report.cost.toFixed(3), (0.004 * SEARCHES_PER_RUN).toFixed(3));
  let n = 0;
  const flaky = async (...args) => (n++ === 0 ? new Response("{}", { status: 500 }) : fakeOpenRouter()(...args));
  const partial = await generateNewsReport({ env: { OPENROUTER_API_KEY: "k" }, request: flaky });
  assert.match(partial.summary, new RegExp(`1 of ${SEARCHES_PER_RUN} searches failed`));
  await assert.rejects(generateNewsReport({ env: { OPENROUTER_API_KEY: "k" }, request: fakeOpenRouter([], { status: 401 }) }), /HTTP 401/);
});

test("News: Placement-Officer only, refresh cooldown, one daily report", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2),($3)", [full, standard, student]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);
  const calls = [];
  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000, OPENROUTER_API_KEY: "test-key" },
    verify: async (token) => ({ id: { full, standard, student }[token] }),
    newsRequest: fakeOpenRouter([item()], { calls }),
  });
  t.after(() => app.close());
  const call = (method, url, who) => app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${who}` } });

  for (const who of ["standard", "student"]) {
    assert.equal((await call("GET", "placement/news", who)).statusCode, 403, who);
    assert.equal((await call("POST", "placement/news/refresh", who)).statusCode, 403, who);
  }
  const empty = (await call("GET", "placement/news", "full")).json().data;
  assert.deepEqual([empty.report, empty.running, empty.configured], [null, null, true]);

  const first = await call("POST", "placement/news/refresh", "full");
  assert.equal(first.statusCode, 202);
  assert.equal(first.json().data.started, true);
  // Wait for the background run to finish.
  for (let i = 0; i < 50 && (await call("GET", "placement/news", "full")).json().data.running; i++) await new Promise((r) => setTimeout(r, 50));
  const state = (await call("GET", "placement/news", "full")).json().data;
  assert.equal(state.report.items[0].url, "https://sih.gov.in/apply");
  assert.equal(state.report.kind, "manual");
  assert.equal(calls.length, SEARCHES_PER_RUN);

  // A second click inside the cooldown reuses the fresh report.
  const again = (await call("POST", "placement/news/refresh", "full")).json().data;
  assert.equal(again.started, false);
  assert.equal(calls.length, SEARCHES_PER_RUN);

  // Two instances racing for the daily report: only one runs it.
  const deps = { env: { OPENROUTER_API_KEY: "k" }, request: fakeOpenRouter() };
  const [a, b] = await Promise.all([startDaily(pool, deps), startDaily(pool, deps)]);
  assert.equal([a, b].filter(Boolean).length, 1);
  await (a || b).done;
  const daily = await db.query("SELECT count(*)::int n FROM placement.news_reports WHERE kind='daily' AND status='ready'");
  assert.equal(daily.rows[0].n, 1);

  // A failed daily report can be retried the same day; a ready one cannot.
  await db.query("UPDATE placement.news_reports SET status='failed',error='provider down' WHERE kind='daily'");
  const retried = await startDaily(pool, deps);
  assert.ok(retried, "a failed daily report is started again");
  await retried.done;
  const days = (await db.query("SELECT status,error FROM placement.news_reports WHERE kind='daily'")).rows;
  assert.deepEqual(days, [{ status: "ready", error: null }]);
  assert.equal(await startDaily(pool, deps), null);

  // Two officers clicking refresh at once start one manual report.
  await db.query("UPDATE placement.news_reports SET finished_at=now()-interval '1 hour'");
  const clicks = await Promise.all([startManual(pool, full, deps), startManual(pool, full, deps)]);
  assert.equal(clicks.filter((c) => c.started).length, 1, JSON.stringify(clicks.map((c) => c.started)));
  assert.equal(clicks[0].id, clicks[1].id);
  await clicks.find((c) => c.started).done;
});

test("News keeps every finished report: a refresh never replaces the daily one", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), OPENROUTER_API_KEY: "k" }, verify: async () => ({ id: full }) });
  t.after(() => app.close());
  const get = async (query = "") => {
    const r = await app.inject({ method: "GET", url: `/api/v1/placement/news${query}`, headers: { authorization: "Bearer full" } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().data;
  };
  const deps = { env: { OPENROUTER_API_KEY: "k" }, request: fakeOpenRouter([item()]), now: new Date("2026-12-08T02:00:00Z") };
  await (await startDaily(pool, deps)).done;
  const daily = (await get()).report;
  assert.equal(daily.kind, "daily");
  // A manual refresh later in the day adds a report; the daily one stays.
  await db.query("UPDATE placement.news_reports SET finished_at=now()-interval '1 hour'");
  const manual = await startManual(pool, full, { ...deps, request: fakeOpenRouter([item({ title: "Refreshed" })]) });
  await manual.done;
  const state = await get();
  assert.equal(state.report.kind, "manual", "the newest report is shown first");
  assert.equal(state.latestId, state.report.id);
  assert.deepEqual(state.history.map((h) => h.kind), ["manual", "daily"]);
  assert.equal(state.history[1].items, 1);
  const earlier = await get(`?report=${daily.id}`);
  assert.equal(earlier.report.id, daily.id, "an earlier report opens by id");
  assert.equal(earlier.report.items[0].title, "Smart India Hackathon");
  assert.equal(earlier.latestId, state.report.id);
  assert.equal((await get(`?report=${randomUUID()}`)).report.id, state.report.id, "an unknown id shows the newest");
  const bad = await app.inject({ method: "GET", url: "/api/v1/placement/news?report=x", headers: { authorization: "Bearer full" } });
  assert.equal(bad.statusCode, 400);
});

test("searches rotate: each run asks the standing searches and a new slice of the others", () => {
  const [a, b] = [searchesFor(0), searchesFor(1)];
  assert.equal(a.length, SEARCHES_PER_RUN);
  assert.deepEqual(a.slice(0, 2).map((s) => s.id), ["contests", "programs"]);
  assert.deepEqual(b.slice(0, 2).map((s) => s.id), ["contests", "programs"]);
  const rest = (list) => new Set(list.slice(2).map((s) => s.id));
  assert.equal([...rest(a)].filter((id) => rest(b).has(id)).length, 0, "the next run searches other fields and cities");
  assert.ok(cleanItems([item({ deadline: "2099-02-30" })], new Set(["https://sih.gov.in/apply"]), "2026-01-01")[0].deadline === null);
});

test("News openings build up across runs, stay until they close, and can be hidden", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [full, standard]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);
  const app = await buildApp({
    pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), OPENROUTER_API_KEY: "k" },
    verify: async (token) => ({ id: { full, standard }[token] }),
  });
  t.after(() => app.close());
  const call = (method, url, who = "full", payload) =>
    app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });
  const open = async () => (await call("GET", "placement/news")).json().data.openings;
  const links = [
    { type: "url_citation", url_citation: { url: "https://a.example/job", title: "A", content: "https://b.example/intern https://c.example/old" } },
  ];
  const fake = (items) => async () => Response.json({ choices: [{ message: { content: JSON.stringify({ items }), annotations: links } }], usage: { cost: 0 } });
  const job = item({ title: "Graduate Engineer Trainee", category: "job", url: "https://a.example/job", deadline: null, organizer: "Acme" });
  const intern = item({ title: "Summer Intern", category: "internship", url: "https://b.example/intern", deadline: "2099-05-01" });

  // Day 1 finds the job; day 2 finds the internship and the job again without an organizer.
  await (await startDaily(pool, { env: { OPENROUTER_API_KEY: "k" }, request: fake([job]), now: new Date("2026-12-10T02:00:00Z") })).done;
  await (await startDaily(pool, { env: { OPENROUTER_API_KEY: "k" }, request: fake([intern, { ...job, organizer: null, summary: "Updated." }]), now: new Date("2026-12-11T02:00:00Z") })).done;
  let list = await open();
  assert.deepEqual(list.map((o) => o.title), ["Summer Intern", "Graduate Engineer Trainee"], "soonest deadline first, undated last");
  const saved = list[1];
  assert.equal(saved.times_seen, 2);
  assert.equal(saved.organizer, "Acme", "a missing value keeps the one found before");
  assert.equal(saved.summary, "Updated.");
  assert.equal(list[0].deadline, "2099-05-01");

  // Closed or long-unseen openings leave the list; the rows stay.
  await db.query("INSERT INTO placement.news_openings(url,title,category,mode,summary,deadline) VALUES('https://c.example/old','Closed','job','unknown','',DATE '2020-01-01')");
  await db.query(`UPDATE placement.news_openings SET last_seen_at=now()-interval '${UNDATED_DAYS + 1} days' WHERE url='https://a.example/job'`);
  assert.deepEqual((await open()).map((o) => o.title), ["Summer Intern"]);
  await db.query("UPDATE placement.news_openings SET last_seen_at=now()");

  // Hide and show again; standard officers cannot; unknown ids are 404.
  assert.equal((await call("POST", `placement/news/openings/${saved.id}`, "standard", { hidden: true })).statusCode, 403);
  assert.equal((await call("POST", `placement/news/openings/${randomUUID()}`, "full", { hidden: true })).statusCode, 404);
  assert.equal((await call("POST", `placement/news/openings/${saved.id}`, "full", { hidden: "yes" })).statusCode, 400);
  assert.equal((await call("POST", `placement/news/openings/${saved.id}`, "full", { hidden: true })).statusCode, 200);
  assert.equal((await open()).find((o) => o.id === saved.id).hidden, true);
  // Found again, a hidden opening stays hidden.
  await db.query("UPDATE placement.news_reports SET finished_at=now()-interval '1 hour'");
  await (await startManual(pool, full, { env: { OPENROUTER_API_KEY: "k" }, request: fake([job]) })).done;
  assert.equal((await open()).find((o) => o.id === saved.id).hidden, true);
  assert.equal((await call("POST", `placement/news/openings/${saved.id}`, "full", { hidden: false })).statusCode, 200);
  assert.equal((await open()).find((o) => o.id === saved.id).hidden, false);
});
