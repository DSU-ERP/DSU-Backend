// News inbox: company emails forwarded to NEWS_INBOX_ADDRESS (for example
// erpdsu+openings@gmail.com) become openings that wait for an officer to
// approve them. The mailbox is opened read-only and only messages sent to
// that address are read; nothing is marked, moved or deleted. Each email is
// read once (placement.news_inbox remembers its Message-ID). Every 15
// minutes, on one API instance at a time (lease in placement.news_jobs).
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { plainText } from "../research/web-search.js";
import { extractOpenings, htmlText, TEXT_LIMIT } from "./extract.js";
import { saveOpenings } from "./service.js";

const CHECK_MS = 15 * 60 * 1000;
const LEASE_MINUTES = 10;
const LOOKBACK_DAYS = 14;
// Emails read per check; the rest wait for the next check.
const PER_CHECK = 10;

export function inboxSettings(env = {}) {
  const address = env.NEWS_INBOX_ADDRESS?.trim();
  const user = env.NEWS_INBOX_USER?.trim();
  const pass = env.NEWS_INBOX_PASSWORD;
  if (!address || !user || !pass || !env.OPENROUTER_API_KEY) return null;
  return { address, user, pass, host: env.NEWS_INBOX_HOST?.trim() || "imap.gmail.com" };
}

/** The text an email gives the AI model: subject, sender and body. */
export function emailText(parsed) {
  const body = parsed.text?.trim() || (parsed.html ? htmlText(parsed.html, "https://mail.invalid/").text : "");
  return `Subject: ${plainText(parsed.subject || "", 300)}\nFrom: ${plainText(parsed.from?.text || "", 300)}\n\n${body}`.slice(0, TEXT_LIMIT);
}

async function lease(pool) {
  const { rows } = await pool.query(
    `INSERT INTO placement.news_jobs(name, leased_until) VALUES ('inbox', now() + make_interval(mins => $1))
     ON CONFLICT (name) DO UPDATE SET leased_until = EXCLUDED.leased_until
       WHERE placement.news_jobs.leased_until IS NULL OR placement.news_jobs.leased_until < now()
     RETURNING name`,
    [LEASE_MINUTES],
  );
  return rows.length > 0;
}

/**
 * One check of the inbox. `connect` opens the mailbox (tests pass a fake).
 * Returns { read, openings } or null when another instance holds the lease.
 */
export async function checkInbox(pool, { env, request = fetch, connect, log = () => {} }) {
  const settings = inboxSettings(env);
  if (!settings || !(await lease(pool))) return null;
  let read = 0, saved = 0, error = null;
  let client = null;
  try {
    client = await (connect ?? defaultConnect)(settings);
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000);
    const uids = (await client.search({ to: settings.address, since })) || [];
    const recent = uids.slice(-100);
    const known = new Set();
    const envelopes = [];
    for await (const m of client.fetch(recent, { envelope: true }, { uid: true })) envelopes.push({ uid: m.uid, id: m.envelope?.messageId || `uid:${m.uid}` });
    if (envelopes.length) {
      const { rows } = await pool.query("SELECT message_id FROM placement.news_inbox WHERE message_id = ANY($1::text[])", [envelopes.map((e) => e.id.slice(0, 300))]);
      for (const r of rows) known.add(r.message_id);
    }
    for (const { uid, id } of envelopes.filter((e) => !known.has(e.id.slice(0, 300))).slice(0, PER_CHECK)) {
      const messageId = id.slice(0, 300);
      let subject = null, sender = null, received = null, count = 0, failure = null;
      try {
        const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
        const parsed = await simpleParser(message.source, { skipImageLinks: true, skipTextToHtml: true });
        subject = plainText(parsed.subject || "", 300) || null;
        sender = plainText(parsed.from?.text || "", 300) || null;
        received = parsed.date ?? null;
        const items = await extractOpenings({ env, request, text: emailText(parsed) });
        count = await saveOpenings(pool, items, { source: "email", pending: true, origin: [subject, sender].filter(Boolean).join(" · ").slice(0, 300) });
        saved += count;
      } catch (e) {
        failure = String(e?.message || "The email could not be read.").slice(0, 300);
      }
      read++;
      await pool.query(
        `INSERT INTO placement.news_inbox(message_id, subject, sender, received_at, openings, error) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (message_id) DO NOTHING`,
        [messageId, subject, sender, received, count, failure],
      );
    }
  } catch (e) {
    error = String(e?.message || "The inbox could not be read.").slice(0, 300);
    log({ event: "news_inbox_failed", message: error });
  } finally {
    await client?.logout().catch(() => {});
    await pool
      .query("UPDATE placement.news_jobs SET leased_until=NULL, last_run_at=now(), last_error=$1 WHERE name='inbox'", [error])
      .catch(() => {});
  }
  if (read) log({ event: "news_inbox_checked", read, openings: saved });
  return { read, openings: saved };
}

async function defaultConnect(settings) {
  const client = new ImapFlow({
    host: settings.host, port: 993, secure: true, auth: { user: settings.user, pass: settings.pass },
    logger: false, socketTimeout: 60000, tls: { rejectUnauthorized: true },
  });
  await client.connect();
  await client.mailboxOpen("INBOX", { readOnly: true });
  return client;
}

/** Checks the inbox every 15 minutes. Off (null) unless the NEWS_INBOX_* settings are set. */
export function createNewsInbox({ pool, env, request = fetch, log = (e) => console.log(JSON.stringify(e)) }) {
  if (!inboxSettings(env)) return null;
  let timer = null;
  let running = null;
  const tick = async () => {
    if (running) return;
    running = checkInbox(pool, { env, request, log }).catch((e) => log({ event: "news_inbox_failed", message: String(e?.message || e).slice(0, 200) }));
    await running;
    running = null;
  };
  return {
    start() {
      setTimeout(() => void tick(), 60000 + Math.random() * 60000).unref();
      timer = setInterval(() => void tick(), CHECK_MS);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
