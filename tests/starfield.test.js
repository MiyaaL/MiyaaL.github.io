"use strict";

// Starfield background (assets/js/starfield.js): pre-renders glow sprites once,
// pauses animation while resizing, and skips off-screen moon layout reads on scroll.
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const { stubCanvas, stubFrames, stubMedia } = require("./helpers/browser-stubs.js");

const ROOT = path.join(__dirname, "..");
const SOURCE = fs.readFileSync(path.join(ROOT, "assets/js/starfield.js"), "utf8");

function page(options) {
  const settings = Object.assign({ reduced: false, theme: "dark", width: 1600, height: 900 }, options);
  const dom = new JSDOM(`<!doctype html><html data-theme="${settings.theme}"><body>
    <canvas class="space-background" data-starfield></canvas>
    <div class="moon" aria-hidden="true"></div>
  </body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  Object.defineProperty(window, "innerWidth", { value: settings.width, writable: true, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: settings.height, writable: true, configurable: true });
  Object.defineProperty(window, "scrollY", { value: 0, writable: true, configurable: true });

  const timers = new Map();
  let nextTimer = 1;
  window.setTimeout = (fn, delay) => {
    const id = nextTimer;
    nextTimer += 1;
    timers.set(id, { fn, delay });
    return id;
  };
  window.clearTimeout = (id) => { timers.delete(id); };

  stubMedia(window, [[/reduced-motion/, settings.reduced]]);
  const calls = stubCanvas(window);
  const frames = stubFrames(window, 1000);

  let moonReads = 0;
  const moon = window.document.querySelector(".moon");
  moon.getBoundingClientRect = () => {
    moonReads += 1;
    return { left: 1400, right: 1472, top: 118 - window.scrollY, bottom: 190 - window.scrollY, width: 72, height: 72 };
  };

  window.eval(SOURCE);

  return {
    window, calls, timers,
    tick: frames.tick,
    pendingFrames: frames.pending,
    moonReads: () => moonReads,
    resetMoonReads: () => { moonReads = 0; },
    flushTimers: () => {
      const pending = Array.from(timers.values());
      timers.clear();
      pending.forEach((entry) => entry.fn());
    }
  };
}

test("starfield pre-renders glow sprites once instead of allocating gradients every frame", () => {
  const view = page();
  assert.strictEqual(view.calls.radialGradients, 3, "only three palette glow sprites are created at startup");
  const initialImages = view.calls.images;

  for (let i = 0; i < 10; i += 1) {
    view.tick(40);
  }
  assert.strictEqual(view.calls.radialGradients, 3, "animation frames never allocate new radial gradients");
  assert.ok(view.calls.images > initialImages, "bright stars blit cached glow sprites via drawImage");
});

test("starfield pauses animation during active resize and resumes after debounce", () => {
  const view = page();
  assert.strictEqual(view.pendingFrames(), 1, "animation starts running on dark theme");

  view.window.innerWidth = 1440;
  view.window.dispatchEvent(new view.window.Event("resize"));
  assert.strictEqual(view.pendingFrames(), 0, "animation pauses immediately while dragging the window");
  assert.strictEqual(view.timers.size, 1);

  view.window.innerWidth = 1380;
  view.window.dispatchEvent(new view.window.Event("resize"));
  assert.strictEqual(view.pendingFrames(), 0);
  assert.strictEqual(view.timers.size, 1, "rapid resizes coalesce into a single timer");

  view.flushTimers();
  assert.strictEqual(view.pendingFrames(), 1, "animation resumes once resize settles");
});

test("starfield batches scroll moon reads in rAF and skips them once scrolled past the moon", () => {
  const view = page();
  view.resetMoonReads();

  // Near the top of the page, repeated scroll events coalesce to one rAF read.
  view.window.scrollY = 40;
  view.window.dispatchEvent(new view.window.Event("scroll"));
  view.window.scrollY = 80;
  view.window.dispatchEvent(new view.window.Event("scroll"));
  assert.strictEqual(view.moonReads(), 0, "scroll defers moon measurement until animation frame");
  view.tick(16);
  assert.strictEqual(view.moonReads(), 1, "multiple scroll events trigger a single getBoundingClientRect");

  // Once well below the moon, scroll events skip layout reads completely.
  view.resetMoonReads();
  view.window.scrollY = 1200;
  view.window.dispatchEvent(new view.window.Event("scroll"));
  view.window.scrollY = 1800;
  view.window.dispatchEvent(new view.window.Event("scroll"));
  view.tick(16);
  assert.strictEqual(view.moonReads(), 0, "off-screen moon requires zero getBoundingClientRect calls");
});
