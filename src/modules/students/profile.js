import { z } from "zod";
import { runStudent, activity } from "./context.js";
import { careerLeetCode, linkCareerLeetCode } from "../intelligence/student-routes.js";
import { httpError } from "../../platform/http/errors.js";

const text = z.string().trim().max(300).default("");
const link = z
  .union([
    z.literal(""),
    z
      .string()
      .url()
      .max(1000)
      .refine((value) =>
        (() => {
          try {
            return ["https:", "http:"].includes(new URL(value).protocol);
          } catch {
            return false;
          }
        })(),
      ),
  ])
  .default("");
// Every student here belongs to the School of Engineering, so it is filled in, not asked.
export const SCHOOL = "Engineering";
export const profileSchema = z
  .object({
    fullName: z.string().trim().min(2).max(200),
    phone: text,
    city: text,
    university: text,
    campus: text,
    school: text,
    department: text,
    program: text,
    specialization: text,
    semester: text,
    graduationYear: z
      .string()
      .regex(/^$|^20\d{2}$/)
      .default(""),
    dreamRoles: z.string().max(1000).default(""),
    bio: z.string().max(2000).default(""),
    attendanceGoal: z.number().min(0).max(100).default(85),
    goals: z.array(z.string().max(100)).max(12).default([]),
    voiceStyle: z.enum(["confident", "mentor", "fast"]).default("mentor"),
    focus: text,
    linkedin: link,
    portfolio: link,
    platform: text,
    placementProfile: link,
    certifications: z.string().max(3000).default(""),
    notifications: z.boolean().default(true),
    github: link,
    leetcode: link,
    interests: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
    skills: z.string().trim().max(2000).default(''),
    internshipPreference: text,
  })
  .strict()
  // Specialization and dream roles are no longer kept. Pages opened before they
  // were removed still send them, so they are accepted and dropped.
  .transform(({ specialization: _specialization, dreamRoles: _dreamRoles, ...details }) => ({ ...details, school: SCHOOL }));

/**
 * Profile details a student cannot change once registered. Students see them
 * read only; the database keeps the stored values whatever a request sends,
 * so only the campus can correct them. Links, documents and preferences stay
 * editable.
 */
export const LOCKED_PROFILE_KEYS = Object.freeze([
  "fullName", "phone", "city", "university", "campus", "school", "department",
  "program", "semester", "graduationYear", "bio",
  "attendanceGoal",
]);

/**
 * SQL for the details an upsert into student.profiles stores. For a registered
 * (onboarded) profile, locked keys come from the stored row and the request's
 * values for them are ignored. keysParam is the $n holding LOCKED_PROFILE_KEYS.
 */
export const keepLockedDetails = (keysParam) => `CASE WHEN student.profiles.onboarded
  THEN (EXCLUDED.details - ${keysParam}::text[]) || COALESCE((SELECT jsonb_object_agg(e.key, e.value)
    FROM jsonb_each(student.profiles.details) e WHERE e.key = ANY(${keysParam}::text[])), '{}'::jsonb)
  ELSE EXCLUDED.details END`;

export function registerProfileRoutes(api, { pool }) {
  api.get("/student/profile", async (req) =>
    runStudent(pool, req.actor.id, async (client, official) => {
      const { rows } = await client.query(
        `SELECT p.details,p.onboarded,p.revision,
           (SELECT jsonb_object_agg(a.platform,a.profile_url) FROM student.platform_accounts a
             WHERE a.student_id=$2 AND a.platform IN ('github','leetcode') AND a.state='linked') AS linked
         FROM (SELECT $1::uuid AS id) me LEFT JOIN student.profiles p ON p.user_id=me.id`,
        [req.actor.id, official.id],
      );
      const linked = rows[0].linked || {};
      return {
        data: {
          official,
          // One GitHub and one LeetCode link everywhere: the account linked in the skills profile.
          details: { ...rows[0].details, ...linked },
          linked: Object.keys(linked),
          onboarded: rows[0]?.onboarded || false,
          revision: rows[0]?.revision || 0,
        },
      };
    }),
  );
  api.post("/student/profile", async (req) => {
    const input = z
      .object({
        details: profileSchema,
        revision: z.number().int().nonnegative(),
        complete: z.boolean().default(false),
      })
      .strict()
      .parse(req.body);
    const leetcode = careerLeetCode(input.details.leetcode);
    return runStudent(pool, req.actor.id, async (client, official) => {
      const { rows } = await client.query(
        `INSERT INTO student.profiles(user_id,details,onboarded)
        SELECT $1,$2,$3 WHERE $4=0 OR EXISTS(SELECT 1 FROM student.profiles WHERE user_id=$1)
        ON CONFLICT(user_id) DO UPDATE SET details=${keepLockedDetails("$5")},onboarded=student.profiles.onboarded OR EXCLUDED.onboarded,
        revision=student.profiles.revision+1,updated_at=now() WHERE student.profiles.revision=$4 RETURNING revision,onboarded`,
        [
          req.actor.id,
          JSON.stringify(input.details),
          input.complete,
          input.revision,
          LOCKED_PROFILE_KEYS,
        ],
      );
      if (!rows[0])
        throw httpError(
          409,
          "PROFILE_CHANGED",
          "Your profile changed in another window. Reload before saving.",
        );
      await linkCareerLeetCode(client, req.actor.id, official, leetcode);
      await activity(
        client,
        req.actor.id,
        input.complete ? "onboarding.completed" : "profile.updated",
      );
      return { data: rows[0] };
    });
  });
}
