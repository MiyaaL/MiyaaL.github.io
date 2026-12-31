"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const PlanStore = require("../assets/js/plan-store.js");
const { createMemoryAdapter } = require("./helpers/memory-store.js");

test("the shipped store exposes only the Supabase adapter", () => {
  assert.strictEqual(typeof PlanStore.createSupabaseAdapter, "function");
  assert.strictEqual(PlanStore.createMemoryAdapter, undefined, "the test double is not shipped to browsers");
  const unconfigured = PlanStore.createSupabaseAdapter({}, { storage: null, supabase: null });
  assert.strictEqual(unconfigured.configured, false);
});

test("errors are normalised to the codes the app branches on", () => {
  assert.strictEqual(PlanStore.normalizeError({ message: "P0001 version_conflict" }).code, "version_conflict");
  assert.strictEqual(PlanStore.normalizeError({ message: "not_plan_owner" }).code, "not_plan_owner");
  assert.strictEqual(PlanStore.normalizeError({}).message, "Sync failed");
  assert.strictEqual(PlanStore.normalizeError({ message: "Project is paused", status: 540 }).code, "supabase_paused");
  assert.strictEqual(PlanStore.normalizeError({ message: "TypeError: Failed to fetch" }, { offline: false }).code, "supabase_unreachable");
  assert.strictEqual(PlanStore.normalizeError({ message: "Load failed" }, { offline: false }).code, "supabase_unreachable");
  assert.strictEqual(PlanStore.normalizeError({ name: "AuthRetryableFetchError", message: "{}" }, { offline: false }).code, "supabase_unreachable");
  assert.strictEqual(PlanStore.normalizeError({ message: "Service Unavailable", status: 503 }, { offline: false }).code, "supabase_unreachable");
  assert.strictEqual(PlanStore.normalizeError({ message: "TypeError: Failed to fetch" }, { offline: true }).code, "browser_offline");
});

test("dashboardUrl points straight to the Supabase project when the URL matches", () => {
  assert.strictEqual(
    PlanStore.dashboardUrl("https://buawzvkuirytticsxigm.supabase.co"),
    "https://supabase.com/dashboard/project/buawzvkuirytticsxigm"
  );
  assert.strictEqual(PlanStore.dashboardUrl("https://custom.example.com"), "https://supabase.com/dashboard");
  assert.strictEqual(PlanStore.dashboardUrl(""), "https://supabase.com/dashboard");
});

test("Supabase adapter flags HTTP 540 as paused and aborts hanging fetches on timeout", async () => {
  let capturedFetch = null;
  const fakeSupabase = {
    createClient(_url, _key, options) {
      capturedFetch = options.global.fetch;
      return {
        from() {
          return {
            select() {
              return {
                eq() {
                  return {
                    async maybeSingle() {
                      await capturedFetch("https://buawzvkuirytticsxigm.supabase.co/rest/v1/fitness_plan_public");
                      return { data: null, error: null };
                    }
                  };
                }
              };
            }
          };
        }
      };
    }
  };

  const memoryStorage = new Map();
  const storage = {
    getItem: (key) => (memoryStorage.has(key) ? memoryStorage.get(key) : null),
    setItem: (key, value) => memoryStorage.set(key, String(value)),
    removeItem: (key) => memoryStorage.delete(key)
  };
  storage.setItem("miyaal-plan-public-v1", JSON.stringify({ version: 4, snapshot: { ok: true }, updatedAt: null }));

  const pausedAdapter = PlanStore.createSupabaseAdapter(
    { url: "https://buawzvkuirytticsxigm.supabase.co", publishableKey: "pub-key" },
    {
      supabase: fakeSupabase,
      storage,
      fetch: async () => ({ ok: false, status: 540 })
    }
  );
  const pausedResult = await pausedAdapter.loadPublic();
  assert.strictEqual(pausedResult.offline, true);
  assert.strictEqual(pausedResult.record.version, 4);
  assert.strictEqual(pausedResult.error.code, "supabase_paused");

  const hangingAdapter = PlanStore.createSupabaseAdapter(
    { url: "https://buawzvkuirytticsxigm.supabase.co", publishableKey: "pub-key" },
    {
      supabase: fakeSupabase,
      storage: null,
      timeoutMs: 25,
      fetch: (_input, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const aborted = new Error("Aborted");
          aborted.name = "AbortError";
          reject(aborted);
        }, { once: true });
      })
    }
  );
  await assert.rejects(
    hangingAdapter.loadPublic(),
    (error) => error.code === "supabase_unreachable" && error.timedOut === true
  );
});

test("the memory adapter mirrors the adapter interface and its optimistic lock", async () => {
  const adapter = createMemoryAdapter({ version: 2, state: { value: "private" }, snapshot: { value: "public" } });
  const real = PlanStore.createSupabaseAdapter({}, { storage: null, supabase: null });
  Object.keys(real).filter((key) => typeof real[key] === "function").forEach((key) => {
    assert.strictEqual(typeof adapter[key], "function", key + " exists on the test double");
  });

  const publicRecord = await adapter.loadPublic();
  assert.strictEqual(publicRecord.record.version, 2);
  assert.strictEqual(publicRecord.record.snapshot.value, "public");
  assert.strictEqual((await adapter.loadPrivate()).state.value, "private");
  assert.strictEqual((await adapter.save(2, { value: "next" }, { value: "next-public" })).version, 3);
  await assert.rejects(adapter.save(2, { value: "stale" }, { value: "stale" }),
    (error) => error.code === "version_conflict");
  await adapter.signOut();
  await assert.rejects(adapter.loadPrivate(), (error) => error.code === "not_plan_owner");
});
