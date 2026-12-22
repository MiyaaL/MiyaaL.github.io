"use strict";

// Cycles saved before the feedback program run the calendar-anchored wave with
// the historical 5-session template. Tests of that behaviour build their
// fixtures through this wrapper, so they keep describing what an archived or
// not-yet-adopted cycle does.
const core = require("../../assets/js/plan-core.js");
const LEGACY_TEMPLATE = core.DEFAULT_TEMPLATE.concat([
  { id: "squat-volume", weekday: 6, type: "squat-volume", label: "Squat · Volume" }
]);

module.exports = Object.assign({}, core, {
  DEFAULT_TEMPLATE: core.deepClone(LEGACY_TEMPLATE),
  createDefaultState(startDate) {
    const state = core.createDefaultState(startDate);
    state.activeCycle.template = core.deepClone(LEGACY_TEMPLATE);
    state.activeCycle.title = core.templateTitle(LEGACY_TEMPLATE);
    delete state.activeCycle.programRevision;
    return state;
  }
});
