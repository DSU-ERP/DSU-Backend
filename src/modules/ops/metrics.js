// Admin portal Metrics page. Reads a fixed set of queries from the metrics
// store (VictoriaMetrics, Prometheus API) on the private network. Admins pick
// only a time range; no query text ever comes from the browser.

const API = "dsu_http_request_duration_seconds";
// The Metrics page's own reads are left out, so watching the API does not change its numbers.
const SELF = 'route!="/api/v1/admin/metrics"';
const SVC = "container_label_com_docker_compose_service";
const DB = 'datname="dsu"';
const CPU = '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[2m])))';
const MEM = "100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)";
const DISK = '100 * (1 - node_filesystem_avail_bytes{mountpoint="/"} / node_filesystem_size_bytes{mountpoint="/"})';
// "or vector(0)": with no 5xx at all the sum is empty, which means 0%, not "no data".
const ERR = `(100 * sum(rate(${API}_count{status=~"5..",${SELF}}[5m])) / clamp_min(sum(rate(${API}_count{${SELF}}[5m])), 0.001)) or vector(0)`;
const P95 = `histogram_quantile(0.95, sum by (le) (rate(${API}_bucket{${SELF}}[5m])))`;
const NET = 'device!~"lo|veth.*|br-.*|docker.*"';

/** Headline numbers. warn/bad: thresholds where higher is worse (lowerIsBad flips it). */
const ONLINE = (role) => `max(dsu_online_users{role="${role}"}) or vector(0)`;
export const STATS = [
  { key: "online_students", label: "Students online now", unit: "count", query: ONLINE("student") },
  { key: "online_officers", label: "Officers online now", unit: "count", query: ONLINE("officer") },
  { key: "online_peak", label: "Peak students online (24 h)", unit: "count", query: `max_over_time((${ONLINE("student")})[24h:1m])` },
  { key: "cpu", label: "Server CPU", unit: "percent", query: CPU, warn: 70, bad: 85 },
  { key: "ram", label: "Server RAM", unit: "percent", query: MEM, warn: 80, bad: 90 },
  { key: "disk", label: "Disk used", unit: "percent", query: DISK, warn: 70, bad: 80 },
  { key: "swap", label: "Swap used", unit: "bytes", query: "node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes", warn: 268435456, bad: 1073741824 },
  { key: "rps", label: "API requests / s", unit: "rate", query: `sum(rate(${API}_count{${SELF}}[2m]))` },
  { key: "errors", label: "API errors (5xx)", unit: "percent", query: ERR, warn: 1, bad: 2 },
  { key: "p95", label: "API p95 latency", unit: "seconds", query: P95, warn: 0.5, bad: 1 },
  { key: "db", label: "DB connections", unit: "count", query: `sum(pg_stat_activity_count{${DB}})`, warn: 60, bad: 80 },
  { key: "waiting", label: "DB queue (PgBouncer)", unit: "count", query: "sum(pgbouncer_pools_client_waiting_connections)", warn: 5, bad: 20 },
  { key: "pg", label: "Postgres", unit: "updown", query: "min(pg_up)" },
  { key: "containers", label: "Containers running", unit: "count", query: `count(container_last_seen{${SVC}!=""})` },
  { key: "mail", label: "Email limit used today", unit: "percent", query: "100 * sum(dsu_mail_sent_today) / clamp_min(sum(dsu_mail_daily_limit), 1)", warn: 75, bad: 90 },
];

/** Charts, grouped into sections. Each line: [query, legend] where {{label}} is filled from the series. */
export const CHARTS = [
  {
    section: "Traffic",
    key: "online",
    title: "Users online (active in the last 5 minutes)",
    unit: "count",
    lines: [[ONLINE("student"), "Students"], [ONLINE("officer"), "Officers"]],
  },
  { section: "Traffic", key: "sites", title: "Requests by site", unit: "rate", lines: [['sum by (host) (rate(caddy_http_requests_total{host=~"__SITES__"}[2m]))', "{{host}}"]] },
  {
    section: "Traffic",
    key: "latency",
    title: "API response time",
    unit: "seconds",
    lines: [
      [`histogram_quantile(0.50, sum by (le) (rate(${API}_bucket{${SELF}}[5m])))`, "p50"],
      [P95, "p95"],
      [`histogram_quantile(0.99, sum by (le) (rate(${API}_bucket{${SELF}}[5m])))`, "p99"],
    ],
  },
  { section: "Traffic", key: "routes", title: "Busiest API routes", unit: "rate", lines: [[`topk(6, sum by (route) (rate(${API}_count{${SELF}}[5m])))`, "{{route}}"]] },
  {
    section: "Traffic",
    key: "failures",
    title: "API errors and rate limits",
    unit: "rate",
    lines: [
      [`sum by (status) (rate(${API}_count{status=~"5..",${SELF}}[5m]))`, "HTTP {{status}}"],
      ["sum by (limit) (rate(dsu_rate_limited_total[5m]))", "rate-limited ({{limit}})"],
    ],
  },
  { section: "Server", key: "cpu", title: "CPU used", unit: "percent", max: 100, lines: [[CPU, "CPU"]] },
  {
    section: "Server",
    key: "memory",
    title: "Memory",
    unit: "bytes",
    lines: [
      ["node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes", "used"],
      ["node_memory_SwapTotal_bytes - node_memory_SwapFree_bytes", "swap used"],
    ],
  },
  {
    section: "Server",
    key: "network",
    title: "Network",
    unit: "bytesRate",
    lines: [
      [`sum(rate(node_network_receive_bytes_total{${NET}}[2m]))`, "in"],
      [`sum(rate(node_network_transmit_bytes_total{${NET}}[2m]))`, "out"],
    ],
  },
  { section: "Server", key: "diskfree", title: "Disk space left", unit: "bytes", lines: [['node_filesystem_avail_bytes{mountpoint="/"}', "free"]] },
  {
    section: "Containers",
    key: "ccpu",
    title: "CPU per container (1 core = 100%)",
    unit: "percent",
    lines: [[`topk(6, 100 * sum by (${SVC}) (rate(container_cpu_usage_seconds_total{${SVC}!=""}[2m])))`, `{{${SVC}}}`]],
  },
  {
    section: "Containers",
    key: "cmem",
    title: "Memory per container",
    unit: "bytes",
    lines: [[`topk(6, sum by (${SVC}) (container_memory_working_set_bytes{${SVC}!=""}))`, `{{${SVC}}}`]],
  },
  {
    section: "Database",
    key: "tps",
    title: "Transactions per second",
    unit: "rate",
    lines: [
      [`sum(rate(pg_stat_database_xact_commit{${DB}}[2m]))`, "commits"],
      [`sum(rate(pg_stat_database_xact_rollback{${DB}}[2m]))`, "rollbacks"],
    ],
  },
  { section: "Database", key: "conns", title: "Connections by state", unit: "count", lines: [[`sum by (state) (pg_stat_activity_count{${DB}})`, "{{state}}"]] },
  {
    section: "Database",
    key: "pool",
    title: "PgBouncer",
    unit: "count",
    lines: [
      ["sum(pgbouncer_pools_client_active_connections)", "clients active"],
      ["sum(pgbouncer_pools_client_waiting_connections)", "clients waiting"],
    ],
  },
  {
    section: "Database",
    key: "cache",
    title: "Cache hit ratio",
    unit: "percent",
    max: 100,
    lines: [
      [
        `100 * sum(rate(pg_stat_database_blks_hit{${DB}}[5m])) / clamp_min(sum(rate(pg_stat_database_blks_hit{${DB}}[5m])) + sum(rate(pg_stat_database_blks_read{${DB}}[5m])), 1)`,
        "hit %",
      ],
    ],
  },
];

/** Range choices: seconds of history and the step between points (about 120 points). */
export const RANGES = { "1h": [3600, 30], "6h": [21600, 180], "24h": [86400, 720], "7d": [604800, 5040] };

const legend = (template, labels) => template.replace(/\{\{(\w+)\}\}/g, (_, k) => String(labels?.[k] ?? "")).trim() || "value";
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * createMetricsReader({url, fetch}) reads the fixed queries. Results are cached per
 * range for 15 s (the scrape interval), so many open tabs cost one read.
 */
/**
 * Caddy host pattern for our own sites, from the API's public URL
 * (https://api.<domain>). Scanners send other Host headers; those are left out.
 */
export function sitesPattern(apiUrl) {
  try {
    const host = new URL(apiUrl).hostname.replace(/^api[.]/, "");
    if (/^[a-z0-9.-]+$/i.test(host) && host.includes(".")) return `(erp|api|monitor)[.]${host.replace(/[.]/g, "[.]")}`;
  } catch {}
  return "(erp|api|monitor)[.][^:]+";
}

export function createMetricsReader({ url, sites = "(erp|api|monitor)[.][^:]+", fetch: fetchImpl = fetch, now = () => Date.now(), timeoutMs = 8000 } = {}) {
  const base = String(url || "").replace(/\/+$/, "");
  const fill = (query) => query.replace("__SITES__", sites);
  const cache = new Map();
  const get = async (path, params) => {
    const response = await fetchImpl(`${base}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`metrics store answered ${response.status}`);
    const body = await response.json();
    if (body?.status !== "success") throw new Error("metrics store returned an error");
    return body.data?.result || [];
  };
  async function read(range) {
    const [span, step] = RANGES[range];
    const end = Math.floor(now() / 1000);
    const start = end - span;
    const stats = await Promise.all(
      STATS.map(async ({ query, ...stat }) => {
        try {
          const result = await get("/api/v1/query", { query, time: String(end) });
          return { ...stat, value: result.length ? num(result[0].value?.[1]) : null };
        } catch {
          return { ...stat, value: null, error: true };
        }
      }),
    );
    const charts = await Promise.all(
      CHARTS.map(async ({ lines, ...chart }) => {
        let failed = false;
        const parts = await Promise.all(
          lines.map(async ([query, template]) => {
            try {
              const result = await get("/api/v1/query_range", { query: fill(query), start: String(start), end: String(end), step: String(step) });
              return result.slice(0, 8).map((s) => ({ name: legend(template, s.metric), points: (s.values || []).map(([t, v]) => [Number(t), num(v)]) }));
            } catch {
              failed = true;
              return [];
            }
          }),
        );
        const series = parts.flat().slice(0, 8);
        return { ...chart, series, ...(failed ? { error: true } : {}) };
      }),
    );
    return { range, start, end, step, generatedAt: new Date(end * 1000).toISOString(), stats, charts };
  }
  return {
    configured: !!base,
    async snapshot(range = "1h") {
      if (!Object.hasOwn(RANGES, range)) range = "1h";
      const hit = cache.get(range);
      if (hit && now() - hit.at < 15000) return hit.value;
      const value = read(range);
      cache.set(range, { at: now(), value });
      try {
        return await value;
      } catch (error) {
        cache.delete(range);
        throw error;
      }
    },
  };
}
