// Makes one News report each IST morning. Every API instance runs this check;
// the unique daily row in placement.news_reports lets only one of them start it.
import { startDaily } from "./service.js";

const CHECK_MS = 10 * 60 * 1000;

export function istHour(date = new Date()) {
  return Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(date));
}

export function createNewsScheduler({ pool, env, request = fetch }) {
  const hour = Number(env.NEWS_DAILY_HOUR ?? 7);
  let timer = null;
  let running = null;
  const tick = async () => {
    if (running || istHour() < hour) return;
    try {
      running = startDaily(pool, { env, request }).then((started) => started?.done);
      await running;
    } catch (error) {
      console.error(JSON.stringify({ event: "news_schedule_failed", code: error?.code }));
    } finally {
      running = null;
    }
  };
  return {
    start() {
      // A short random delay keeps the API instances from checking at the same moment.
      setTimeout(() => void tick(), 30000 + Math.random() * 30000).unref();
      timer = setInterval(() => void tick(), CHECK_MS);
      timer.unref();
    },
    async stop() {
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}
