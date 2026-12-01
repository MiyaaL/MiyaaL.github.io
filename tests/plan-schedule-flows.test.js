"use strict";

// Owner flows that change the schedule from the session drawer: pushing the
// rest of the plan back or pulling it forward, and undoing a skip.
const assert = require("node:assert");
const { test } = require("node:test");
const { createPlanWindow, startPlanApp } = require("./helpers/dom.js");

const waitForRender = () => new Promise((resolve) => setTimeout(resolve, 50));

// A September–October maintenance cycle (current 1RM equals the goal), opened on `today`.
function maintenanceCycle(today) {
  const { window, holidays } = createPlanWindow({ today });
  const state = window.PlanCore.createDefaultState("2026-09-01");
  state.activeCycle.status = "active";
  state.activeCycle.endDate = "2026-10-31";
  state.activeCycle.requestedEndDate = "2026-10-31";
  state.activeCycle.bodyweightEntries = [{ date: "2026-09-01", value: 70 }];
  Object.keys(state.activeCycle.lifts).forEach((key) => {
    state.activeCycle.lifts[key].current1rm = key === "squat" ? 140 : 100;
    state.activeCycle.lifts[key].target1rm = state.activeCycle.lifts[key].current1rm;
  });
  return { window, holidays, state };
}

// Starts the app as the owner of `state` and waits for the first render.
async function openAsOwner(window, state) {
  const memory = window.PlanStore.createMemoryAdapter({ version: 0, state, signedIn: true });
  window.PlanStore.createSupabaseAdapter = () => memory;
  startPlanApp(window);
  await waitForRender();
  return memory;
}

test('skipped workout can defer and restore the remaining plan', async function () {
  const fixture = maintenanceCycle("2026-09-20");
  const { window, holidays } = fixture;
  let state = fixture.state;
  const initial = window.PlanCore.generate(state, [holidays], { asOfDate: "2026-09-20" });
  const source = initial.sessions.find((session) => session.date === "2026-09-15");
  const next = initial.sessions.find((session) => session.date === "2026-09-16");
  state = window.PlanCore.recordSession(state, source, { status: "skipped", notes: "Travelling" });
  state = window.PlanCore.recordSession(state, next, { status: "skipped" });

  const memory = await openAsOwner(window, state);

  window.document.querySelector(`[data-session-id="${source.id}"]`).click();
  const drawer = window.document.querySelector("[data-plan-drawer]");
  assert.strictEqual(drawer.open, true);
  assert(drawer.querySelector("[data-adjust-schedule]"), "a skipped workout should offer whole-plan adjustment");
  drawer.querySelector("[data-move-date]").value = "2026-09-22";
  drawer.querySelector("[data-adjust-schedule]").click();

  const confirm = window.document.querySelector("[data-plan-move-confirm]");
  assert.strictEqual(confirm.open, true);
  assert(confirm.querySelector("[data-plan-move-confirm-title]").textContent.includes("Push"));
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("back by 7 days"));
  assert.strictEqual((await memory.loadPrivate()).version, 0, "confirmation must precede saving");

  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();
  const stored = await memory.loadPrivate();
  const generated = window.PlanCore.generate(stored.state, [holidays], { asOfDate: "2026-09-20" });
  assert.strictEqual(stored.version, 1);
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).date, "2026-09-22");
  assert.strictEqual(generated.sessions.find((session) => session.id === next.id).date, "2026-09-23");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).status, "planned");
  assert.strictEqual(Object.prototype.hasOwnProperty.call(stored.state.logs, source.id), false);
  assert.strictEqual(stored.state.activeCycle.scheduleAdjustments.length, 1);
  const publicRecord = await memory.loadPublic();
  assert.strictEqual(
    publicRecord.record.snapshot.sessions.find((session) => session.id === source.id).date,
    "2026-09-22"
  );
  assert(window.document.querySelector("[data-plan-message]").textContent.includes("pushed back"));

  window.close();
});

test('a workout can defer and then advance the remaining plan', async function () {
  const fixture = maintenanceCycle("2026-09-20");
  const { window, holidays } = fixture;
  let state = fixture.state;
  const initial = window.PlanCore.generate(state, [holidays], { asOfDate: "2026-09-20" });
  const source = initial.sessions.find((session) => session.date === "2026-09-15");
  state = window.PlanCore.recordSession(state, source, { status: "skipped", notes: "Travelling" });

  const memory = await openAsOwner(window, state);

  const drawer = window.document.querySelector("[data-plan-drawer]");
  const confirm = window.document.querySelector("[data-plan-move-confirm]");

  window.document.querySelector(`[data-session-id="${source.id}"]`).click();
  drawer.querySelector("[data-move-date]").value = "2026-09-22";
  drawer.querySelector("[data-adjust-schedule]").click();
  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();

  let stored = await memory.loadPrivate();
  let generated = window.PlanCore.generate(stored.state, [holidays], { asOfDate: "2026-09-20" });
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).date, "2026-09-22");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).status, "planned");
  assert.strictEqual(stored.state.activeCycle.scheduleAdjustments.length, 1);

  window.document.querySelector(`[data-session-id="${source.id}"]`).click();
  const secondAdjustment = drawer.querySelector("[data-adjust-schedule]");
  assert(secondAdjustment, "a planned workout must still offer another whole-plan adjustment");
  drawer.querySelector("[data-move-date]").value = "2026-09-21";
  secondAdjustment.click();
  assert.strictEqual(confirm.open, true);
  assert(confirm.querySelector("[data-plan-move-confirm-title]").textContent.includes("Pull"));
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("forward by 1 day"));
  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();

  stored = await memory.loadPrivate();
  generated = window.PlanCore.generate(stored.state, [holidays], { asOfDate: "2026-09-20" });
  assert.strictEqual(stored.version, 2);
  assert.strictEqual(stored.state.activeCycle.scheduleAdjustments.length, 2);
  assert.strictEqual(stored.state.activeCycle.scheduleAdjustments.map((entry) => entry.days).join(","), "7,-1");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).date, "2026-09-21");

  window.close();
});

test('skipped workout can be restored and rolls back after save failure', async function () {
  const fixture = maintenanceCycle("2026-09-20");
  const { window, holidays } = fixture;
  let state = fixture.state;
  const initial = window.PlanCore.generate(state, [holidays], { asOfDate: "2026-09-20" });
  const source = initial.sessions.find((session) => session.date === "2026-09-15");
  const failureSource = initial.sessions.find((session) => session.date === "2026-09-16");
  state = window.PlanCore.recordSession(state, source, { status: "skipped", notes: "Travelling" });
  state = window.PlanCore.recordSession(state, failureSource, { status: "skipped", notes: "To restore" });

  const memory = await openAsOwner(window, state);

  const day = window.document.querySelector(`[data-session-id="${source.id}"]`);
  assert(day.getAttribute("aria-label").includes("Skipped"));
  day.click();

  const drawer = window.document.querySelector("[data-plan-drawer]");
  const restore = drawer.querySelector("[data-restore-skipped-session]");
  assert(restore, "a skipped workout should offer cancellation");
  assert.strictEqual(restore.textContent, "Undo skip");
  assert.strictEqual(drawer.querySelector("[data-skip-session]"), null);
  restore.click();
  await waitForRender();

  const stored = await memory.loadPrivate();
  assert.strictEqual(stored.version, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(stored.state.logs, source.id), false);
  const publicRecord = await memory.loadPublic();
  // The restored session lies before the page's date, so it is now overdue.
  assert.strictEqual(
    publicRecord.record.snapshot.sessions.find((session) => session.id === source.id).status,
    source.date < "2026-09-20" ? "missed" : "planned"
  );
  assert(window.document.querySelector("[data-plan-message]").textContent.includes("The skip was undone"));

  window.document.querySelector(`[data-session-id="${source.id}"]`).click();
  assert(drawer.querySelector("[data-skip-session]"));
  assert.strictEqual(drawer.querySelector("[data-restore-skipped-session]"), null);

  let rejectSave;
  memory.save = () => new Promise((_, reject) => {
    rejectSave = reject;
  });
  window.document.querySelector(`[data-session-id="${failureSource.id}"]`).click();
  const failedRestore = drawer.querySelector("[data-restore-skipped-session]");
  assert(failedRestore, "the second skipped workout should also offer cancellation");
  failedRestore.click();
  await waitForRender();
  window.dispatchEvent(new window.Event("offline"));
  assert(
    window.document.querySelector(`[data-session-id="${failureSource.id}"]`)
      .getAttribute("aria-label").includes("Skipped"),
    "a render while the save is in flight must not show the unsaved state"
  );
  rejectSave(new Error("network_down"));
  await waitForRender();
  assert(
    window.document.querySelector(`[data-session-id="${failureSource.id}"]`)
      .getAttribute("aria-label").includes("Skipped"),
    "a failed save must render the restored skipped state"
  );
  const failedStored = await memory.loadPrivate();
  assert.strictEqual(failedStored.version, 1);
  assert.strictEqual(failedStored.state.logs[failureSource.id].status, "skipped");
  assert(window.document.querySelector("[data-plan-message]").textContent.includes("Saving failed"));

  window.close();
});

test('whole-plan adjustment confirms, saves and retries fixed-deadline plans with visible feedback', async function () {
  const fixture = maintenanceCycle("2026-10-08");
  const { window, holidays } = fixture;
  const core = window.PlanCore;
  let state = fixture.state;
  state = core.replanRemaining(state, [holidays], {
    fromDate: "2026-09-25", endDate: "2026-10-31", trainOnHolidays: true, asOfDate: "2026-10-08"
  });
  const initial = core.generate(state, [holidays], { asOfDate: "2026-10-08" });
  const source = initial.sessions.find((session) => session.date === "2026-10-02");
  const next = initial.sessions.find((session) => session.date === "2026-10-05");
  const completed = initial.sessions.find((session) => session.date === "2026-09-30");
  assert(source);
  state = core.recordSession(state, source, { status: "skipped" });
  state = core.recordSession(state, next, { status: "skipped" });
  state = core.recordSession(state, completed, { status: "completed", notes: "Keep this log" });
  const originalLogs = JSON.parse(JSON.stringify(state.logs));

  const memory = await openAsOwner(window, state);

  const document = window.document;
  document.querySelector(`[data-session-id="${source.id}"]`).click();
  const drawer = document.querySelector("[data-plan-drawer]");
  const confirm = document.querySelector("[data-plan-move-confirm]");
  const adjust = (date) => {
    drawer.querySelector("[data-move-date]").value = date;
    drawer.querySelector("[data-adjust-schedule]").click();
  };
  const detailMessage = () => drawer.querySelector("[data-plan-detail-message]");
  adjust("2026-10-08");
  assert.strictEqual(confirm.open, true, "whole-plan adjustment must respond for a fixed-deadline plan");
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("back by 6 days"));
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("Nov 6, 2026"));
  assert.strictEqual((await memory.loadPrivate()).version, 0, "preview must not save the adjustment");
  confirm.querySelector("[data-plan-cancel-move]").click();
  assert.strictEqual(confirm.open, false);
  assert.strictEqual((await memory.loadPrivate()).version, 0, "cancel must preserve the stored plan");

  adjust(source.date);
  assert(detailMessage().textContent.includes("The date is unchanged"), "unchanged dates need visible drawer feedback");
  adjust("2026-09-30");
  assert(detailMessage().textContent.includes("on or before the previous session"), "date conflicts need visible drawer feedback");
  assert.strictEqual(confirm.open, false);

  adjust("2026-10-08");
  const save = memory.save;
  memory.save = async () => { throw new Error("offline test"); };
  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();
  assert(detailMessage().textContent.includes("Saving failed"), "save failures must remain visible in the drawer");
  assert.strictEqual(drawer.open, true);
  assert.strictEqual((await memory.loadPrivate()).version, 0);
  memory.save = save;

  adjust("2026-10-08");
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("back by 6 days"),
    "a failed save must restore the in-memory schedule before retrying");
  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();
  let stored = await memory.loadPrivate();
  let generated = core.generate(stored.state, [holidays], { asOfDate: "2026-10-08" });
  assert.strictEqual(stored.version, 1);
  assert.strictEqual(generated.sessions.length, initial.sessions.length);
  assert.strictEqual(generated.cycle.endDate, "2026-11-06");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).date, "2026-10-08");
  assert.strictEqual(generated.sessions.find((session) => session.id === next.id).date, "2026-10-11");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).status, "planned");
  assert.strictEqual(generated.sessions.find((session) => session.id === next.id).status, "planned");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(stored.state.logs[completed.id])), originalLogs[completed.id]);
  const published = (await memory.loadPublic()).record.snapshot;
  assert.strictEqual(published.cycle.endDate, "2026-11-06");
  assert.strictEqual(published.sessions.find((session) => session.id === source.id).date, "2026-10-08");

  document.querySelector(`[data-session-id="${source.id}"]`).click();
  adjust("2026-10-07");
  assert.strictEqual(confirm.open, true);
  assert(confirm.querySelector("[data-plan-move-confirm-message]").textContent.includes("forward by 1 day"));
  confirm.querySelector("[data-plan-confirm-move]").click();
  await waitForRender();
  stored = await memory.loadPrivate();
  generated = core.generate(stored.state, [holidays], { asOfDate: "2026-10-08" });
  assert.strictEqual(stored.version, 2);
  assert.strictEqual(generated.cycle.endDate, "2026-11-05");
  assert.strictEqual(generated.sessions.find((session) => session.id === source.id).date, "2026-10-07");
  assert.strictEqual(generated.sessions.length, initial.sessions.length);
  window.close();
});
