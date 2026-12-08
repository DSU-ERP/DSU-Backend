import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { withActor } from "../src/integrations/supabase/db.js";
import { testDatabase } from "./helpers/database.js";
import { classify, createMailSender, FOOTER, mailSettings } from "../src/modules/portal/mail-sender.js";

// Batch 2026: four CSE students (one shares an address with another, one has
// a test-domain address, one has no address) and one ECE student. Batch 2027:
// one CSE student. Student 0 has an account.
async function setup(t) {
  const { db, pool } = await testDatabase();
  const officer = randomUUID(), other = randomUUID(), studentUser = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now()),($2,'p@x.invalid',now()),($3,'s@x.invalid',now())", [officer, other, studentUser]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1),($2)", [officer, other]);
  const people = [
    ["USN-0", "ASHA RAO", "2026", "CSE", { email: "Asha@dsu.edu.in", gender: "F" }],
    ["USN-1", "BHARATH K", "2026", "CSE", { email: "", personalEmail: "bharath@gmail.com", gender: "M" }],
    ["USN-2", "CHITRA", "2026", "CSE", { email: "asha@dsu.edu.in" }],
    ["USN-3", "DEV", "2026", "CSE", { email: "dev@example.com" }],
    ["USN-4", "ESHA", "2026", "CSE", { phoneStudent1: "1" }],
    ["USN-5", "FARAH", "2026", "ECE", { email: "farah@dsu.edu.in" }],
    ["USN-6", "GANESH", "2027", "CSE", { email: "ganesh@dsu.edu.in" }],
  ];
  const ids = [];
  for (const [usn, name, batch, dept, contact] of people) {
    const id = randomUUID();
    ids.push(id);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$3,$4,'h',$5)", [id, usn, name, batch, dept]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,8,0)", [id]);
    await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [id, contact]);
  }
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [studentUser, ids[0]]);
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: { officer, other, student: studentUser }[token] }) });
  t.after(async () => { await app.close(); });
  const call = async (method, path, who = "officer", payload) => {
    const response = await app.inject({ method, url: "/api/v1/placement/mail-campaigns" + path, headers: { authorization: "Bearer " + who }, ...(payload ? { payload } : {}) });
    return { status: response.statusCode, body: response.json() };
  };
  return { db, pool, call, officer, studentUser, ids };
}

const draft = { subject: "Drive prep for {first_name}", body: "Dear {name} ({usn}),\nPrepare for the upcoming drive.", filters: { batches: ["2026"], departments: ["cse"] } };

test("a draft freezes the recipients and reports who is left out", { timeout: 180000 }, async (t) => {
  const { call, db } = await setup(t);
  const { status, body } = await call("POST", "", "officer", draft);
  assert.equal(status, 200, JSON.stringify(body));
  const c = body.data;
  assert.equal(c.status, "draft");
  assert.equal(c.matched, 5);
  assert.equal(c.no_email, 1, "USN-4 has no address");
  assert.equal(c.duplicates, 1, "USN-2 shares USN-0's address (case-insensitive)");
  assert.equal(c.skipped, 1, "the example.com address is never sent");
  assert.equal(c.recipients, 2);
  assert.deepEqual(c.sample.map((s) => s.usn), ["USN-0", "USN-1"]);
  assert.equal(c.sample[1].email, "bharath@gmail.com", "falls back to the personal address");
  assert.deepEqual(c.groups, [{ batch: "2026", department: "CSE", count: 2 }]);
  assert.ok(c.expires_at);
  const reread = (await call("GET", `/${c.id}`)).body.data;
  assert.deepEqual(reread.sample, c.sample, "the panel re-reads the same preview");
  assert.deepEqual(reread.groups, c.groups);
  const events = await db.query("SELECT action FROM placement.events WHERE resource_id=$1", [c.id]);
  assert.deepEqual(events.rows.map((r) => r.action), ["mail.draft"]);
});

test("drafts are validated and limited", { timeout: 180000 }, async (t) => {
  const { call, pool, officer } = await setup(t);
  assert.equal((await call("POST", "", "officer", { ...draft, filters: { gender: "male" } })).status, 400, "needs a batch, department, drive or USNs");
  assert.equal((await call("POST", "", "officer", { ...draft, filters: { batches: ["26"] } })).status, 400);
  assert.equal((await call("POST", "", "officer", { ...draft, filters: { batches: ["2026"], sql: "x" } })).status, 400);
  assert.equal((await call("POST", "", "officer", { ...draft, filters: { registration_statuses: ["placed"], batches: ["2026"] } })).status, 400);
  const none = await call("POST", "", "officer", { ...draft, filters: { batches: ["2030"] } });
  assert.equal(none.status, 400);
  assert.match(none.body.error?.message ?? JSON.stringify(none.body), /No students match/);
  assert.equal((await call("POST", "", "student", draft)).status, 403, "students cannot prepare bulk email");
  await assert.rejects(
    withActor(pool, officer, (client) => client.query("SELECT placement.mail_campaign_create('s','b','{\"batches\":[\"2026\"]}'::jsonb,2)")),
    (error) => error.code === "PT400" && /at most 2 students/.test(error.message),
  );
  const usns = await call("POST", "", "officer", { ...draft, filters: { usns: ["usn-5", "USN-6"] } });
  assert.equal(usns.body.data.recipients, 2);
});

test("only the preparing officer confirms; confirm is idempotent and posts in-app notices", { timeout: 180000 }, async (t) => {
  const { call, db, studentUser } = await setup(t);
  const id = (await call("POST", "", "officer", draft)).body.data.id;
  assert.equal((await call("POST", `/${id}/confirm`, "other")).status, 403);
  const first = await call("POST", `/${id}/confirm`, "officer");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.data.status, "sending");
  assert.equal(first.body.data.notified, 1);
  const again = await call("POST", `/${id}/confirm`, "officer");
  assert.equal(again.body.data.status, "sending");
  const notices = await db.query("SELECT title,body FROM student.notifications WHERE user_id=$1", [studentUser]);
  assert.equal(notices.rows.length, 1, "a repeated confirm does not notify twice");
  assert.equal(notices.rows[0].title, "Drive prep for Asha");
  assert.match(notices.rows[0].body, /Dear Asha Rao \(USN-0\)/);
  const list = await call("GET", "", "other");
  assert.deepEqual(list.body.data.map((c) => c.id), [id], "every officer sees confirmed campaigns");
  assert.equal(list.body.data[0].mine, false);
});

test("at most three campaigns send at once, and stale drafts cannot be sent", { timeout: 180000 }, async (t) => {
  const { call, db } = await setup(t);
  for (let i = 0; i < 3; i++) {
    const id = (await call("POST", "", "officer", draft)).body.data.id;
    assert.equal((await call("POST", `/${id}/confirm`)).status, 200);
  }
  const fourth = (await call("POST", "", "officer", draft)).body.data.id;
  const refused = await call("POST", `/${fourth}/confirm`);
  assert.equal(refused.status, 409);
  const old = (await call("POST", "", "officer", draft)).body.data.id;
  await db.query("UPDATE placement.mail_campaigns SET created_at=now()-interval '25 hours' WHERE id=$1", [old]);
  await db.query("UPDATE placement.mail_campaigns SET status='completed' WHERE status='sending'");
  assert.equal((await call("POST", `/${old}/confirm`)).status, 409);
  const discarded = await call("POST", `/${fourth}/stop`);
  assert.equal(discarded.body.data.status, "stopped");
  assert.equal((await call("POST", `/${fourth}/confirm`)).status, 409, "a discarded draft stays discarded");
});

function fakeTransport(fail = () => null) {
  const sent = [];
  return {
    sent,
    async sendMail(message) {
      const error = fail(message);
      if (error) throw error;
      sent.push(message);
      return { accepted: [message.to] };
    },
  };
}
const smtpEnv = { SMTP_HOST: "mailrelay", SMTP_FROM: "erp@dsu.example.in", MAIL_CAMPAIGN_PER_MINUTE: "18", MAIL_CAMPAIGN_DAILY_LIMIT: "700" };

test("the sender delivers one personalised email per student and completes the campaign", { timeout: 180000 }, async (t) => {
  const { call, db, pool, officer } = await setup(t);
  const id = (await call("POST", "", "officer", draft)).body.data.id;
  const transport = fakeTransport();
  const sender = createMailSender({ pool, env: smtpEnv, transport, log: () => {} });
  assert.equal(await sender.step(), 0, "drafts are never sent");
  await call("POST", `/${id}/confirm`);
  assert.equal(await sender.step(), 2);
  assert.deepEqual(transport.sent.map((m) => m.to).sort(), ["asha@dsu.edu.in", "bharath@gmail.com"]);
  const asha = transport.sent.find((m) => m.to === "asha@dsu.edu.in");
  assert.equal(asha.subject, "Drive prep for Asha");
  assert.equal(asha.text, "Dear Asha Rao (USN-0),\nPrepare for the upcoming drive." + FOOTER);
  assert.equal(asha.from.address, "erp@dsu.example.in");
  const view = (await call("GET", `/${id}`)).body.data;
  assert.equal(view.status, "completed");
  assert.equal(view.sent, 2);
  assert.equal(view.skipped, 1);
  const notice = await db.query("SELECT title,body FROM erp.notifications WHERE recipient=$1 AND kind='mail.completed'", [officer]);
  assert.equal(notice.rows.length, 1);
  assert.match(notice.rows[0].body, /^2 delivered/);
  assert.equal(await sender.step(), 0, "nothing is sent twice");
});

test("the sender respects the per-minute and daily caps", { timeout: 180000 }, async (t) => {
  const { call, db, pool } = await setup(t);
  const id = (await call("POST", "", "officer", { ...draft, filters: { batches: ["2026", "2027"] } })).body.data.id;
  await call("POST", `/${id}/confirm`);
  const transport = fakeTransport();
  const perMinute = createMailSender({ pool, env: { ...smtpEnv, MAIL_CAMPAIGN_PER_MINUTE: "2" }, transport, log: () => {} });
  assert.equal(await perMinute.step(), 2);
  assert.equal(await perMinute.step(), 0, "the minute's budget is used");
  await db.query("UPDATE placement.mail_recipients SET claimed_at=now()-interval '2 minutes' WHERE status='sent'");
  const daily = createMailSender({ pool, env: { ...smtpEnv, MAIL_CAMPAIGN_DAILY_LIMIT: "3" }, transport, log: () => {} });
  assert.equal(await daily.step(), 1, "two were sent today; one more fits");
  assert.equal(await daily.step(), 0);
  const left = await db.query("SELECT count(*)::int n FROM placement.mail_recipients WHERE campaign_id=$1 AND status='pending'", [id]);
  assert.equal(left.rows[0].n, 1);
});

test("failures retry up to three times; a full relay defers without using attempts; stop cancels the rest", { timeout: 180000 }, async (t) => {
  const { call, db, pool } = await setup(t);
  const id = (await call("POST", "", "officer", draft)).body.data.id;
  await call("POST", `/${id}/confirm`);
  const due = () => db.query("UPDATE placement.mail_recipients SET next_attempt_at=now()-interval '1 second' WHERE status='pending'");
  const state = async () => Object.fromEntries((await db.query("SELECT usn,status,attempts FROM placement.mail_recipients WHERE campaign_id=$1", [id])).rows.map((r) => [r.usn, `${r.status}/${r.attempts}`]));

  const full = createMailSender({ pool, env: smtpEnv, transport: fakeTransport(() => Object.assign(new Error("limit"), { responseCode: 452 })), log: () => {} });
  await full.step();
  assert.deepEqual(await state(), { "USN-0": "pending/0", "USN-1": "pending/0", "USN-3": "skipped/0" });

  const flaky = (to) => to === "asha@dsu.edu.in" ? Object.assign(new Error("try later"), { responseCode: 421 }) : null;
  for (let i = 0; i < 3; i++) {
    await due();
    await createMailSender({ pool, env: smtpEnv, transport: fakeTransport((m) => flaky(m.to)), log: () => {} }).step();
  }
  assert.deepEqual(await state(), { "USN-0": "failed/3", "USN-1": "sent/1", "USN-3": "skipped/0" });
  assert.equal((await call("GET", `/${id}`)).body.data.status, "completed");

  const second = (await call("POST", "", "officer", draft)).body.data.id;
  await call("POST", `/${second}/confirm`);
  const stopped = await call("POST", `/${second}/stop`, "other");
  assert.equal(stopped.body.data.status, "stopped");
  assert.equal(stopped.body.data.cancelled, 2);
  assert.equal(await createMailSender({ pool, env: smtpEnv, transport: fakeTransport(), log: () => {} }).step(), 0);
});

test("only the worker can claim or record deliveries", { timeout: 180000 }, async (t) => {
  const { pool, officer } = await setup(t);
  await assert.rejects(
    withActor(pool, officer, (client) => client.query("SELECT * FROM placement.mail_claim(5,5,5)")),
    (error) => error.code === "PT403",
  );
});

test("mail settings and error classes", () => {
  assert.equal(mailSettings({}), null);
  assert.equal(mailSettings({ SMTP_HOST: "smtp.gmail.com", SMTP_FROM: "a@b.in" }), null, "public hosts need a login");
  const internal = mailSettings({ SMTP_HOST: "mailrelay", SMTP_FROM: "a@b.in", SMTP_PORT: "2525" });
  assert.equal(internal.transport.ignoreTLS, true);
  assert.equal(internal.transport.port, 2525);
  assert.equal(internal.perDay, 700);
  assert.equal(classify({ responseCode: 452 }).outcome, "deferred");
  assert.equal(classify({ responseCode: 550 }).outcome, "failed");
  assert.equal(classify({ responseCode: 421 }).outcome, "retry");
  assert.ok(classify({ code: "ECONNREFUSED" }).pauseMs > 0);
});
