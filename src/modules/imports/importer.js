import { processCsv } from "./csv.js";

const studentFields = [
  "enrollment_no",
  "full_name",
  "display_no",
  "course_name",
  "course_short_name",
  "department_name",
  "department_short_name",
  "admission_academic_year",
  "admission_year",
  "admission_type",
  "admission_quota",
  "current_semester",
  "exam_semester",
  "current_batch",
  "current_division",
  "status",
  "source_batch",
  "source_hash",
];
const academicFields = [
  "attendance",
  "achievements",
  "cgpa",
  "percentage",
  "sgpa",
  "current_backlog",
  "total_backlog",
  "fees_paid",
  "fees_outstanding",
  "fee_category",
];

// Fields the placement cell's sheet import owns. While a student's
// sheet_synced_at is set, the ERP export does not overwrite them.
const sheetAcademicFields = new Set(["cgpa", "current_backlog", "total_backlog"]);
const sheetContactKeys = ["email", "phoneStudent1", "personalEmail"];
const sheetSynced =
  "(SELECT s.sheet_synced_at FROM erp.students s WHERE s.id=EXCLUDED.student_id) IS NOT NULL";

export async function upsertBatch(client, records, { replaceSheetValues = false } = {}) {
  const fields = studentFields.join(",");
  const update = studentFields
    .filter((f) => f !== "enrollment_no")
    .map((f) =>
      f === "source_batch"
        ? `source_batch=CASE WHEN erp.students.sheet_synced_at IS NOT NULL AND NOT $2 THEN erp.students.source_batch ELSE EXCLUDED.source_batch END`
        : `${f}=EXCLUDED.${f}`,
    )
    .join(",");
  const result = await client.query(
    `INSERT INTO erp.students (${fields})
    SELECT ${fields} FROM jsonb_populate_recordset(NULL::erp.students, $1::jsonb)
    ON CONFLICT (enrollment_no) DO UPDATE SET ${update},updated_at=now(),
      sheet_synced_at=CASE WHEN $2 THEN NULL ELSE erp.students.sheet_synced_at END
    WHERE erp.students.source_hash IS DISTINCT FROM EXCLUDED.source_hash
      OR ($2 AND erp.students.sheet_synced_at IS NOT NULL)
    RETURNING id,enrollment_no,(xmax=0) AS inserted,(sheet_synced_at IS NOT NULL) AS protected`,
    [JSON.stringify(records), replaceSheetValues],
  );
  const byEnrollment = new Map(records.map((r) => [r.enrollment_no, r]));
  if (result.rows.length) {
    const academic = result.rows.map((r) => ({
      student_id: r.id,
      ...byEnrollment.get(r.enrollment_no).academic,
    }));
    const contacts = result.rows.map((r) => ({
      student_id: r.id,
      details: byEnrollment.get(r.enrollment_no).contact,
    }));
    await client.query(
      `INSERT INTO erp.academics SELECT * FROM jsonb_populate_recordset(NULL::erp.academics,$1::jsonb)
      ON CONFLICT (student_id) DO UPDATE SET ${academicFields
        .map((f) =>
          sheetAcademicFields.has(f)
            ? `${f}=CASE WHEN ${sheetSynced} THEN erp.academics.${f} ELSE EXCLUDED.${f} END`
            : `${f}=EXCLUDED.${f}`,
        )
        .join(",")}`,
      [JSON.stringify(academic)],
    );
    const kept = sheetContactKeys.map((k) => `'${k}',erp.contacts.details->'${k}'`).join(",");
    await client.query(
      `INSERT INTO erp.contacts SELECT * FROM jsonb_populate_recordset(NULL::erp.contacts,$1::jsonb)
      ON CONFLICT (student_id) DO UPDATE SET details=CASE WHEN ${sheetSynced}
        THEN EXCLUDED.details || jsonb_strip_nulls(jsonb_build_object(${kept}))
        ELSE EXCLUDED.details END`,
      [JSON.stringify(contacts)],
    );
  }
  const inserted = result.rows.filter((r) => r.inserted).length;
  return {
    inserted,
    updated: result.rows.length - inserted,
    unchanged: records.length - result.rows.length,
    sheetProtected: result.rows.filter((r) => r.protected).length,
  };
}

// Caller owns transaction: a malformed file/DB error rolls back every batch.
// Students updated by the placement-cell sheet keep their sheet values unless
// replaceSheetValues is true (operator CLI only).
export async function importStudents(client, input, batch, actorId = null, { replaceSheetValues = false } = {}) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('erp.student-import'))",
  );
  let sheetProtected = 0;
  const summary = await processCsv(input, {
    batch,
    consume: async (records) => {
      const result = await upsertBatch(client, records, { replaceSheetValues });
      sheetProtected += result.sheetProtected;
      return result;
    },
  });
  summary.sheetProtected = sheetProtected;
  summary.replaceSheetValues = replaceSheetValues;
  const { rows } = await client.query(
    "INSERT INTO erp.import_runs (actor_id,source_batch,summary) VALUES ($1,$2,$3) RETURNING id",
    [actorId, batch, summary],
  );
  await client.query(
    "INSERT INTO erp.audit_events (actor_id,action,resource_id) VALUES ($1,$2,$3)",
    [actorId, "students.import", rows[0].id],
  );
  return { id: rows[0].id, ...summary };
}
