"use strict";

// Status toasts leave on their own: confirmations after three seconds, errors
// and offline notices later, and never because of an older message's timer.
const assert = require("node:assert");
const { test } = require("node:test");
const { createPlanWindow, startPlanApp, settle } = require("./helpers/dom.js");

async function ownerPage() {
  const { window } = createPlanWindow({ today: "2026-11-30" });
  const core = window.PlanCore;
  const state = core.createDefaultState("2026-11-02");
  Object.assign(state.activeCycle, { status: "active", endDate: "2027-01-29", requestedEndDate: "2027-01-29" });
  state.activeCycle.bodyweightEntries = [{ date: "2026-11-02", value: 72 }];
  Object.keys(state.activeCycle.lifts).forEach((key) => {
    Object.assign(state.activeCycle.lifts[key], { baseline1rm: 90, current1rm: 90, target1rm: 100 });
  });
  const memory = window.PlanStore.createMemoryAdapter({ version: 1, state, signedIn: true });
  window.PlanStore.createSupabaseAdapter = () => memory;

  // Toast countdowns are seconds long; everything else the page schedules is
  // near-immediate. Capture only the long ones so the test owns that clock.
  const realSetTimeout = window.setTimeout.bind(window);
  const realClear = window.clearTimeout.bind(window);
  const timers = new Map();
  let nextId = 0;
  window.setTimeout = (callback, delay) => {
    if (!(delay >= 1000)) return realSetTimeout(callback, delay);
    const id = "toast-" + (nextId += 1);
    timers.set(id, { callback, delay });
    return id;
  };
  window.clearTimeout = (id) => { if (timers.has(id)) timers.delete(id); else realClear(id); };

  startPlanApp(window);
  await settle(window);
  timers.clear();
  const message = window.document.querySelector("[data-plan-message]");
  return {
    window, memory, message, timers,
    pending: () => Array.from(timers.values()).map((timer) => timer.delay),
    fire: () => { const entries = Array.from(timers.entries()); timers.clear(); entries.forEach(([, timer]) => timer.callback()); },
    saveBodyweight: async (value) => {
      window.document.querySelector("[data-plan-update-bodyweight]").click();
      const form = window.document.querySelector("[data-plan-bodyweight-form]");
      form.elements.date.value = "2026-11-30";
      form.elements.bodyweight.value = String(value);
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await settle(window);
    }
  };
}

test("a confirmation disappears after three seconds", async () => {
  const page = await ownerPage();
  await page.saveBodyweight(71.5);
  assert.notStrictEqual(page.message.textContent, "", "the save is confirmed");
  assert.strictEqual(page.message.dataset.kind, "success");
  assert.deepStrictEqual(page.pending(), [3000]);
  page.fire();
  assert.strictEqual(page.message.textContent, "");
  assert.strictEqual(page.message.dataset.kind, "");
  page.window.close();
});

test("errors stay longer than confirmations", async () => {
  const page = await ownerPage();
  page.memory.failNextSave = "network";
  await page.saveBodyweight(71);
  assert.strictEqual(page.message.dataset.kind, "error");
  assert.deepStrictEqual(page.pending(), [8000]);
  page.fire();
  assert.strictEqual(page.message.textContent, "");
  page.window.close();
});

test("a newer message is not cleared by the previous one's timer", async () => {
  const page = await ownerPage();
  await page.saveBodyweight(71.5);
  const stale = Array.from(page.timers.values())[0].callback;
  await page.saveBodyweight(71);
  const text = page.message.textContent;
  assert.notStrictEqual(text, "");
  assert.deepStrictEqual(page.pending(), [3000], "only the newest countdown is running");
  stale();
  assert.strictEqual(page.message.textContent, text, "the stale timer leaves the newer message alone");
  page.window.close();
});

test("hovering pauses the countdown and a click dismisses at once", async () => {
  const page = await ownerPage();
  await page.saveBodyweight(71.5);
  page.message.dispatchEvent(new page.window.Event("mouseenter"));
  assert.deepStrictEqual(page.pending(), [], "no countdown while the pointer rests on it");
  assert.notStrictEqual(page.message.textContent, "");
  page.message.dispatchEvent(new page.window.Event("mouseleave"));
  assert.deepStrictEqual(page.pending(), [3000], "it restarts when the pointer leaves");
  page.message.click();
  assert.strictEqual(page.message.textContent, "");
  assert.deepStrictEqual(page.pending(), []);
  page.window.close();
});
