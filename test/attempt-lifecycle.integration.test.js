// Test attempts whose time ran out are submitted with their saved answers and
// graded, exactly as a time-up submit would be, from every place that can see
// them: start, the attempt itself, the officer results and the worker sweep.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { testDatabase } from "./helpers/database.js";
import { completeOnboarding } from "./helpers/onboarding.js";
import { sweepExpired } from "../src/modules/students/expiry.js";

test("attempt lifecycle: expiry and proctoring strikes", { timeout: 120000 }, async (t) => {
  const { db, pool } = await testDatabase();
  const users = { a: randomUUID(), officer: randomUUID() },
    student = randomUUID();
  await db.query("INSERT INTO auth.users(id) SELECT unnest($1::uuid[])", [Object.values(users)]);
  await db.query(
    "INSERT INTO erp.students(id,enrollment_no,full_name,source_batch,source_hash) VALUES($1,'ST100','Student A','2028','a')",
    [student],
  );
  await db.query("INSERT INTO erp.academics(student_id,cgpa,current_backlog) VALUES($1,8,0)", [student]);
  await db.query("INSERT INTO erp.memberships(user_id,role,student_id) VALUES($1,'student',$2)", [users.a, student]);
  await completeOnboarding(db, student);
  await db.query("INSERT INTO placement.officers(user_id) VALUES($1)", [users.officer]);
  const mcq = {
    section: "Reasoning",
    type: "mcq",
    question: "Which number equals two plus two?",
    options: ["Three", "Four"],
    correctIndex: 1,
    expectedPoints: [],
    marks: 2,
    explanation: "Two plus two equals four.",
  };
  const written = {
    ...mcq,
    type: "short",
    question: "Explain a project outcome.",
    options: [],
    correctIndex: null,
    expectedPoints: ["Outcome evidence"],
  };
  let evaluations = 0,
    failInterview = false;
  const interviewFeedback = {
    scores: Object.fromEntries(
      ["relevance", "clarity", "confidence", "structure", "specificity", "roleFit", "communication", "depth", "conciseness", "accuracy", "overall"].map((key) => [key, 7]),
    ),
    quality: "Good",
    explanation: "Use more specific evidence.",
    strengths: ["Clear structure"],
    improvements: ["Quantify the outcome"],
    followUp: null,
    turn: { kind: "answer", scored: true, reason: "A genuine answer." },
    star: { applicable: false, situation: false, task: false, action: false, result: false, missing: [], score: null, feedback: null },
  };
  const ai = async ({ kind, input }) => {
    await db.exec("DELETE FROM student.ai_requests");
    if (kind === "interview.evaluate") {
      if (failInterview) throw Error("simulated provider outage");
      return interviewFeedback;
    }
    if (kind === "assessment.generate") return { title: "Role preparation", questions: [mcq] };
    if (kind === "assessment.evaluate") {
      evaluations++;
      return { results: input.questions.map((q) => ({ id: q.id, score: q.maximum / 2, feedback: "Add an example." })) };
    }
    throw Error("Unexpected AI request " + kind);
  };
  const app = await buildApp({
    pool,
    env: { SERVICE_TOKEN: "x".repeat(32), RATE_LIMIT_USER_MAX: 10000, ASSESSMENT_CODE_SECRET: "c".repeat(32) },
    logger: false,
    verify: async (token) => ({ id: users[token] }),
    studentAi: ai,
  });
  t.after(() => app.close());
  async function request(path, body, user = "a", expected = 200) {
    const response = await app.inject({
      url: "/api/v1" + path,
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + user },
      payload: body,
    });
    assert.equal(response.statusCode, expected, path + ": " + response.body);
    return response.json().data;
  }
  const aiPaper = (fullscreen = false) =>
    request("/student/assessments/generate", {
      source: "topics",
      context: "Basic numerical reasoning",
      sections: [{ name: "Reasoning", count: 1, type: "mcq" }],
      difficulty: "easy",
      durationMinutes: 5,
      fullscreen,
    });
  const assignedPaper = (questions, proctored = false) =>
    request(
      "/placement/tools/assessments",
      {
        title: "Assigned placement test",
        className: "Graduate cohort",
        portions: "Reasoning",
        questions,
        batch: "2028",
        opensAt: new Date(Date.now() - 60000).toISOString(),
        closesAt: new Date(Date.now() + 3600000).toISOString(),
        durationMinutes: 30,
        proctored,
        published: true,
      },
      "officer",
    );
  const expire = (id) =>
    db.query("UPDATE student.attempts SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
  const row = async (id) => (await db.query("SELECT * FROM student.attempts WHERE id=$1", [id])).rows[0];

  await t.test("opening an expired attempt submits its saved answers and grades them", async () => {
    const paper = await aiPaper();
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    await request(`/student/attempts/${started.id}/save`, { answers: { q1: "1" }, marked: [], revision: 1 });
    await expire(started.id);
    const opened = await request(`/student/attempts/${started.id}`);
    assert.equal(opened.status, "completed");
    assert.equal(opened.result.percentage, 100);
    assert.equal(opened.result.review[0].answer, "1");
    const stored = await row(started.id);
    assert.equal(Date.parse(stored.submitted_at), Date.parse(stored.expires_at));
  });

  await t.test("starting again finalizes the expired attempt instead of resuming it", async () => {
    const paper = await aiPaper();
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    await request(`/student/attempts/${started.id}/save`, { answers: { q1: "0" }, marked: [], revision: 1 });
    await expire(started.id);
    const again = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    assert.notEqual(again.resumed, true);
    assert.notEqual(again.id, started.id);
    const old = await row(started.id);
    assert.equal(old.status, "completed");
    assert.equal(old.result.percentage, 0);
    assert.equal((await row(again.id)).status, "active");
  });

  await t.test("an expired assigned attempt counts as taken and officers see its graded result", async () => {
    const paper = await assignedPaper([mcq]);
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true, code: paper.code });
    await request(`/student/attempts/${started.id}/save`, { answers: { q1: "1" }, marked: [], revision: 1 });
    await expire(started.id);
    const results = await request(`/placement/tools/assessments/${paper.id}/results`, undefined, "officer");
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "completed");
    assert.equal(results[0].result.percentage, 100);
    await request(`/student/assessments/${paper.id}/start`, { accepted: true, code: paper.code }, "a", 409);
  });

  await t.test("the worker sweep submits expired attempts and grades objective papers", async () => {
    const objective = await aiPaper();
    const first = await request(`/student/assessments/${objective.id}/start`, { accepted: true });
    await request(`/student/attempts/${first.id}/save`, { answers: { q1: "1" }, marked: [], revision: 1 });
    const paper = await assignedPaper([mcq, written]);
    const second = await request(`/student/assessments/${paper.id}/start`, { accepted: true, code: paper.code });
    await request(`/student/attempts/${second.id}/save`, { answers: { q1: "1", q2: "Reduced manual work." }, marked: [], revision: 1 });
    const live = await aiPaper();
    const running = await request(`/student/assessments/${live.id}/start`, { accepted: true });
    await expire(first.id);
    await expire(second.id);
    const before = evaluations;
    const swept = await sweepExpired(pool);
    assert.equal(swept.attempts, 2);
    assert.equal(evaluations, before, "the sweep never spends a student's AI requests");
    const graded = await row(first.id);
    assert.equal(graded.status, "completed");
    assert.equal(graded.result.percentage, 100);
    // Written answers need AI grading: the attempt is submitted and the result
    // page offers evaluation, the same state as a time-up submit awaiting AI.
    const pending = await row(second.id);
    assert.equal(pending.status, "submitted");
    assert.deepEqual(pending.answers, { q1: "1", q2: "Reduced manual work." });
    assert.equal((await row(running.id)).status, "active");
    assert.equal((await request(`/student/attempts/${second.id}/evaluate`, {})).percentage, 75);
    assert.equal((await sweepExpired(pool)).attempts, 0);
  });

  const report = (id, kind, seconds) =>
    request(`/student/attempts/${id}/integrity`, seconds === undefined ? { kind } : { kind, seconds });

  await t.test("a proctored test ends on the third warning and its saved answers are graded", async () => {
    const paper = await aiPaper(true);
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    await request(`/student/attempts/${started.id}/save`, { answers: { q1: "1" }, marked: [], revision: 1 });
    // Information events (inactivity) are recorded but never strike, as in interviews.
    assert.deepEqual(await report(started.id, "inactive", 90), { events: 1, highRisk: 0, warnings: 0, ended: false });
    assert.deepEqual(await report(started.id, "tab-hidden"), { events: 2, highRisk: 0, warnings: 1, ended: false });
    assert.deepEqual(await report(started.id, "clipboard"), { events: 3, highRisk: 1, warnings: 2, ended: false });
    assert.equal((await row(started.id)).status, "active");
    assert.deepEqual(await report(started.id, "fullscreen-exit"), { events: 4, highRisk: 2, warnings: 3, ended: true });
    const ended = await row(started.id);
    assert.equal(ended.status, "completed");
    assert.equal(ended.result.percentage, 100);
    assert.equal(ended.result.integrity.length, 4);
    // An ended attempt records nothing more and keeps reporting that it ended.
    assert.deepEqual(await report(started.id, "window-blur"), { events: 4, highRisk: 2, warnings: 3, ended: true });
    assert.equal((await row(started.id)).integrity.length, 4);
    await request(`/student/attempts/${started.id}/save`, { answers: { q1: "0" }, marked: [], revision: 2 }, "a", 409);
  });

  await t.test("window focus loss strikes like an interview's focus-lost", async () => {
    const paper = await aiPaper(true);
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    for (const kind of ["window-blur", "tab-hidden"]) await report(started.id, kind);
    assert.equal((await report(started.id, "clipboard")).ended, true);
    // Nothing saved: the attempt is still submitted and graded, with no answers.
    const ended = await row(started.id);
    assert.equal(ended.status, "completed");
    assert.equal(ended.result.percentage, 0);
  });

  await t.test("events after the deadline are not strikes", async () => {
    const paper = await aiPaper(true);
    const started = await request(`/student/assessments/${paper.id}/start`, { accepted: true });
    await report(started.id, "tab-hidden");
    await report(started.id, "clipboard");
    await expire(started.id);
    const late = await report(started.id, "fullscreen-exit");
    assert.equal(late.events, 2);
    assert.equal(late.warnings, 2);
    assert.equal((await row(started.id)).integrity.length, 2);
  });

  const interviewPlan = () =>
    request("/student/interviews", {
      source: "manual",
      goal: "Prepare for a graduate analyst interview",
      config: { durationMinutes: 10, language: "en-IN", tone: "friendly", depth: "moderate", questionCount: 3 },
      manualQuestions: [
        "Tell me about a time you resolved a team conflict.",
        "Describe a project you are proud of.",
        "Why do you want this role?",
      ],
    });
  const startSession = async (mode = "mock") =>
    request(`/student/interviews/${(await interviewPlan()).id}/sessions`, { mode, accepted: true });
  const session = async (id) => (await db.query("SELECT * FROM student.interview_sessions WHERE id=$1", [id])).rows[0];
  const expireSession = (id) =>
    db.query("UPDATE student.interview_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
  const completions = async (id) =>
    (await db.query("SELECT count(*)::int n FROM student.activity WHERE resource_id=$1 AND kind='interview.completed'", [id])).rows[0].n;

  await t.test("a finished interview session is never re-finalized into another state", async () => {
    const started = await startSession("proctored");
    failInterview = true;
    await request(`/student/sessions/${started.id}/answer`, { questionIndex: 0, answer: "I mediated between two teammates and we shipped on time." }, "a", 503);
    failInterview = false;
    for (const kind of ["tab-hidden", "clipboard", "fullscreen-exit"])
      await request(`/student/sessions/${started.id}/integrity`, { kind });
    assert.equal((await session(started.id)).status, "terminated");
    // A terminated session whose reason was never stored (older rows) stays
    // terminated when a pending evaluation is retried; the report still updates.
    await db.query("UPDATE student.interview_sessions SET termination_reason=NULL WHERE id=$1", [started.id]);
    const { report } = await request(`/student/sessions/${started.id}/evaluate`, {});
    const after = await session(started.id);
    assert.equal(after.status, "terminated");
    assert.equal(report.answered, 1);
    assert.equal(report.graded, 1);
    assert.equal(report.pending, 0);
    assert.deepEqual(after.report, report);
    assert.equal(await completions(started.id), 1, "only the first finalize records completion");
  });

  await t.test("expired interview sessions are completed before lists and stats are read", async () => {
    const started = await startSession();
    await expireSession(started.id);
    const stats = await request("/student/interviews/stats");
    assert.ok(!stats.statuses.some((s) => s.status === "active"), JSON.stringify(stats.statuses));
    const stored = await session(started.id);
    assert.equal(stored.status, "completed");
    assert.equal(Date.parse(stored.ended_at), Date.parse(stored.expires_at));
    const listed = await request("/student/interview-sessions?status=active");
    assert.equal(listed.rows.length, 0);
  });

  await t.test("the worker sweep completes expired interview sessions", async () => {
    const started = await startSession();
    const live = await startSession();
    await expireSession(started.id);
    const swept = await sweepExpired(pool);
    assert.equal(swept.sessions, 1);
    assert.equal((await session(started.id)).status, "completed");
    assert.ok((await session(started.id)).report);
    assert.equal(await completions(started.id), 1);
    assert.equal((await session(live.id)).status, "active");
  });

  await t.test("interview integrity events after the deadline are not recorded", async () => {
    const started = await startSession("proctored");
    await request(`/student/sessions/${started.id}/integrity`, { kind: "tab-hidden" });
    await expireSession(started.id);
    const late = await request(`/student/sessions/${started.id}/integrity`, { kind: "clipboard" });
    assert.equal(late.recorded, false);
    assert.equal(late.warnings, 1);
    assert.equal(late.ended, true);
    const stored = await session(started.id);
    assert.equal(stored.integrity.length, 1);
    assert.equal(stored.status, "completed");
  });
});
