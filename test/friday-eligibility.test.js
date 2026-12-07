import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ELIGIBILITY_RULES, PLACEMENT_SCOPE_RULES, offerForFriday } from "../src/modules/students/friday-context.js";
import { PLACEMENT_POLICY } from "../src/modules/analytics/placementPolicy.js";

test("student FRIDAY states the same placement rule as the officer portal", async () => {
  assert.equal(PLACEMENT_POLICY.minimumCgpa, "6.75");
  assert.match(ELIGIBILITY_RULES, /valid official CGPA of 6\.75 or above/);
  assert.match(ELIGIBILITY_RULES, /compare their CGPA with 6\.75/);
  assert.match(PLACEMENT_SCOPE_RULES, /Never write internal field names such as myPlacement/);
  // The chat task includes the rule.
  assert.match(await readFile(new URL("../src/modules/students/chat.js", import.meta.url), "utf8"), /\$\{PLACEMENT_SCOPE_RULES\} \$\{ELIGIBILITY_RULES\}/);
});

test("FRIDAY describes internship offers by stipend, never as an annual package", () => {
  const internship = offerForFriday({ company: "Acme", title: "Acme · internship (recorded)", employment_type: "internship",
    package_lpa: "4.8", stipend_monthly: "40000", status: "offered" });
  assert.deepEqual(internship, { company: "Acme", title: "Acme · internship", type: "internship", stipendMonthly: 40000, status: "offered" });
  const ppo = offerForFriday({ company: "Beta", title: "Beta · 6 LPA (recorded)", employment_type: "internship-ppo",
    package_lpa: "6", stipend_monthly: "25000", status: "accepted" });
  assert.deepEqual(ppo, { company: "Beta", title: "Beta · 6 LPA", type: "internship-ppo", packageLpa: "6", stipendMonthly: 25000, status: "accepted" });
  const fullTime = offerForFriday({ company: "Gamma", title: "SDE", employment_type: null, package_lpa: "12", stipend_monthly: null, status: "offered" });
  assert.deepEqual(fullTime, { company: "Gamma", title: "SDE", type: "full-time", packageLpa: "12", status: "offered" });
  assert.match(PLACEMENT_SCOPE_RULES, /never describe it in LPA/);
});
