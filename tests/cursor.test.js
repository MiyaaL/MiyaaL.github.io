"use strict";

// The stardust cursor: the dot is a CSS cursor image drawn by the system, so it
// cannot lag; the script only paints dust. It switches on for a real mouse,
// steps aside in reading and working areas, and stays off for touch and
// reduced motion.
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const { stubCanvas, stubFrames, stubMedia } = require("./helpers/browser-stubs.js");

const ROOT = path.join(__dirname, "..");
const SOURCE = fs.readFileSync(path.join(ROOT, "assets/js/cursor.js"), "utf8");

function page(options) {
  const settings = Object.assign({ fine: true, reduced: false }, options);
  const dom = new JSDOM(`<!doctype html><html data-theme="dark"><body>
    <header><a id="link" href="/blog/">Blog</a><button id="button" type="button">Theme</button></header>
    <main><p id="plain">Intro</p>
      <div class="post-content"><p id="article">Body <a id="article-link" href="#x">link</a></p><pre><code id="code">x</code></pre></div>
      <input id="field"><div data-cursor="system"><button id="app-button" type="button">Log</button></div>
    </main></body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const media = stubMedia(window, [[/reduced-motion/, settings.reduced], [/pointer: fine/, settings.fine]]);
  const calls = stubCanvas(window);
  const frames = stubFrames(window);
  window.eval(SOURCE);

  const move = (id, x, y, pointerType) => {
    const event = new window.Event("pointermove", { bubbles: true });
    Object.assign(event, { clientX: x, clientY: y, pointerType: pointerType || "mouse" });
    window.document.getElementById(id).dispatchEvent(event);
  };
  return {
    window, move, calls,
    tick: frames.tick,
    pendingFrames: frames.pending,
    setMedia: media.set,
    root: window.document.documentElement,
    has: (name) => window.document.documentElement.classList.contains(name),
    $: (selector) => window.document.querySelector(selector)
  };
}

test("nothing changes until a mouse actually moves", () => {
  const view = page();
  assert.strictEqual(view.has("has-cursor"), false, "the cursor is untouched on load");
  assert.strictEqual(view.$(".cursor-trail"), null);
  view.move("plain", 100, 100);
  assert.strictEqual(view.has("has-cursor"), true);
  assert.strictEqual(view.$(".cursor-trail").getAttribute("aria-hidden"), "true");
});

test("shared scripts name no page: areas opt in by attribute", () => {
  ["cursor.js", "enhance.js"].forEach((file) => {
    const source = fs.readFileSync(path.join(ROOT, "assets/js", file), "utf8");
    assert.doesNotMatch(source, /plan|quant/i, file + " does not know the Plan or Quant pages");
  });
  ["plan/index.html", "quant/index.html"].forEach((file) => {
    assert.match(fs.readFileSync(path.join(ROOT, file), "utf8"), /data-cursor="system"/, file + " opts its app out of the dot");
  });
});

test("the pointer is never a scripted element", () => {
  // A DOM node moved from pointer events trails the hand by a frame or two.
  const view = page();
  view.move("plain", 100, 100);
  view.move("link", 160, 100);
  const added = Array.from(view.window.document.body.children).filter((node) => /cursor/.test(node.className));
  assert.deepStrictEqual(added.map((node) => node.tagName), ["CANVAS"], "only the dust canvas is added");
  assert.doesNotMatch(SOURCE, /style\.transform|translate3d/);
});

test("moving scatters dust that fades out and then stops animating", () => {
  const view = page();
  view.move("plain", 100, 100);
  assert.strictEqual(view.pendingFrames(), 0, "the first position only places the dot");
  view.move("plain", 160, 100);
  assert.strictEqual(view.pendingFrames(), 1, "travel schedules one frame");
  view.tick(16);
  assert.ok(view.calls.arcs >= 1 && view.calls.arcs <= 3, "at most three grains per pointer event");
  for (let index = 0; index < 60 && view.pendingFrames(); index += 1) view.tick(16);
  assert.strictEqual(view.pendingFrames(), 0, "the loop ends once every grain has faded");
  // A long flick is capped at three grains; what it could not spend must not
  // come out as another burst on the next small movement.
  view.move("plain", 400, 100);
  for (let index = 0; index < 60 && view.pendingFrames(); index += 1) view.tick(16);
  const before = view.calls.arcs;
  view.move("plain", 401, 100);
  view.tick(16);
  assert.ok(view.calls.arcs - before <= 1, "a one-pixel nudge after a flick sheds at most one grain");
  const still = page();
  still.move("plain", 100, 100);
  still.move("plain", 103, 100);
  assert.strictEqual(still.pendingFrames(), 0, "a few pixels of travel emit nothing");
});

test("links and buttons keep the same dot", () => {
  const view = page();
  view.move("plain", 10, 10);
  const before = view.root.className;
  view.move("link", 20, 10);
  assert.strictEqual(view.root.className, before, "hovering a link changes nothing about the pointer");
  view.move("button", 30, 10);
  assert.strictEqual(view.root.className, before);
});

test("article text, code, fields and opted-in areas keep the system cursor", () => {
  const view = page();
  ["article", "article-link", "code", "field", "app-button"].forEach((id, index) => {
    view.move("plain", 10, 10 + index);
    assert.strictEqual(view.has("cursor-calm"), false);
    view.move(id, 50, 50 + index);
    assert.strictEqual(view.has("cursor-calm"), true, id + " is a calm area");
  });
});

test("touch, coarse pointers and reduced motion leave the page alone", () => {
  const touch = page();
  touch.move("plain", 100, 100, "touch");
  assert.strictEqual(touch.has("has-cursor"), false, "a touch move never hides the cursor");

  const coarse = page({ fine: false });
  coarse.move("plain", 100, 100);
  assert.strictEqual(coarse.has("has-cursor"), false);

  const reduced = page({ reduced: true });
  reduced.move("plain", 100, 100);
  reduced.move("plain", 200, 100);
  assert.strictEqual(reduced.has("has-cursor"), false);
  assert.strictEqual(reduced.pendingFrames(), 0);
});

test("turning on reduced motion mid-visit restores the system cursor", () => {
  const view = page();
  view.move("plain", 100, 100);
  view.move("plain", 200, 100);
  assert.strictEqual(view.has("has-cursor"), true);
  view.setMedia(/reduced-motion/, true);
  assert.strictEqual(view.has("has-cursor"), false);
  assert.strictEqual(view.has("cursor-calm"), false);
  assert.strictEqual(view.pendingFrames(), 0);
  view.move("plain", 300, 100);
  assert.strictEqual(view.has("has-cursor"), false, "it stays off while the preference holds");
});

test("a touch on a hybrid device sheds no dust", () => {
  const view = page();
  view.move("plain", 100, 100);
  view.move("plain", 300, 100, "touch");
  assert.strictEqual(view.pendingFrames(), 0, "a touch move emits nothing");
  view.move("plain", 320, 100);
  assert.strictEqual(view.pendingFrames(), 0, "and the first mouse move after it only re-seeds the position");
  view.move("plain", 380, 100);
  assert.strictEqual(view.pendingFrames(), 1);
});

test("the dot is a cursor image with a fallback, and calm areas are left alone", () => {
  const css = fs.readFileSync(path.join(ROOT, "assets/css/main.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = css.split("}").filter((rule) => /cursor:/.test(rule) && /\.has-cursor/.test(rule));
  assert.strictEqual(rules.length, 1, "exactly one rule replaces the cursor");
  rules[0].slice(0, rules[0].indexOf("{")).split(",").map((item) => item.trim()).filter(Boolean).forEach((selector) => {
    assert.match(selector, /^\.has-cursor:not\(\.cursor-calm\)/, selector);
  });
  assert.match(rules[0], /cursor:\s*var\(--cursor-dot\),\s*auto;/, "an image cursor always names a fallback");
  assert.doesNotMatch(css, /cursor:\s*none/, "the system cursor is never hidden");

  const images = css.match(/--cursor-dot:\s*url\('data:image\/svg\+xml,[^']+'\)\s*24 24;/g) || [];
  assert.strictEqual(images.length, 2, "one image per theme, hotspot at the centre");
  images.forEach((declaration) => {
    const svg = decodeURIComponent(declaration.slice(declaration.indexOf(",") + 1, declaration.lastIndexOf("'")));
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="48" height="48" viewBox="0 0 32 32"/,
      "48 px, well inside the 128 px browsers accept for cursor images");
    assert.ok(!/[#<>"]/.test(declaration.slice(declaration.indexOf(",") + 1, declaration.lastIndexOf("'"))),
      "the data URL is escaped");
  });
  const printRules = css.slice(css.indexOf("@media print"));
  assert.match(printRules.slice(0, printRules.indexOf("{", printRules.indexOf("{") + 1)), /\.cursor-trail\b/,
    "the dust canvas is hidden when printing");
});

test("resize is debounced and repeated moves over the same node skip closest() walks", () => {
  const timers = new Map();
  let nextTimer = 1;
  const view = page();
  view.window.setTimeout = (fn, delay) => {
    const id = nextTimer;
    nextTimer += 1;
    timers.set(id, { fn, delay });
    return id;
  };
  view.window.clearTimeout = (id) => {
    timers.delete(id);
  };

  Object.defineProperty(view.window, "innerWidth", { value: 1200, writable: true, configurable: true });
  Object.defineProperty(view.window, "innerHeight", { value: 800, writable: true, configurable: true });
  view.move("plain", 10, 10);
  const canvas = view.$(".cursor-trail");
  assert.strictEqual(canvas.width, 1200);
  assert.strictEqual(canvas.height, 800);

  // Rapid resizes do not reallocate the canvas synchronously; they coalesce into one 120ms timer.
  view.window.innerWidth = 1000;
  view.window.dispatchEvent(new view.window.Event("resize"));
  view.window.innerWidth = 960;
  view.window.dispatchEvent(new view.window.Event("resize"));
  assert.strictEqual(canvas.width, 1200, "canvas stays intact while resize events are still arriving");
  assert.strictEqual(timers.size, 1, "consecutive resize events coalesce to one pending timer");
  const [{ fn, delay }] = Array.from(timers.values());
  assert.strictEqual(delay, 120);
  timers.clear();
  fn();
  assert.strictEqual(canvas.width, 960, "canvas reallocates once after the debounce settles");

  // Moving across the same element skips repeated closest() ancestor walks.
  const article = view.$("#article");
  let closestCalls = 0;
  const origClosest = article.closest.bind(article);
  article.closest = function (selector) {
    closestCalls += 1;
    return origClosest(selector);
  };
  view.move("article", 20, 20);
  view.move("article", 30, 20);
  view.move("article", 40, 20);
  assert.strictEqual(view.has("cursor-calm"), true);
  assert.strictEqual(closestCalls, 1, "repeated pointermove events on the same target reuse the calm state");

  // Leaving clears the cached target so re-entry re-evaluates cleanly.
  view.root.dispatchEvent(new view.window.Event("mouseleave"));
  view.move("article", 45, 20);
  assert.strictEqual(closestCalls, 2);
});
