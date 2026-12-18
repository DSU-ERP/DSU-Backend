// What a DSU USN says about a student, e.g. ENG23AM0024:
// ENG = school (Engineering), 23 = joined 2023 (graduates 2027), AM = branch.
// Keep in step with the website's src/features/student/lib/usn.ts.
export const SCHOOLS = { ENG: "Engineering" };
export const BRANCHES = {
  AM: "Artificial Intelligence and Machine Learning",
  RA: "Robotics and Artificial Intelligence",
  ME: "Mechanical Engineering",
  EC: "Electronics and Communication Engineering",
  CT: "Computer Science and Technology",
  CS: "Computer Science and Engineering",
  AS: "Aerospace Engineering",
  AD: "Artificial Intelligence and Data Science",
};
// Fixed rule: joined 23 = 4th year, 24 = 3rd, 25 = 2nd, 26 = 1st; 22 or earlier graduated.
const FINAL_YEAR_JOINED = 23;

export function usnFacts(usn) {
  const m = /^([A-Z]{3})(\d{2})([A-Z]{2})\d+$/.exec(String(usn ?? "").trim().toUpperCase());
  if (!m) return null;
  const joined = Number(m[2]);
  const year = 4 - (joined - FINAL_YEAR_JOINED);
  return {
    school: SCHOOLS[m[1]] ?? "",
    graduationYear: String(2000 + joined + 4),
    yearOfStudy: year > 4 ? "Graduated" : year >= 1 ? String(year) : "",
    branchCode: m[3],
    specialization: BRANCHES[m[3]] ?? "",
  };
}
