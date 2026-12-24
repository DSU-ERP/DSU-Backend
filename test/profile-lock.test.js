import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LOCKED_PROFILE_KEYS, keepLockedDetails, profileSchema } from "../src/modules/students/profile.js";

test("registered students cannot change their locked profile details", () => {
  for (const key of ["fullName", "phone", "city", "department", "program", "semester", "graduationYear", "school", "bio"])
    assert.ok(LOCKED_PROFILE_KEYS.includes(key), key);
  for (const key of ["linkedin", "portfolio", "github", "certifications", "skills"])
    assert.ok(!LOCKED_PROFILE_KEYS.includes(key), `${key} stays editable`);
  const sql = keepLockedDetails("$5");
  assert.match(sql, /WHEN student\.profiles\.onboarded/);
  assert.match(sql, /EXCLUDED\.details - \$5::text\[\]/);
  assert.match(sql, /ELSE EXCLUDED\.details END/);
});

test("school is filled in; specialization and dream roles are accepted from old pages but never kept", () => {
  const saved = profileSchema.parse({ fullName: "Synthetic Student", school: "Typed", specialization: "Typed", dreamRoles: "Typed" });
  assert.equal(saved.school, "Engineering");
  assert.ok(!("specialization" in saved) && !("dreamRoles" in saved));
  assert.throws(() => profileSchema.parse({ fullName: "Synthetic Student", unknownField: "x" }));
});

test("every write to student.profiles keeps locked details", () => {
  for (const file of ["src/modules/students/profile.js", "src/modules/students/registration.js"]) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const upserts = source.match(/INSERT INTO student\.profiles[\s\S]*?DO UPDATE SET details=[^,]+/g) || [];
    assert.ok(upserts.length > 0, file);
    for (const upsert of upserts) assert.match(upsert, /details=\$\{keepLockedDetails\("\$\d"\)\}/, file);
  }
});
