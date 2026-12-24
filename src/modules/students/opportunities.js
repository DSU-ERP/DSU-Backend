import { z } from "zod";
import { runStudent, activity } from "./context.js";
import { compareDecimal, validCgpa } from "../analytics/categoryRules.js";
import { databaseError, httpError } from "../../platform/http/errors.js";
import { readPdf, storePdf } from "../files/storage.js";
// SQL dates are selected as YYYY-MM-DD text. A Date object (other drivers)
// is read in campus time so the comparison never uses "Sat Oct 10 ..." text.
const dateText = (value) =>
  value instanceof Date
    ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(value)
    : String(value).slice(0, 10);
const CATEGORY = [null, "Regular", "Dream", "Super Dream", "Mega"];
export function opportunityEligibility(
  student,
  drive,
  highestRank = 0,
  today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(),
  ),
) {
  const gaps = [];
  // Audience drives: the placement office chose who receives the drive (rule
  // filters plus hand-picked students), so academic filters are not re-applied.
  // Visibility already proves membership; student.drive_eligibility agrees.
  if (drive.audience_mode) {
    /* membership decided by the officer */
  } else if (!validCgpa(student.cgpa) || student.current_backlog === null)
    gaps.push("Academic evidence is incomplete.");
  else {
    if (compareDecimal(student.cgpa, String(drive.min_cgpa)) < 0)
      gaps.push(`Requires CGPA ${drive.min_cgpa} or above.`);
    if (student.current_backlog > drive.max_backlogs)
      gaps.push(`Allows at most ${drive.max_backlogs} current backlogs.`);
    if (
      drive.min_attendance !== null &&
      drive.min_attendance !== undefined &&
      (student.attendance === null ||
        student.attendance === undefined ||
        !(Number(student.attendance) >= Number(drive.min_attendance)))
    )
      gaps.push(`Requires attendance of ${Number(drive.min_attendance)}% or above.`);
  }
  if (
    !drive.audience_mode &&
    drive.branches.length &&
    !drive.branches.includes(student.department_short_name)
  )
    gaps.push("Your branch is outside this drive’s permitted branches.");
  // Upward-only rule, as placement.candidates applies it: the drive's package
  // category (placement.package_rank, selected with the drive) must be above the
  // student's highest active offer. A missing rank is never eligible, like SQL NULL.
  if (drive.package_rank === undefined)
    throw new TypeError("drive.package_rank is required: select placement.package_rank(d.package_lpa) with the drive.");
  // Internship drives are open to placed students: the rule never applies to them.
  if (drive.employment_type !== "internship" && !(highestRank < (drive.package_rank ?? NaN)))
    gaps.push(
      drive.package_rank == null
        ? "This drive has no package set yet, so applications are not open."
        : `You already hold an active offer in the ${CATEGORY[highestRank] ?? "same"} category. A new placement must be in a higher category, and this drive is ${CATEGORY[drive.package_rank]}. Internship drives are open to you.`,
    );
  if (!drive.published || !["upcoming", "ongoing"].includes(drive.status))
    gaps.push("Registration is not open.");
  else if (drive.held_at)
    gaps.push("This drive is on hold. You can apply once the placement office resumes it.");
  if (drive.registration_deadline && dateText(drive.registration_deadline) < today)
    gaps.push("The registration deadline has passed.");
  return {
    eligible: gaps.length === 0,
    gaps,
    basis:
      "Official university academics, drive criteria, deadline and active offers. AI advice does not change this decision.",
  };
}
// Internship offers never block later drives (upward-only rule ignores them).
// Package categories come from placement.package_rank, the SQL rule's own thresholds.
// placement.offer_rank reads every offer: the student's own row rules hide the
// completed, unpublished drives most offers came from, which made a blocked
// student look eligible here while the database refused the application.
export async function highestRank(client, studentId) {
  return Number((await client.query("SELECT placement.offer_rank($1) AS rank", [studentId])).rows[0].rank);
}
// Company profile and JD file shown with every drive a student can see.
const DRIVE_COLUMNS =
  "d.*,d.drive_date::text AS drive_date,d.registration_deadline::text AS registration_deadline,d.joining_date::text AS joining_date," +
  "placement.package_rank(d.package_lpa) AS package_rank," +
  "c.name company,c.industry company_industry,c.website company_website,c.about company_about,c.headquarters company_headquarters," +
  "(SELECT jsonb_build_object('id',f.id,'filename',f.filename,'size',f.size) FROM files.objects f WHERE f.id=d.jd_file_id) jd_file";
export async function driveRecord(client, id) {
  const { rows } = await client.query(
    `SELECT ${DRIVE_COLUMNS} FROM placement.drives d JOIN placement.companies c ON c.id=d.company_id WHERE d.id=$1`,
    [id],
  );
  if (!rows[0])
    throw httpError(404, "NOT_FOUND", "This opportunity is not available.");
  return rows[0];
}

const packageCategory = (lpa) =>
  lpa === null ? null : lpa <= 5 ? "regular" : lpa <= 10 ? "dream" : lpa <= 15 ? "super-dream" : "mega";
// Counts behind a student's recruitment track record (shown to the student).
export function placementSummary(record) {
  const registrations = record?.registrations || [],
    offers = record?.offers || [];
  const results = registrations.flatMap((item) => item.results || []);
  const active = offers.filter((offer) => ["offered", "accepted"].includes(offer.status));
  // An internship's stored package only stands in for its stipend, so it never
  // counts as the student's highest package; its stipend is reported instead.
  const salaried = active.filter((offer) => offer.employment_type !== "internship");
  const stipends = active
    .filter((offer) => offer.employment_type === "internship" && offer.stipend_monthly != null)
    .map((offer) => Number(offer.stipend_monthly));
  const highest = salaried.length
    ? Math.max(...salaried.map((offer) => Number(offer.package_lpa)))
    : null;
  return {
    applied: registrations.length,
    interviews: registrations.filter((item) =>
      (item.results || []).some((result) => result.result !== "absent"),
    ).length,
    roundsAttended: results.filter((result) => result.result !== "absent").length,
    roundsCleared: results.filter((result) => result.result === "pass").length,
    absences: results.filter((result) => result.result === "absent").length,
    inProgress: registrations.filter((item) => ["registered", "in-progress"].includes(item.status)).length,
    selected: registrations.filter((item) => ["selected", "placed"].includes(item.status)).length,
    offers: offers.length,
    activeOffers: active.length,
    accepted: offers.filter((offer) => offer.status === "accepted").length,
    highestPackage: highest,
    highestCategory: packageCategory(highest),
    internshipOffers: active.length - salaried.length,
    highestStipend: stipends.length ? Math.max(...stipends) : null,
  };
}
export function registerOpportunityRoutes(api, { pool, storage }) {
  // Drives the student was eligible for, applied to and was selected in.
  api.get("/student/insights", async (req) =>
    runStudent(pool, req.actor.id, async (client) => ({
      data: (await client.query("SELECT student.drive_insights() AS data")).rows[0].data,
    })),
  );
  api.get("/student/placement-record", async (req) =>
    runStudent(pool, req.actor.id, async (client) => {
      const record = (await client.query("SELECT student.placement_record() AS data")).rows[0]
        .data || { registrations: [], offers: [] };
      return { data: { ...record, summary: placementSummary(record) } };
    }),
  );
  api.get("/student/opportunities", async (req) => {
    const q = z
      .object({
        search: z.string().max(100).default(""),
        page: z.coerce.number().int().min(1).max(10000).default(1),
      })
      .strict()
      .parse(req.query);
    return runStudent(pool, req.actor.id, async (client, official) => {
      const query =
        "FROM placement.drives d JOIN placement.companies c ON c.id=d.company_id WHERE strpos(lower(c.name||' '||d.title||' '||d.description||' '||d.skills||' '||coalesce(d.location,'')),lower($1))>0";
      const total = Number(
        (await client.query("SELECT count(*)::int total " + query, [q.search]))
          .rows[0].total,
      );
      const rows = (
        await client.query(
          `SELECT ${DRIVE_COLUMNS} ` +
            query +
            " ORDER BY d.created_at DESC,d.id LIMIT 24 OFFSET $2",
          [q.search, (q.page - 1) * 24],
        )
      ).rows;
      const highest = await highestRank(client, official.id);
      const applications = (
        await client.query(
          "SELECT drive_id,status,current_round,consent_at IS NOT NULL AS shared FROM placement.registrations WHERE student_id=$1",
          [official.id],
        )
      ).rows;
      return {
        data: {
          rows: rows.map((drive) => ({
            ...drive,
            eligibility: opportunityEligibility(official, drive, highest),
            application:
              applications.find((item) => item.drive_id === drive.id) || null,
          })),
          total,
          page: q.page,
          limit: 24,
        },
      };
    });
  });
  api.get("/student/opportunities/:id", async (req) => {
    const id = z.uuid().parse(req.params.id);
    return runStudent(pool, req.actor.id, async (client, official) => {
      const drive = await driveRecord(client, id),
        highest = await highestRank(client, official.id);
      const application =
        (
          await client.query(
            "SELECT id,status,current_round,consent_at IS NOT NULL AS shared FROM placement.registrations WHERE drive_id=$1 AND student_id=$2",
            [id, official.id],
          )
        ).rows[0] || null;
      const schedules = (
        await client.query("SELECT student.round_schedules($1::uuid) AS s", [id])
      ).rows[0].s;
      return {
        data: {
          ...drive,
          eligibility: opportunityEligibility(official, drive, highest),
          application,
          schedules,
        },
      };
    });
  });
  // The database makes the eligibility decision (student.apply_to_drive) and
  // records the student's consent to share their profile and resume.
  api.post("/student/opportunities/:id/apply", async (req) => {
    const id = z.uuid().parse(req.params.id);
    const body = z
      .object({ confirmed: z.literal(true), consent: z.literal(true), resumeFileId: z.uuid().nullable().optional() })
      .strict()
      .parse(req.body);
    return runStudent(pool, req.actor.id, async (client) => {
      let result;
      try {
        result = (
          await client.query("SELECT student.apply_to_drive($1::uuid,$2::uuid,true) AS result", [id, body.resumeFileId || null])
        ).rows[0].result;
      } catch (error) {
        const mapped = databaseError(error);
        if (mapped.code === "PT409") throw httpError(409, "NOT_ELIGIBLE", mapped.message);
        throw mapped;
      }
      if (!result.alreadyApplied) await activity(client, req.actor.id, "placement.applied", id);
      return { data: result };
    });
  });
  // A student registered by the placement office confirms sharing their profile
  // (and optionally a resume) with the company; until then the company does not see them.
  api.post("/student/opportunities/:id/share", async (req) => {
    const id = z.uuid().parse(req.params.id);
    const body = z
      .object({ consent: z.literal(true), resumeFileId: z.uuid().nullable().optional() })
      .strict()
      .parse(req.body);
    return runStudent(pool, req.actor.id, async (client) => {
      try {
        const result = (
          await client.query("SELECT student.share_application($1::uuid,$2::uuid,true) AS result", [id, body.resumeFileId || null])
        ).rows[0].result;
        if (!result.alreadyShared) await activity(client, req.actor.id, "placement.shared", id);
        return { data: result };
      } catch (error) {
        throw databaseError(error);
      }
    });
  });
  // Email for important placement updates: on unless the student turns it off.
  api.get("/student/settings/placement-mail", async (req) =>
    runStudent(pool, req.actor.id, async (client) => ({
      data: (await client.query("SELECT student.placement_mail_setting() AS s")).rows[0].s,
    })),
  );
  api.post("/student/settings/placement-mail", async (req) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    return runStudent(pool, req.actor.id, async (client) => ({
      data: (await client.query("SELECT student.placement_mail_setting($1) AS s", [enabled])).rows[0].s,
    }));
  });
  // The student accepts or declines their own offer. Accepting a higher-category
  // offer releases lower ones (the database does it and tells everyone).
  api.post("/student/offers/:id/respond", async (req) => {
    const id = z.uuid().parse(req.params.id);
    const body = z
      .object({ decision: z.enum(["accept", "decline"]), revision: z.number().int().min(1), confirmed: z.literal(true) })
      .strict()
      .parse(req.body);
    return runStudent(pool, req.actor.id, async (client) => {
      try {
        const result = (
          await client.query("SELECT student.respond_to_offer($1::uuid,$2,$3) AS result", [id, body.decision, body.revision])
        ).rows[0].result;
        await activity(client, req.actor.id, `placement.offer.${body.decision}`, id);
        return { data: result };
      } catch (error) {
        throw databaseError(error);
      }
    });
  });
  // The offer letter (PDF) for one of the student's own active offers. Uploading
  // again replaces it. Officers open it from the student's page.
  api.post(
    "/student/offers/:id/letter",
    { bodyLimit: 15 * 1024 * 1024, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req) => {
      const id = z.uuid().parse(req.params.id);
      const body = z
        .object({ filename: z.string().min(1).max(200), data: z.string().max(14 * 1024 * 1024) })
        .strict()
        .parse(req.body);
      const file = readPdf(body.filename, body.data);
      const official = await runStudent(pool, req.actor.id, async (_client, student) => student);
      const saved = await storePdf(storage, { bucket: "resumes", kind: "offer-letter", ownerId: official.id, file }, (stored) =>
        runStudent(pool, req.actor.id, async (client) => {
          try {
            const { rows } = await client.query("SELECT student.save_offer_letter($1::uuid,$2::jsonb) AS result", [id, JSON.stringify(stored)]);
            return { id: stored.id, filename: stored.filename, replaced: rows[0].result.replaced };
          } catch (error) {
            throw databaseError(error);
          }
        }),
      );
      if (saved.replaced) await storage.remove(saved.replaced.bucket, saved.replaced.path);
      return { data: { fileId: saved.id, filename: saved.filename } };
    },
  );
  api.post("/student/opportunities/:id/withdraw", async (req) => {
    const id = z.uuid().parse(req.params.id);
    z.object({ confirmed: z.literal(true) })
      .strict()
      .parse(req.body);
    return runStudent(pool, req.actor.id, async (client, official) => {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('placement.write'))",
      );
      // placement.withdrawable is the one withdraw rule, shared with the officer's
      // registration.withdraw: registered/in-progress/selected and no active offer.
      const { rows } = await client.query(
        "UPDATE placement.registrations r SET status='withdrawn',revision=r.revision+1,updated_at=now() WHERE r.drive_id=$1 AND r.student_id=$2 AND placement.withdrawable(r) RETURNING r.id,r.status",
        [id, official.id],
      );
      if (!rows[0])
        throw httpError(
          409,
          "WITHDRAWAL_UNAVAILABLE",
          "Only an active application without an offer can be withdrawn.",
        );
      await activity(client, req.actor.id, "placement.withdrawn", id);
      return { data: rows[0] };
    });
  });
}
