// Periodic sweep for timed student work whose time ran out while nobody was
// looking (the student closed the tab). It runs the same expiry path the API
// runs lazily, so the result is the same whichever happens first.
import { httpError } from "../../platform/http/errors.js";
import { workerTransaction } from "../intelligence/sync.js";
import { attemptGrader } from "./assessments.js";

// The worker grades objective answers only: written answers need AI requests
// that count against the student's own limit, so they wait for the student's
// result page (the same state as a time-up submit whose AI grading failed).
const deferredAI = async () => {
  throw httpError(503, "AI_DEFERRED", "Written answers are evaluated from the result page.");
};

export async function sweepExpired(pool, { generate = deferredAI, limit = 100, onError } = {}) {
  const { expire, grade } = attemptGrader({ pool, generate });
  const attempts = await workerTransaction(pool, (client) => expire(client, { limit }));
  const graded = await grade(attempts, onError);
  return { attempts: attempts.length, graded };
}
