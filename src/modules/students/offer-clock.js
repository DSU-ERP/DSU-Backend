// Expires offers that were not answered by their reply-by date. Every API
// instance runs this; placement.expire_offers takes the placement write lock,
// so two instances never expire the same offer twice.
import { isPendingMigration } from "../../platform/http/errors.js";
import { workerTransaction } from "../intelligence/sync.js";

const CHECK_MS = 10 * 60 * 1000;

export function createOfferClock({ pool, log = (e) => console.log(JSON.stringify(e)) }) {
  let timer = null;
  let running = null;
  const tick = async () => {
    if (running) return 0;
    try {
      running = workerTransaction(pool, async (client) => (await client.query("SELECT placement.expire_offers() AS n")).rows[0].n);
      const expired = await running;
      if (expired) log({ event: "offers_expired", count: expired });
      return expired;
    } catch (error) {
      if (!isPendingMigration(error)) log({ event: "offer_expiry_failed", code: error?.code || "OFFER_EXPIRY_FAILED" });
      return 0;
    } finally {
      running = null;
    }
  };
  return {
    tick,
    start() {
      setTimeout(() => void tick(), 60000 + Math.random() * 60000).unref();
      timer = setInterval(() => void tick(), CHECK_MS);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
