import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { boardSlugs, codeforcesContests, collectSources, inIndia, isEarlyCareer, recruiterOpenings } from "../src/modules/news/sources.js";
import { cleanExtracted, fetchPage, htmlText, publicAddress } from "../src/modules/news/extract.js";
import { checkInbox, emailText } from "../src/modules/news/inbox.js";
import { startManual } from "../src/modules/news/service.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("early-career and India filters; board names from company names", () => {
  for (const t of ["Software Engineer Intern", "Graduate Engineer Trainee", "SDE I", "Associate Software Engineer", "New Grad - Backend"]) assert.ok(isEarlyCareer(t), t);
  for (const t of ["Senior Software Engineer", "Engineering Manager", "Staff Engineer", "Software Engineer II", "Sales Executive", "Trainee - Recruitment Coordinator", "HR Intern"]) assert.ok(!isEarlyCareer(t), t);
  assert.ok(inIndia("Bengaluru, Karnataka"));
  assert.ok(inIndia("Remote - APAC"));
  assert.ok(!inIndia("San Francisco, CA"));
  assert.deepEqual(boardSlugs({ name: "Span.io Pvt Ltd", short_name: null, website: null }), ["spanio", "span-io"]);
  assert.deepEqual(boardSlugs({ name: "Pay U", short_name: "PayU", website: "https://www.payu.in" }), ["payu", "pay-u"]);
});

test("Codeforces: upcoming rounds within 45 days, the start date as the deadline", async () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const s = now.getTime() / 1000;
  const request = async () => json({ status: "OK", result: [
    { id: 2100, name: "Codeforces Round 999 (Div. 2)", phase: "BEFORE", startTimeSeconds: s + 3 * 86400, durationSeconds: 7200 },
    { id: 2101, name: "Far away", phase: "BEFORE", startTimeSeconds: s + 90 * 86400, durationSeconds: 7200 },
    { id: 2099, name: "Finished", phase: "FINISHED", startTimeSeconds: s - 86400, durationSeconds: 7200 },
  ] });
  const items = await codeforcesContests({ request, now });
  assert.deepEqual(items.map((i) => [i.title, i.deadline, i.url, i.category]), [["Codeforces Round 999 (Div. 2)", "2026-12-13", "https://codeforces.com/contests/2100", "coding_contest"]]);
});

test("recruiter job boards: found once, read every run, only early-career roles in India", { timeout: 120000 }, async () => {
  const { db, pool } = await testDatabase();
  const [acme, none] = [randomUUID(), randomUUID()];
  await db.query("INSERT INTO placement.companies(id,name) VALUES($1,'Acme Robotics'),($2,'Nobody Here')", [acme, none]);
  const asked = [];
  const request = async (url) => {
    asked.push(url);
    if (url === "https://api.lever.co/v0/postings/acmerobotics?mode=json")
      return json([
        { text: "Robotics Engineer Intern", hostedUrl: "https://jobs.lever.co/acmerobotics/1", categories: { location: "Pune, India", commitment: "Internship" } },
        { text: "Senior Robotics Engineer", hostedUrl: "https://jobs.lever.co/acmerobotics/2", categories: { location: "Pune, India" } },
        { text: "Graduate Engineer", hostedUrl: "https://jobs.lever.co/acmerobotics/3", categories: { location: "Berlin" } },
      ]);
    return new Response("not found", { status: 404 });
  };
  const first = await recruiterOpenings(pool, { request });
  assert.equal(first.discovered, 1);
  assert.equal(first.probed, 2);
  assert.deepEqual(first.items.map((i) => [i.title, i.category, i.source, i.organizer, i.company_id]), [["Robotics Engineer Intern", "internship", "lever", "Acme Robotics", acme]]);
  const boards = (await db.query("SELECT company_id, kind, slug FROM placement.news_company_boards ORDER BY kind NULLS LAST")).rows;
  assert.deepEqual(boards, [{ company_id: acme, kind: "lever", slug: "acmerobotics" }, { company_id: none, kind: null, slug: null }]);
  // Next run: the known board is read directly; the company without one is not asked again.
  asked.length = 0;
  const second = await recruiterOpenings(pool, { request });
  assert.deepEqual(asked, ["https://api.lever.co/v0/postings/acmerobotics?mode=json"]);
  assert.equal(second.items.length, 1);
  // The board list is for the News worker only.
  await assert.rejects(pool.query("SELECT * FROM placement.news_boards(5)"), /News worker/);
});

test("pasted links: only public addresses; links must come from the text", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.30.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "0.0.0.0"]) assert.equal(publicAddress(ip), false, ip);
  for (const ip of ["8.8.8.8", "142.250.183.14", "2606:4700::6810:84e5"]) assert.equal(publicAddress(ip), true, ip);
  await assert.rejects(fetchPage("http://127.0.0.1/"), /public internet/);
  await assert.rejects(fetchPage("http://[::1]/"), /public internet/);
  await assert.rejects(fetchPage("http://example.com:8080/"), /unusual port/);
  await assert.rejects(fetchPage("file:///etc/passwd"), /http and https/);
  // A redirect is followed through the same checks.
  const hops = [];
  const get = async (url) => (hops.push(url), url.includes("start") ? { redirect: "http://169.254.169.254/latest" } : { body: "" });
  await assert.rejects(fetchPage("https://example.com/start", { get: async (url) => { await get(url); if (url.includes("169.254")) throw new Error("That address is not on the public internet."); return get(url); } }), /public internet/);
  const page = htmlText('<html><head><title>x</title><script>evil()</script></head><body><h1>Hiring</h1><p>Apply <a href="/apply">here</a></p></body></html>', "https://acme.example/jobs");
  assert.match(page.text, /Hiring/);
  assert.doesNotMatch(page.text, /evil/);
  assert.deepEqual(page.links, ["https://acme.example/apply"]);
  const items = cleanExtracted(
    [
      { title: "Intern", category: "internship", mode: "onsite", url: "https://acme.example/apply", deadline: "2099-01-01", summary: "" },
      { title: "Made up", category: "job", mode: "onsite", url: "https://phish.example/x", deadline: "2027-02-30", summary: "" },
    ],
    { allowed: new Set(["https://acme.example/apply"]), pageUrl: null, today: "2026-12-10" },
  );
  assert.deepEqual(items.map((i) => [i.url, i.deadline]), [["https://acme.example/apply", "2099-01-01"], [null, null]]);
});

function fakeAi(items) {
  return async (url, init) => {
    if (!String(url).includes("openrouter")) return new Response("no", { status: 404 });
    return json({ choices: [{ message: { content: JSON.stringify({ items }) } }] });
  };
}
const draft = (over = {}) => ({ title: "Embedded Intern", organizer: "Acme", category: "internship", location: "Pune", mode: "onsite", deadline: "2099-01-31", eligibility: "ECE 2027", summary: "Six months.", url: "https://acme.example/apply", ...over });

test("officers read pasted text into drafts, save them, and review emailed openings", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const full = randomUUID(), standard = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1),($2)", [full, standard]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [full]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard')", [standard]);
  const env = { SERVICE_TOKEN: "x".repeat(32), OPENROUTER_API_KEY: "k", NEWS_INBOX_ADDRESS: "erp+openings@example.com", NEWS_INBOX_USER: "erp@example.com", NEWS_INBOX_PASSWORD: "p" };
  const app = await buildApp({ pool, logger: false, env, verify: async (token) => ({ id: { full, standard }[token] }), newsRequest: fakeAi([draft(), draft({ title: "Fake link", url: "https://evil.example/" })]) });
  t.after(() => app.close());
  const call = (method, url, who = "full", payload) => app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });

  assert.equal((await call("POST", "placement/news/extract", "standard", { text: "x" })).statusCode, 403);
  assert.equal((await call("POST", "placement/news/extract", "full", {})).statusCode, 400);
  assert.equal((await call("POST", "placement/news/extract", "full", { url: "http://127.0.0.1:4000/admin" })).statusCode, 422);
  const read = await call("POST", "placement/news/extract", "full", { text: "Acme hiring interns, apply at https://acme.example/apply by 31 Jan 2099." });
  assert.equal(read.statusCode, 200, read.body);
  const drafts = read.json().data.items;
  assert.deepEqual(drafts.map((d) => d.url), ["https://acme.example/apply", null], "a link not in the text is dropped");
  assert.equal((await db.query("SELECT count(*)::int n FROM placement.news_openings")).rows[0].n, 0, "reading saves nothing");

  assert.equal((await call("POST", "placement/news/openings", "full", { ...drafts[0], deadline: "2099-02-30" })).statusCode, 400);
  assert.equal((await call("POST", "placement/news/openings", "full", drafts[0])).statusCode, 201);
  assert.equal((await call("POST", "placement/news/openings", "full", { ...drafts[1], url: null })).statusCode, 201);
  let state = (await call("GET", "placement/news")).json().data;
  assert.deepEqual(state.openings.map((o) => [o.title, o.source, o.pending]).sort(), [["Embedded Intern", "officer", false], ["Fake link", "officer", false]]);
  assert.equal(state.inbox.address, "erp+openings@example.com");

  // Inbox: only mail to the News address is read, once; its openings wait for review.
  const parsedSource = Buffer.from("From: HR <hr@acme.example>\r\nTo: erp+openings@example.com\r\nSubject: Hiring 2027 batch\r\nMessage-ID: <m1@acme.example>\r\nDate: Thu, 10 Dec 2026 10:00:00 +0530\r\n\r\nGraduate trainee roles. Apply https://acme.example/get\r\n");
  const searches = [];
  const connect = async () => ({
    search: async (q) => (searches.push(q), [7]),
    fetch: async function* () { yield { uid: 7, envelope: { messageId: "<m1@acme.example>" } }; },
    fetchOne: async () => ({ source: parsedSource }),
    logout: async () => {},
  });
  const inboxAi = fakeAi([draft({ title: "Graduate Trainee", category: "job", url: "https://acme.example/get" })]);
  const first = await checkInbox(pool, { env, request: inboxAi, connect });
  assert.deepEqual(first, { read: 1, openings: 1 });
  assert.equal(searches[0].to, "erp+openings@example.com");
  assert.deepEqual(await checkInbox(pool, { env, request: inboxAi, connect }), { read: 0, openings: 0 }, "an email is read once");
  state = (await call("GET", "placement/news")).json().data;
  const emailed = state.openings.find((o) => o.source === "email");
  assert.equal(emailed.pending, true);
  assert.match(emailed.origin, /Hiring 2027 batch/);
  assert.ok(state.inbox.lastRunAt);
  assert.equal((await call("POST", `placement/news/openings/${emailed.id}`, "full", { approve: true, hidden: false })).statusCode, 400);
  assert.equal((await call("POST", `placement/news/openings/${emailed.id}`, "full", { approve: true })).statusCode, 200);
  state = (await call("GET", "placement/news")).json().data;
  assert.equal(state.openings.find((o) => o.id === emailed.id).pending, false);
  assert.match(emailText({ subject: "S", from: { text: "F" }, html: "<p>Body</p>" }), /Subject: S\nFrom: F\n\nBody/);
});

test("a report run adds job-board and contest openings to the web results", { timeout: 120000 }, async () => {
  const { db, pool } = await testDatabase();
  const full = randomUUID();
  await db.query("INSERT INTO auth.users(id) VALUES($1)", [full]);
  const contest = { title: "Codeforces Round 1", organizer: "Codeforces", category: "coding_contest", location: "Online", mode: "online", deadline: "2099-01-02", eligibility: null, summary: "", url: "https://codeforces.com/contests/1", source: "codeforces" };
  const deps = {
    env: { OPENROUTER_API_KEY: "k" },
    request: async () => new Response("{}", { status: 500 }),
    collectSources: async () => ({ items: [contest], failed: ["adzuna"] }),
  };
  await (await startManual(pool, full, deps)).done;
  const report = (await db.query("SELECT status, summary FROM placement.news_reports")).rows[0];
  assert.equal(report.status, "ready", "job boards and contests are saved even when the web search fails");
  assert.match(report.summary, /web search failed.*Not reachable this time: adzuna/);
  const saved = (await db.query("SELECT title, source FROM placement.news_openings")).rows;
  assert.deepEqual(saved, [{ title: "Codeforces Round 1", source: "codeforces" }]);
  assert.ok(typeof collectSources === "function");
});
