// k6 load test for the VPS (Phase 5). Models real use:
//   students : browse their pages with 3-8 s "reading time" between clicks
//   officers : open the heavy reports (overview, rankings, drives) every 10-20 s
//   visitors : load the public sign-in page (Next.js render)
// Run: docker run --rm -v ~/loadtest:/work grafana/k6 run /work/loadtest.js
import http from "k6/http";
import { check, sleep } from "k6";

const t = JSON.parse(open("/work/tokens.json"));
const API = `${t.base}/api/v1`;
const WEB = t.base.replace("://api.", "://erp.");
const PEAK = Number(__ENV.PEAK || 1000);

export const options = {
  scenarios: {
    students: {
      executor: "ramping-vus", exec: "student", startVUs: 0,
      stages: [
        { duration: "1m", target: Math.round(PEAK * 0.5) },
        { duration: "1m", target: PEAK },
        { duration: "3m", target: PEAK },   // hold at peak
        { duration: "30s", target: 0 },
      ],
    },
    officers: { executor: "constant-vus", exec: "officer", vus: 25, duration: "6m" },
    visitors: { executor: "constant-arrival-rate", exec: "visitor", rate: 5, timeUnit: "1s",
                duration: "6m", preAllocatedVUs: 20 },
  },
  thresholds: {
    "http_req_failed": ["rate<0.01"],
    "http_req_duration{kind:student}": ["p(95)<400"],
    "http_req_duration{kind:officer}": ["p(95)<2500"],
    "http_req_duration{kind:page}": ["p(95)<800"],
  },
};

const STUDENT_PAGES = ["/me", "/student/calendar", "/student/documents", "/notifications",
  "/student/assessments/history", "/student/career", "/onboarding"];
const OFFICER_PAGES = ["/placement/overview", "/placement/rankings/overview", "/placement/drives",
  "/placement/categories", "/placement/skills/students", "/placement/companies", "/placement/overview/charts"];
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const get = (path, token, kind) => {
  const r = http.get(API + path, { headers: { authorization: `Bearer ${token}` }, tags: { kind, name: path } });
  check(r, { [`${kind} 200`]: (x) => x.status === 200 });
};

export function student() {
  const token = t.students[(__VU - 1) % t.students.length];
  get(pick(STUDENT_PAGES), token, "student");
  sleep(3 + Math.random() * 5);
}
export function officer() {
  const token = t.officers[(__VU - 1) % t.officers.length];
  get(pick(OFFICER_PAGES), token, "officer");
  sleep(10 + Math.random() * 10);
}
export function visitor() {
  const r = http.get(`${WEB}/login`, { tags: { kind: "page", name: "/login" } });
  check(r, { "page 200": (x) => x.status === 200 });
}
