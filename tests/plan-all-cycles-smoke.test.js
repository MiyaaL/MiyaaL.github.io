"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const { createPlanWindow, startPlanApp } = require("./helpers/dom.js");

test('the all-cycles view overlays every cycle on the chart and calendar without editing', async function () {
  const { window, holidays } = createPlanWindow();

  // Two cycles that overlap in August: the archived cycle is still running when the
  // current one starts, which is exactly the case the all view has to show.
  const state = window.PlanCore.createDefaultState("2026-08-10");
  state.activeCycle.endDate = "2026-10-25";
  state.activeCycle.status = "active";
  state.activeCycle.bodyweightEntries = [{ date: "2026-08-10", value: 70 }];
  const archivedState = window.PlanCore.createDefaultState("2026-07-06");
  archivedState.activeCycle.endDate = "2026-09-13";
  archivedState.activeCycle.status = "archived";
  archivedState.activeCycle.bodyweightEntries = [{ date: "2026-07-06", value: 71 }];
  archivedState.activeCycle.lifts.bench.current1rm = 95;
  archivedState.activeCycle.lifts.bench.target1rm = 100;
  state.activeCycle.lifts.bench.current1rm = 100;
  state.activeCycle.lifts.bench.target1rm = 110;
  [[state, 25, 35], [archivedState, 18, 27.5]].forEach(([fixture, from, to]) => {
    fixture.activeCycle.lifts.pullup.current1rm = from;
    fixture.activeCycle.lifts.pullup.target1rm = to;
    fixture.activeCycle.lifts.squat.current1rm = from * 5;
    fixture.activeCycle.lifts.squat.target1rm = to * 5;
  });
  const archivedCycle = {
    cycle: archivedState.activeCycle,
    logs: {},
    archivedAt: "2026-07-20T00:00:00.000Z"
  };
  const withArchive = JSON.parse(JSON.stringify(state));
  withArchive.archivedCycles = [archivedCycle];

  const memory = window.PlanStore.createMemoryAdapter({ version: 0, state: withArchive, signedIn: true });
  window.PlanStore.createSupabaseAdapter = () => memory;
  startPlanApp(window);
  await new Promise((resolve) => setTimeout(resolve, 50));

  const document = window.document;
  const cycleSelect = document.querySelector("[data-plan-cycle-select]");
  assert.strictEqual(cycleSelect.options[0].value, "all");

  cycleSelect.value = "all";
  cycleSelect.dispatchEvent(new window.Event("change"));
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Bodyweight-only lines would still render, but the lift overlap needs configured lifts.
  const archivedPlan = window.PlanCore.generate(archivedState, [holidays]);
  const currentPlan = window.PlanCore.generate(state, [holidays]);
  const sharedDates = currentPlan.sessions
    .map((session) => session.date)
    .filter((date) => archivedPlan.sessions.some((session) => session.date === date));
  assert(sharedDates.length, "the fixture needs an overlapping training date");

  function sharedCellFor() {
    return sharedDates
      .map((date) => document.querySelector('[data-plan-date="' + date + '"]'))
      .find((cell) => cell && cell.querySelectorAll(".plan-day-session").length === 2);
  }

  // A month grid also renders the tail of the neighbouring months, so stepping back
  // far enough guarantees the first overlap lands inside the visible grid.
  for (let step = 0; step < 6 && !sharedCellFor(); step += 1) {
    document.querySelector("[data-plan-previous]").click();
  }
  const sharedCell = sharedCellFor();
  assert(sharedCell, "a date holding sessions from both cycles stacks them in one cell");
  const tags = [...sharedCell.querySelectorAll(".plan-day-cycle")].map((node) => node.textContent);
  assert.deepStrictEqual(tags.sort(), ["Cycle 01", "Cycle 02"]);
  assert.strictEqual(sharedCell.dataset.sessionId, undefined, "a stacked day is opened through its entries");
  assert.strictEqual(document.querySelectorAll('[draggable="true"]').length, 0,
    "the all view never allows dragging");

  const cellLoads = [...sharedCell.querySelectorAll(".plan-day-load")].map((node) => node.textContent);
  assert(cellLoads.every((text) => text && text !== "Loads not set"),
    "archived days keep the loads they show when the cycle is selected alone");
  // The visible month may cover no archived-only day, so the standalone cycle is the
  // reference: whatever load it shows for a date, the all view must show the same.
  const standaloneLoads = {};
  for (let step = 0; step < 8 && !Object.keys(standaloneLoads).length; step += 1) {
    document.querySelector("[data-plan-previous]").click();
    const previous = document.querySelector("[data-plan-cycle-select]");
    previous.value = "0";
    previous.dispatchEvent(new window.Event("change"));
    document.querySelectorAll("[data-plan-date] .plan-day-load").forEach((node) => {
      const date = node.closest("[data-plan-date]").dataset.planDate;
      standaloneLoads[date] = node.textContent;
    });
    previous.value = "all";
    previous.dispatchEvent(new window.Event("change"));
  }
  assert(Object.keys(standaloneLoads).length, "the archived cycle has visible dates");
  const mismatched = Object.keys(standaloneLoads).filter((date) => {
    const cell = document.querySelector('[data-plan-date="' + date + '"]');
    if (!cell) {
      return false;
    }
    return ![...cell.querySelectorAll(".plan-day-load")].some((node) => node.textContent === standaloneLoads[date]);
  });
  assert.deepStrictEqual(mismatched, [], "every archived day shows the load it shows when selected alone");

  const refreshedCell = sharedCellFor();
  const archivedEntry = refreshedCell.querySelector('.plan-day-session[data-session-id^="cycle-2026-07-06:"]');
  assert(archivedEntry, "the archived cycle's session is reachable");
  archivedEntry.click();
  assert.strictEqual(document.querySelector("[data-plan-drawer]").open, true,
    "a historical session opens its details from the all view");
  assert.strictEqual(document.querySelector("[data-save-log]"), null,
    "archived sessions stay read-only");
  document.querySelector("[data-plan-close-details]").click();

  assert.strictEqual(document.querySelectorAll(".plan-chart-legend-item").length, 5,
    "the legend stays the same size as a single cycle");
  const benchLines = [...document.querySelectorAll(".plan-chart-line.is-bench")];
  assert.strictEqual(benchLines.length, 2, "every cycle gets its own bench line");
  assert.strictEqual(benchLines.filter((line) => line.dataset.cycle === "archived").length, 1,
    "the archived cycle's bench line is drawn lighter");

  const startDates = [...document.querySelectorAll("[data-chart-point]")]
    .map((point) => point.dataset.date)
    .sort();
  assert.strictEqual(startDates[0], "2026-07-06", "the x domain starts with the oldest cycle");
  assert.ok(startDates[startDates.length - 1] > "2026-10-25" && startDates[startDates.length - 1] <= "2026-11-01",
    "the x domain extends through the newest cycle's post-test recovery week");

  window.close();
});
