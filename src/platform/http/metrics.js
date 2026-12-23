import client from "prom-client";
import { isPrivateDatabaseHost } from "../database/private-host.js";

// Prometheus metrics for the VPS monitoring stack (VictoriaMetrics, shown on /admin/metrics).
// Labels are bounded: route PATTERNS (e.g. /api/v1/placement/:resource), never
// raw URLs, user ids or query strings.
export function createMetrics({ pool, presence } = {}) {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry }); // event loop lag, heap, GC, CPU

  const duration = new client.Histogram({
    name: "dsu_http_request_duration_seconds",
    help: "API request duration by route pattern, method and status",
    labelNames: ["route", "method", "status"],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });
  const rateLimited = new client.Counter({
    name: "dsu_rate_limited_total",
    help: "Requests refused by a rate limit",
    labelNames: ["limit"],
    registers: [registry],
  });
  if (pool)
    new client.Gauge({
      name: "dsu_db_pool_connections",
      help: "API database pool connections by state",
      labelNames: ["state"],
      registers: [registry],
      collect() {
        this.set({ state: "total" }, pool.totalCount ?? 0);
        this.set({ state: "idle" }, pool.idleCount ?? 0);
        this.set({ state: "waiting" }, pool.waitingCount ?? 0);
      },
    });

  if (presence)
    new client.Gauge({
      name: "dsu_online_users",
      help: "Signed-in users active in the last 5 minutes, by role (counts only)",
      labelNames: ["role"],
      registers: [registry],
      async collect() {
        try {
          const counts = await presence.counts();
          for (const [role, n] of Object.entries(counts)) this.set({ role }, n);
        } catch {}
      },
    });

  return {
    registry,
    rateLimited,
    observe(req, reply) {
      const route = req.routeOptions?.url || "unmatched";
      if (route === "/metrics" || route.startsWith("/health/")) return;
      duration.observe(
        { route, method: req.method, status: String(reply.statusCode) },
        reply.elapsedTime / 1000,
      );
      if (reply.statusCode === 429)
        rateLimited.inc({ limit: req.dsuIngressLimited ? "ingress" : "user" });
    },
  };
}

/**
 * Only the monitoring scraper may read /metrics: a direct connection from a
 * private address, never a proxied request (Caddy adds X-Forwarded-For, and
 * Caddy itself sits on the private network).
 */
export function metricsAllowed(req) {
  if (req.headers["x-forwarded-for"] || req.headers["forwarded"]) return false;
  return isPrivateDatabaseHost(String(req.socket?.remoteAddress || "").replace(/^::ffff:/, ""));
}
