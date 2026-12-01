"use strict";

// Completion burst and the calendar's "today" pulse.
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { loadOwnerPage, assessedState, settle } = require("./helpers/dom.js");
const { stubCanvas, stubFrames, stubMedia } = require("./helpers/browser-stubs.js");

const CSS = fs.readFileSync(path.join(__dirname, "../assets/css/plan.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

async function ownerPage(today, options) {
  const settings = options || {};
  let drawn;
  let frames;
  const page = await loadOwnerPage({
    today,
    state: assessedState,
    before(window) {
      // The app asks matchMedia for the mobile layout and for reduced motion.
      stubMedia(window, [[/reduced-motion/, settings.reducedMotion], [/max-width/, settings.mobile]]);
      drawn = stubCanvas(window, { available: !settings.noCanvas });
      frames = stubFrames(window);
    }
  });
  const { window, core, memory, $ } = page;
  return {
    window, core, memory, $, drawn,
    canvas: () => $(".plan-celebration"),
    frames: () => frames.pending(),
    tick: (ms) => frames.tick(ms),
    async open(date) {
      window.document.querySelector('.plan-day[data-plan-date="' + date + '"][data-session-id]').click();
      await settle();
    },
    async save() {
      $("[data-save-log]").click();
      await settle();
    }
  };
}

test("saving a completed log bursts star dust and cleans up after itself", async () => {
  const page = await ownerPage("2026-11-02");
  assert.strictEqual(page.canvas(), null, "nothing is on the page before a save");
  await page.open("2026-11-02");
  await page.save();
  assert.strictEqual((await page.memory.loadPrivate()).version, 2, "the log was saved");
  const canvas = page.canvas();
  assert.ok(canvas, "the burst canvas is added once the save succeeds");
  assert.strictEqual(canvas.getAttribute("aria-hidden"), "true");
  assert.strictEqual(page.frames(), 1, "one animation frame is pending");
  page.tick(16);
  assert.strictEqual(page.drawn.arcs, 28, "a normal session throws 28 grains");
  for (let index = 0; index < 120 && page.frames(); index += 1) page.tick(16);
  assert.strictEqual(page.frames(), 0, "the loop stops when the last grain fades");
  assert.strictEqual(page.canvas(), null, "and the canvas is removed");
  page.window.close();
});

test("the burst lasts between 0.7 and 1.1 seconds", async () => {
  const page = await ownerPage("2026-11-02");
  await page.open("2026-11-02");
  await page.save();
  let elapsed = 0;
  while (page.frames() && elapsed < 3000) { page.tick(16); elapsed += 16; }
  assert.ok(elapsed >= 700 && elapsed <= 1100 + 32, "ran for " + elapsed + " ms");
  page.window.close();
});

test("reaching the goal on a test day throws the larger burst", async () => {
  const page = await ownerPage("2027-01-25");
  const testCell = Array.from(page.window.document.querySelectorAll(".plan-day[data-session-id]"))
    .find((cell) => /Bench press · Goal test/.test(cell.textContent) || /Goal test/.test(cell.getAttribute("aria-label") || ""));
  assert.ok(testCell, "the bench goal test is on the calendar");
  testCell.click();
  await settle();
  const rows = page.window.document.querySelectorAll("[data-log-set]");
  const last = rows[rows.length - 1];
  last.querySelector("[data-log-weight]").value = "100";
  last.querySelector("[data-log-reps]").value = "1";
  await page.save();
  assert.ok(page.canvas(), "the burst is shown");
  page.tick(16);
  assert.strictEqual(page.drawn.arcs, 60, "a reached goal throws 60 grains");
  page.window.close();
});

test("a test day that falls short of the goal gets the normal burst", async () => {
  const page = await ownerPage("2027-01-25");
  Array.from(page.window.document.querySelectorAll(".plan-day[data-session-id]"))
    .find((cell) => /Goal test/.test(cell.getAttribute("aria-label") || cell.textContent)).click();
  await settle();
  page.window.document.querySelectorAll("[data-log-set]").forEach((row) => {
    row.querySelector("[data-log-weight]").value = "92.5";
    row.querySelector("[data-log-reps]").value = "1";
  });
  await page.save();
  page.tick(16);
  assert.strictEqual(page.drawn.arcs, 28);
  page.window.close();
});

test("no burst under reduced motion, without a canvas, on a failed save, or on a skip", async () => {
  const reduced = await ownerPage("2026-11-02", { reducedMotion: true });
  await reduced.open("2026-11-02");
  await reduced.save();
  assert.strictEqual((await reduced.memory.loadPrivate()).version, 2, "the save itself still happens");
  assert.strictEqual(reduced.canvas(), null, "reduced motion: no canvas at all");
  assert.strictEqual(reduced.frames(), 0);
  reduced.window.close();

  const plain = await ownerPage("2026-11-02", { noCanvas: true });
  await plain.open("2026-11-02");
  await plain.save();
  assert.strictEqual(plain.canvas(), null, "no 2D context: nothing is added");
  plain.window.close();

  const failing = await ownerPage("2026-11-02");
  await failing.open("2026-11-02");
  failing.memory.failNextSave = "network_down";
  await failing.save();
  assert.strictEqual((await failing.memory.loadPrivate()).version, 1, "nothing was saved");
  assert.strictEqual(failing.canvas(), null, "a failed save is not celebrated");
  failing.window.close();

  const conflicted = await ownerPage("2026-11-02");
  await conflicted.open("2026-11-02");
  conflicted.memory.failNextSave = "version_conflict";
  await conflicted.save();
  assert.strictEqual(conflicted.canvas(), null, "a conflict is not celebrated");
  conflicted.window.close();

  const skipping = await ownerPage("2026-11-02");
  await skipping.open("2026-11-02");
  skipping.$("[data-skip-session]").click();
  await settle(skipping.window);
  assert.strictEqual((await skipping.memory.loadPrivate()).version, 2, "the skip was saved");
  assert.strictEqual(skipping.canvas(), null, "skipping is not celebrated");
  skipping.window.close();
});

test("today is marked in the month grid and in the agenda", async () => {
  const page = await ownerPage("2026-11-18");
  const cells = page.window.document.querySelectorAll(".plan-day.is-today");
  assert.strictEqual(cells.length, 1);
  assert.strictEqual(cells[0].dataset.planDate, "2026-11-18");
  page.window.close();

  const phone = await ownerPage("2026-11-18", { mobile: true });
  const rows = phone.window.document.querySelectorAll(".plan-agenda-day.is-today");
  assert.strictEqual(rows.length, 1, "the agenda marks the same day");
  assert.match(rows[0].textContent, /Nov 18/);
  assert.strictEqual(phone.window.document.querySelectorAll(".plan-agenda-day").length, 7);
  phone.window.close();
});

test("the today pulse is opacity-only, ends on the resting state, and stops for reduced motion", () => {
  const rule = (selector) => {
    const start = CSS.indexOf(selector + " {");
    assert.ok(start >= 0, selector);
    return CSS.slice(start, CSS.indexOf("}", start));
  };
  const halo = rule(".plan-day.is-today::after");
  assert.match(halo, /animation:\s*plan-today-pulse 2\.8s ease-in-out infinite/);
  assert.match(halo, /pointer-events:\s*none/);
  assert.match(halo, /opacity:\s*0;/, "at rest the halo is invisible and only the static ring shows");
  assert.match(halo, /var\(--accent\)/);
  assert.match(halo, /var\(--accent-soft\)/);
  assert.match(rule(".plan-day.is-today"), /box-shadow:\s*inset 0 0 0 1\.5px var\(--accent\)/, "the static ring stays");

  const frames = CSS.slice(CSS.indexOf("@keyframes plan-today-pulse"), CSS.indexOf("@keyframes plan-today-pulse") + 200);
  assert.match(frames, /0%,\s*100% \{\s*opacity:\s*0;/, "the keyframes end where the static state is");
  assert.doesNotMatch(frames.slice(0, frames.indexOf("}\n}") + 1 || undefined), /transform|width|height|margin|padding/,
    "nothing that could shift layout is animated");

  const reduced = CSS.slice(CSS.indexOf("@media (prefers-reduced-motion: reduce)"));
  assert.match(reduced, /\.plan-day\.is-today::after,\s*\.plan-agenda-day\.is-today \.plan-agenda-date::before \{\s*animation:\s*none;/);
  assert.match(reduced, /\.plan-celebration \{\s*display:\s*none;/);

  const burst = rule(".plan-celebration");
  assert.match(burst, /position:\s*fixed/);
  assert.match(burst, /pointer-events:\s*none/);
});
