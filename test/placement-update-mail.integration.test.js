import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";
import { createMailSender, updateMailText } from "../src/modules/portal/mail-sender.js";

const smtpEnv = { SMTP_HOST: "mailrelay", SMTP_FROM: "erp@dsu.example.in", MAIL_CAMPAIGN_PER_MINUTE: "18", MAIL_CAMPAIGN_DAILY_LIMIT: "700", CORS_ORIGINS: "https://erp.example.in" };
function fakeTransport() {
  const sent = [];
  return { sent, async sendMail(message) { sent.push(message); return { accepted: [message.to] }; } };
}

// Important placement updates are emailed too; others stay in the app only;
// a student can turn the emails off. Synthetic data only.
test("important placement updates are emailed, within the shared limits, unless the student opts out", { timeout: 180000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const officer = randomUUID();
  const users = [randomUUID(), randomUUID(), randomUUID()];
  const students = [randomUUID(), randomUUID(), randomUUID()];
  const emails = ["asha@dsu.example.in", "personal@example.invalid", null];
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,'o@x.invalid',now())", [officer]);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [officer]);
  for (const [i, id] of students.entries()) {
    await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [users[i], `m${i}@x.invalid`]);
    await db.query("INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name) VALUES($1,$2,$3,'2027','h','CSE')", [id, `MAIL-${i}`, ["Asha Rao", "Bharath K", "Chitra"][i]]);
    await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8.5,0,90)", [id]);
    await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users[i], id]);
    if (emails[i]) await db.query("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2)", [id, i === 1 ? { personalEmail: emails[i] } : { email: emails[i] }]);
    await completeOnboarding(db, id);
  }
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 1000 },
    verify: async (token) => ({ id: token === "officer" ? officer : users[Number(token.slice(1))] }) });
  t.after(async () => { await app.close(); });
  const act = async (action, payload) => {
    const response = await app.inject({ method: "POST", url: "/api/v1/placement/actions/" + action, headers: { authorization: "Bearer officer" }, payload: { payload, requestId: randomUUID() } });
    assert.equal(response.statusCode, 200, response.body);
  };
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Acme') RETURNING id")).rows[0].id;
  const drive = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,status,published)
     VALUES($1,'Analyst',8,'2026-27','2027',ARRAY['Aptitude','HR'],'ongoing',false) RETURNING id`, [company])).rows[0].id;
  const reg = [];
  for (const id of students) reg.push((await db.query("INSERT INTO placement.registrations(drive_id,student_id,consent_at) VALUES($1,$2,now()) RETURNING id", [drive, id])).rows[0].id);

  // Student 1 turns update emails off in Settings and sees a masked address.
  const setting = await app.inject({ method: "POST", url: "/api/v1/student/settings/placement-mail", headers: { authorization: "Bearer s1" }, payload: { enabled: false } });
  assert.equal(setting.statusCode, 200, setting.body);
  assert.deepEqual(setting.json().data, { placementUpdates: false, email: "p***@example.invalid" });

  await act("round.record", { drive_id: drive, registration_ids: reg, round: 1, result: "pass", remarks: "Private" });
  // An in-app-only notice (an officer recorded acceptance) is not emailed.
  await db.query("INSERT INTO student.notifications(user_id,title,body) VALUES($1,'Offer acceptance recorded: Acme','x')", [users[0]]);

  const queued = (await db.query("SELECT student_id,email,subject FROM placement.update_mail ORDER BY created_at")).rows;
  assert.deepEqual(queued.map((q) => [q.email, q.subject]), [["asha@dsu.example.in", "Shortlisted for HR: Acme, Analyst"]],
    "only the student with an address who has not opted out");

  const transport = fakeTransport();
  const sender = createMailSender({ pool, env: smtpEnv, transport, log: () => {} });
  assert.equal(await sender.step(), 1);
  const [mail] = transport.sent;
  assert.equal(mail.to, "asha@dsu.example.in");
  assert.equal(mail.subject, "Shortlisted for HR: Acme, Analyst");
  assert.match(mail.text, /^Hello Asha,\n\nYou cleared Aptitude\. The next round is HR\./);
  assert.match(mail.text, new RegExp(`Open it on the DSU ERP: https://erp\\.example\\.in/student/placement\\?drive=${drive}`));
  assert.doesNotMatch(mail.text, /Private/, "round remarks are never emailed");
  assert.equal((await db.query("SELECT status FROM placement.update_mail")).rows[0].status, "sent");
  assert.equal(await sender.step(), 0, "each email is sent once");

  // Update emails count toward the same per-minute limit as bulk campaigns.
  await db.query("INSERT INTO placement.update_mail(student_id,email,subject,body) SELECT $1,'asha@dsu.example.in','s'||g,'b' FROM generate_series(1,3) g", [students[0]]);
  const tight = createMailSender({ pool, env: { ...smtpEnv, MAIL_CAMPAIGN_PER_MINUTE: "2" }, transport, log: () => {} });
  assert.equal(await tight.step(), 1, "one already sent this minute leaves room for one more");
  assert.equal(Number((await db.query("SELECT placement.mail_room(6,2,700) n")).rows[0].n), 0);

  // Without a link base the email still reads well.
  assert.equal(updateMailText({ name: "", body: "Body", href: "/x" }), "Hello,\n\nBody" + updateMailText({ name: "", body: "", href: null }).slice("Hello,\n\n".length));
});
