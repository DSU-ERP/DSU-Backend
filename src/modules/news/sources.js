// News sources that publish structured listings, so their links and dates
// are exact: the job boards of companies that recruit from DSU (Greenhouse,
// Lever and Ashby public posting APIs), Codeforces' contest list, and, when
// their free keys are set, clist.by (other contest sites) and Adzuna (Indian
// job ads). Only these fixed API hosts are contacted; company names only
// choose the board name to ask for.
import { plainText } from "../research/web-search.js";
import { workerTransaction } from "../intelligence/sync.js";
import { istDate, normalizeUrl } from "./generator.js";

const TIMEOUT_MS = 15000;
// Recruiters checked for a job board per run (each check is a few requests).
export const BOARD_PROBES_PER_RUN = 25;
const PARALLEL = 6;
const CONTEST_DAYS = 45;

// Early-career roles only; senior titles are left out.
const EARLY = /\b(intern(ship)?s?|graduate|grad|trainee|freshers?|entry[- ]level|new[- ]grad|campus|apprentice(ship)?|junior|early[- ]career|university|associate (software|engineer|developer|data)|(software|data|ml|ai|systems?|hardware|qa|test) engineer( i| 1)?$|sde[- ]?(i|1)\b|engineer[- ](i|1)\b)/i;
const SENIOR = /\b(senior|sr\.?|lead|principal|staff|manager|director|head|architect|vp|president|ii|iii|iv|2|3|expert|specialist|consultant)\b/i;
const INDIA =
  /\b(india|bengaluru|bangalore|hyderabad|pune|chennai|mumbai|gurgaon|gurugram|noida|delhi|kolkata|ahmedabad|kochi|cochin|coimbatore|trivandrum|thiruvananthapuram|jaipur|indore|chandigarh|mysuru|mysore|mangalore|mangaluru|vadodara|nagpur|bhubaneswar|visakhapatnam|apac)\b/i;

// Roles an engineering student could take (an HR or finance trainee role is left out).
const TECHNICAL =
  /\b(engineer(ing)?|developer|software|sde|data|analyst|analytics|ml|machine learning|ai|cloud|devops|security|cyber|network|embedded|vlsi|hardware|firmware|electrical|electronics|mechanical|civil|automobile|production|manufacturing|robotics|automation|qa|test(ing)?|quality|research|scientist|technical|technology|it|product|design engineer|r&d|systems?|platform|backend|frontend|full[- ]?stack|mobile|android|ios|web)\b/i;
export const isEarlyCareer = (title) => EARLY.test(title) && !SENIOR.test(title) && TECHNICAL.test(title);
export const inIndia = (location) => INDIA.test(location || "");

async function getJson(request, url, headers = {}) {
  const response = await request(url, { headers: { Accept: "application/json", "User-Agent": "DSU-ERP-News/1.0", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  return response.json();
}

const opening = (fields) => ({
  organizer: null, location: null, mode: "unknown", deadline: null, eligibility: null, summary: "", ...fields,
  title: plainText(fields.title, 200),
  summary: plainText(fields.summary || "", 400),
  url: normalizeUrl(fields.url),
});
const category = (title) => (/\bintern/i.test(title) ? "internship" : "job");
const modeOf = (text) => (/remote|work from home/i.test(text || "") ? "online" : /hybrid/i.test(text || "") ? "hybrid" : "onsite");

// ---------------------------------------------------------------- job boards

const BOARDS = {
  greenhouse: {
    jobs: (slug) => `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`,
    list: (data) => (data?.jobs || []).map((j) => ({ title: j.title, url: j.absolute_url, location: j.location?.name })),
  },
  lever: {
    jobs: (slug) => `https://api.lever.co/v0/postings/${slug}?mode=json`,
    list: (data) =>
      (Array.isArray(data) ? data : []).map((j) => ({
        title: j.text, url: j.hostedUrl, location: [j.categories?.location, j.workplaceType].filter(Boolean).join(", "),
        commitment: j.categories?.commitment,
      })),
  },
  ashby: {
    jobs: (slug) => `https://api.ashbyhq.com/posting-api/job-board/${slug}`,
    list: (data) =>
      (data?.jobs || []).filter((j) => j.isListed !== false).map((j) => ({
        title: j.title, url: j.jobUrl, location: [j.location, j.isRemote ? "Remote" : null, ...(j.secondaryLocations || []).map((l) => l.location)].filter(Boolean).join(", "),
        commitment: j.employmentType,
      })),
  },
};
export const BOARD_KINDS = Object.keys(BOARDS);

const LEGAL = /\b(private|pvt|limited|ltd|llp|inc|incorporated|corp|corporation|co|company|plc|gmbh)\b\.?/g;
/** Board names to try for a company, most likely first. */
export function boardSlugs({ name, short_name: short, website }) {
  const words = (value) => String(value || "").toLowerCase().replace(/&/g, " and ").replace(LEGAL, " ").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const out = [];
  const add = (slug) => slug && slug.length >= 3 && slug.length <= 60 && !out.includes(slug) && out.push(slug);
  try {
    if (website) add(new URL(website).hostname.replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9-]/g, ""));
  } catch {
    /* no usable website */
  }
  const full = words(name);
  add(full.join(""));
  add(full.join("-"));
  add(words(short).join(""));
  return out.slice(0, 3);
}

/** The listings on one board, kept when early-career and in India (or remote within India/APAC). */
export async function boardOpenings(request, kind, slug, company) {
  const data = await getJson(request, BOARDS[kind].jobs(slug));
  if (data === null) return null;
  const all = BOARDS[kind].list(data);
  const items = [];
  for (const job of all) {
    const title = String(job.title || "");
    if (!isEarlyCareer(title) || !inIndia(job.location)) continue;
    const item = opening({
      title, organizer: company.name, category: /intern/i.test(`${title} ${job.commitment || ""}`) ? "internship" : "job",
      location: plainText(job.location || "", 120) || null, mode: modeOf(job.location), url: job.url,
      summary: `${company.name} is hiring: ${title}. Posted on the company's careers page.`, source: kind, company_id: company.company_id,
    });
    if (item.url && item.title) items.push(item);
  }
  return { total: all.length, items };
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}

/**
 * Reads every known recruiter board and looks for boards of up to
 * BOARD_PROBES_PER_RUN more recruiters, recording what was found.
 */
export async function recruiterOpenings(pool, { request = fetch } = {}) {
  const rows = await workerTransaction(pool, async (client) => (await client.query("SELECT * FROM placement.news_boards($1)", [BOARD_PROBES_PER_RUN])).rows);
  const known = rows.filter((r) => r.kind);
  const due = rows.filter((r) => !r.kind);
  const items = [];
  let boards = 0;

  await mapLimit(known, PARALLEL, async (b) => {
    const found = await boardOpenings(request, b.kind, b.slug, b);
    if (!found) return;
    boards++;
    items.push(...found.items);
    await pool.query("UPDATE placement.news_company_boards SET checked_at=now(), jobs_seen=$2 WHERE company_id=$1", [b.company_id, found.total]);
  });

  let probed = 0, discovered = 0;
  await mapLimit(due, PARALLEL, async (company) => {
    let hit = null;
    search: for (const slug of boardSlugs(company)) {
      for (const kind of BOARD_KINDS) {
        let found;
        try {
          found = await boardOpenings(request, kind, slug, company);
        } catch {
          continue;
        }
        // A board with no jobs cannot be told apart from an unrelated one; keep looking.
        if (found && found.total > 0) {
          hit = { kind, slug, found };
          break search;
        }
      }
    }
    probed++;
    if (hit) {
      discovered++;
      items.push(...hit.found.items);
    }
    await pool.query(
      `INSERT INTO placement.news_company_boards(company_id, kind, slug, jobs_seen) VALUES ($1,$2,$3,$4)
       ON CONFLICT (company_id) DO UPDATE SET kind=EXCLUDED.kind, slug=EXCLUDED.slug, jobs_seen=EXCLUDED.jobs_seen, checked_at=now()`,
      [company.company_id, hit?.kind ?? null, hit?.slug ?? null, hit?.found.total ?? 0],
    );
  });
  return { items, boards: boards + discovered, probed, discovered };
}

// ------------------------------------------------------------------ contests

/** Upcoming Codeforces rounds (official API, no key). The deadline is the start date. */
export async function codeforcesContests({ request = fetch, now = new Date() } = {}) {
  const data = await getJson(request, "https://codeforces.com/api/contest.list?gym=false");
  if (data?.status !== "OK") throw new Error("Codeforces did not answer.");
  const until = now.getTime() / 1000 + CONTEST_DAYS * 86400;
  return data.result
    .filter((c) => c.phase === "BEFORE" && c.startTimeSeconds && c.startTimeSeconds <= until)
    .map((c) =>
      opening({
        title: c.name, organizer: "Codeforces", category: "coding_contest", mode: "online", location: "Online",
        deadline: istDate(new Date(c.startTimeSeconds * 1000)),
        summary: `Online programming contest on Codeforces, ${Math.round(c.durationSeconds / 360) / 10} hours long. Starts ${new Date(c.startTimeSeconds * 1000).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST; register before it starts.`,
        eligibility: "Open to everyone",
        url: `https://codeforces.com/contests/${c.id}`, source: "codeforces",
      }),
    );
}

// Contest sites clist.by covers that students in India use (Codeforces is read directly).
const CLIST_HOSTS = ["codechef.com", "leetcode.com", "atcoder.jp", "hackerearth.com", "hackerrank.com", "topcoder.com", "geeksforgeeks.org", "naukri.com/code360", "codingninjas.com", "kaggle.com"];

/** Upcoming contests from clist.by (free API key). Off without CLIST_USERNAME and CLIST_API_KEY. */
export async function clistContests({ env, request = fetch, now = new Date() }) {
  if (!env.CLIST_USERNAME || !env.CLIST_API_KEY) return [];
  const start = now.toISOString().slice(0, 19);
  const end = new Date(now.getTime() + CONTEST_DAYS * 86400000).toISOString().slice(0, 19);
  const url = `https://clist.by/api/v4/contest/?format=json&upcoming=true&order_by=start&limit=200&start__gte=${start}&start__lte=${end}`;
  const data = await getJson(request, url, { Authorization: `ApiKey ${env.CLIST_USERNAME}:${env.CLIST_API_KEY}` });
  return (data?.objects || [])
    .filter((c) => CLIST_HOSTS.some((h) => String(c.host || "").includes(h.split("/")[0])))
    .map((c) => {
      const startAt = new Date(`${String(c.start).replace(/Z?$/, "Z")}`);
      return opening({
        title: c.event, organizer: c.host, category: "coding_contest", mode: "online", location: "Online",
        deadline: Number.isNaN(startAt.getTime()) ? null : istDate(startAt),
        summary: `Online contest on ${c.host}${Number.isNaN(startAt.getTime()) ? "" : `, starting ${startAt.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })} IST`}.`,
        url: c.href, source: "clist",
      });
    });
}

// ---------------------------------------------------------------------- jobs

const ADZUNA_QUERIES = [
  { what: "engineer", what_or: "fresher graduate trainee entry junior" },
  { what: "developer", what_or: "fresher graduate trainee entry junior intern" },
  { what: "intern", what_or: "engineering software data electronics mechanical civil electrical" },
];

/** Recent fresher job ads in India from Adzuna (free key). Off without ADZUNA_APP_ID and ADZUNA_APP_KEY. */
export async function adzunaJobs({ env, request = fetch }) {
  if (!env.ADZUNA_APP_ID || !env.ADZUNA_APP_KEY) return [];
  const pages = await Promise.all(
    ADZUNA_QUERIES.map((q) => {
      const params = new URLSearchParams({
        app_id: env.ADZUNA_APP_ID, app_key: env.ADZUNA_APP_KEY, results_per_page: "50", max_days_old: "10", sort_by: "date", ...q,
      });
      return getJson(request, `https://api.adzuna.com/v1/api/jobs/in/search/1?${params}`).catch(() => null);
    }),
  );
  const items = [];
  for (const page of pages)
    for (const j of page?.results || []) {
      const title = plainText(j.title || "", 200);
      if (!title || SENIOR.test(title)) continue;
      items.push(
        opening({
          title, organizer: plainText(j.company?.display_name || "", 120) || null, category: category(title),
          location: plainText(j.location?.display_name || "", 120) || null, mode: modeOf(`${title} ${j.location?.display_name}`),
          summary: j.description, url: j.redirect_url, source: "adzuna",
        }),
      );
    }
  return items.filter((i) => i.url);
}

/** Everything from the structured sources. A source that fails is skipped and named in `failed`. */
export async function collectSources(pool, { env = {}, request = fetch, now = new Date() } = {}) {
  const jobs = {
    recruiters: () => recruiterOpenings(pool, { request }),
    codeforces: () => codeforcesContests({ request, now }),
    clist: () => clistContests({ env, request, now }),
    adzuna: () => adzunaJobs({ env, request }),
  };
  const names = Object.keys(jobs);
  const settled = await Promise.allSettled(names.map((n) => jobs[n]()));
  const items = [];
  const failed = [];
  let recruiters = null;
  settled.forEach((s, i) => {
    if (s.status === "rejected") return failed.push(names[i]);
    if (names[i] === "recruiters") {
      recruiters = s.value;
      items.push(...s.value.items);
    } else items.push(...s.value);
  });
  const today = istDate(now);
  return { items: items.filter((i) => i.url && i.title && (!i.deadline || i.deadline >= today)), failed, recruiters };
}
