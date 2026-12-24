import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { withActor } from "../src/integrations/supabase/db.js";
import { testDatabase } from "./helpers/database.js";
import { istToday, cohortYear } from "../src/modules/performance/periods.js";

// Synthetic officers and companies only.
test("Company ownership, owner approvals and attribution", { timeout: 300000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const chief = randomUUID(), asha = randomUUID(), ravi = randomUUID(), meera = randomUUID();
  await db.query(
    `INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES($1,'c@x.in','{"full_name":"Chief"}'),($2,'a@x.in','{"full_name":"Asha"}'),
       ($3,'r@x.in','{"full_name":"Ravi"}'),($4,'m@x.in','{"full_name":"Meera"}')`,
    [chief, asha, ravi, meera],
  );
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [chief]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard'),($3,'standard')", [asha, ravi, meera]);
  const app = await buildApp({
    pool, logger: false,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 5000 },
    verify: async (token) => ({ id: { chief, asha, ravi, meera }[token] }),
  });
  t.after(() => app.close());
  const call = async (method, url, who, payload) => {
    const r = await app.inject({ method, url: `/api/v1/${url}`, headers: { authorization: `Bearer ${who}` }, ...(payload ? { payload } : {}) });
    return { status: r.statusCode, body: r.json() };
  };
  const act = (who, action, payload) => call("POST", `placement/actions/${action}`, who, { payload, requestId: randomUUID() });
  const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
  const year = cohortYear(istToday());
  const academic = `${year}-${String(year + 1).slice(2)}`;

  // --- Duplicate detection on registration (name key and domain).
  const acme = ok(await act("asha", "company.save", { name: "Acme Systems Pvt. Ltd.", website: "https://www.acme-sys.example/careers" }));
  for (const [name, website] of [["ACME systems pvt ltd", null], ["Acme Group", "http://acme-sys.example"]]) {
    const dup = await act("ravi", "company.save", { name, ...(website ? { website } : {}) });
    assert.equal(dup.status, 409, name);
    assert.equal(dup.body.error.code, "COMPANY_EXISTS");
  }
  // Shared hosts identify nobody.
  ok(await act("ravi", "company.save", { name: "Borealis Labs", website: "https://www.linkedin.com/company/borealis" }));
  ok(await act("ravi", "company.save", { name: "Cobalt Works", website: "https://linkedin.com/company/cobalt" }));
  // --- Acquisition: Asha registered Acme, so she owns it permanently.
  const lookup = ok(await call("GET", "placement/ownership/lookup?name=acme%20systems%20pvt%20ltd", "meera"));
  assert.equal(lookup.match.companyId, acme.id);
  assert.equal(lookup.match.owned, true);
  assert.equal(lookup.match.owner.id, asha);
  // An unowned (older) company is acquired by the first converted outreach instead.
  const legacy = (await db.query("INSERT INTO placement.companies(name) VALUES('Legacy Industries') RETURNING id")).rows[0].id;
  const lo = ok(await call("POST", "placement/outreach", "meera", { companyId: legacy }), 201);
  assert.equal(ok(await call("GET", `placement/companies/${legacy}/ownership`, "meera")).owned, false);
  ok(await call("POST", `placement/outreach/${lo.id}`, "meera", { revision: lo.revision, status: "converted" }));
  assert.equal(ok(await call("GET", `placement/companies/${legacy}/ownership`, "meera")).owner.id, meera);
  // Her own outreach on the company she registered still counts as her acquisition.
  const outreach = ok(await call("POST", "placement/outreach", "asha", { companyId: acme.id }), 201);
  ok(await call("POST", `placement/outreach/${outreach.id}`, "asha", { revision: outreach.revision, status: "converted" }));
  const own = ok(await call("GET", `placement/companies/${acme.id}/ownership`, "ravi"));
  assert.equal(own.owned, true);
  assert.equal(own.owner.id, asha);
  assert.equal(own.leadOwner.id, asha);
  assert.equal(own.acquiredCohort, year);
  assert.match(own.summary, /^Owned by Asha since/);
  assert.ok(own.history.some((h) => h.kind === "acquired"));
  const told = await db.query("SELECT count(*)::int n FROM erp.notifications WHERE recipient=$1 AND kind='ownership_acquired'", [asha]);
  assert.equal(told.rows[0].n, 1);

  // Duplicate attempts now name the owner, and are recorded for the Chief.
  const dup = await act("ravi", "company.save", { name: "acme-systems pvt ltd" });
  assert.equal(dup.status, 409);
  assert.match(dup.body.error.message, /Owned by Asha/);

  // --- Others cannot claim, take over or edit an owned company.
  const theirs = await call("POST", "placement/outreach", "ravi", { companyId: acme.id });
  assert.equal(theirs.status, 409);
  assert.equal(theirs.body.error.code, "COMPANY_OWNED");
  const acmeRevision = (await db.query("SELECT revision FROM placement.companies WHERE id=$1", [acme.id])).rows[0].revision;
  const edit = await act("ravi", "company.save", { id: acme.id, revision: acmeRevision, name: "Acme Systems Pvt. Ltd.", industry: "Retail" });
  assert.equal(edit.status, 409, JSON.stringify(edit.body));
  assert.equal(edit.body.error.code, "APPROVAL_REQUIRED");
  assert.equal((await act("chief", "company.delete", { id: acme.id })).status, 409, "the name must be confirmed");
  // The Chief has no override either.
  assert.equal((await call("POST", `placement/outreach/${outreach.id}`, "chief", { revision: outreach.revision + 1, officerId: ravi })).status, 409);

  // --- Ravi brings a drive for Acme: it cannot go live without Asha.
  const fields = { company_id: acme.id, title: "Graduate Engineer", package_lpa: "9", academic_year: academic, batch: String(year + 1),
    min_cgpa: "6", max_backlogs: "0", rounds: ["Interview"] };
  // Ticking "publish" saves it unpublished and asks Asha (notified) instead.
  const drive = ok(await act("ravi", "drive.save", { ...fields, published: true }));
  assert.equal(drive.published, false);
  // A broken rule names the field instead of the old catch-all message.
  const late = await act("ravi", "drive.save", { ...fields, drive_date: "2030-01-10", registration_deadline: "2030-02-01" });
  assert.equal(late.status, 400);
  assert.match(JSON.stringify(late.body), /Registration deadline must be on or before the drive date/);
  const noRounds = await act("ravi", "drive.save", { ...fields, rounds: [] });
  assert.match(JSON.stringify(noRounds.body), /Provide one to twenty distinct round names/);
  const noYear = await act("ravi", "drive.save", { ...fields, academic_year: undefined });
  assert.match(JSON.stringify(noYear.body), /passing-out batch/);
  assert.equal(drive.lead_owner_id, asha);
  assert.equal(drive.submitted_by, ravi);
  const req = ok(await call("GET", "placement/approvals?box=sent", "ravi")).requests[0];
  assert.equal(req.driveId, drive.id);
  assert.equal(req.status, "pending");
  // Trying again keeps the one waiting request; it still cannot go live.
  const publish = ok(await act("ravi", "drive.save", { ...fields, id: drive.id, revision: drive.revision, published: true }));
  assert.equal(publish.published, false);
  assert.equal(ok(await call("GET", "placement/approvals?box=sent", "ravi")).requests.length, 1);
  const open = await call("POST", "placement/approvals", "ravi", { kind: "drive", driveId: drive.id });
  assert.equal(open.status, 409);
  assert.equal(open.body.error.code, "REQUEST_OPEN");
  drive.revision = publish.revision;
  const notice = (await db.query("SELECT title, body, href FROM erp.notifications WHERE recipient=$1 AND kind='ownership_request'", [asha])).rows[0];
  assert.match(notice.title, /Ravi asks to publish Graduate Engineer for Acme/);
  assert.match(notice.body, /9 LPA/);
  assert.equal(notice.href, `/placement/approvals/${req.id}`);

  const incoming = ok(await call("GET", "placement/approvals?box=incoming", "asha"));
  assert.deepEqual(incoming.requests.map((r) => r.id), [req.id]);
  assert.equal(ok(await call("GET", "placement/approvals?box=incoming", "ravi")).requests.length, 0);
  assert.equal((await call("GET", "placement/approvals?box=all", "asha")).status, 403);
  assert.equal(ok(await call("GET", "placement/approvals?box=all", "chief")).requests.length, 1);
  assert.equal((await call("GET", `placement/approvals/${req.id}`, "meera")).status, 404);
  const detail = ok(await call("GET", `placement/approvals/${req.id}`, "chief"));
  assert.equal(detail.canDecide, false);

  // Only the owner decides: not the requester, not the Chief.
  for (const who of ["ravi", "chief", "meera"]) {
    const r = await call("POST", `placement/approvals/${req.id}/decision`, who, { decision: "approve" });
    assert.equal(r.status, 403, who);
    assert.equal(r.body.error.code, "NOT_OWNER");
  }
  // Changes requested, then resubmitted.
  assert.equal((await call("POST", `placement/approvals/${req.id}/decision`, "asha", { decision: "changes" })).status, 400);
  ok(await call("POST", `placement/approvals/${req.id}/decision`, "asha", { decision: "changes", comment: "Add the bond details." }));
  const changed = ok(await act("ravi", "drive.save", { ...fields, id: drive.id, revision: drive.revision, published: false, location: "Pune" }));
  const again = ok(await call("POST", "placement/approvals", "ravi", { kind: "drive", driveId: drive.id }));
  assert.equal(again.id, req.id);
  // An edit after submitting supersedes what the owner would approve.
  const edited = ok(await act("ravi", "drive.save", { ...fields, id: drive.id, revision: changed.revision, published: false, location: "Mysuru" }));
  assert.equal(ok(await call("POST", `placement/approvals/${req.id}/decision`, "asha", { decision: "approve" })).status, "superseded");
  const fresh = ok(await call("POST", "placement/approvals", "ravi", { kind: "drive", driveId: drive.id }));
  const approved = ok(await call("POST", `placement/approvals/${fresh.id}/decision`, "asha", { decision: "approve" }));
  assert.equal(approved.status, "approved");
  const live = (await db.query("SELECT published, lead_owner_id, submitted_by, approved_by, approval_request_id FROM placement.drives WHERE id=$1", [drive.id])).rows[0];
  assert.deepEqual(live, { published: true, lead_owner_id: asha, submitted_by: ravi, approved_by: asha, approval_request_id: fresh.id });
  assert.ok((await db.query("SELECT 1 FROM erp.notifications WHERE recipient=$1 AND kind='ownership_decision' AND title LIKE '%approved%'", [ravi])).rows.length);

  // --- Material change to a live drive needs fresh approval.
  const liveRow = (await db.query("SELECT revision FROM placement.drives WHERE id=$1", [drive.id])).rows[0];
  const material = await act("ravi", "drive.save", { ...fields, id: drive.id, revision: liveRow.revision, published: true, location: "Mysuru", package_lpa: "12" });
  assert.equal(material.status, 409);
  assert.equal((await call("POST", "placement/approvals", "ravi", { kind: "drive_change", driveId: drive.id, changes: { status: "ongoing" } })).status, 400);
  const change = ok(await call("POST", "placement/approvals", "ravi", { kind: "drive_change", driveId: drive.id, changes: { package_lpa: 12, openings: 5 } }));
  ok(await call("POST", `placement/approvals/${change.id}/decision`, "asha", { decision: "approve" }));
  const after = (await db.query("SELECT package_lpa::text, openings FROM placement.drives WHERE id=$1", [drive.id])).rows[0];
  assert.equal(Number(after.package_lpa), 12);
  assert.equal(after.openings, 5);
  assert.equal((await act("ravi", "drive.delete", { id: drive.id })).status, 409);
  // A whole edit form (strings, unchanged fields) proposes only what really changed.
  const form = { ...fields, package_lpa: "12", openings: "5", location: "Mysuru", min_cgpa: "6", stipend_monthly: "" };
  const same = await call("POST", "placement/approvals", "ravi", { kind: "drive_change", driveId: drive.id, changes: form });
  assert.equal(same.status, 400, JSON.stringify(same.body));
  assert.equal(same.body.error.code, "NO_CHANGE");
  const one = ok(await call("POST", "placement/approvals", "ravi", { kind: "drive_change", driveId: drive.id, changes: { ...form, openings: "6" } }));
  assert.deepEqual(ok(await call("GET", `placement/approvals/${one.id}`, "asha")).changes, { openings: 6 });
  ok(await call("POST", `placement/approvals/${one.id}/withdraw`, "ravi"));

  // --- Company update request.
  const cu = ok(await call("POST", "placement/approvals", "ravi", { kind: "company_update", companyId: acme.id, changes: { industry: "Software" } }));
  ok(await call("POST", `placement/approvals/${cu.id}/decision`, "asha", { decision: "approve" }));
  assert.equal((await db.query("SELECT industry FROM placement.companies WHERE id=$1", [acme.id])).rows[0].industry, "Software");
  // The owner edits directly; a rename keeps the old name reserved.
  const cur = (await db.query("SELECT revision FROM placement.companies WHERE id=$1", [acme.id])).rows[0];
  ok(await act("asha", "company.save", { id: acme.id, revision: cur.revision, name: "Acme Digital", website: "https://www.acme-sys.example/careers" }));
  assert.equal((await act("meera", "company.save", { name: "Acme Systems Pvt Ltd" })).status, 409);

  // --- History and ownership cannot be rewritten, even with direct SQL as the API role.
  const asApi = (sql, values = []) => withActor(pool, chief, (client) => client.query(sql, values));
  await assert.rejects(asApi("UPDATE placement.company_owners SET current_owner_id=$1", [chief]));
  await assert.rejects(asApi("DELETE FROM placement.ownership_events"));
  await assert.rejects(asApi("INSERT INTO placement.company_owners(company_id,original_owner_id,current_owner_id,acquired_on,acquired_cohort) VALUES($1,$2,$2,now(),2026)", [acme.id, chief]));
  await assert.rejects(asApi("SELECT set_config('placement.handover', $1, true); UPDATE placement.company_owners SET current_owner_id=$2", [`${acme.id}:${chief}`, chief]));
  await assert.rejects(db.query("UPDATE placement.ownership_events SET kind='acquired'"), /cannot be changed/);
  await assert.rejects(db.query("DELETE FROM placement.company_owners"), /cannot be changed/);
  await assert.rejects(db.query("UPDATE placement.company_owners SET current_owner_id=$1", [chief]), /hand a company over/);
  await assert.rejects(db.query("UPDATE placement.drives SET lead_owner_id=$1 WHERE id=$2", [ravi, drive.id]), /attribution cannot be changed/);

  // --- Metrics: Asha keeps the acquisition, Ravi's work is assisted.
  const team = ok(await call("GET", "placement/team?period=year", "chief"));
  const m = (id) => team.officers.find((o) => o.id === id).metrics;
  assert.equal(m(asha).converted, 1);
  assert.equal(m(ravi).converted, 0);
  assert.equal(m(ravi).assisted, 1);
  assert.equal(m(asha).assisted, 0);
  // Asha gave Ravi the lead: it counts in her "Leads given".
  assert.equal(m(asha).leadsGiven, 1);
  assert.equal(m(ravi).leadsGiven, 0);
  assert.ok(team.leaderboard.assisted.some((r) => r.officerId === ravi));

  // --- Chief overview is read-only and Chief-only.
  assert.equal((await call("GET", "placement/team/ownership", "asha")).status, 403);
  const overview = ok(await call("GET", "placement/team/ownership", "chief"));
  assert.equal(overview.owners[0].owner, "Asha");
  assert.ok(overview.conflicts.some((c) => c.kind === "duplicate_blocked"));
  assert.ok(overview.conflicts.some((c) => c.kind === "outreach_blocked"));

  // --- Reminders never approve.
  const waiting = ok(await call("POST", "placement/approvals", "ravi", { kind: "company_update", companyId: acme.id, changes: { headquarters: "Pune" } }));
  await db.query("ALTER TABLE placement.publish_requests DISABLE TRIGGER USER");
  await db.query("UPDATE placement.publish_requests SET created_at = now() - interval '6 days' WHERE id=$1", [waiting.id]);
  await db.query("ALTER TABLE placement.publish_requests ENABLE TRIGGER USER");
  await assert.rejects(asApi("SELECT placement.send_ownership_reminders(current_date)"), /worker only/);
  await db.exec("BEGIN; SELECT set_config('app.sync_worker','on',true); SELECT placement.send_ownership_reminders(current_date); COMMIT");
  assert.equal((await db.query("SELECT status FROM placement.publish_requests WHERE id=$1", [waiting.id])).rows[0].status, "pending");
  assert.equal((await db.query("SELECT count(*)::int n FROM erp.notifications WHERE recipient=$1 AND kind='ownership_reminder'", [asha])).rows[0].n, 1);
  assert.equal((await db.query("SELECT count(*)::int n FROM erp.notifications WHERE recipient=$1 AND kind='ownership_delayed'", [chief])).rows[0].n, 1);
  // Once a day only.
  await db.exec("BEGIN; SELECT set_config('app.sync_worker','on',true); SELECT placement.send_ownership_reminders(current_date); COMMIT");
  assert.equal((await db.query("SELECT count(*)::int n FROM erp.notifications WHERE recipient=$1 AND kind='ownership_reminder'", [asha])).rows[0].n, 1);
  ok(await call("POST", `placement/approvals/${waiting.id}/withdraw`, "ravi"));

  // --- Hand-over: only the owner offers, only the receiver accepts; credit stays.
  // Anyone who owns a company (Ravi registered Borealis) can pick who to hand it to.
  assert.deepEqual(ok(await call("GET", "placement/ownership/officers", "ravi")).map((o) => o.name), ["Asha", "Chief", "Meera"]);
  assert.deepEqual(ok(await call("GET", "placement/ownership/officers", "chief")), []);
  assert.deepEqual(ok(await call("GET", "placement/ownership/officers", "asha")).map((o) => o.name), ["Chief", "Meera", "Ravi"]);
  assert.equal((await call("POST", `placement/companies/${acme.id}/handover`, "chief", { officerId: ravi })).status, 403);
  const ho = ok(await call("POST", `placement/companies/${acme.id}/handover`, "asha", { officerId: meera, note: "Moving to admissions." }));
  assert.equal((await call("POST", `placement/handovers/${ho.id}`, "chief", { decision: "accept" })).status, 404);
  assert.equal((await call("POST", `placement/handovers/${ho.id}`, "asha", { decision: "accept" })).status, 403);
  ok(await call("POST", `placement/handovers/${ho.id}`, "meera", { decision: "accept" }));
  const handed = ok(await call("GET", `placement/companies/${acme.id}/ownership`, "chief"));
  assert.equal(handed.owner.id, meera);
  assert.equal(handed.leadOwner.id, asha);
  // Credit for the existing drive is unchanged.
  assert.equal((await db.query("SELECT lead_owner_id FROM placement.drives WHERE id=$1", [drive.id])).rows[0].lead_owner_id, asha);
  // Asha can no longer publish for Acme; Meera can.
  const ashaDrive = ok(await act("asha", "drive.save", { ...fields, title: "Analyst", published: true }));
  assert.equal(ashaDrive.published, false);
  const toMeera = ok(await call("GET", "placement/approvals?box=incoming", "meera")).requests;
  assert.ok(toMeera.some((r) => r.driveId === ashaDrive.id && r.status === "pending"));
  const meeraDrive = ok(await act("meera", "drive.save", { ...fields, title: "Analyst", published: true }));
  assert.equal(meeraDrive.lead_owner_id, asha);
  assert.equal(meeraDrive.approved_by, meera);

  // --- Drives list: "current" hides finished drives and names each owner.
  await db.query("UPDATE placement.drives SET status='completed' WHERE id=$1", [drive.id]);
  const read = async (status) => (ok(await call("GET", `placement/drives${status ? `?status=${status}` : ""}`, "ravi"))).rows;
  const current = await read("current");
  assert.ok(current.length > 0);
  assert.ok(current.every((r) => ["upcoming", "ongoing"].includes(r.status)));
  assert.ok(!current.some((r) => r.id === drive.id));
  assert.equal(current.find((r) => r.id === meeraDrive.id).owner, "Meera");
  // Without a status (FRIDAY, company pages) every drive is still listed.
  assert.ok((await read("")).some((r) => r.id === drive.id));
  assert.ok((await read("all")).some((r) => r.id === drive.id));
  const listed = (await read("all")).find((r) => r.id === drive.id);
  assert.equal(listed.posted_by, "Ravi");
  assert.equal(listed.can_delete, true);
  // The table's industry and selected-CTC columns come with each row.
  const industry = (await db.query("SELECT industry FROM placement.companies WHERE id=$1", [acme.id])).rows[0].industry;
  assert.equal(listed.industry, industry);
  assert.ok("selected_ctc_min" in listed && "selected_ctc_max" in listed);
  assert.equal(listed.selected_ctc_max, null);
  // Company reports: month-only drive dates, industry, stipend and package
  // ranges, owner and posters come with each company row.
  const dated = (await db.query(
    `INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds,drive_date,stipend_monthly)
     VALUES($1,'Dated',5,$2,$3,ARRAY['Interview'],'2099-03-14',20000) RETURNING id`, [acme.id, academic, String(year + 1)])).rows[0];
  const companyRow = (await ok(await call("GET", "placement/company-reports", "ravi"))).companies.find((r) => r.id === acme.id);
  const expected = (await db.query(
    `SELECT min(package_lpa)::float lo, max(package_lpa)::float hi, max(stipend_monthly)::float stipend
       FROM placement.drives WHERE company_id=$1`, [acme.id])).rows[0];
  assert.ok(companyRow.drive_months.includes("2099-03"), JSON.stringify(companyRow.drive_months));
  assert.equal(companyRow.industry, industry);
  assert.equal(Number(companyRow.package_min), expected.lo);
  assert.equal(Number(companyRow.package_max), expected.hi);
  assert.equal(companyRow.stipend_max == null ? null : Number(companyRow.stipend_max), expected.stipend);
  assert.equal(companyRow.owner, listed.owner);
  assert.ok(String(companyRow.posted_by).split(", ").includes("Ravi"), companyRow.posted_by);
  assert.equal(expected.stipend, 20000);
  await db.query("DELETE FROM placement.drives WHERE id=$1", [dated.id]);
  assert.equal((await ok(await call("GET", "placement/drives?status=all", "asha"))).rows.find((r) => r.id === drive.id).can_delete, false);

  // --- Only the poster or the Chief deletes a drive (the company owner cannot).
  const del = async (who, d) => {
    const rev = (await db.query("SELECT revision, title FROM placement.drives WHERE id=$1", [d])).rows[0];
    return act(who, "drive.delete", { id: d, revision: rev.revision, confirmation: rev.title });
  };
  const refused = await del("meera", drive.id);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error.code, "NOT_POSTER");
  assert.match(refused.body.error.message, /Only Ravi, who posted/);
  ok(await del("ravi", drive.id));
  // The Chief may delete anyone's drive, including a live one.
  ok(await del("chief", meeraDrive.id));
  // A drive with no recorded poster (imported): Chief only.
  const imported = (await db.query("INSERT INTO placement.drives(company_id,title,package_lpa,academic_year,batch,rounds) VALUES($1,'Imported',5,$2,$3,ARRAY['Interview']) RETURNING id, submitted_by",
    [acme.id, academic, String(year + 1)])).rows[0];
  assert.equal(imported.submitted_by, null);
  assert.match((await del("meera", imported.id)).body.error.message, /Only the Chief/);
  ok(await del("chief", imported.id));

  // --- Profile: each officer sees only their own basic details.
  const me = ok(await call("GET", "placement/profile", "asha"));
  assert.equal(me.name, "Asha");
  assert.equal(me.email, "a@x.in");
  assert.equal(me.role, "officer");
  assert.equal(me.companiesAcquired, 1);
  assert.equal(ok(await call("GET", "placement/profile", "chief")).role, "chief");
});

test("Company-portal drive requests: an officer reviews, then the owner approves", { timeout: 300000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const asha = randomUUID(), ravi = randomUUID(), recruiter = randomUUID(), student = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,raw_user_meta_data) VALUES($1,'a@x.in','{\"full_name\":\"Asha\"}'),($2,'r@x.in','{\"full_name\":\"Ravi\"}'),($3,'hr@co.example','{}'),($4,'s@x.in','{}')",
    [asha, ravi, recruiter, student]);
  await db.query("INSERT INTO placement.officers(user_id,access) VALUES($1,'standard'),($2,'standard')", [asha, ravi]);
  const year = cohortYear(istToday());
  const company = (await db.query("INSERT INTO placement.companies(name) VALUES('Delta Corp') RETURNING id")).rows[0].id;
  const outreach = (await db.query("INSERT INTO placement.outreach(company_id,officer_id,cohort_year,status,approached_on,converted_on) VALUES($1,$2,$3,'converted',current_date,current_date) RETURNING id",
    [company, asha, year])).rows[0].id;
  assert.ok(outreach);
  assert.equal((await db.query("SELECT current_owner_id FROM placement.company_owners WHERE company_id=$1", [company])).rows[0].current_owner_id, asha);

  // A submitted company request (written directly: the portal flow is tested elsewhere).
  const cols = (await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='company' AND table_name='drive_requests'")).rows.map((r) => r.column_name);
  assert.ok(cols.includes("officer_reviewed_at"));
  const batch = String(year + 1);
  const sid = randomUUID();
  await db.query(`INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash,department_short_name,department_name,current_semester)
    VALUES($1,'SYN0001','Synthetic Student',$2,'h','CSE','CSE Engineering','7')`, [sid, batch]);
  await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog,attendance) VALUES($1,8,0,90)", [sid]);
  const request = (await db.query(
    `INSERT INTO company.drive_requests(company_id, kind, status, title, package_lpa, rounds, created_by)
     VALUES($1,'new','submitted','Trainee',6,ARRAY['Interview'],$2) RETURNING id`, [company, recruiter],
  )).rows[0];
  const app = await buildApp({ pool, logger: false, env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 5000 }, verify: async (token) => ({ id: { asha, ravi }[token] }) });
  t.after(() => app.close());
  const review = (who, payload) => app.inject({ method: "POST", url: `/api/v1/placement/company-requests/${request.id}/review`, headers: { authorization: `Bearer ${who}` }, payload });
  const first = await review("ravi", { decision: "approve", audience: { batches: [batch] } });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().data.status, "waiting_for_owner");
  const driveId = first.json().data.driveId;
  assert.equal((await db.query("SELECT published FROM placement.drives WHERE id=$1", [driveId])).rows[0].published, false);
  assert.equal((await db.query("SELECT status FROM company.drive_requests WHERE id=$1", [request.id])).rows[0].status, "submitted");
  assert.equal((await review("asha", { decision: "approve", audience: { batches: [batch] } })).statusCode, 409);
  const pr = first.json().data.publishRequestId;
  await withActor(pool, asha, (c) => c.query("SELECT placement.decide_publish_request($1, '{\"decision\":\"approve\"}')", [pr]));
  assert.equal((await db.query("SELECT published, submitted_by, approved_by FROM placement.drives WHERE id=$1", [driveId])).rows[0].published, true);
  assert.equal((await db.query("SELECT status FROM company.drive_requests WHERE id=$1", [request.id])).rows[0].status, "approved");

  // The owner asks for changes: the request goes back to the company, and once the company
  // resubmits it an officer can review it again (it used to stay "already reviewed").
  const second = (await db.query(
    `INSERT INTO company.drive_requests(company_id, kind, status, title, package_lpa, rounds, created_by)
     VALUES($1,'new','submitted','Analyst',7,ARRAY['Interview'],$2) RETURNING id`, [company, recruiter])).rows[0].id;
  const reviewSecond = (who) => app.inject({ method: "POST", url: `/api/v1/placement/company-requests/${second}/review`, headers: { authorization: `Bearer ${who}` }, payload: { decision: "approve", audience: { batches: [batch] } } });
  const forwarded = (await reviewSecond("ravi")).json().data;
  assert.equal(forwarded.status, "waiting_for_owner");
  await withActor(pool, asha, (c) => c.query("SELECT placement.decide_publish_request($1, '{\"decision\":\"changes\",\"comment\":\"Add the bond details\"}')", [forwarded.publishRequestId]));
  const back = (await db.query("SELECT status, officer_reviewed_at, drive_id FROM company.drive_requests WHERE id=$1", [second])).rows[0];
  assert.deepEqual([back.status, back.officer_reviewed_at, back.drive_id], ["returned", null, null]);
  assert.equal((await db.query("SELECT status FROM placement.drives WHERE id=$1", [forwarded.driveId])).rows[0].status, "cancelled");
  await db.query("UPDATE company.drive_requests SET status='submitted', submitted_at=now() WHERE id=$1", [second]);
  const again = await reviewSecond("ravi");
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().data.status, "waiting_for_owner");
  assert.notEqual(again.json().data.driveId, forwarded.driveId, "a fresh drive is prepared from the resubmitted request");

  // The company withdraws while the owner's approval is pending: the old approval is superseded.
  const pending = again.json().data.publishRequestId;
  await db.query("UPDATE company.drive_requests SET status='draft' WHERE id=$1", [second]);
  assert.equal((await db.query("SELECT status FROM placement.publish_requests WHERE id=$1", [pending])).rows[0].status, "superseded");
  assert.equal((await db.query("SELECT officer_reviewed_at FROM company.drive_requests WHERE id=$1", [second])).rows[0].officer_reviewed_at, null);
});
