"use strict";

// The read models the page shows: tile progress, the programmed reference the
// tiles and the chart share, goal-test detection and the review diff.
const assert = require("node:assert");
const { test } = require("node:test");
const core = require("../assets/js/plan-core.js");
const chart = require("../assets/js/plan-chart.js");
const { sampleState, logAsPrescribed, holidays } = require("./helpers/dom.js");

const CALENDARS = [holidays(2026), holidays(2027)];
const generate = (state, asOfDate) => core.generate(state, CALENDARS, { asOfDate });

test("tile progress reports share of the way, the reference marker and a status", () => {
  const cycle = sampleState(core).activeCycle;
  cycle.lifts.bench.current1rm = 92;
  const behind = core.liftProgress(cycle, "bench", 95);
  assert.strictEqual(behind.percentage, 20, "92 is a fifth of the way from 90 to 100");
  assert.strictEqual(behind.marker, 50);
  assert.strictEqual(behind.status, "behind");
  assert.strictEqual(behind.gap, 3);

  assert.strictEqual(core.liftProgress(cycle, "bench", 92.4).status, "on-track", "under half a kilogram is noise");
  assert.strictEqual(core.liftProgress(cycle, "bench", 92.5).status, "behind");
  assert.strictEqual(core.liftProgress(cycle, "bench", null).status, null, "nothing to compare with");
  assert.strictEqual(core.liftProgress(cycle, "bench", null).marker, null);

  cycle.lifts.bench.current1rm = 101;
  const reached = core.liftProgress(cycle, "bench", 95);
  assert.strictEqual(reached.status, "reached");
  assert.strictEqual(reached.percentage, 100, "clamped at the goal");

  cycle.lifts.squat.target1rm = null;
  const unset = core.liftProgress(cycle, "squat", 110);
  assert.deepStrictEqual([unset.hasTarget, unset.status, unset.percentage], [false, null, 0]);
});

test("the programmed reference is one series, shared by the tiles and the chart", () => {
  const plan = generate(sampleState(core), "2026-11-30");
  const reference = core.programmedReference(plan, "bench");
  assert.deepStrictEqual([reference.start, reference.goal], [90, 100]);
  assert.strictEqual(reference.points[0].date, "2026-11-02");
  assert.strictEqual(reference.points[0].isStart, true);
  assert.ok(reference.points.every((point, index) => !index || point.date > reference.points[index - 1].date),
    "one point per day, in order");

  const series = chart.buildSeries(plan, "2026-11-30").series;
  ["bench", "pullup", "squat"].forEach((key) => {
    const item = series.find((entry) => entry.key === key);
    assert.strictEqual(item.today.value, core.programmedReferenceOn(plan, key, "2026-11-30"));
    assert.deepStrictEqual(item.points.map((point) => [point.date, point.value]),
      core.programmedReference(plan, key).points.map((point) => [point.date, point.value]));
  });

  // Between two sessions the value is interpolated; outside the cycle there is none.
  const tuesday = core.programmedReferenceOn(plan, "bench", "2026-12-08");
  const monday = core.programmedReferenceOn(plan, "bench", "2026-12-07");
  const friday = core.programmedReferenceOn(plan, "bench", "2026-12-11");
  assert.ok(tuesday >= Math.min(monday, friday) && tuesday <= Math.max(monday, friday));
  assert.strictEqual(core.programmedReferenceOn(plan, "bench", "2026-10-01"), null);
  assert.strictEqual(core.programmedReferenceOn(plan, "bench", "2027-03-01"), null);
  assert.strictEqual(core.programmedReferenceOn(plan, "bench", null), null);

  const unset = sampleState(core);
  unset.activeCycle.lifts.bench.target1rm = null;
  assert.strictEqual(core.programmedReference(generate(unset, "2026-11-30"), "bench"), null);
});

test("a goal test is reached by a completed single at or above the target", () => {
  const plan = generate(sampleState(core), "2027-01-25");
  const cycle = plan.cycle;
  const benchTest = plan.sessions.find((session) => session.isTest && session.workout.liftKey === "bench");
  const strength = plan.sessions.find((session) => session.type === "push-strength" && !session.isTest);
  const single = (weight, completed) => [{ weight, reps: completed ? 1 : 0, completed }];
  assert.strictEqual(core.reachedGoal(cycle, benchTest, single(100, true)), true);
  assert.strictEqual(core.reachedGoal(cycle, benchTest, single(102.5, true)), true);
  assert.strictEqual(core.reachedGoal(cycle, benchTest, single(97.5, true)), false);
  assert.strictEqual(core.reachedGoal(cycle, benchTest, single(100, false)), false, "a missed attempt does not count");
  assert.strictEqual(core.reachedGoal(cycle, strength, single(100, true)), false, "only test and retry sessions count");
});

test("the review diff lists planned sessions from today whose prescription changes", () => {
  let state = sampleState(core);
  ["2026-11-02", "2026-11-03", "2026-11-04"].forEach((date) => {
    const plan = generate(state, date);
    state = logAsPrescribed(core, plan.state, plan.sessions.find((session) => session.date === date));
  });
  const today = "2026-11-30";
  const before = generate(state, today);
  const after = generate(core.applyTrainingReview(state, today), today);
  const changes = core.reviewChanges(before, after, today);
  assert.ok(changes.length > 0, "a three-week gap changes later sessions");
  changes.forEach((change) => {
    assert.ok(change.session.date >= today);
    assert.strictEqual(change.session.status, "planned");
    assert.strictEqual(change.old.id, change.session.id);
    assert.ok(core.describeWorkSets(change.old) !== core.describeWorkSets(change.session) ||
      change.old.phase.label !== change.session.phase.label);
  });
  assert.deepStrictEqual(core.reviewChanges(before, before, today), [], "a plan does not differ from itself");
  assert.match(core.describeWorkSets(before.sessions.find((session) => session.type === "push-strength" &&
    session.date >= today && /^load-/.test(session.phase.key))), /^1×1 @ [\d.]+ kg, 4×\d @ [\d.]+ kg$/);
});

test("the page generates the plan once per render, not once per lookup", async () => {
  const { loadOwnerPage, settle } = require("./helpers/dom.js");
  let calls = 0;
  const page = await loadOwnerPage({
    today: "2026-11-02",
    before(window) {
      const generateOnce = window.PlanCore.generate;
      window.PlanCore.generate = function () {
        calls += 1;
        return generateOnce.apply(this, arguments);
      };
    }
  });
  assert.strictEqual(calls, 1, "loading renders once");

  calls = 0;
  page.$('.plan-day[data-plan-date="2026-11-02"][data-session-id]').click();
  await settle();
  assert.strictEqual(page.$("[data-plan-drawer]").open, true);
  assert.strictEqual(calls, 0, "opening a session reads the plan already on screen");

  page.$("[data-plan-next]").click();
  page.$("[data-plan-today]").click();
  page.$("[data-plan-previous]").click();
  page.$("[data-plan-export-ics]").click();
  assert.strictEqual(calls, 0, "calendar navigation and export do not regenerate");

  page.$("[data-save-log]").click();
  await settle();
  assert.strictEqual((await page.memory.loadPrivate()).version, 2);
  assert.strictEqual(calls, 1, "a save generates the plan it stores and renders that same plan");

  calls = 0;
  page.$("[data-plan-review]").click();
  await settle();
  assert.strictEqual(calls, 1, "the review preview only generates the candidate plan");
  page.close();
});
