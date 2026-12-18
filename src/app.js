import { officerToolsOff, studentResourceOff } from "./modules/intelligence/scope.js";
import { registerOfficerTools } from "./modules/students/officer-tools.js";
import { createStudentAI } from "./modules/students/ai.js";
import Fastify, { LogController } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { httpError, sameSecret, isPendingMigration } from "./platform/http/errors.js";
import { schemaStatus } from "./platform/database/readiness.js";
import { createMetrics, metricsAllowed } from "./platform/http/metrics.js";
import { createPresence } from "./platform/http/presence.js";
import { authVerifier } from "./modules/identity/auth.js";
import { registerIdentityRoutes, forgetSession, clearSessions, resolveSession } from './modules/identity/routes.js';
import { forgetStudentContext, clearStudentContexts } from './modules/students/context.js';
import {registerRegistrationRoutes} from './modules/students/registration.js';
import { registerCampusRoutes } from "./modules/campus/routes.js";
import { registerPortalRoutes } from "./modules/portal/routes.js";
import { registerNewsRoutes } from "./modules/news/routes.js";
import { registerPerformanceRoutes } from "./modules/performance/routes.js";
import { registerOwnershipRoutes } from "./modules/ownership/routes.js";
import { registerFridayQueryRoutes } from "./modules/portal/friday-query.js";
import { registerDocumentRoutes } from "./modules/documents/routes.js";
import { registerMailCampaignRoutes } from "./modules/portal/mail-campaigns.js";
import { registerStudentRoutes } from "./modules/students/routes.js";
import { registerDriveIntakeRoutes } from "./modules/portal/drive-intake.js";
import { createResearch } from "./modules/research/index.js";
import { registerIntelligenceRoutes } from "./modules/intelligence/routes.js";
import { registerCompetencyRoutes } from "./modules/competency/routes.js";
import { registerRankingRoutes } from "./modules/ranking/routes.js";
import { registerCompanyRoutes } from "./modules/company/routes.js";
import { registerCompanyOfficerRoutes } from "./modules/company/officer-routes.js";
import { createStorage } from "./modules/files/storage.js";
import { registerNotificationRoutes } from "./modules/notifications/routes.js";
import { registerOpsRoutes } from "./modules/ops/routes.js";
import { createMetricsReader, sitesPattern } from "./modules/ops/metrics.js";
export { httpError, sameSecret, authVerifier };
export async function buildApp({
  pool,
  env = process.env,
  verify = authVerifier(env),
  logger = true,
  redis,
  studentAi,
  research = createResearch({ env }),
  // Provider clients for platform sync (GitHub, Hugging Face). Tests inject fakes.
  integrations,
  // Private file storage (Supabase Storage). Tests inject a fake.
  storage = createStorage(env),
  // Admin Metrics page reader. Tests inject a fake.
  metricsReader = createMetricsReader({ url: env.METRICS_URL, sites: sitesPattern(env.SUPABASE_URL) }),
  // Placement-Officer News calls OpenRouter with this fetch. Tests inject a fake.
  newsRequest = fetch,
}) {
  if (!env.SERVICE_TOKEN || env.SERVICE_TOKEN.length < 32)
    throw new Error("SERVICE_TOKEN must contain at least 32 characters");
  const app = Fastify({
    logger,
    genReqId: () => randomUUID(),
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 15 * 1024 * 1024,
    requestTimeout: 45000,
    // A socket can be idle while research, AI or document extraction runs.
    // Their bounded work can exceed 10 s; closing it early loses the response.
    connectionTimeout: 100000, // above the web proxy's longest (90 s) AI deadline
    trustProxy: env.TRUST_PROXY === "1" ? 1 : false,
  });
  // Online-now counts for the Metrics page; the role comes from the cached session lookup.
  const presence = createPresence({ redis, roleOf: async (id) => (await resolveSession(pool, id)).role });
  const metrics = createMetrics({ pool, presence });
  await app.register(helmet);
  await app.register(cors, {
    origin: (env.CORS_ORIGINS || "")
      .split(",")
      .map((v) => v.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    methods: ["GET", "POST"],
    allowedHeaders: ["authorization", "content-type", "x-service-token"],
  });
  // Requests from the web server all arrive from its single egress IP. The web
  // server forwards the browser's IP in x-dsu-client-ip together with the
  // service token; only then is that header trusted for per-IP limits.
  const clientIp = (req) => {
    const forwarded = req.headers["x-dsu-client-ip"];
    if (
      typeof forwarded === "string" &&
      forwarded.length <= 64 &&
      /^[0-9a-fA-F:.]+$/.test(forwarded) &&
      sameSecret(req.headers["x-service-token"], env.SERVICE_TOKEN)
    )
      return forwarded;
    return req.ip;
  };
  await app.register(rateLimit, {
    max: Number(env.RATE_LIMIT_USER_MAX || 240),
    timeWindow: "1 minute",
    hook: "preHandler",
    redis,
    // A Redis outage must not fail every request; limits resume when it recovers.
    skipOnError: true,
    keyGenerator: (req) =>
      req.actor ? "user:" + req.actor.id : "ip:" + clientIp(req),
  });
  const ingress = app.createRateLimit({
    max: Number(env.RATE_LIMIT_IP_MAX || 6000),
    timeWindow: "1 minute",
    skipOnError: true,
    keyGenerator: (req) => "ingress:" + clientIp(req),
  });
  app.addHook("onRequest", async (req, reply) => {
    if (req.url.startsWith("/health/") || req.url === "/metrics") return;
    const result = await ingress(req);
    if (result.isExceeded) {
      req.dsuIngressLimited = true;
      reply.header("Retry-After", String(result.ttlInSeconds));
      throw httpError(
        429,
        "INGRESS_LIMIT",
        "Too many requests. Please try again shortly.",
      );
    }
  });
  app.addContentTypeParser(
    "text/csv",
    { parseAs: "string" },
    (_req, body, done) => done(null, body),
  );
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("Cache-Control", "no-store");
    reply.header("X-Request-Id", _req.id);
    return payload;
  });
  app.addHook("onResponse", async (req, reply) => {
    metrics.observe(req, reply);
    app.log.info(
      {
        requestId: req.id,
        method: req.method,
        route: req.routeOptions.url,
        status: reply.statusCode,
        durationMs: reply.elapsedTime,
      },
      "request",
    );
  });
  app.setErrorHandler((error, req, reply) => {
    const pending = isPendingMigration(error);
    const status = pending
      ? 503
      : error instanceof z.ZodError
        ? 400
        : error.statusCode >= 400 && error.statusCode < 600
          ? error.statusCode
          : 500;
    const safeFailure = [
      "AI_NOT_CONFIGURED",
      "AI_UNAVAILABLE",
      "AI_TIMEOUT",
      "AI_OUTPUT_LIMIT",
      "AI_INVALID_RESPONSE",
      "INVALID_GRADING",
      "BLUEPRINT_MISMATCH",
    ].includes(error.code);
    // Deliberate 4xx errors (httpError/databaseError) keep their user-facing
    // code and message. Schema and framework validation errors stay generic.
    const exposed =
      safeFailure || (error.expose === true && status >= 400 && status < 500);
    const code = pending
      ? "DATABASE_UPDATE_PENDING"
      : exposed
        ? error.code
        : status === 400
          ? "VALIDATION_ERROR"
          : status >= 500
            ? "SERVICE_UNAVAILABLE"
            : error.code || "REQUEST_FAILED";
    const message = pending
      ? "The campus database update is pending. Ask an administrator to apply the latest database migrations."
      : exposed
        ? error.message
        : status === 400
          ? "Check the request fields and try again."
          : status >= 500
            ? "Service temporarily unavailable. Please try again."
            : error.message;
    if (pending)
      app.log.error(
        {
          requestId: req.id,
          code: "DATABASE_UPDATE_PENDING",
          pgCode: error.code,
          detail: error.message,
          route: req.routeOptions?.url,
          action:
            "Run `npm run db:migrate` in DSU-Backend, then restart the backend.",
        },
        "database_update_pending",
      );
    else if (status >= 500)
      app.log.error(
        { requestId: req.id, code: error.code || "INTERNAL_ERROR" },
        "request_failed",
      );
    reply.code(status).send({ error: { code, message, requestId: req.id } });
  });
  // Prometheus scrape endpoint: private network only, never through Caddy.
  app.get("/metrics", { config: { rateLimit: false } }, async (req, reply) => {
    if (!metricsAllowed(req)) throw httpError(404, "NOT_FOUND", "Not found.");
    reply.header("Content-Type", metrics.registry.contentType);
    return metrics.registry.metrics();
  });
  app.get("/health/live", { config: { rateLimit: false } }, async () => ({
    status: "ok",
  }));
  app.get(
    "/health/ready",
    { config: { rateLimit: false } },
    async (_req, reply) => {
      try {
        const schema = await schemaStatus(pool);
        if (!schema.ready)
          return reply
            .code(503)
            .send({ status: "unavailable", reason: "database_update_pending" });
        return { status: "ready" };
      } catch {
        return reply.code(503).send({ status: "unavailable" });
      }
    },
  );

  const generate = createStudentAI(pool, env, studentAi, { logger: app.log });
  const registerRoutes = async (api, { requireServiceToken }) => {
    api.addHook("preHandler", async (req) => {
      if (
        requireServiceToken &&
        !sameSecret(req.headers["x-service-token"], env.SERVICE_TOKEN)
      )
        throw httpError(
          401,
          "UNAUTHENTICATED",
          "Backend authentication required.",
        );
      const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
      if (!token || token.length > 8192)
        throw httpError(401, "UNAUTHENTICATED", "Sign in to continue.");
      req.actor = await verify(token);
    });
    // Mark the user as online (at most once a minute; never delays the response).
    api.addHook("onResponse", async (req, reply) => {
      if (req.actor?.id && reply.statusCode < 500) presence.seen(req.actor.id).catch(() => {});
    });
    // Cached identity (/session, student context) is invalidated by writes:
    // a user's own write may change their onboarding state, and writes that
    // grant or revoke roles/memberships affect other users, so they clear all.
    api.addHook("onResponse", async (req) => {
      if (req.method === "GET" || !req.actor) return;
      forgetSession(req.actor.id);
      if (/\/(onboarding|company-requests|company-members|company-invites|company\/invites)(\/|$|\?)/.test(req.url)) {
        clearSessions();
        clearStudentContexts();
      } else forgetStudentContext(req.actor.id);
    });
    // Skills-onboarding gate for browser calls proxied through the web app's
    // /student/api (it marks them with x-dsu-onboarding-gate). Served from the
    // cached /session answer, so it costs no round trip in the common case.
    // Skills resources stay open: they are how onboarding is completed.
    api.addHook("preHandler", async (req) => {
      if (
        req.headers["x-dsu-onboarding-gate"] !== "1" ||
        !req.actor ||
        !/^\/(api\/)?v1\/student\//.test(req.url) ||
        /^\/(api\/)?v1\/student\/skills(\/|\?|$)/.test(req.url)
      )
        return;
      const session = await resolveSession(pool, req.actor.id);
      if (session.onboardingRequired)
        throw httpError(403, "ONBOARDING_REQUIRED", "Complete your skills onboarding first.");
    });
    // Student features switched off by STUDENT_PORTAL_SCOPE answer as unknown.
    api.addHook("onRequest", async (req) => {
      if (studentResourceOff(req.url) || officerToolsOff(req.url)) throw httpError(404, "NOT_FOUND", "This feature is not available.");
    });
    registerIdentityRoutes(api, { pool });
    registerRegistrationRoutes(api, {pool});
    registerCampusRoutes(api, { pool });
    registerPortalRoutes(api, { pool });
    registerNewsRoutes(api, { pool, env, request: newsRequest });
    // Officer outreach log; team performance and weekly reports for the Chief.
    registerPerformanceRoutes(api, { pool, env, request: newsRequest });
    registerOwnershipRoutes(api, { pool });
    registerFridayQueryRoutes(api, { pool });
    registerDocumentRoutes(api, { pool, env });
    registerMailCampaignRoutes(api, { pool });
    registerStudentRoutes(api, { pool, generate, env, research, storage });
    registerDriveIntakeRoutes(api, { pool });
    registerOfficerTools(api, { pool, env, generate });
    registerIntelligenceRoutes(api, { pool, env, generate, integrations });
    registerRankingRoutes(api, { pool });
    registerCompanyRoutes(api, { pool, storage });
    registerCompanyOfficerRoutes(api, { pool });
    registerNotificationRoutes(api, { pool });
    // Company FRIDAY was removed from the company portal (2026-12-11); its routes are not registered.
    registerOpsRoutes(api, { pool, metrics: metricsReader });
    registerCompetencyRoutes(api, { pool, env, generate });
  };
  await app.register(registerRoutes, {
    prefix: "/v1",
    requireServiceToken: true,
  });
  await app.register(registerRoutes, {
    prefix: "/api/v1",
    requireServiceToken: false,
  });
  app.addHook("onClose", async () => {
    await Promise.resolve(research?.close?.()).catch(() => {});
    await pool.end();
  });
  return app;
}
