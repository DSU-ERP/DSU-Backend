// DSU mail relay: one internal SMTP server that every app sends through
// (GoTrue login emails, FRIDAY, company invitations). It forwards each message
// to the first provider that still has quota today and fails over on errors:
//   1. Gmail  (sender stays erpdsu@gmail.com)        GMAIL_DAILY_LIMIT, default 500
//   2. Brevo  (Brevo rewrites a gmail.com sender)    BREVO_DAILY_LIMIT, default 300
// Daily counts live in Valkey so restarts never reset them. Listens only on
// the private Docker network; no port is published.
import { SMTPServer } from "smtp-server";
import nodemailer from "nodemailer";
import Redis from "ioredis";
import http from "node:http";
import { isIP } from "node:net";

const env = process.env;
const log = (event, fields = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
const day = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST calendar day

function provider(name, prefix, defaults) {
  const host = env[`${prefix}_HOST`] || defaults.host;
  const user = env[`${prefix}_USER`];
  const pass = env[`${prefix}_PASS`];
  if (!user || !pass) return null;
  return {
    name,
    limit: Number(env[`${prefix}_DAILY_LIMIT`] || defaults.limit),
    transport: nodemailer.createTransport({
      host, port: Number(env[`${prefix}_PORT`] || 587), secure: false, requireTLS: true,
      auth: { user, pass }, tls: { rejectUnauthorized: true },
      connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 30000,
    }),
  };
}
const providers = [
  provider("gmail", "GMAIL", { host: "smtp.gmail.com", limit: 500 }),
  provider("brevo", "BREVO", { host: "smtp-relay.brevo.com", limit: 300 }),
].filter(Boolean);
if (!providers.length) throw new Error("No mail provider configured (GMAIL_* and/or BREVO_*).");

const redis = new Redis(env.REDIS_URL || "redis://valkey:6379", { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: true });
redis.on("error", () => {});
await redis.connect().catch(() => log("valkey_unavailable"));
const memory = new Map(); // fallback when Valkey is briefly unavailable
const key = (p, kind = "sent") => `mail:${kind}:${p.name}:${day()}`;
async function count(p, kind = "sent") {
  try { return Number((await redis.get(key(p, kind))) || 0); } catch { return memory.get(key(p, kind)) || 0; }
}
async function bump(p, kind = "sent") {
  const k = key(p, kind);
  memory.set(k, (memory.get(k) || 0) + 1);
  try { await redis.multi().incr(k).expire(k, 3 * 86400).exec(); } catch {}
}
// A provider that reports its daily quota is used up is skipped for the rest of the day.
async function exhausted(p) {
  try { return (await redis.get(key(p, "exhausted"))) === "1"; } catch { return memory.get(key(p, "exhausted")) === 1; }
}
async function markExhausted(p) {
  memory.set(key(p, "exhausted"), 1);
  try { await redis.set(key(p, "exhausted"), "1", "EX", 2 * 86400); } catch {}
}
const quotaError = (e) => /5\.4\.5|4\.7\.28|quota|limit exceeded|daily user sending|too many/i.test(`${e?.response || ""} ${e?.message || ""}`);

const privateAddress = (ip) => {
  const a = String(ip || "").replace(/^::ffff:/, "");
  if (a === "127.0.0.1" || a === "::1") return true;
  if (isIP(a) !== 4) return false;
  const [x, y] = a.split(".").map(Number);
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168);
};

async function deliver(raw, envelope) {
  const tried = [];
  for (const p of providers) {
    if (await exhausted(p)) { tried.push(`${p.name}:exhausted`); continue; }
    if ((await count(p)) >= p.limit) { tried.push(`${p.name}:daily-limit`); continue; }
    try {
      const info = await p.transport.sendMail({ envelope, raw });
      if (!info.accepted?.length) throw Object.assign(new Error("not accepted"), { response: info.response });
      await bump(p);
      log("sent", { provider: p.name, recipients: envelope.to.length, fallbackFrom: tried.length ? tried : undefined });
      return p.name;
    } catch (e) {
      await bump(p, "failed");
      if (quotaError(e)) await markExhausted(p);
      tried.push(`${p.name}:${quotaError(e) ? "quota" : "error"}`);
      log("provider_failed", { provider: p.name, code: e?.responseCode, quota: quotaError(e), message: String(e?.message || "").slice(0, 160) });
    }
  }
  log("undelivered", { tried });
  const err = new Error("All mail providers are at their daily limit or unavailable. Try again later.");
  err.responseCode = 452; // temporary: senders may retry later
  throw err;
}

const server = new SMTPServer({
  name: "dsu-mailrelay",
  banner: "DSU mail relay",
  disabledCommands: ["STARTTLS"], // private network only
  authOptional: true,
  hideSTARTTLS: true,
  size: 15 * 1024 * 1024,
  logger: false,
  onConnect(session, cb) {
    if (!privateAddress(session.remoteAddress)) return cb(Object.assign(new Error("Not allowed"), { responseCode: 554 }));
    cb();
  },
  onAuth(_auth, _session, cb) { cb(null, { user: "internal" }); }, // accepted from private senders only
  onData(stream, session, cb) {
    const chunks = [];
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", async () => {
      if (stream.sizeExceeded) return cb(Object.assign(new Error("Message too large"), { responseCode: 552 }));
      const envelope = { from: session.envelope.mailFrom?.address || env.MAIL_FROM, to: session.envelope.rcptTo.map((r) => r.address) };
      try {
        const via = await deliver(Buffer.concat(chunks), envelope);
        cb(null, `Queued via ${via}`);
      } catch (e) {
        cb(e);
      }
    });
  },
});
server.on("error", (e) => log("smtp_error", { message: String(e?.message || "").slice(0, 160) }));
server.listen(Number(env.PORT || 2525), "0.0.0.0", () => log("listening", { providers: providers.map((p) => `${p.name}(${p.limit}/day)`) }));

// Prometheus metrics for the admin Metrics page (private network only).
http.createServer(async (req, res) => {
  if (req.url === "/health") return res.end("ok");
  if (req.url !== "/metrics" || !privateAddress(req.socket.remoteAddress)) { res.statusCode = 404; return res.end(); }
  const lines = [
    "# HELP dsu_mail_sent_today Emails sent today (IST) per provider.", "# TYPE dsu_mail_sent_today gauge",
    "# HELP dsu_mail_failed_today Failed delivery attempts today per provider.", "# TYPE dsu_mail_failed_today gauge",
    "# HELP dsu_mail_daily_limit Daily sending limit per provider.", "# TYPE dsu_mail_daily_limit gauge",
    "# HELP dsu_mail_exhausted 1 when the provider reported its quota is used up today.", "# TYPE dsu_mail_exhausted gauge",
  ];
  for (const p of providers) {
    const l = `{provider="${p.name}"}`;
    lines.push(`dsu_mail_sent_today${l} ${await count(p)}`, `dsu_mail_failed_today${l} ${await count(p, "failed")}`,
      `dsu_mail_daily_limit${l} ${p.limit}`, `dsu_mail_exhausted${l} ${(await exhausted(p)) ? 1 : 0}`);
  }
  res.setHeader("Content-Type", "text/plain; version=0.0.4");
  res.end(lines.join("\n") + "\n");
}).listen(9101, "0.0.0.0");

for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, () => server.close(() => { redis.disconnect(); process.exit(0); }));
