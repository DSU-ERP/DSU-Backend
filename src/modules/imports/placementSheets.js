// Placement-cell sheet import (operator CLI: scripts/import-placement-sheets.js).
//
// Reads the placement cell's CSV exports (student sheets per batch, "Placed Details"
// per batch, "Internship offer" sheets) and, in ONE transaction under an advisory
// lock, brings erp.students / academics / contacts and recorded placement offers in
// line with them. The caller decides whether to COMMIT (--apply) or ROLLBACK (dry run).
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parse } from "csv-parse/sync";
import { formatDate } from "../../lib/dates.js";

export const LOCK_KEY = "erp.sheet-import";
const NIL_ACTOR = "00000000-0000-0000-0000-000000000000";
const USN = /^[A-Z0-9]{6,20}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------- file discovery
const KINDS = {
  students: (y) => new RegExp(`${y}\\(DSU BTECH ${y}\\)`, "i"),
  placed: (y) => new RegExp(`${y}\\(Placed Details\\)`, "i"),
  interns: (y) => new RegExp(`${y}\\(Internship offer\\)`, "i"),
};
// Student and Placed Details sheets are required for every batch; internship sheets are optional.
const REQUIRED = new Set(["students", "placed"]);

/** Resolve the sheet files for each batch. overrides: { students: {2026: path}, placed: {...}, interns: {...} } */
export function discoverSheets(dir, batches, overrides = {}) {
  const names = dir ? readdirSync(dir).filter((f) => /\.csv$/i.test(f)) : [];
  const files = { students: {}, placed: {}, interns: {} };
  const missing = [];
  for (const kind of Object.keys(KINDS))
    for (const b of batches) {
      const forced = overrides[kind]?.[b];
      if (forced) { files[kind][b] = forced; continue; }
      const hits = names.filter((f) => KINDS[kind](b).test(f));
      if (hits.length > 1) throw new Error(`More than one ${kind} sheet for ${b} in ${dir}: ${hits.join(", ")}. Pass --${kind} ${b}=<file>.`);
      if (hits.length) files[kind][b] = join(dir, hits[0]);
      else if (REQUIRED.has(kind)) missing.push(`${kind} ${b} (a file name containing "${KINDS[kind](b).source.replace(/\\/g, "")}")`);
    }
  if (missing.length) throw new Error(`Missing required sheet(s): ${missing.join("; ")}`);
  return files;
}

// ---------------------------------------------------------------- parsing
function decode(raw) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
  catch { text = new TextDecoder("windows-1252").decode(raw); }
  return text.replace(/^﻿/, "");
}
const rowsOf = (raw) => parse(decode(raw), { relax_column_count: true, relax_quotes: true, skip_empty_lines: false });
const num = (v) => {
  const s = String(v ?? "").trim().replace(/,/g, "");
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : null;
};
const clean = (v) => String(v ?? "").replace(/�/g, "").trim().replace(/\s+/g, " ") || null;
const int = (n) => (n !== null && Number.isInteger(n) ? n : null);
const usnOf = (v) => String(v ?? "").trim().toUpperCase();

const STUDENT_COLUMNS = {
  usn: /^USN$/i, name: /^FULL ?NAME$/i, email: /^StudentE-MAILID$/i, phone: /^Student ?CONTACTNO/i,
  cgpa: /CURRENT CGPA/i, tb: /TOTAL NO OF BACKLOGS/i, cb: /CURRENT BACKLOGS/i, stream: /B\.Tech STREAM/i,
};

export function parseStudentSheet(raw, label = "student sheet") {
  const rows = rowsOf(raw);
  const header = (rows[0] || []).map((c) => String(c).trim());
  const at = {};
  for (const [k, re] of Object.entries(STUDENT_COLUMNS)) {
    at[k] = header.findIndex((c) => re.test(c));
    if (at[k] < 0) throw new Error(`${label}: no column matching ${re}`);
  }
  const out = [];
  for (const row of rows.slice(1)) {
    const usn = usnOf(row[at.usn]);
    if (!USN.test(usn)) continue;
    let email = clean(row[at.email]);
    email = email && EMAIL.test(email) ? email.toLowerCase() : null;
    const digits = String(row[at.phone] ?? "").replace(/\D/g, "");
    const cgpa = num(row[at.cgpa]);
    out.push({
      usn, name: clean(row[at.name]), email, phone: digits.length >= 10 ? digits.slice(-10) : null,
      cgpa: cgpa !== null && cgpa > 0 && cgpa <= 10 ? cgpa : null,
      tb: int(num(row[at.tb])), cb: int(num(row[at.cb])), stream: clean(row[at.stream]),
    });
  }
  return out;
}

/** "Placed Details" / "Internship offer" sheets: the header row is the first row with a "USN No" cell. */
export function parseOfferSheet(raw, batch, label = "offer sheet") {
  const rows = rowsOf(raw);
  const hi = rows.findIndex((r) => r.some((c) => String(c).trim() === "USN No"));
  if (hi < 0) throw new Error(`${label}: no header row with a "USN No" column`);
  const header = rows[hi].map((c) => String(c).trim());
  const ix = (n) => (header.includes(n) ? header.indexOf(n) : null);
  const u = ix("USN No"), co = ix("Company"), ctc = ix("CTC"), st = ix("Stipend");
  if (co === null) throw new Error(`${label}: no "Company" column`);
  const out = [];
  for (const row of rows.slice(hi + 1)) {
    const usn = usnOf(row[u]), company = clean(row[co]);
    if (!USN.test(usn) || !company) continue;
    out.push({ batch, usn, company, ctc: ctc === null ? null : num(row[ctc]), stipend: st === null ? null : num(row[st]) });
  }
  return out;
}

/** Read every sheet into the payload the importer applies, plus a sha256 over the inputs. */
export function readSheets(files) {
  const hash = createHash("sha256");
  const read = (path) => { const raw = readFileSync(path); hash.update(raw); return raw; };
  const payload = { students: {}, placed: [], interns: [] };
  for (const [b, path] of Object.entries(files.students).sort()) payload.students[b] = parseStudentSheet(read(path), path);
  for (const [b, path] of Object.entries(files.placed).sort()) payload.placed.push(...parseOfferSheet(read(path), b, path));
  for (const [b, path] of Object.entries(files.interns).sort()) payload.interns.push(...parseOfferSheet(read(path), b, path));
  return { payload, sha256: hash.digest("hex") };
}

// ---------------------------------------------------------------- import
const streamKey = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** Company identity: case, spaces and punctuation are ignored ("MU Sigma" = "MuSigma"). */
export const companyKey = (s) => String(s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const isDsu = (e) => /@dsu\.edu\.in$/i.test(e || "");
const lastDigits = (p) => String(p ?? "").replace(/\D/g, "").slice(-10) || null;
const season = (b) => `${Number(b) - 1}-${String(b).slice(2)}`;
const fmt = (n) => String(Number(n));
const json = (v) => JSON.stringify(v);
const groupBy = (list, key) => {
  const m = new Map();
  for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return m;
};

/**
 * Apply the payload inside the caller's open transaction. Returns { summary, unresolved, backup }.
 * apply=true also writes erp.import_runs and placement.events (the caller still decides to commit).
 */
export async function importPlacementSheets(client, payload, { apply = false, sha256 = null, now = new Date() } = {}) {
  const q = (sql, values) => client.query(sql, values);
  const today = now.toISOString().slice(0, 10);
  const batches = Object.keys(payload.students).sort();
  const R = { students: {}, placements: {} };
  const unresolved = { inSeveralSheets: [], conflictingDuplicates: [], notAddedNoNameOrDepartment: [], notFoundForOffer: [], invalidPackage: [] };

  await q("SELECT pg_advisory_xact_lock(hashtext($1))", [LOCK_KEY]);

  const all = new Map((await q(
    `SELECT s.id,s.enrollment_no u,s.source_batch b,s.full_name,s.department_name,s.department_short_name,s.course_name,s.course_short_name,s.status,
            s.sheet_synced_at,a.cgpa,a.total_backlog tb,a.current_backlog cb,a.student_id IS NOT NULL has_ac,c.details
       FROM erp.students s LEFT JOIN erp.academics a ON a.student_id=s.id LEFT JOIN erp.contacts c ON c.student_id=s.id`,
  )).rows.map((r) => [r.u, r]));

  const sheetUsns = new Set(batches.flatMap((b) => payload.students[b].map((x) => x.usn)));
  const offerUsns = new Set([...payload.placed, ...payload.interns].map((x) => x.usn));
  const backup = { students: [...sheetUsns].filter((u) => all.has(u)).map((u) => all.get(u)), registrations: [] };
  const knownIds = [...new Set([...sheetUsns, ...offerUsns])].filter((u) => all.has(u)).map((u) => all.get(u).id);
  if (knownIds.length)
    backup.registrations = (await q(
      `SELECT r.*,to_jsonb(o) offer FROM placement.registrations r JOIN placement.drives d ON d.id=r.drive_id
         LEFT JOIN placement.offers o ON o.registration_id=r.id
        WHERE r.student_id=ANY($1::uuid[]) AND d.title LIKE '%(recorded)'`, [knownIds],
    )).rows;

  // Stream -> department, learned from sheet students who already exist.
  const votes = new Map();
  for (const b of batches)
    for (const x of payload.students[b]) {
      const r = all.get(x.usn);
      if (!r || !x.stream) continue;
      const k = streamKey(x.stream), v = json([r.department_name, r.department_short_name, r.course_name, r.course_short_name, r.status]);
      const m = votes.get(k) || new Map(); m.set(v, (m.get(v) || 0) + 1); votes.set(k, m);
    }
  const deptFor = (stream) => {
    const m = votes.get(streamKey(stream));
    return m ? JSON.parse([...m.entries()].sort((a, b) => b[1] - a[1])[0][0]) : null;
  };

  const sheetsOf = new Map();
  for (const b of batches) for (const x of payload.students[b]) sheetsOf.set(x.usn, (sheetsOf.get(x.usn) || new Set()).add(b));
  const synced = new Set();

  for (const b of batches) {
    const st = (R.students[b] = { rows: payload.students[b].length, matched: 0, moved: 0, added: 0, cgpa: 0, cgpaBigChange: 0, totalBacklog: 0, currentBacklog: 0, email: 0, personalEmail: 0, phone: 0, skipped: 0 });
    for (const [usn, list] of groupBy(payload.students[b], (x) => x.usn)) {
      // Identical duplicate rows collapse; conflicting ones (ignoring name spelling) are skipped.
      if (new Set(list.map((x) => json({ ...x, name: null }))).size > 1) { unresolved.conflictingDuplicates.push(`${b}:${usn}`); st.skipped++; continue; }
      if (sheetsOf.get(usn).size > 1) { if (!unresolved.inSeveralSheets.includes(usn)) unresolved.inSeveralSheets.push(usn); st.skipped++; continue; }
      const x = list[0];
      const r = all.get(usn);
      if (!r) {
        const d = deptFor(x.stream);
        if (!x.name || !d) { unresolved.notAddedNoNameOrDepartment.push(`${b}:${usn}`); st.skipped++; continue; }
        const hash = createHash("sha256").update(json(x)).digest("hex");
        const { rows } = await q(
          `INSERT INTO erp.students(enrollment_no,full_name,department_name,department_short_name,course_name,course_short_name,status,source_batch,source_hash,sheet_synced_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()) RETURNING id`,
          [usn, x.name, d[0], d[1], d[2], d[3], d[4], b, hash],
        );
        await q("INSERT INTO erp.academics(student_id,cgpa,total_backlog,current_backlog) VALUES($1,$2,$3,$4)", [rows[0].id, x.cgpa, x.tb, x.cb]);
        await q("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb)", [rows[0].id, json({ email: x.email, phoneStudent1: x.phone })]);
        all.set(usn, { id: rows[0].id, u: usn, b });
        synced.add(rows[0].id);
        st.added++;
        continue;
      }
      st.matched++;
      synced.add(r.id);
      if (r.b !== b) { await q("UPDATE erp.students SET source_batch=$2,updated_at=now() WHERE id=$1", [r.id, b]); st.moved++; }
      const cg = x.cgpa, old = r.cgpa === null || r.cgpa === undefined ? null : Number(r.cgpa);
      if (cg !== null && (old === null || Math.abs(old - cg) > 0.0001)) { st.cgpa++; if (old !== null && Math.abs(old - cg) > 2) st.cgpaBigChange++; }
      if (x.tb !== null && (r.tb === null || Number(r.tb) !== x.tb)) st.totalBacklog++;
      if (x.cb !== null && (r.cb === null || Number(r.cb) !== x.cb)) st.currentBacklog++;
      if (r.has_ac)
        await q("UPDATE erp.academics SET cgpa=coalesce($2,cgpa),total_backlog=coalesce($3,total_backlog),current_backlog=coalesce($4,current_backlog) WHERE student_id=$1", [r.id, cg, x.tb, x.cb]);
      else await q("INSERT INTO erp.academics(student_id,cgpa,total_backlog,current_backlog) VALUES($1,$2,$3,$4)", [r.id, cg, x.tb, x.cb]);
      // Contacts: an official college email stays (sign-up matching); the sheet's personal one goes beside it.
      const d = { ...(r.details || {}) };
      let changed = false;
      if (x.email && x.email !== String(d.email || "").toLowerCase()) {
        if (isDsu(d.email) && !isDsu(x.email)) { if (d.personalEmail !== x.email) { d.personalEmail = x.email; st.personalEmail++; changed = true; } }
        else { d.email = x.email; st.email++; changed = true; }
      }
      if (x.phone && x.phone !== lastDigits(d.phoneStudent1)) { d.phoneStudent1 = x.phone; st.phone++; changed = true; }
      if (changed)
        await q("INSERT INTO erp.contacts(student_id,details) VALUES($1,$2::jsonb) ON CONFLICT(student_id) DO UPDATE SET details=excluded.details", [r.id, json(d)]);
    }
  }
  // Every student matched or added is protected from the ERP CSV importer (see importer.js).
  if (synced.size) await q("UPDATE erp.students SET sheet_synced_at=now() WHERE id=ANY($1::uuid[])", [[...synced]]);
  R.sheetSynced = synced.size;

  // ---- Placements: one completed, unpublished "(recorded)" drive per company + package (+ batch).
  await q("ALTER TABLE placement.offers DISABLE TRIGGER offer_notice");
  const companies = new Map();
  for (const c of (await q("SELECT id,name FROM placement.companies ORDER BY created_at,id")).rows) {
    const k = companyKey(c.name);
    if (!companies.has(k)) companies.set(k, { name: c.name, ids: [] });
    companies.get(k).ids.push(c.id);
  }
  let newCompanies = 0;
  // Companies first seen in a placement sheet are records, not acquisitions:
  // registering them here does not make the importing officer their owner.
  await q("SELECT set_config('placement.no_claim', 'on', true)");
  const companyFor = async (name) => {
    const k = companyKey(name);
    if (!companies.has(k)) {
      // The database refuses a company already registered under this name, a
      // former name or the same domain (COMPANY_EXISTS, DETAIL = its id): use that one.
      await q("SAVEPOINT import_company");
      try {
        const { rows } = await q("INSERT INTO placement.companies(name) VALUES($1) RETURNING id", [name.slice(0, 200)]);
        await q("RELEASE SAVEPOINT import_company");
        companies.set(k, { name: name.slice(0, 200), ids: [rows[0].id] }); newCompanies++;
      } catch (error) {
        if (error?.hint !== "COMPANY_EXISTS" || !/^[0-9a-f-]{36}$/i.test(error.detail || "")) throw error;
        await q("ROLLBACK TO SAVEPOINT import_company");
        companies.set(k, { name: name.slice(0, 200), ids: [error.detail] });
      }
    }
    return companies.get(k);
  };

  for (const [kind, list] of [["placed", payload.placed], ["interns", payload.interns]]) {
    const valid = list.filter((x) => {
      if (kind === "interns") { if (x.stipend !== null && x.stipend > 10000000) x.stipend = null; return true; }
      if (x.ctc === null || x.ctc <= 0 || x.ctc > 10000) { unresolved.invalidPackage.push(`${x.batch}:${x.usn}`); return false; }
      return true;
    });
    for (const x of list) if (!valid.includes(x)) {
      const s = (R.placements[`${x.batch}-${kind}`] ||= blankStats()); s.rows++; s.invalidPackage++;
    }
    const groups = groupBy(valid, (x) => (kind === "placed" ? `${x.batch}|${companyKey(x.company)}|${x.ctc}` : `${x.batch}|${companyKey(x.company)}`));
    for (const items of groups.values()) {
      const x0 = items[0], b = x0.batch;
      const stats = (R.placements[`${b}-${kind}`] ||= blankStats());
      const stipends = items.map((i) => i.stipend).filter((v) => v !== null);
      const stipend = stipends.length ? Math.max(...stipends) : null;
      // Company and drive are created only once a student actually gets a recorded offer.
      let company = companies.get(companyKey(x0.company)) || { ids: [] }, driveId = null;
      const ensureDrive = async () => {
        if (driveId) return driveId;
        company = await companyFor(x0.company);
        // Reuse a recorded drive of this company (any spelling) for the same batch and package.
        const hit = kind === "placed"
          ? await q(`SELECT id FROM placement.drives WHERE company_id=ANY($1::uuid[]) AND batch=$2 AND title LIKE '%(recorded)'
                       AND coalesce(employment_type,'full-time')<>'internship' AND package_lpa=$3 ORDER BY created_at LIMIT 1`, [company.ids, b, x0.ctc])
          : await q(`SELECT id FROM placement.drives WHERE company_id=ANY($1::uuid[]) AND batch=$2 AND title LIKE '%internship (recorded)'
                       AND employment_type='internship' ORDER BY created_at LIMIT 1`, [company.ids, b]);
        driveId = hit.rows[0]?.id;
        if (!driveId) {
          const title = (kind === "placed" ? `${company.name} · ${fmt(x0.ctc)} LPA (recorded)` : `${company.name} · internship (recorded)`).slice(0, 200);
          const { rows } = await q(
            `INSERT INTO placement.drives(company_id,title,description,package_lpa,academic_year,batch,min_cgpa,max_backlogs,rounds,status,published,employment_type,stipend_monthly)
             VALUES($1,$2,$3,$4,$5,$6,0,100,ARRAY['Recorded offer'],'completed',false,$7,$8) RETURNING id`,
            [company.ids[0], title, `Recorded from the placement cell's ${b} ${kind === "placed" ? "Placed Details" : "Internship offer"} sheet (imported ${formatDate(today)}).`,
              kind === "placed" ? x0.ctc : 0, season(b), b, kind === "placed" ? (stipends.length ? "internship-ppo" : "full-time") : "internship", stipend],
          );
          driveId = rows[0].id;
          stats.drives++;
        }
        return driveId;
      };
      const seen = new Set();
      for (const x of items) {
        stats.rows++;
        if (seen.has(x.usn)) { stats.duplicateRows++; continue; }
        seen.add(x.usn);
        const s = all.get(x.usn);
        if (!s) { stats.unknownStudent++; unresolved.notFoundForOffer.push(`${b}:${x.usn}`); continue; }
        // An officer already recorded an offer from this company for this student through a real drive: leave it.
        const officer = await q(
          `SELECT 1 FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id JOIN placement.drives d ON d.id=r.drive_id
            WHERE r.student_id=$1 AND d.company_id=ANY($2::uuid[]) AND d.batch=$3 AND d.title NOT LIKE '%(recorded)' LIMIT 1`,
          [s.id, company.ids, b],
        );
        if (officer.rows.length) { stats.officerOffer++; continue; }
        const pkg = kind === "placed" ? x.ctc : internshipLpa(x.stipend ?? stipend);
        if (kind === "interns" && (x.stipend ?? stipend) === null) stats.noStipend++;
        const ins = await q(
          `INSERT INTO placement.registrations(drive_id,student_id,status) VALUES($1,$2,'placed') ON CONFLICT(drive_id,student_id) DO NOTHING RETURNING id`,
          [await ensureDrive(), s.id],
        );
        let regId, regStatus;
        if (ins.rows[0]) { regId = ins.rows[0].id; regStatus = "placed"; stats.registrations++; }
        else {
          const r = (await q("SELECT id,status FROM placement.registrations WHERE drive_id=$1 AND student_id=$2", [driveId, s.id])).rows[0];
          regId = r.id; regStatus = r.status;
        }
        // One offer row per registration. Only an untouched recorded offer (still 'offered', never reissued) is refreshed.
        const offer = (await q("SELECT id,status,revision,package_lpa FROM placement.offers WHERE registration_id=$1", [regId])).rows[0];
        let active;
        if (!offer) {
          await q("INSERT INTO placement.offers(registration_id,package_lpa,status) VALUES($1,$2,'offered')", [regId, pkg]);
          stats.offers++; active = true;
        } else {
          active = ["offered", "accepted"].includes(offer.status);
          if (offer.status === "offered" && Number(offer.revision) === 1) {
            if (Number(offer.package_lpa) !== pkg) { await q("UPDATE placement.offers SET package_lpa=$2,updated_at=now() WHERE id=$1", [offer.id, pkg]); stats.offersUpdated++; }
          } else stats.offersKept++;
        }
        // Registration state machine: only selected -> placed is a legal upgrade; anything else stays.
        if (regStatus === "selected" && active) {
          await q("UPDATE placement.registrations SET status='placed',revision=revision+1,updated_at=now() WHERE id=$1", [regId]);
          stats.upgraded++;
        } else if (regStatus !== "placed") stats.kept++;
      }
    }
  }
  await q("ALTER TABLE placement.offers ENABLE TRIGGER offer_notice");
  R.newCompanies = newCompanies;

  R.after = {
    studentsByBatch: (await q("SELECT source_batch b,count(*)::int n FROM erp.students WHERE source_batch=ANY($1::text[]) GROUP BY 1 ORDER BY 1", [batches])).rows,
    placements: (await q(
      `SELECT d.batch,count(DISTINCT r.student_id)::int placed_students,count(*)::int offers,round(avg(o.package_lpa),2)::float avg_lpa,max(o.package_lpa)::float max_lpa,
              count(*) FILTER(WHERE d.employment_type='internship')::int internship_offers
         FROM placement.offers o JOIN placement.registrations r ON r.id=o.registration_id JOIN placement.drives d ON d.id=r.drive_id
        WHERE d.batch=ANY($1::text[]) GROUP BY 1 ORDER BY 1`, [batches])).rows,
  };
  R.unresolvedCounts = Object.fromEntries(Object.entries(unresolved).map(([k, v]) => [k, v.length]));

  if (apply) {
    for (const b of batches)
      await q("INSERT INTO erp.import_runs(actor_id,source_batch,summary) VALUES(NULL,$1,$2::jsonb)", [b, json({ source: "placement-cell sheets", sha256, ...R.students[b] })]);
    await q("INSERT INTO placement.events(actor_id,action,details) VALUES($1,'operator.sheet-import',$2::jsonb)",
      [NIL_ACTOR, json({ sha256, placements: R.placements, newCompanies, sheetSynced: synced.size, internshipBasis: "monthly stipend x 12" })]);
  }
  return { summary: R, unresolved, backup };
}

/** Internship offers are recorded as an annualised stipend: monthly x 12, in LPA, 2 dp. */
export const internshipLpa = (monthly) => (monthly === null || monthly === undefined ? 0 : Math.round(monthly * 12 / 1000) / 100);

function blankStats() {
  return { rows: 0, drives: 0, registrations: 0, offers: 0, offersUpdated: 0, offersKept: 0, upgraded: 0, kept: 0, officerOffer: 0, duplicateRows: 0, unknownStudent: 0, invalidPackage: 0, noStipend: 0 };
}
