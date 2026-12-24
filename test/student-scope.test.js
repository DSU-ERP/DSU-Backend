import test from "node:test";
import assert from "node:assert/strict";
import { officerToolsOff, placementOnly, studentResourceOff } from "../src/modules/intelligence/scope.js";
import { onboardingRequired } from "../src/modules/intelligence/student-routes.js";
import { readinessNotes } from "../src/modules/intelligence/readiness-notes.js";

function withScope(value, run) {
  const previous = process.env.STUDENT_PORTAL_SCOPE;
  if (value === undefined) delete process.env.STUDENT_PORTAL_SCOPE;
  else process.env.STUDENT_PORTAL_SCOPE = value;
  try { return run(); } finally {
    if (previous === undefined) delete process.env.STUDENT_PORTAL_SCOPE;
    else process.env.STUDENT_PORTAL_SCOPE = previous;
  }
}

test("the student portal is placement only unless STUDENT_PORTAL_SCOPE is full", () => {
  withScope(undefined, () => assert.equal(placementOnly(), true));
  withScope("placement", () => assert.equal(placementOnly(), true));
  withScope("full", () => assert.equal(placementOnly(), false));
});

test("placement mode switches off every non-placement student resource", () => {
  withScope("placement", () => {
    for (const url of ["/api/v1/student/me", "/v1/student/dashboard", "/api/v1/student/opportunities?page=1", "/api/v1/student/opportunities/x/apply", "/api/v1/student/placement-record", "/api/v1/student/offers/x/respond", "/api/v1/student/offers/x/letter", "/api/v1/student/insights", "/api/v1/student/settings/placement-mail", "/api/v1/student/resumes", "/api/v1/student/documents", "/api/v1/student/files/x/link", "/api/v1/student/skills/profile", "/api/v1/student/skills/platforms/github", "/api/v1/student/skills/platforms/leetcode/refresh", "/api/v1/student/notifications", "/api/v1/session", "/api/v1/placement/drives"])
      assert.equal(studentResourceOff(url), false, url);
    for (const url of ["/api/v1/student/interviews", "/api/v1/student/sessions/x/answer", "/api/v1/student/conversations", "/api/v1/student/assessments", "/api/v1/student/readiness", "/api/v1/student/calendar", "/api/v1/student/career", "/api/v1/student/career-intelligence", "/api/v1/student/skills/platforms/linkedin", "/api/v1/student/skills/platforms/kaggle", "/api/v1/student/skills/summary"])
      assert.equal(studentResourceOff(url), true, url);
  });
  withScope("full", () => assert.equal(studentResourceOff("/api/v1/student/interviews"), false));
});

test("placement mode switches off the officer Student tools", () => {
  withScope("placement", () => {
    for (const url of ["/api/v1/placement/tools/assessments", "/api/v1/placement/tools/events?x=1", "/v1/placement/tools/notices", "/api/v1/placement/tools"])
      assert.equal(officerToolsOff(url), true, url);
    for (const url of ["/api/v1/placement/drives", "/api/v1/placement/toolshed", "/api/v1/placement/actions/drive.delete"])
      assert.equal(officerToolsOff(url), false, url);
  });
  withScope("full", () => assert.equal(officerToolsOff("/api/v1/placement/tools/assessments"), false));
});

test("placement mode never requires skills onboarding and checks only GitHub and LeetCode", async () => {
  const neverQueried = { query: () => { throw new Error("no database read is needed"); } };
  const previous = process.env.STUDENT_PORTAL_SCOPE;
  process.env.STUDENT_PORTAL_SCOPE = "placement";
  try {
    assert.equal(await onboardingRequired(neverQueried, "student"), false);
    const notes = readinessNotes({
      academic: { cgpa: 8, eligible: true },
      onboarding: { complete: false, missing: ["linkedin", "visibility"] },
      accounts: [{ platform: "github", state: "linked" }],
    });
    const item = (key) => notes.items.find((i) => i.key === key);
    assert.equal(item("profile_completeness").detail, "Still to link: LeetCode.");
    assert.match(item("coding_platforms").detail, /Not provided: LeetCode\./);
    assert.doesNotMatch(JSON.stringify(notes), /LinkedIn|HackerRank|Kaggle|Hugging Face|onboarding/);
  } finally {
    if (previous === undefined) delete process.env.STUDENT_PORTAL_SCOPE;
    else process.env.STUDENT_PORTAL_SCOPE = previous;
  }
});
