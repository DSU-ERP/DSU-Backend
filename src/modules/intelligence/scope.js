/**
 * Which student features are switched on, from STUDENT_PORTAL_SCOPE.
 *
 * "placement" (the default) serves only placement work to students: the
 * dashboard, drives and applications, documents, the skills profile (GitHub
 * and LeetCode) and the student's own profile. Skills onboarding is not
 * required. "full" serves every student feature with skills onboarding.
 * The web app reads the same setting, so both sides agree.
 */
export const placementOnly = () => process.env.STUDENT_PORTAL_SCOPE !== "full";

/** Coding platforms students use in placement mode. */
export const PLACEMENT_PLATFORMS = Object.freeze(["github", "leetcode"]);

/** First path segment after /student of every resource placement mode serves. */
const PLACEMENT_RESOURCES = new Set([
  "me",
  "dashboard",
  "profile",
  "opportunities",
  "placement-record",
  // Answering an offer and uploading its letter; the drives a student was eligible for.
  "offers",
  "insights",
  // The student's own "email me placement updates" switch.
  "settings",
  "resumes",
  "documents",
  "files",
  "skills",
  "notifications",
]);

/** True when a /student/... request path is switched off by the scope. */
export function studentResourceOff(url) {
  if (!placementOnly()) return false;
  const match = /^\/(?:api\/)?v1\/student\/([^/?]+)(?:\/([^/?]+)\/([^/?]+))?/.exec(url);
  if (!match) return false;
  if (!PLACEMENT_RESOURCES.has(match[1])) return true;
  // The AI skill summary was removed from the student and officer pages, and its
  // stored text is no longer sent. Before bringing it back: regenerate it when the
  // student's record changes, and show whole sentences.
  if (/^\/(?:api\/)?v1\/student\/skills\/summary(?:[/?]|$)/.test(url)) return true;
  // Only GitHub and LeetCode can be linked or changed.
  if (match[1] === "skills" && match[2] === "platforms") return !PLACEMENT_PLATFORMS.includes(match[3]);
  return false;
}

/**
 * Officer "Student tools" (tests, events and notices for students) serve
 * features students do not have in placement mode, so they are off too.
 */
export function officerToolsOff(url) {
  return placementOnly() && /^\/(?:api\/)?v1\/placement\/tools(?:[/?]|$)/.test(url);
}
