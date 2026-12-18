import test from "node:test";
import assert from "node:assert/strict";
import { createPresence } from "../src/platform/http/presence.js";

// A minimal stand-in for the Valkey sorted-set commands presence uses.
function fakeRedis() {
  const sets = new Map(), calls = [];
  const set = (k) => sets.get(k) ?? sets.set(k, new Map()).get(k);
  return {
    calls,
    async zadd(k, score, id) { calls.push("zadd"); set(k).set(id, score); },
    async zremrangebyscore(k, min, max) { for (const [id, s] of set(k)) if (s >= min && s <= max) set(k).delete(id); },
    async zcard(k) { return set(k).size; },
  };
}

test("online counts by role, marked at most once a minute, gone after 5 minutes", async () => {
  let t = 1_000_000;
  const roles = { s1: "student", s2: "student", o1: "placement_officer", c1: "company" };
  const redis = fakeRedis();
  let lookups = 0;
  const presence = createPresence({ redis, now: () => t, roleOf: async (id) => (lookups++, roles[id]) });
  for (const id of ["s1", "s1", "s1", "s2", "o1", "c1"]) await presence.seen(id);
  assert.deepEqual(await presence.counts(), { student: 2, officer: 1 }, "companies are not counted");
  assert.equal(redis.calls.length, 3, "repeat requests within a minute write nothing");
  assert.equal(lookups, 4);
  t += 4 * 60_000;
  await presence.seen("s1"); // still active
  t += 2 * 60_000;
  assert.deepEqual(await presence.counts(), { student: 1, officer: 0 }, "s2 and o1 idle for 6 minutes");
});

test("without Valkey the counts are kept in memory", async () => {
  let t = 0;
  const presence = createPresence({ now: () => t, roleOf: async () => "student" });
  await presence.seen("a");
  await presence.seen("b");
  assert.deepEqual(await presence.counts(), { student: 2, officer: 0 });
  t += 5 * 60_000 + 1;
  assert.deepEqual(await presence.counts(), { student: 0, officer: 0 });
});
