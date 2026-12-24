// Named datasets for generated documents. Each is fixed SQL over the read-only
// friday.* views, so FRIDAY chooses WHAT goes in a document and the database
// supplies every number. Labels follow the placement cell's own decks
// (Registered / Eligible / Non-eligible / Total offers, Regular to Mega).
//
// Conventions, the same as the officer pages:
// * a student's batch is the passing-out year ('2026');
// * placement offers are active offers ('offered'/'accepted'), internships included;
// * internships are paid a stipend, not a salary: package figures and bands leave
//   them out, and internship_stats reports them on their own;
// * eligible = the configured placement baseline (friday.students.placement_eligible);
// * package bands come from placement.package_category (Regular <=5, Dream 5-10,
//   Super Dream 10-15, Mega >15 LPA).

import { formatDate } from "../../lib/dates.js";

// Same rules as the platform's placement overview: every active offer (offered or
// accepted) counts, internships included; placement rate = eligible students placed /
// placement-eligible students (the officer Home's headline figure).
const PLACEMENT_OFFER = "o.active";
// An internship's stored package only stands in for its stipend: it counts as an offer, never as a package.
const SALARY = "(CASE WHEN o.employment_type IS DISTINCT FROM 'internship' THEN nullif(o.package_lpa, 0) END)";
const DRIVE_SALARY = "(CASE WHEN d.employment_type IS DISTINCT FROM 'internship' THEN nullif(d.package_lpa, 0) END)";
const STIPEND = "(CASE WHEN o.employment_type = 'internship' THEN o.stipend_monthly END)";
const BRANCH = "coalesce(nullif(btrim(s.department_name), ''), s.department, 'Not recorded')";
const CATEGORY = "CASE o.package_category WHEN 'regular' THEN 'Regular' WHEN 'dream' THEN 'Dream' WHEN 'super-dream' THEN 'Super Dream' WHEN 'mega' THEN 'Mega' WHEN 'internship' THEN 'Internship' END";

// Column types drive formatting in every renderer.
const c = (key, label, type = "text") => ({ key, label, type });

export const DATASETS = {
  summary: {
    title: (p) => `Placement summary · ${p.batch} batch`,
    params: ["batch"],
    kind: "kpis",
    sql: `
      WITH st AS (
        SELECT s.id, coalesce(s.placement_eligible, false) AS eligible,
          (SELECT count(*) FROM friday.offers o WHERE o.student_id = s.id AND ${PLACEMENT_OFFER}) AS offers
        FROM friday.students s WHERE s.batch = $1),
      pk AS (
        SELECT ${SALARY} AS package_lpa FROM friday.offers o JOIN st ON st.id = o.student_id
        WHERE ${PLACEMENT_OFFER})
      SELECT
        (SELECT count(*) FROM st) AS registered,
        (SELECT count(*) FROM st WHERE eligible) AS eligible,
        (SELECT count(*) FROM st WHERE offers > 0) AS placed,
        (SELECT count(*) FROM st WHERE eligible AND offers > 0) AS placed_eligible,
        round(100.0 * (SELECT count(*) FROM st WHERE eligible AND offers > 0) / nullif((SELECT count(*) FROM st WHERE eligible), 0), 2) AS placement_rate,
        (SELECT coalesce(sum(offers), 0) FROM st) AS total_offers,
        (SELECT count(DISTINCT d.company_id) FROM friday.drives d WHERE d.batch = $1) AS companies,
        (SELECT max(package_lpa) FROM pk) AS highest,
        (SELECT round(avg(package_lpa), 2) FROM pk) AS average,
        (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY package_lpa)::numeric, 2) FROM pk) AS median`,
    columns: [
      c("registered", "Students", "int"),
      c("eligible", "Eligible", "int"),
      c("placed", "Students placed", "int"),
      c("placed_eligible", "Eligible students placed", "int"),
      c("placement_rate", "Placement rate (eligible)", "pct"),
      c("total_offers", "Total offers", "int"),
      c("companies", "Companies visited", "int"),
      c("highest", "Highest CTC", "lpa"),
      c("average", "Average CTC", "lpa"),
      c("median", "Median CTC", "lpa"),
    ],
  },

  branch_status: {
    title: (p) => `Placement status by branch · ${p.batch} batch`,
    params: ["batch"],
    total: true,
    sql: `
      WITH st AS (
        SELECT ${BRANCH} AS branch, coalesce(s.placement_eligible, false) AS eligible,
          (SELECT count(*) FROM friday.offers o WHERE o.student_id = s.id AND ${PLACEMENT_OFFER}) AS offers
        FROM friday.students s WHERE s.batch = $1)
      SELECT CASE WHEN grouping(branch) = 1 THEN 'Total' ELSE branch END AS branch,
        count(*) AS registered,
        count(*) FILTER (WHERE eligible) AS eligible,
        count(*) FILTER (WHERE NOT eligible) AS non_eligible,
        coalesce(sum(offers), 0) AS total_offers,
        count(*) FILTER (WHERE offers > 0) AS placed,
        count(*) FILTER (WHERE eligible AND offers > 0) AS placed_eligible,
        round(100.0 * count(*) FILTER (WHERE eligible AND offers > 0) / nullif(count(*) FILTER (WHERE eligible), 0), 2) AS placed_pct
      FROM st GROUP BY ROLLUP (branch)
      ORDER BY grouping(branch), count(*) DESC, branch`,
    columns: [
      c("branch", "Branch"),
      c("registered", "Registered", "int"),
      c("eligible", "Eligible", "int"),
      c("non_eligible", "Non-eligible", "int"),
      c("total_offers", "Total offers", "int"),
      c("placed", "Students placed", "int"),
      c("placed_eligible", "Eligible students placed", "int"),
      c("placed_pct", "Placement rate (eligible)", "pct"),
    ],
    chart: { type: "bar", label: "branch", values: ["eligible", "placed"] },
  },

  package_categories: {
    title: (p) => `Offers by package category · ${p.batch} batch`,
    params: ["batch"],
    total: true,
    sql: `
      WITH o AS (
        SELECT ${BRANCH} AS branch, o.package_category AS cat
        FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
        WHERE s.batch = $1 AND ${PLACEMENT_OFFER})
      SELECT CASE WHEN grouping(branch) = 1 THEN 'Total' ELSE branch END AS branch,
        count(*) FILTER (WHERE cat = 'regular') AS regular,
        count(*) FILTER (WHERE cat = 'dream') AS dream,
        count(*) FILTER (WHERE cat = 'super-dream') AS super_dream,
        count(*) FILTER (WHERE cat = 'mega') AS mega,
        count(*) FILTER (WHERE cat = 'internship') AS internship,
        count(*) AS total
      FROM o GROUP BY ROLLUP (branch)
      ORDER BY grouping(branch), count(*) DESC, branch`,
    columns: [
      c("branch", "Branch"),
      c("regular", "Regular (up to 5 LPA)", "int"),
      c("dream", "Dream (5-10 LPA)", "int"),
      c("super_dream", "Super Dream (10-15 LPA)", "int"),
      c("mega", "Mega (above 15 LPA)", "int"),
      c("internship", "Internship", "int"),
      c("total", "Total", "int"),
    ],
    chart: { type: "stacked", label: "branch", values: ["regular", "dream", "super_dream", "mega", "internship"] },
  },

  package_stats: {
    title: (p) => `Package statistics by branch · ${p.batch} batch (LPA)`,
    params: ["batch"],
    sql: `
      SELECT ${BRANCH} AS branch, max(${SALARY}) AS maximum, min(${SALARY}) AS minimum,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${SALARY})::numeric, 2) AS median,
        round(avg(${SALARY}), 2) AS average, count(*) AS offers
      FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
      WHERE s.batch = $1 AND ${PLACEMENT_OFFER} AND ${SALARY} IS NOT NULL
      GROUP BY 1 ORDER BY maximum DESC NULLS LAST`,
    columns: [
      c("branch", "Branch"),
      c("maximum", "Maximum", "lpa"),
      c("minimum", "Minimum", "lpa"),
      c("median", "Median", "lpa"),
      c("average", "Average", "lpa"),
      c("offers", "Offers with a salary", "int"),
    ],
    chart: { type: "bar", label: "branch", values: ["average", "median"] },
  },

  internship_stats: {
    title: (p) => `Internships by branch · ${p.batch} batch (stipend per month)`,
    params: ["batch"],
    sql: `
      SELECT ${BRANCH} AS branch, count(*) AS offers, count(DISTINCT o.student_id) AS students,
        round(avg(${STIPEND}), 0) AS average,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ${STIPEND})::numeric, 0) AS median, max(${STIPEND}) AS highest
      FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
      WHERE s.batch = $1 AND ${PLACEMENT_OFFER} AND o.employment_type = 'internship'
      GROUP BY 1 ORDER BY offers DESC, branch`,
    columns: [
      c("branch", "Branch"),
      c("offers", "Internship offers", "int"),
      c("students", "Students", "int"),
      c("average", "Average stipend (Rs)", "int"),
      c("median", "Median stipend (Rs)", "int"),
      c("highest", "Highest stipend (Rs)", "int"),
    ],
  },

  highest_packages: {
    title: (p) => `Highest packages offered · ${p.batch} batch`,
    params: ["batch"],
    sql: `
      SELECT o.company, max(${SALARY}) AS ctc, count(*) AS offers
      FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
      WHERE s.batch = $1 AND ${PLACEMENT_OFFER} AND ${SALARY} IS NOT NULL
      GROUP BY o.company ORDER BY ctc DESC NULLS LAST, offers DESC, o.company LIMIT 60`,
    columns: [c("company", "Company"), c("ctc", "CTC offered (LPA)", "lpa"), c("offers", "No. of offers", "int")],
  },

  companies_visited: {
    title: (p) => `Companies visited · ${p.batch} batch`,
    params: ["batch"],
    sql: `
      SELECT d.company, max(${DRIVE_SALARY}) AS ctc, max(d.stipend_monthly) AS stipend, count(*) AS drives,
        (SELECT count(*) FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
          WHERE o.company_id = d.company_id AND s.batch = $1 AND ${PLACEMENT_OFFER}) AS selected
      FROM friday.drives d WHERE d.batch = $1
      GROUP BY d.company_id, d.company ORDER BY ctc DESC NULLS LAST, d.company`,
    columns: [
      c("company", "Company"),
      c("ctc", "CTC (LPA)", "lpa"),
      c("stipend", "Stipend / month", "int"),
      c("drives", "Drives", "int"),
      c("selected", "Selects", "int"),
    ],
  },

  zero_select_companies: {
    title: (p) => `Zero-select companies · ${p.batch} batch`,
    params: ["batch"],
    sql: `
      SELECT d.company, max(${DRIVE_SALARY}) AS ctc, count(*) AS drives
      FROM friday.drives d WHERE d.batch = $1
        AND NOT EXISTS (SELECT 1 FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
          WHERE o.company_id = d.company_id AND s.batch = $1 AND ${PLACEMENT_OFFER})
      GROUP BY d.company_id, d.company ORDER BY ctc DESC NULLS LAST, d.company`,
    columns: [c("company", "Company"), c("ctc", "CTC (LPA)", "lpa"), c("drives", "Drives", "int")],
  },

  selected_students: {
    title: (p) => `Students placed · ${p.batch} batch`,
    params: ["batch", "branch"],
    contacts: ["email", "phone"],
    sql: (contacts) => `
      SELECT s.usn, s.name, ${BRANCH} AS branch, o.company, ${SALARY} AS ctc, ${STIPEND} AS stipend, ${CATEGORY} AS category
        ${contacts ? ", s.email, s.phone" : ""}
      FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
      WHERE s.batch = $1 AND ${PLACEMENT_OFFER}
        AND ($2::text IS NULL OR s.department ILIKE $2 OR s.department_name ILIKE $2)
      ORDER BY ctc DESC NULLS LAST, stipend DESC NULLS LAST, s.usn
      LIMIT 2000`,
    columns: (contacts) => [
      c("usn", "USN"),
      c("name", "Name"),
      c("branch", "Branch"),
      c("company", "Company"),
      c("ctc", "CTC (LPA)", "lpa"),
      c("stipend", "Stipend / month", "int"),
      c("category", "Category"),
      ...(contacts ? [c("email", "Email"), c("phone", "Phone")] : []),
    ],
  },

  unplaced_eligible: {
    title: (p) => `Eligible students not yet placed · ${p.batch} batch`,
    params: ["batch", "branch"],
    contacts: ["email", "phone"],
    sql: (contacts) => `
      SELECT s.usn, s.name, ${BRANCH} AS branch, s.cgpa, s.current_backlogs ${contacts ? ", s.email, s.phone" : ""}
      FROM friday.students s
      WHERE s.batch = $1 AND coalesce(s.placement_eligible, false)
        AND ($2::text IS NULL OR s.department ILIKE $2 OR s.department_name ILIKE $2)
        AND NOT EXISTS (SELECT 1 FROM friday.offers o WHERE o.student_id = s.id AND ${PLACEMENT_OFFER})
      ORDER BY s.cgpa DESC NULLS LAST, s.usn LIMIT 3000`,
    columns: (contacts) => [
      c("usn", "USN"),
      c("name", "Name"),
      c("branch", "Branch"),
      c("cgpa", "CGPA", "num"),
      c("current_backlogs", "Backlogs", "int"),
      ...(contacts ? [c("email", "Email"), c("phone", "Phone")] : []),
    ],
  },

  // ---- activity in a period (daily and weekly updates) ----
  period_kpis: {
    title: (p) => `Activity ${p.from === p.to ? `on ${formatDate(p.from)}` : `from ${formatDate(p.from)} to ${formatDate(p.to)}`}`,
    params: ["from", "to"],
    kind: "kpis",
    sql: `
      SELECT
        (SELECT count(*) FROM friday.drives WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2) AS drives_added,
        (SELECT count(*) FROM friday.drives WHERE drive_date BETWEEN $1 AND $2) AS drives_held,
        (SELECT count(*) FROM friday.registrations WHERE (created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2) AS registrations,
        (SELECT count(*) FROM friday.offers o WHERE (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${PLACEMENT_OFFER}) AS offers,
        (SELECT count(DISTINCT o.student_id) FROM friday.offers o WHERE (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${PLACEMENT_OFFER}) AS students_placed,
        (SELECT max(${SALARY}) FROM friday.offers o WHERE (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${PLACEMENT_OFFER}) AS highest`,
    columns: [
      c("drives_added", "Drives added", "int"),
      c("drives_held", "Drives held", "int"),
      c("registrations", "Registrations", "int"),
      c("offers", "Offers", "int"),
      c("students_placed", "Students placed", "int"),
      c("highest", "Highest CTC", "lpa"),
    ],
  },

  period_offers: {
    title: () => "Offers recorded",
    params: ["from", "to"],
    contacts: ["email", "phone"],
    sql: (contacts) => `
      SELECT s.usn, s.name, ${BRANCH} AS branch, s.batch, o.company, ${SALARY} AS ctc, ${STIPEND} AS stipend, ${CATEGORY} AS category,
        (o.created_at AT TIME ZONE 'Asia/Kolkata')::date AS recorded_on ${contacts ? ", s.email, s.phone" : ""}
      FROM friday.offers o JOIN friday.students s ON s.id = o.student_id
      WHERE (o.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 AND ${PLACEMENT_OFFER}
      ORDER BY o.created_at DESC LIMIT 2000`,
    columns: (contacts) => [
      c("usn", "USN"),
      c("name", "Name"),
      c("branch", "Branch"),
      c("batch", "Batch"),
      c("company", "Company"),
      c("ctc", "CTC (LPA)", "lpa"),
      c("stipend", "Stipend / month", "int"),
      c("category", "Category"),
      c("recorded_on", "Recorded on", "date"),
      ...(contacts ? [c("email", "Email"), c("phone", "Phone")] : []),
    ],
  },

  period_drives: {
    title: () => "Drives added or held",
    params: ["from", "to"],
    sql: `
      SELECT d.company, d.title AS role, d.batch, ${DRIVE_SALARY} AS ctc, d.stipend_monthly AS stipend, d.drive_date, d.registration_deadline, d.status,
        (SELECT count(*) FROM friday.registrations r WHERE r.drive_id = d.id) AS registered
      FROM friday.drives d
      WHERE (d.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1 AND $2 OR d.drive_date BETWEEN $1 AND $2
      ORDER BY coalesce(d.drive_date, (d.created_at AT TIME ZONE 'Asia/Kolkata')::date) DESC, d.company LIMIT 500`,
    columns: [
      c("company", "Company"),
      c("role", "Role"),
      c("batch", "Batch"),
      c("ctc", "CTC (LPA)", "lpa"),
      c("stipend", "Stipend / month", "int"),
      c("drive_date", "Drive date", "date"),
      c("registration_deadline", "Registration closes", "date"),
      c("status", "Status"),
      c("registered", "Registered", "int"),
    ],
  },

  upcoming_drives: {
    title: () => "Upcoming drives (next 14 days)",
    params: ["to"],
    sql: `
      SELECT d.company, d.title AS role, d.batch, ${DRIVE_SALARY} AS ctc, d.stipend_monthly AS stipend, d.drive_date, d.registration_deadline,
        (SELECT count(*) FROM friday.registrations r WHERE r.drive_id = d.id) AS registered
      FROM friday.drives d
      WHERE (d.drive_date > $1 AND d.drive_date <= $1::date + 14)
         OR (d.registration_deadline > $1 AND d.registration_deadline <= $1::date + 14)
      ORDER BY coalesce(d.drive_date, d.registration_deadline), d.company LIMIT 300`,
    columns: [
      c("company", "Company"),
      c("role", "Role"),
      c("batch", "Batch"),
      c("ctc", "CTC (LPA)", "lpa"),
      c("stipend", "Stipend / month", "int"),
      c("drive_date", "Drive date", "date"),
      c("registration_deadline", "Registration closes", "date"),
      c("registered", "Registered", "int"),
    ],
  },

  // ---- officers' company outreach (on request only; RLS: a junior sees their own) ----
  outreach_pipeline: {
    title: () => "Company outreach pipeline",
    params: [],
    sql: `
      SELECT officer, company, status, approached_on, responded_on, interested_on, converted_on, follow_up_on,
        follow_up_overdue, drives, rejection_reason
      FROM friday.outreach ORDER BY officer, approached_on DESC LIMIT 2000`,
    columns: [
      c("officer", "Officer"),
      c("company", "Company"),
      c("status", "Status"),
      c("approached_on", "Approached", "date"),
      c("responded_on", "Responded", "date"),
      c("interested_on", "Interested", "date"),
      c("converted_on", "Converted", "date"),
      c("follow_up_on", "Follow-up", "date"),
      c("follow_up_overdue", "Overdue"),
      c("drives", "Drives", "int"),
      c("rejection_reason", "Reason not converted"),
    ],
  },

  outreach_by_officer: {
    title: () => "Outreach by officer",
    params: [],
    sql: `
      SELECT officer, count(*) AS approached,
        count(*) FILTER (WHERE status IN ('responded','interested','converted')) AS responded,
        count(*) FILTER (WHERE status = 'converted') AS converted,
        count(*) FILTER (WHERE status = 'rejected') AS rejected,
        count(*) FILTER (WHERE follow_up_overdue) AS overdue_follow_ups,
        round(100.0 * count(*) FILTER (WHERE status = 'converted') / nullif(count(*), 0), 1) AS conversion
      FROM friday.outreach GROUP BY officer ORDER BY converted DESC, approached DESC`,
    columns: [
      c("officer", "Officer"),
      c("approached", "Approached", "int"),
      c("responded", "Responded", "int"),
      c("converted", "Converted", "int"),
      c("rejected", "Not converted", "int"),
      c("overdue_follow_ups", "Overdue follow-ups", "int"),
      c("conversion", "Conversion %", "pct"),
    ],
    chart: { type: "bar", label: "officer", values: ["approached", "converted"] },
  },
};

export const DATASET_NAMES = Object.keys(DATASETS);

/** Student contact columns: only readable when the officer asked for them. */
export const CONTACT_COLUMNS = ["email", "personal_email", "phone", "whatsapp", "father_name", "mother_name", "father_mobile", "mother_mobile"];
