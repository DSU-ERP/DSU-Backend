// Periodic sweep for timed student work (test attempts, interview sessions)
// whose time ran out while nobody was looking (the student closed the tab). It runs the same expiry path the API
// runs lazily, so the result is the same whichever happens first.
import { httpError } from "../../platform/http/errors.js";
import { workerTransaction } from "../intelligence/sync.js";
import { attemptGrader } from "./assessments.js";
import { runStudent } from "./context.js";
import { finalizeExpiredSessions } from "./interviews.js";

// The worker grades objective answers only: written answers need AI requests
// that count against the student's own limit, so they wait for the student's
// result page (the same state as a time-up submit whose AI grading failed).
const deferredAI = async () => {
  throw httpError(503, "AI_DEFERRED", "Written answers are evaluated from the result page.");
};

export async function sweepExpired(pool, { generate = deferredAI, limit = 100, onError = () => {} } = {}) {
  const { expire, grade } = attemptGrader({ pool, generate });
  const attempts = await workerTransaction(pool, (client) => expire(client, { limit }));
  const graded = await grade(attempts, onError);
  // Interview sessions are completed as their student, as on a lazy read.
  const expiredSessions = await workerTransaction(pool, async (client) =>
    (
      await client.query(
        "SELECT session_id id,owner_id user_id FROM student.expired_interview_sessions($1)",
        [limit],
      )
    ).rows,
  );
  let sessions = 0;
  for (const { id, user_id } of expiredSessions)
    try {
      sessions += await runStudent(pool, user_id, (client) =>
        finalizeExpiredSessions(client, user_id, id),
      );
    } catch (error) {
      onError(error, id);
    }
  return { attempts: attempts.length, graded, sessions };
}
