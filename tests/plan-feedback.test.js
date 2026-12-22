"use strict";

// The feedback program: prescriptions follow what was logged, missed work is
// noticed, and each lift finishes with a peak week, taper, spaced goal test,
// and an appended post-test recovery week.
const assert = require("node:assert");
const { test } = require("node:test");
const core = require("../assets/js/plan-core.js");
const { sampleState, logAsPrescribed, holidays } = require("./helpers/dom.js");

const CALENDARS = [holidays(2026), holidays(2027)];
const generate = (state, asOfDate) => core.generate(state, CALENDARS, { asOfDate });
const on = (plan, date) => plan.sessions.find((session) => session.date === date);
const loads = (session) => session.workout.workSets.map((set) => set.loadKg);
// "Adjust plan to my training", pressed on `date`.
const review = (state, date) => core.applyTrainingReview(state, date);
const addDays = (date, days) => new Date(Date.parse(date) + days * 864e5).toISOString().slice(0, 10);

function logThrough(state, lastDate, overrides) {
  const dates = generate(state, "2026-11-02").sessions.map((session) => session.date)
    .filter((date) => date <= lastDate);
  dates.forEach((date) => {
    const plan = generate(state, date);
    const session = on(plan, date);
    state = logAsPrescribed(core, plan.state, session, overrides && overrides(session));
  });
  return state;
}

test("new cycles run the feedback program and name themselves after the template", () => {
  const state = sampleState(core);
  assert.strictEqual(state.activeCycle.programRevision, core.FEEDBACK_PROGRAM);
  assert.strictEqual(state.activeCycle.title, "Push / Pull / Squat · 4 sessions per week");
  assert.strictEqual(state.activeCycle.template.some((item) => item.type === "squat-volume"), false,
    "default template drops the second squat session");
  const five = core.DEFAULT_TEMPLATE.concat([{ id: "squat-volume", weekday: 6, type: "squat-volume", label: "Squat · Volume" }]);
  assert.strictEqual(core.templateTitle(five), "Push / Pull / Squat · 5 sessions per week");
  assert.ok(generate(state, "2026-11-02").sessions.every((session) => session.program === core.FEEDBACK_PROGRAM));
});

test("nothing is capped or held until the owner adjusts the plan", () => {
  // Nothing is ever logged, and the plan is opened late in the cycle.
  const untouched = generate(sampleState(core), "2026-11-02");
  ["2026-12-07", "2027-01-11"].forEach((today) => {
    const plan = generate(sampleState(core), today);
    plan.sessions.filter((session) => session.date >= today).forEach((session) => {
      assert.strictEqual(session.workout.planned1rm, on(untouched, session.date).workout.planned1rm,
        session.date + " still follows the programmed line when viewed on " + today);
      assert.strictEqual(session.phase.key, on(untouched, session.date).phase.key);
    });
  });
  assert.strictEqual(core.trainingReviewDate(sampleState(core).activeCycle), null);
});

test("adjusting the plan holds this week to 103 % of the measured 1RM", () => {
  ["2026-12-07", "2027-01-11"].forEach((today) => {
    const plan = generate(review(sampleState(core), today), today);
    plan.sessions.filter((session) => session.date >= today && session.date <= addDays(today, 6)).forEach((session) => {
      const lift = plan.cycle.lifts[session.workout.liftKey];
      const offset = session.workout.liftKey === "pullup" ? 72 : 0;
      assert.ok(session.workout.planned1rm + offset <= (lift.current1rm + offset) * 1.03 + 0.06,
        session.date + " stays within the readiness cap after adjusting on " + today);
    });
  });
  // After a cycle with nothing logged, the long layoff holds the line at the start.
  const late = review(sampleState(core), "2027-01-18");
  assert.strictEqual(on(generate(late, "2027-01-18"), "2027-01-18").workout.planned1rm, 90);
  assert.strictEqual(core.trainingReviewDate(late.activeCycle), "2027-01-18");
});

test("an adjustment is a snapshot: later misses change nothing until the next one", () => {
  const state = review(logThrough(sampleState(core), "2026-11-15"), "2026-11-16");
  const onTheDay = generate(state, "2026-11-16");
  const threeWeeksOn = generate(state, "2026-12-07");
  onTheDay.sessions.filter((session) => session.date >= "2026-12-07").forEach((session) => {
    assert.deepStrictEqual(loads(on(threeWeeksOn, session.date)), loads(session),
      session.date + " is not rewritten by sessions that went unlogged after the adjustment");
  });
  const again = generate(review(state, "2026-12-07"), "2026-12-07");
  assert.ok(on(again, "2026-12-07").workout.planned1rm < on(threeWeeksOn, "2026-12-07").workout.planned1rm,
    "a second adjustment picks the three-week gap up");
  const cleared = core.clearTrainingReview(state);
  assert.strictEqual(core.trainingReviewDate(cleared.activeCycle), null);
  assert.deepStrictEqual(loads(on(generate(cleared, "2026-12-07"), "2026-12-07")),
    loads(on(generate(logThrough(sampleState(core), "2026-11-15"), "2026-12-07"), "2026-12-07")),
    "clearing it returns to the programmed line");
});

test("today's cap does not flatten the weeks that have not arrived yet", () => {
  const plan = generate(sampleState(core), "2026-11-02");
  const strength = plan.sessions.filter((session) => session.type === "push-strength" && /^load-/.test(session.phase.key));
  const references = strength.map((session) => session.workout.planned1rm);
  assert.ok(references[references.length - 1] > 97, "the last build week is written near the goal, not at 103 % of the start");
  references.forEach((value, index) => {
    if (index) assert.ok(value >= references[index - 1], "the reference never steps down between build weeks");
  });
  const last = strength[strength.length - 1];
  assert.ok(Math.max(...loads(last)) >= 87.5, "late strength days carry a heavy top single");
  // Each week ahead may add at most the weekly ceiling on top of the cap.
  plan.sessions.filter((session) => session.workout.liftKey === "bench").forEach((session) => {
    const weeksAhead = Math.floor((Date.parse(session.date) - Date.parse("2026-11-02")) / 6048e5);
    assert.ok(session.workout.planned1rm <= 90 * 1.03 * (1 + 0.01 * weeksAhead) + 0.06, session.date);
  });
});

test("work logged before the cycle adopted the program still confirms its reference", () => {
  let state = sampleState(core, { program: "legacy" });
  ["2026-11-02", "2026-11-09"].forEach((date) => {
    const plan = generate(state, date);
    state = logAsPrescribed(core, plan.state, on(plan, date));
  });
  state = core.adoptFeedbackProgram(state, "2026-11-26");
  const plan = generate(state, "2026-11-26");
  assert.deepStrictEqual(plan.performance.bench.map((entry) => entry.date), ["2026-11-02", "2026-11-09"],
    "both strength days count as observations");
  assert.ok(plan.cycle.lifts.bench.current1rm >= 90, "finished work never lowers the estimate");
});

test("adopting the program mid-cycle does not put two deload weeks back to back", () => {
  const state = core.adoptFeedbackProgram(sampleState(core, { program: "legacy" }), "2026-11-26");
  const plan = generate(state, "2026-11-26");
  const weeks = {};
  plan.sessions.filter((session) => session.type === "push-strength").forEach((session) => {
    weeks[session.date] = session.phase.key;
  });
  const keys = Object.keys(weeks).sort().map((date) => weeks[date]);
  keys.forEach((key, index) => {
    assert.ok(!(key === "deload" && keys[index - 1] === "deload"), "deload follows deload at index " + index);
  });
  assert.strictEqual(weeks["2026-11-23"], "deload", "the calendar wave's deload stays where it was");
  assert.match(weeks["2026-11-30"], /^load-/, "the week after it builds again");
});

test("completing prescribed work lets the cap rise with it", () => {
  const state = logThrough(sampleState(core), "2027-01-10");
  const plan = generate(state, "2027-01-11");
  assert.ok(plan.cycle.lifts.bench.current1rm > 95, "finished sessions confirm the reference they were written from");
  assert.strictEqual(on(plan, "2027-01-25").workout.planned1rm, 100);
});

test("logging the prescription at its target RPE never lowers the estimate", () => {
  const atTarget = (session) => ({
    mainSets: session.workout.workSets.flatMap((set) => Array.from({ length: set.sets }, () => ({
      weight: set.loadKg, reps: set.reps, rpe: set.rpe
    })))
  });
  const plan = generate(logThrough(sampleState(core), "2026-12-20", atTarget), "2026-12-21");
  ["bench", "pullup", "squat"].forEach((key) => {
    const lift = plan.cycle.lifts[key];
    assert.ok(lift.current1rm >= lift.baseline1rm, key + " does not drift below its starting 1RM");
  });
  assert.ok(on(plan, "2026-12-21").workout.planned1rm > 93, "the reference keeps climbing with clean sessions");

  const grinding = (session) => ({
    mainSets: session.workout.workSets.flatMap((set) => Array.from({ length: set.sets }, () => ({
      weight: set.loadKg, reps: set.reps, rpe: 9.5
    })))
  });
  const hard = generate(logThrough(sampleState(core), "2026-11-15", grinding), "2026-11-16");
  assert.ok(hard.cycle.lifts.bench.current1rm < 90, "near-limit sets still lower the estimate");
});

test("editing the current 1RM re-anchors the remaining prescriptions", () => {
  const state = sampleState(core);
  const before = generate(state, "2026-11-30");
  const edited = core.normalizeState(state);
  Object.assign(edited.activeCycle.lifts.bench, { current1rm: 82, assessed1rm: 82, assessedOn: "2026-11-30" });
  core.reanchorLift(edited.activeCycle, "bench", 82, "2026-11-30");
  const after = generate(edited, "2026-11-30");
  assert.strictEqual(on(after, "2026-12-07").workout.planned1rm, 82.8);
  assert.ok(loads(on(after, "2026-12-07"))[1] < loads(on(before, "2026-12-07"))[1],
    "a lowered estimate lowers the next working sets");
  assert.deepStrictEqual(loads(on(after, "2026-12-02")), loads(on(before, "2026-12-02")), "other lifts are untouched");
});

test("after adjusting, a missed rep or a near-limit top single holds next week's increase", () => {
  const base = logThrough(sampleState(core), "2026-11-08");
  const clean = generate(logThrough(base, "2026-11-15"), "2026-11-16");
  const ground = (session) => (session.date === "2026-11-09" ? {
    mainSets: [{ weight: session.workout.workSets[0].loadKg, reps: 1, rpe: 9.5 }]
  } : null);
  const groundState = logThrough(base, "2026-11-15", ground);
  assert.strictEqual(on(generate(groundState, "2026-11-16"), "2026-11-16").workout.planned1rm,
    on(clean, "2026-11-16").workout.planned1rm, "without an adjustment the hard single changes nothing");
  const held = generate(review(groundState, "2026-11-16"), "2026-11-16");
  assert.ok(on(held, "2026-11-16").workout.planned1rm < on(clean, "2026-11-16").workout.planned1rm,
    "an RPE 9.5 top single pauses the bench reference for a week");
  assert.strictEqual(on(held, "2026-11-18").workout.planned1rm, on(clean, "2026-11-18").workout.planned1rm,
    "the squat reference is unaffected");

  const failed = (session) => (session.date === "2026-11-11" ? {
    mainSets: session.workout.workSets.flatMap((set) => Array.from({ length: set.sets }, (_, index) => ({
      weight: set.loadKg, reps: index === set.sets - 1 && set.sets > 1 ? set.reps - 2 : set.reps, rpe: null,
      completed: !(index === set.sets - 1 && set.sets > 1)
    })))
  } : null);
  const afterFail = generate(review(logThrough(base, "2026-11-15", failed), "2026-11-16"), "2026-11-16");
  assert.ok(on(afterFail, "2026-11-18").workout.planned1rm < on(clean, "2026-11-18").workout.planned1rm,
    "a set short of its reps holds the squat reference");
});

test("past unlogged sessions are labelled missed but do not change the plan", () => {
  const state = logThrough(sampleState(core), "2026-11-08");
  const fresh = generate(logThrough(state, "2026-11-25"), "2026-11-26");
  const back = generate(state, "2026-11-26");
  assert.strictEqual(on(back, "2026-11-09").status, "missed");
  assert.strictEqual(on(back, "2026-11-27").status, "planned");
  assert.strictEqual(on(generate(state, "2026-11-02"), "2026-11-09").status, "planned",
    "nothing is missed before its date");
  assert.strictEqual(on(back, "2026-11-27").phase.key, on(fresh, "2026-11-27").phase.key,
    "the wave is not stepped back on its own");
  assert.deepStrictEqual(loads(on(back, "2026-11-27")), loads(on(fresh, "2026-11-27")),
    "and the loads are the ones that were planned");
});

test("adjusting after a layoff steps the wave back and pauses the reference", () => {
  const state = logThrough(sampleState(core), "2026-11-08");
  const fresh = generate(logThrough(state, "2026-11-25"), "2026-11-26");
  const back = generate(review(state, "2026-11-26"), "2026-11-26");
  assert.strictEqual(on(fresh, "2026-11-27").phase.key, "load-3");
  assert.strictEqual(on(back, "2026-11-27").phase.key, "load-2", "the first week back repeats the previous step");
  assert.match(on(back, "2026-11-27").phase.label, /back from a layoff/);
  assert.ok(on(back, "2026-11-27").workout.planned1rm < on(fresh, "2026-11-27").workout.planned1rm,
    "the reference waited during the layoff");
  assert.deepStrictEqual(loads(on(back, "2026-11-02")), loads(on(fresh, "2026-11-02")), "logged sessions are untouched");
});

test("the plan warns when the goal needs more than about 0.5 % a week", () => {
  const steep = generate(sampleState(core), "2026-11-02").warnings.join("\n");
  assert.match(steep, /Bench press needs \+0\.9 % per week to reach 100 kg/);
  assert.match(steep, /only keeps pace while logged sessions confirm it/);
  assert.strictEqual(generate(sampleState(core), "2026-11-02").warnings.filter((text) => /per week/.test(text)).length, 1,
    "several steep goals share one sentence");
  const modest = generate(sampleState(core, { lifts: { bench: [90, 94], pullup: [10, 13], squat: [110, 115] } }),
    "2026-11-02").warnings.join("\n");
  assert.doesNotMatch(modest, /per week/);
  const short = sampleState(core, { endDate: "2026-12-13" });
  assert.match(generate(short, "2026-11-02").warnings.join("\n"), /shorter than 8 weeks/, "the length warning is kept");
});

test("goal tests are spaced 72h apart by the goal deadline and followed by a post-test recovery week", () => {
  const plan = generate(sampleState(core), "2026-11-02");
  const tests = plan.sessions.filter((session) => session.isTest);
  assert.deepStrictEqual(tests.map((session) => [session.workout.liftKey, session.date]),
    [["squat", "2027-01-20"], ["pullup", "2027-01-26"], ["bench", "2027-01-29"]]);
  assert.strictEqual(plan.cycle.endDate, "2027-01-29", "the goal deadline itself does not move");
  assert.strictEqual(plan.cycle.scheduleEndDate, "2027-02-05", "one full week of post-test recovery extends past the deadline");
  const last = plan.sessions[plan.sessions.length - 1];
  assert.strictEqual(last.date, "2027-02-05");
  assert.strictEqual(last.phase.key, "recovery");

  tests.forEach((session, index) => {
    assert.ok(session.date <= plan.cycle.endDate, session.workout.liftKey + " tests on or before the goal deadline");
    tests.slice(index + 1).forEach((other) => {
      assert.ok(Math.abs(core.daysBetween(session.date, other.date)) >= 3, "every pair of tests is separated by at least 3 days");
    });
    const after = plan.sessions.filter((candidate) => candidate.date > session.date &&
      candidate.workout.liftKey === session.workout.liftKey);
    assert.ok(after.length >= 1, session.workout.liftKey + " has post-test recovery sessions");
    after.forEach((rec) => {
      assert.strictEqual(rec.phase.key, "recovery", session.workout.liftKey + " enters post-test recovery, never a 4-day max retry");
      assert.strictEqual(rec.workout.accessories.length, 0, "no heavy accessories during post-test recovery");
      assert.match(rec.workout.guidance, /Post-test recovery week/);
    });
  });

  // Bench recovery loads stay easy (60% strength, 57.5% volume) and pull-up recovery stays bodyweight.
  assert.deepStrictEqual(loads(on(plan, "2027-02-01")), [60]);
  assert.deepStrictEqual(loads(on(plan, "2027-02-05")), [57.5]);
  assert.deepStrictEqual(loads(on(plan, "2027-02-02")), [0]);
});

test("each lift peaks, tapers with an opener rehearsal, and never puts a deload before the peak or taper", () => {
  const plan = generate(sampleState(core), "2026-11-02");
  ["bench", "pullup", "squat"].forEach((key) => {
    const testDate = plan.sessions.find((session) => session.isTest && session.workout.liftKey === key).date;
    const phases = plan.sessions.filter((session) => session.workout.liftKey === key &&
      !session.type.includes("volume") && session.date < testDate).map((session) => session.phase.key);
    assert.strictEqual(phases[phases.length - 1], "opener", key + ": finishes with a taper opener rehearsal");
    assert.strictEqual(phases[phases.length - 2], "peak", key + ": has a dedicated peak week directly ahead of taper");
    assert.strictEqual(phases[phases.length - 3], "load-2", key + ": build week 2 leads into peak week");
    assert.ok(!phases.join(",").includes("deload,opener") && !phases.join(",").includes("deload,peak"),
      key + ": no deload directly before peak or taper");
    assert.match(phases[0], /^load-/, key + ": the cycle never opens with a deload");
  });

  // Bench peak -> taper -> test progression eliminates the 82.5 -> 100 gap.
  const benchPeak = on(plan, "2027-01-18");
  assert.strictEqual(benchPeak.phase.key, "peak");
  assert.deepStrictEqual(benchPeak.workout.workSets.map((set) => [set.sets, set.reps, set.loadKg]),
    [[1, 1, 92.5], [3, 2, 87.5]]);
  assert.strictEqual(benchPeak.workout.accessories.length, 0, "peak week drops accessories to clear fatigue");

  const benchPeakVol = on(plan, "2027-01-22");
  assert.strictEqual(benchPeakVol.phase.key, "peak");
  assert.deepStrictEqual(benchPeakVol.workout.workSets.map((set) => [set.sets, set.reps, set.loadKg]), [[3, 6, 67.5]]);

  const benchOpener = on(plan, "2027-01-25");
  assert.strictEqual(benchOpener.phase.key, "opener");
  assert.deepStrictEqual(benchOpener.workout.workSets.map((set) => [set.sets, set.reps, set.loadKg]),
    [[1, 1, 92.5], [2, 2, 77.5]]);
  assert.strictEqual(benchOpener.workout.accessories.length, 0);

  // 1x/week lifts (squat and pull-up) each get T-14 peak and T-7 opener.
  assert.strictEqual(on(plan, "2027-01-06").phase.key, "peak");
  assert.strictEqual(on(plan, "2027-01-13").phase.key, "opener");
  assert.strictEqual(on(plan, "2027-01-12").phase.key, "peak");
  assert.strictEqual(on(plan, "2027-01-19").phase.key, "opener");
});

test("attempts are based on what the lifter can do, capped at the goal", () => {
  // Adjusted in the test week with nothing logged all cycle, the attempts stop at the cap.
  const untrained = generate(review(sampleState(core), "2027-01-25"), "2027-01-25");
  const bench = untrained.sessions.find((session) => session.isTest && session.workout.liftKey === "bench");
  assert.deepStrictEqual(loads(bench), [85, 90, 92.5], "92/97/100 % of 1.03 × the current 90 kg");
  assert.match(bench.workout.guidance, /goal of 100 kg is above 103 %/);
  // Without an adjustment the same test is written toward the goal.
  const ahead = generate(sampleState(core), "2027-01-25").sessions
    .find((session) => session.isTest && session.workout.liftKey === "bench");
  assert.deepStrictEqual(loads(ahead), [92.5, 97.5, 100]);
  const trained = generate(logThrough(sampleState(core), "2027-01-18"), "2027-01-19");
  const ready = trained.sessions.find((session) => session.isTest && session.workout.liftKey === "bench");
  assert.deepStrictEqual(loads(ready), [92.5, 97.5, 100], "once the work is done the last attempt is the goal");
});

test("pull-up loads never go below bodyweight under the feedback program", () => {
  const plan = generate(sampleState(core, { lifts: { bench: [90, 100], pullup: [0, 5], squat: [110, 120] } }), "2026-11-02");
  plan.sessions.filter((session) => session.workout.liftKey === "pullup").forEach((session) => {
    session.workout.workSets.concat(session.workout.warmups).forEach((set) => {
      assert.ok(set.loadKg >= 0, session.date + " " + set.label + " is not an assisted load");
    });
  });
});

test("skipping a test moves it to the next open session instead of dropping it", () => {
  // Skipping bench on test day (after squat & pull-up tests are done) slides it to the first open slot next week.
  let onTestDay = sampleState(core);
  const planOnDay = generate(onTestDay, "2026-11-02");
  onTestDay = logAsPrescribed(core, planOnDay.state, on(planOnDay, "2027-01-20"));
  onTestDay = logAsPrescribed(core, onTestDay, on(planOnDay, "2027-01-26"));
  const benchTest = on(planOnDay, "2027-01-29");
  assert.strictEqual(benchTest.isTest, true);
  onTestDay = core.recordSession(onTestDay, benchTest, { status: "skipped", mainSets: [] });
  const shifted = generate(onTestDay, "2027-01-29");
  const moved = shifted.sessions.filter((session) => session.isTest && session.status !== "skipped" &&
    session.workout.liftKey === "bench");
  assert.strictEqual(moved.length, 1);
  assert.strictEqual(moved[0].date, "2027-02-01", "postponing on test day moves the test to the first open slot next week");
  assert.strictEqual(on(shifted, "2027-02-05").phase.key, "recovery");

  // Skipping earlier in the cycle keeps the test on or before the goal deadline.
  let early = sampleState(core);
  const planEarly = generate(early, "2027-01-18");
  early = core.recordSession(planEarly.state, on(planEarly, "2027-01-29"), { status: "skipped", mainSets: [] });
  early = core.recordSession(early, on(planEarly, "2027-01-25"), { status: "skipped", mainSets: [] });
  const next = generate(early, "2027-01-18").sessions.filter((session) => session.isTest &&
    session.status !== "skipped" && session.workout.liftKey === "bench");
  assert.strictEqual(next.length, 1);
  assert.strictEqual(next[0].date, "2027-01-22");
});

test("a test single logged without RPE counts as a max and leads into recovery even if below goal", () => {
  let state = sampleState(core);
  const plan = generate(state, "2027-01-29");
  const benchTest = plan.sessions.find((session) => session.isTest && session.workout.liftKey === "bench");
  assert.strictEqual(benchTest.date, "2027-01-29");
  state = core.recordSession(plan.state, benchTest, {
    status: "completed",
    mainSets: [
      { weight: 85, reps: 1, rpe: null, completed: true },
      { weight: 90, reps: 1, rpe: null, completed: true },
      { weight: 92.5, reps: 0, rpe: null, completed: false }
    ]
  });
  assert.strictEqual(state.activeCycle.lifts.bench.current1rm, 90, "the heaviest completed single is the measured 1RM");
  const after = generate(state, "2027-01-30");
  assert.deepStrictEqual(after.performance.bench.slice(-1)[0], { date: benchTest.date, value: 90, isTest: true });
  const nextBench = on(after, "2027-02-01");
  assert.strictEqual(nextBench.phase.key, "recovery", "after a completed max test, the next session is recovery rather than a 4-day max retry");
  assert.deepStrictEqual(loads(nextBench), [60]);

  // Logging the light post-test recovery session must not pull down the tested 1RM.
  const afterRecovery = logAsPrescribed(core, after.state, nextBench);
  assert.strictEqual(afterRecovery.activeCycle.lifts.bench.current1rm, 90);
});

test("pull-ups get a second weekly exposure on the day furthest from the pull day", () => {
  const plan = generate(sampleState(core), "2026-11-02");
  const hosts = plan.sessions.filter((session) => session.workout.secondary);
  assert.ok(hosts.length >= 6);
  hosts.forEach((session) => {
    assert.strictEqual(session.templateId, "push-volume", "Friday: three days from Tuesday, and not the squat strength day");
    assert.match(session.phase.key, /^load-/);
    const sets = session.workout.secondary.workSets;
    assert.strictEqual(sets[0].label, "Pull-up back-off sets");
    assert.ok(sets[0].loadKg >= 0 && sets[0].percentage <= 0.75);
  });
  assert.ok(!on(plan, "2027-01-15").workout.secondary, "no extra pulling inside the week before the pull-up test");
  const snapshot = core.createPublicSnapshot(plan.state, plan);
  const published = snapshot.sessions.find((session) => session.workout.secondary).workout.secondary;
  assert.ok(published.workSets.every((set) => !Object.hasOwn(set, "loadKg")), "pull-up loads stay private");
  assert.match(core.generateIcs(plan, {}), /Pull-up back-off sets 3×6/);
});

test("holiday calendars are applied per year and incomplete ones are flagged", () => {
  const plan = generate(sampleState(core), "2026-11-02");
  assert.ok(!on(plan, "2027-01-01"), "New Year's Day is a rest day");
  assert.match(plan.warnings.join("\n"), /New Year's Day/);
  assert.match(plan.warnings.join("\n"), /The 2027 holiday calendar is incomplete/);
  const without = core.generate(sampleState(core), [holidays(2026)], { asOfDate: "2026-11-02" });
  assert.ok(on(without, "2027-01-01"), "a missing year falls back to the weekly template");
  assert.match(without.warnings.join("\n"), /No public-holiday calendar is loaded for 2027/);
  assert.deepStrictEqual(holidays(2027).periods.flatMap((period) => period.daysOff), ["2027-01-01"]);
});

test("adopting the program leaves past and logged sessions exactly as they were", () => {
  let state = sampleState(core, { program: "legacy" });
  ["2026-11-02", "2026-11-03", "2026-11-04"].forEach((date) => {
    const plan = generate(state, date);
    state = logAsPrescribed(core, plan.state, on(plan, date));
  });
  const before = generate(state, "2026-11-26");
  assert.ok(before.sessions.every((session) => session.program !== core.FEEDBACK_PROGRAM));
  const adopted = core.adoptFeedbackProgram(state, "2026-11-26");
  assert.strictEqual(adopted.activeCycle.programRevisionFromDate, "2026-11-26");
  assert.strictEqual(core.adoptFeedbackProgram(adopted, "2026-12-01").activeCycle.programRevisionFromDate, "2026-11-26",
    "adoption happens once");
  const after = generate(adopted, "2026-11-26");
  const prescriptions = (plan, test) => plan.sessions.filter(test).map((session) => [session.id, session.phase, session.workout]);
  assert.deepStrictEqual(prescriptions(after, (session) => session.date < "2026-11-26"),
    prescriptions(before, (session) => session.date < "2026-11-26"));
  assert.ok(after.sessions.filter((session) => session.date >= "2026-11-26")
    .every((session) => session.program === core.FEEDBACK_PROGRAM));
  const archived = sampleState(core, { program: "legacy" });
  archived.activeCycle.status = "archived";
  assert.strictEqual(core.adoptFeedbackProgram(archived, "2026-11-26").activeCycle.programRevision, "legacy");
});

test("stored Chinese copy is shown in English", () => {
  const stored = sampleState(core, { program: "legacy" });
  stored.activeCycle.title = "推拉蹲 + 推";
  stored.activeCycle.template.forEach((item) => { item.label = { pull: "拉" }[item.type] || "推 · 强度"; });
  stored.activeCycle.lifts.bench.label = "杠铃卧推";
  const state = core.normalizeState(stored);
  assert.strictEqual(state.activeCycle.title, "Push / Pull / Squat · 4 sessions per week");
  assert.strictEqual(state.activeCycle.lifts.bench.label, "Bench press");
  assert.strictEqual(stored.activeCycle.lifts.bench.label, "杠铃卧推", "the input is not mutated");
  assert.doesNotMatch(JSON.stringify(core.createPublicSnapshot(state, generate(state, "2026-11-02"))), /[㐀-鿿]/);
  assert.strictEqual(core.localize("递进第 2 周"), "Build week 2");
  assert.strictEqual(core.localize("杠铃卧推 · 周期目标"), "Bench press · Goal test");
  assert.strictEqual(core.localize("2–3 分钟"), "2–3 min");
});

test("the page shows the appended recovery week in cycle meta and renders Peak, Taper, and Recovery badges", async () => {
  const { loadOwnerPage, settle } = require("./helpers/dom.js");
  const page = await loadOwnerPage({ today: "2027-01-18" });
  const meta = page.$("[data-plan-cycle-meta]").textContent;
  assert.match(meta, /Feb 5, 2027/, "cycle span includes the appended post-test recovery week");
  assert.match(meta, /goal tests by Jan 29, 2027 \(\+1 recovery week\)/);

  const peakCell = page.$('.plan-day[data-plan-date="2027-01-18"][data-session-id]');
  assert.ok(peakCell.classList.contains("is-peak"));
  assert.match(peakCell.textContent, /Peak/);
  peakCell.click();
  await settle();
  assert.match(page.$("[data-plan-detail-body]").textContent, /Peak week\./);
  assert.match(page.$("[data-plan-detail-body]").textContent, /No accessory work in this session/);
  page.$("[data-plan-close-details]").click();

  const taperCell = page.$('.plan-day[data-plan-date="2027-01-25"][data-session-id]');
  assert.match(taperCell.textContent, /Taper/);

  // Navigate to February 2027 to inspect the appended post-test recovery sessions.
  page.$("[data-plan-next]").click();
  const recoveryCell = page.$('.plan-day[data-plan-date="2027-02-01"][data-session-id]');
  assert.ok(recoveryCell, "February recovery week appears on the calendar");
  assert.match(recoveryCell.textContent, /Recovery/);
  recoveryCell.click();
  await settle();
  assert.match(page.$("[data-plan-detail-body]").textContent, /Post-test recovery week\./);
  page.close();
});

test("rescheduling an active 5-day cycle down to 4 days drops future squat-volume sessions and updates the title", () => {
  const state = sampleState(core);
  state.activeCycle.template = core.DEFAULT_TEMPLATE.concat([
    { id: "squat-volume", weekday: 6, type: "squat-volume", label: "Squat · Volume" }
  ]);
  state.activeCycle.title = core.templateTitle(state.activeCycle.template);
  assert.strictEqual(state.activeCycle.title, "Push / Pull / Squat · 5 sessions per week");

  const replanned = core.replanRemaining(state, CALENDARS, {
    fromDate: "2026-12-22",
    endDate: "2027-01-29",
    asOfDate: "2026-12-22",
    template: core.DEFAULT_TEMPLATE
  });
  assert.strictEqual(replanned.activeCycle.title, "Push / Pull / Squat · 4 sessions per week");
  const plan = generate(replanned, "2026-12-22");
  assert.strictEqual(plan.sessions.filter((session) => session.date >= "2026-12-22" &&
    session.type === "squat-volume").length, 0, "no squat-volume sessions remain after replan date");
  const squat = on(plan, "2026-12-23");
  const rdl = squat.workout.accessories.find((item) => item.name === "Romanian deadlift");
  assert.strictEqual(rdl.sets, 3, "once-weekly squat carries three posterior-chain RDL sets");
});
