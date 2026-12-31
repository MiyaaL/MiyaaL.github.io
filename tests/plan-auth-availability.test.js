"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const { createPlanWindow, startPlanApp, settle } = require("./helpers/dom.js");

test("owner sign-in waits for a reachable sync service and retries", async () => {
  const { window } = createPlanWindow();
  let availability = "error";
  let signIns = 0;
  window.PlanStore.createSupabaseAdapter = () => ({
    configured: true,
    getSession: async () => null,
    loadPublic: async () => {
      if (availability === "error") throw new Error("fetch failed");
      return { record: null, offline: availability === "offline" };
    },
    signIn: async () => { signIns += 1; },
    onAuthChange: () => () => {}
  });
  startPlanApp(window);
  await settle();

  const button = window.document.querySelector("[data-plan-auth]");
  const dialog = window.document.querySelector("[data-plan-sync-dialog]");
  assert.strictEqual(button.textContent, "Owner sign-in");
  assert.ok(!button.classList.contains("plan-button-primary"), "visitors do not get a primary call to action");
  button.click();
  await settle();
  assert.strictEqual(signIns, 0, "offline sync must not open the broken OAuth URL");
  assert.match(window.document.querySelector("[data-plan-message]").textContent, /sync service is unavailable/);
  assert.strictEqual(dialog.hasAttribute("open"), true, "clicking sign-in while unavailable opens the resume guidance dialog");
  assert.strictEqual(
    window.document.querySelector("[data-plan-sync-dashboard]").getAttribute("href"),
    "https://supabase.com/dashboard/project/example"
  );

  availability = "offline";
  button.click();
  await settle();
  assert.strictEqual(signIns, 0, "cached offline data must not open the broken OAuth URL");

  availability = "online";
  button.click();
  await settle();
  assert.strictEqual(signIns, 1, "retry must open OAuth after the service recovers");
  assert.strictEqual(dialog.hasAttribute("open"), false, "successful retry closes the sync dialog");
  window.close();
});

test("sign-in shows checking feedback immediately and lets the owner retry from the paused dialog", async () => {
  const { window } = createPlanWindow();
  let resolveCheck = null;
  let state = "paused";
  let signIns = 0;
  window.PlanStore.createSupabaseAdapter = () => ({
    configured: true,
    getSession: async () => null,
    loadPublic: () => new Promise((resolve, reject) => {
      const finish = () => {
        if (state === "paused") {
          const err = new Error("Supabase project is paused (HTTP 540)");
          err.code = "supabase_paused";
          err.status = 540;
          reject(err);
          return;
        }
        resolve({ record: null, offline: false });
      };
      if (resolveCheck === "defer") {
        resolveCheck = finish;
      } else {
        finish();
      }
    }),
    signIn: async () => { signIns += 1; },
    onAuthChange: () => () => {}
  });
  startPlanApp(window);
  await settle();

  const authButton = window.document.querySelector("[data-plan-auth]");
  const dialog = window.document.querySelector("[data-plan-sync-dialog]");
  const retryButton = window.document.querySelector("[data-plan-sync-retry]");
  const status = window.document.querySelector("[data-plan-sync-dialog-status]");

  // Empty state without cache explains Supabase is paused instead of claiming no plan exists.
  assert.match(window.document.querySelector("[data-plan-empty-title]").textContent, /paused/i);
  assert.strictEqual(window.document.querySelector("[data-plan-empty-actions]").hidden, false);

  // While the check is in flight, the button shows immediate feedback.
  resolveCheck = "defer";
  authButton.click();
  assert.strictEqual(authButton.textContent, "Checking…");
  assert.strictEqual(authButton.disabled, true);
  assert.strictEqual(authButton.getAttribute("aria-busy"), "true");

  resolveCheck();
  await settle();
  assert.strictEqual(authButton.textContent, "Owner sign-in");
  assert.strictEqual(authButton.disabled, false);
  assert.strictEqual(dialog.hasAttribute("open"), true);
  assert.match(window.document.querySelector("[data-plan-sync-dialog-title]").textContent, /Supabase project is paused/);

  // Retrying inside the dialog while still paused updates inline status without closing.
  resolveCheck = null;
  retryButton.click();
  await settle();
  assert.strictEqual(dialog.hasAttribute("open"), true);
  assert.match(status.textContent, /Still unreachable/);
  assert.strictEqual(signIns, 0);

  // Once the Supabase project is resumed, Retry closes the dialog and launches OAuth.
  state = "online";
  retryButton.click();
  await settle();
  assert.strictEqual(dialog.hasAttribute("open"), false);
  assert.strictEqual(signIns, 1);
  window.close();
});

test("browser offline mode hides the Supabase dashboard link in the sync dialog", async () => {
  const { window } = createPlanWindow();
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => false });
  window.PlanStore.createSupabaseAdapter = () => ({
    configured: true,
    getSession: async () => null,
    loadPublic: async () => { throw new Error("TypeError: Failed to fetch"); },
    signIn: async () => {},
    onAuthChange: () => () => {}
  });
  startPlanApp(window);
  await settle();

  window.document.querySelector("[data-plan-auth]").click();
  await settle();
  assert.match(window.document.querySelector("[data-plan-sync-dialog-title]").textContent, /offline/i);
  assert.strictEqual(window.document.querySelector("[data-plan-sync-dashboard]").hidden, true);
  assert.ok(window.document.querySelector("[data-plan-sync-retry]").classList.contains("plan-button-primary"));
  window.close();
});
