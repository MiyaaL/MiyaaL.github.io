"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const keepalive = require("../scripts/supabase-keepalive.js");

const SAMPLE_CONFIG = {
  supabaseUrl: "https://buawzvkuirytticsxigm.supabase.co",
  publishableKey: "sb_publishable_test_key"
};

test("readPlanConfig parses Supabase URL and publishable key from _config.yml", () => {
  const parsed = keepalive.readPlanConfig();
  assert.match(parsed.supabaseUrl, /^https:\/\/[a-z0-9-]+\.supabase\.co$/);
  assert.ok(parsed.publishableKey.length > 0);
  assert.strictEqual(keepalive.projectRefFromUrl(parsed.supabaseUrl).length > 0, true);
});

test("active project succeeds with a single PostgREST read and needs no access token", async () => {
  const calls = [];
  const result = await keepalive.runKeepAlive({
    config: SAMPLE_CONFIG,
    env: {},
    log: () => {},
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers });
      return { ok: true, status: 200, text: async () => "[]" };
    }
  });
  assert.strictEqual(result.action, "active");
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /\/rest\/v1\/fitness_plan_public\?/);
  assert.strictEqual(calls[0].headers.apikey, SAMPLE_CONFIG.publishableKey);
  assert.strictEqual(calls[0].headers.Authorization, "Bearer " + SAMPLE_CONFIG.publishableKey);
});

test("paused project without SUPABASE_ACCESS_TOKEN fails with setup and dashboard guidance", async () => {
  await assert.rejects(
    keepalive.runKeepAlive({
      config: SAMPLE_CONFIG,
      env: {},
      log: () => {},
      fetch: async () => ({ ok: false, status: 540, text: async () => "Project is paused" })
    }),
    (error) => /SUPABASE_ACCESS_TOKEN/.test(error.message) &&
      /https:\/\/supabase\.com\/dashboard\/project\/buawzvkuirytticsxigm/.test(error.message)
  );
});

test("paused project with SUPABASE_ACCESS_TOKEN triggers Management API restore and waits until healthy", async () => {
  const calls = [];
  let pingCount = 0;
  const result = await keepalive.runKeepAlive({
    config: SAMPLE_CONFIG,
    env: { SUPABASE_ACCESS_TOKEN: "sbp_test_token" },
    log: () => {},
    sleep: async () => {},
    pollIntervalMs: 0,
    maxWaitMs: 5000,
    fetch: async (url, init) => {
      calls.push({ url, method: init.method });
      if (url.includes("/rest/v1/fitness_plan_public")) {
        pingCount += 1;
        if (pingCount === 1) throw new Error("fetch failed");
        if (pingCount === 2) return { ok: false, status: 540, text: async () => "starting" };
        return { ok: true, status: 200, text: async () => '[{"plan_key":"fitness"}]' };
      }
      if (url === "https://api.supabase.com/v1/projects/buawzvkuirytticsxigm" && init.method === "GET") {
        assert.strictEqual(init.headers.Authorization, "Bearer sbp_test_token");
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: "INACTIVE" }) };
      }
      if (url === "https://api.supabase.com/v1/projects/buawzvkuirytticsxigm/restore" && init.method === "POST") {
        return { ok: true, status: 200, text: async () => "{}" };
      }
      throw new Error("Unexpected request: " + url);
    }
  });
  assert.strictEqual(result.action, "resumed");
  assert.strictEqual(result.attempts, 2);
  assert.deepStrictEqual(
    calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
    [
      "GET /rest/v1/fitness_plan_public",
      "GET /v1/projects/buawzvkuirytticsxigm",
      "POST /v1/projects/buawzvkuirytticsxigm/restore",
      "GET /rest/v1/fitness_plan_public",
      "GET /rest/v1/fitness_plan_public"
    ]
  );
});

test("already-restoring project waits without sending a duplicate restore request", async () => {
  const calls = [];
  let pingCount = 0;
  const result = await keepalive.runKeepAlive({
    config: SAMPLE_CONFIG,
    env: { SUPABASE_ACCESS_TOKEN: "sbp_test_token" },
    log: () => {},
    sleep: async () => {},
    pollIntervalMs: 0,
    maxWaitMs: 5000,
    fetch: async (url, init) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      if (url.includes("/rest/v1/fitness_plan_public")) {
        pingCount += 1;
        return pingCount === 1
          ? { ok: false, status: 540, text: async () => "restoring" }
          : { ok: true, status: 200, text: async () => "[]" };
      }
      if (url.endsWith("/v1/projects/buawzvkuirytticsxigm")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: "RESTORING" }) };
      }
      throw new Error("Unexpected request: " + url);
    }
  });
  assert.strictEqual(result.action, "recovered");
  assert.ok(!calls.some((call) => call.includes("/restore")));
});

test("non-resumable PostgREST 401 fails immediately without calling restore", async () => {
  let managementCalled = false;
  await assert.rejects(
    keepalive.runKeepAlive({
      config: SAMPLE_CONFIG,
      env: { SUPABASE_ACCESS_TOKEN: "sbp_test_token" },
      log: () => {},
      fetch: async (url) => {
        if (url.includes("api.supabase.com")) managementCalled = true;
        return { ok: false, status: 401, text: async () => "Invalid API key" };
      }
    }),
    /non-resumable error/
  );
  assert.strictEqual(managementCalled, false);
});
