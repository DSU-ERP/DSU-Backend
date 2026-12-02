import test from "node:test";
import assert from "node:assert/strict";
import { readEnv } from "../src/config/env.js";
const valid = { DATABASE_URL: "postgresql://dsu_api:secret@localhost/erp", SUPABASE_URL: "https://test.supabase.co", SUPABASE_PUBLISHABLE_KEY: "test", SERVICE_TOKEN: "x".repeat(32) };
test("runtime config validates production dependencies without exposing credentials", () => {
  assert.equal(readEnv(valid).PORT, 4000);
  assert.equal(readEnv(valid).DATABASE_POOL_MAX, 5);
  assert.throws(() => readEnv({ ...valid, NODE_ENV: "production" }), /RATE_LIMIT_MODE/);
  assert.throws(() => readEnv({ ...valid, DATABASE_POOL_MAX: "0" }), /DATABASE_POOL_MAX/);
  assert.throws(() => readEnv({ ...valid, CORS_ORIGINS: "*" }), /CORS_ORIGINS/);
  try { readEnv({ ...valid, DATABASE_URL: "credential-that-must-not-leak" }); }
  catch (error) { assert.ok(!error.message.includes("credential-that-must-not-leak")); }
  assert.equal(readEnv({ ...valid, NODE_ENV: "production", ASSESSMENT_CODE_SECRET:"c".repeat(32), RATE_LIMIT_MODE: "redis", REDIS_URL: "redis://localhost:6379" }).NODE_ENV, "production");
});
test("production allows plain database connections only on this machine or a private network", () => {
  const prod = { ...valid, NODE_ENV: "production", ASSESSMENT_CODE_SECRET: "c".repeat(32), RATE_LIMIT_MODE: "redis", REDIS_URL: "redis://valkey:6379", DATABASE_SSL: "false" };
  const at = (host) => ({ ...prod, DATABASE_URL: `postgresql://dsu_api:secret@${host}:6432/dsu` });
  for (const host of ["172.30.0.1", "127.0.0.1", "localhost", "10.0.0.5", "192.168.1.2", "[::1]"])
    assert.equal(readEnv(at(host)).DATABASE_SSL, "false", host);
  for (const host of ["db.example.supabase.co", "8.8.8.8", "172.32.0.1", "postgres"])
    assert.throws(() => readEnv(at(host)), /DATABASE_SSL/, host);
});
test("isPrivateDatabaseHost accepts only loopback and RFC 1918 addresses", async () => {
  const { isPrivateDatabaseHost } = await import("../src/platform/database/private-host.js");
  for (const host of ["localhost", "127.0.0.1", "[::1]", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1"])
    assert.equal(isPrivateDatabaseHost(host), true, host);
  for (const host of ["", "example.com", "172.15.0.1", "172.32.0.1", "11.0.0.1", "192.169.0.1", "::2", "fd00::1"])
    assert.equal(isPrivateDatabaseHost(host), false, host);
});
