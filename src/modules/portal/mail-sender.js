// Sends confirmed bulk emails, one message per student, through the mail
// relay (deploy/mailrelay). The database decides what is due and enforces the
// caps across every API instance (placement.mail_claim); this loop only
// delivers and records each outcome. Off unless SMTP_HOST and SMTP_FROM are set.
import nodemailer from "nodemailer";
import { isPendingMigration } from "../../platform/http/errors.js";
import { isPrivateDatabaseHost } from "../../platform/database/private-host.js";
import { workerTransaction } from "../intelligence/sync.js";

const INTERVAL_MS = 15000;
const BATCH = 6;
export const FOOTER =
  "\n\n--\nSent by the DSU Placement Cell through the DSU ERP. Please contact the placement office for any questions.";

const address = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function mailSettings(env = {}) {
  const host = env.SMTP_HOST?.trim();
  const sender = (env.SMTP_FROM || "").trim();
  if (!host || !address.test(sender)) return null;
  const internal = !host.includes(".") || isPrivateDatabaseHost(host);
  const user = (env.SMTP_USER || "").trim();
  const pass = env.SMTP_APP_PASSWORD || "";
  if (!internal && (!user || !pass)) return null;
  const name = (env.SMTP_FROM_NAME || "DSU Placement Cell").replace(/["<>\r\n]/g, "").trim().slice(0, 80);
  return {
    transport: {
      host,
      port: Number(env.SMTP_PORT || (internal ? 2525 : 587)),
      secure: false,
      requireTLS: !internal,
      ...(internal ? { ignoreTLS: true } : { auth: { user, pass } }),
      tls: { rejectUnauthorized: true },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 30000,
      disableFileAccess: true,
      disableUrlAccess: true,
    },
    from: { name, address: sender },
    domain: sender.split("@")[1],
    perMinute: Math.min(60, Math.max(1, Number(env.MAIL_CAMPAIGN_PER_MINUTE) || 18)),
    perDay: Math.min(5000, Math.max(1, Number(env.MAIL_CAMPAIGN_DAILY_LIMIT) || 700)),
  };
}

/** What a send error means for the recipient (see placement.mail_result). */
export function classify(error) {
  const code = Number(error?.responseCode) || 0;
  // The relay answers 452 when every provider is at its daily limit.
  if (code === 452) return { outcome: "deferred", delay: "30 minutes", pauseMs: 30 * 60e3 };
  if (code >= 500 && code < 600) return { outcome: "failed", delay: "5 minutes", pauseMs: 0 };
  if (code >= 400) return { outcome: "retry", delay: "10 minutes", pauseMs: 0 };
  // No SMTP answer at all: the relay is unreachable. Retry and back off.
  return { outcome: "retry", delay: "10 minutes", pauseMs: 2 * 60e3 };
}

export function createMailSender({ pool, env = {}, log = (e) => console.log(JSON.stringify(e)), now = Date.now, transport } = {}) {
  const settings = mailSettings(env);
  if (!settings) return null;
  const mailer = transport ?? nodemailer.createTransport(settings.transport);
  let timer = null;
  let running = false;
  let busy = false;
  let pausedUntil = 0;

  const record = (r, outcome, message, delay = "5 minutes") =>
    workerTransaction(pool, (client) =>
      client.query("SELECT placement.mail_result($1,$2,$3,$4,$5::interval)", [r.campaign_id, r.student_id, outcome, message, delay]),
    );

  async function step() {
    if (busy || now() < pausedUntil) return 0;
    busy = true;
    let sent = 0;
    try {
      const due = await workerTransaction(pool, async (client) =>
        (await client.query("SELECT * FROM placement.mail_claim($1,$2,$3)", [BATCH, settings.perMinute, settings.perDay])).rows,
      );
      for (const r of due) {
        if (now() < pausedUntil) {
          await record(r, "deferred", "Sending paused; will retry.", "2 minutes");
          continue;
        }
        try {
          const info = await mailer.sendMail({
            from: settings.from,
            to: r.email,
            subject: r.subject,
            text: r.body + FOOTER,
            messageId: `<campaign-${r.campaign_id}-${r.student_id}@${settings.domain}>`,
            headers: { "Auto-Submitted": "auto-generated", Precedence: "bulk" },
          });
          if (!info.accepted?.length) throw Object.assign(new Error("Not accepted"), { responseCode: 450 });
          await record(r, "sent", null);
          sent++;
        } catch (error) {
          const { outcome, delay, pauseMs } = classify(error);
          if (pauseMs) pausedUntil = now() + pauseMs;
          log({ event: "mail_campaign_send_failed", outcome, code: error?.responseCode || error?.code || "SEND_FAILED" });
          await record(r, outcome, String(error?.response || error?.message || "Send failed").slice(0, 300), delay);
        }
      }
      if (due.length) log({ event: "mail_campaign_batch", claimed: due.length, sent });
      return due.length;
    } catch (error) {
      if (!isPendingMigration(error)) log({ event: "mail_campaign_error", code: error?.code || "MAIL_CAMPAIGN_ERROR" });
      return 0;
    } finally {
      busy = false;
    }
  }

  const loop = async () => {
    const claimed = await step();
    if (running) {
      // Keep going straight away while a batch was full; otherwise wait.
      timer = setTimeout(loop, claimed >= BATCH ? 1000 : INTERVAL_MS);
      timer.unref?.();
    }
  };

  return {
    step,
    start() {
      if (running) return;
      running = true;
      timer = setTimeout(loop, 5000);
      timer.unref?.();
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      for (let i = 0; busy && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    },
  };
}
