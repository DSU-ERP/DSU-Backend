import { buildApp } from "./app.js";
import { createPool } from "./integrations/supabase/db.js";
import { readEnv } from "./config/env.js";
import { schemaStatus } from "./platform/database/readiness.js";
import Redis from "ioredis";
import { createSyncWorker } from "./modules/intelligence/worker.js";
import { createMailSender } from "./modules/portal/mail-sender.js";
import { createNewsScheduler } from "./modules/news/scheduler.js";
import { createNewsInbox } from "./modules/news/inbox.js";
import { createTeamReportScheduler } from "./modules/performance/reports.js";
import { createDocumentScheduler } from "./modules/documents/scheduler.js";
import { createOfferClock } from "./modules/students/offer-clock.js";
let pool, workerPool, redis, app, worker, news, mailer, inbox, teamReports, documents, offers;
try {
  const env = readEnv();
  pool = createPool(env.DATABASE_URL, env);
  if (env.RATE_LIMIT_MODE === "redis") {
    redis = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 5000,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      retryStrategy: (times) => Math.min(times * 250, 2000),
    });
    redis.on("error", () =>
      console.error(JSON.stringify({ event: "redis_unavailable" })),
    );
    await redis.connect();
    await redis.ping();
  }
  const { rows } = await pool.query(
    "SELECT current_user AS name,rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user",
  );
  if (rows[0]?.name !== "dsu_api" || rows[0].rolsuper || rows[0].rolbypassrls)
    throw Error("Runtime must use the restricted dsu_api role");
  try {
    const schema = await schemaStatus(pool);
    if (!schema.ready)
      console.error(
        JSON.stringify({
          event: "database_update_pending",
          missing: schema.missing,
          action:
            "Run `npm run db:migrate` in DSU-Backend with the operator connection, then restart this server.",
        }),
      );
  } catch {
    console.error(JSON.stringify({ event: "database_schema_check_failed" }));
  }
  app = await buildApp({
    pool,
    redis,
    env,
    logger: {
      level: env.LOG_LEVEL,
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "req.headers.x-service-token",
      ],
    },
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 25000);
    deadline.unref();
    try {
      // Let in-flight sync jobs finish (bounded) before the pool closes.
      await news?.stop();
      await inbox?.stop();
      await teamReports?.stop();
      await documents?.stop();
      await offers?.stop();
      await mailer?.stop();
      await worker?.stop();
      await workerPool?.end();
      await app.close();
      if (redis) await redis.quit();
    } finally {
      clearTimeout(deadline);
    }
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
  await app.listen({ port: env.PORT, host: env.HOST });
  // Placement-Officer News: one AI report each IST morning. Off with NEWS_SCHEDULER=off.
  if (env.NEWS_SCHEDULER !== "off" && env.NODE_ENV !== "test" && env.OPENROUTER_API_KEY) {
    news = createNewsScheduler({ pool, env });
    news.start();
    // Company emails forwarded to the News inbox: off unless NEWS_INBOX_* are set.
    inbox = createNewsInbox({ pool, env });
    inbox?.start();
  }
  // Weekly team report for the Chief Placement Officer. Off with TEAM_REPORTS=off.
  if (env.TEAM_REPORTS !== "off" && env.NODE_ENV !== "test") {
    teamReports = createTeamReportScheduler({ pool, env });
    teamReports.start();
  }
  // Daily and weekly placement updates (PDF/PowerPoint/Excel). Off with DOCUMENT_SCHEDULE=off.
  if (env.DOCUMENT_SCHEDULE !== "off" && env.NODE_ENV !== "test") {
    documents = createDocumentScheduler({ pool, env });
    documents.start();
  }
  // Offers not answered by their reply-by date expire. Off with OFFER_EXPIRY=off.
  if (env.OFFER_EXPIRY !== "off" && env.NODE_ENV !== "test") {
    offers = createOfferClock({ pool });
    offers.start();
  }
  // Platform sync worker (GitHub, Hugging Face). Off with SYNC_WORKER=off.
  if (env.SYNC_WORKER !== "off" && env.NODE_ENV !== "test") {
    // The worker gets its own small pool so sync bursts and ranking batches
    // never take connections that API requests are waiting for.
    workerPool = createPool(env.DATABASE_URL, {
      ...env,
      DATABASE_POOL_MAX: String(Math.min(2, Number(env.DATABASE_POOL_MAX) || 2)),
      DATABASE_CONNECTION_TIMEOUT_MS: "30000",
    });
    worker = createSyncWorker({ pool: workerPool, env });
    worker.start();
    // Bulk email (FRIDAY): off unless SMTP_HOST and SMTP_FROM are set.
    mailer = createMailSender({ pool: workerPool, env });
    mailer?.start();
  }
} catch (error) {
  console.error(
    JSON.stringify({
      event: "startup_failed",
      code: error.code || "CONFIGURATION_OR_DATABASE_ERROR",
      // Credentials embedded in connection strings are removed before logging.
      message: String(error.message || "")
        .replace(/\/\/[^/\s@]*@/g, "//***@")
        .slice(0, 300),
    }),
  );
  await mailer?.stop().catch(() => {});
  await worker?.stop().catch(() => {});
  await workerPool?.end().catch(() => {});
  if (app) await app.close();
  else if (pool) await pool.end();
  redis?.disconnect();
  process.exitCode = 1;
}
