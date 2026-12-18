// Who is online now, for the admin Metrics page. Counts only, never who.
//
// After a signed-in request, the user is marked as seen under their role, at
// most once a minute per user (so an active user costs one small write a
// minute). "Online" = seen in the last 5 minutes. With Valkey (production) the
// marks are shared by every API instance; without it they are kept in memory.
const WINDOW_MS = 5 * 60_000;
const THROTTLE_MS = 60_000;
export const PRESENCE_ROLES = { student: "student", placement_officer: "officer" };

export function createPresence({ redis, roleOf, now = () => Date.now() } = {}) {
  const lastMark = new Map(); // user id -> when this instance last marked them
  const local = { student: new Map(), officer: new Map() }; // fallback without Valkey

  async function seen(userId) {
    const t = now();
    const last = lastMark.get(userId);
    if (!userId || (last !== undefined && t - last < THROTTLE_MS)) return;
    lastMark.set(userId, t);
    if (lastMark.size > 50_000) for (const [id, at] of lastMark) if (t - at > WINDOW_MS) lastMark.delete(id);
    const role = PRESENCE_ROLES[await roleOf(userId)];
    if (!role) return;
    if (redis) await redis.zadd(`dsu:online:${role}`, t, userId);
    else local[role].set(userId, t);
  }

  async function counts() {
    const since = now() - WINDOW_MS, result = {};
    for (const role of Object.values(PRESENCE_ROLES)) {
      if (redis) {
        await redis.zremrangebyscore(`dsu:online:${role}`, 0, since);
        result[role] = await redis.zcard(`dsu:online:${role}`);
      } else {
        for (const [id, at] of local[role]) if (at < since) local[role].delete(id);
        result[role] = local[role].size;
      }
    }
    return result;
  }
  return { seen, counts };
}
