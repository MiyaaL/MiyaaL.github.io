"use strict";

// Article and card enhancements (enhance.js), code blocks (code-blocks.js) and
// the contents rail that follows the reader.
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const { stubFrames, stubMedia } = require("./helpers/browser-stubs.js");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const ENHANCE = read("assets/js/enhance.js");
const CODE_BLOCKS = read("assets/js/code-blocks.js");

const longCode = Array.from({ length: 45 }, (_, index) => "line " + (index + 1)).join("\n");

function page(options) {
  const settings = Object.assign({ fine: true, reduced: false, article: true }, options);
  const article = settings.article ? `<article class="post" lang="zh-CN"><div class="post-content">
      <p>Intro</p>
      <p id="figure-para"><img id="figure" src="/a.webp" alt="模型结构图"></p>
      <a href="/x"><img id="linked" src="/b.webp" alt="linked"></a>
      <div class="language-python highlighter-rouge"><div class="highlight"><pre class="highlight"><code>print(1)\n</code></pre></div></div>
      <div class="language-cpp highlighter-rouge"><div class="highlight"><pre class="highlight"><code>${longCode}\n</code></pre></div></div>
      <pre><code>plain</code></pre>
      <pre><code class="language-mermaid">graph TD</code></pre>
      <table id="narrow-table"><thead><tr><th>Key</th><th>Value</th><th>Note</th></tr></thead><tbody><tr><td>a</td><td>1</td><td>short</td></tr></tbody></table>
      <table id="wide-table"><thead><tr><th>Model</th><th>Date</th><th>Backbone</th><th>Setup</th><th>Score</th><th>Notes</th></tr></thead><tbody><tr><td>pi1</td><td>2026.12</td><td>Qwen3 8B language-only initialization with from-scratch ViT-g/16</td><td>Unseen cluttered rooms</td><td>83.6</td><td>Long multi-phrase description exceeding twenty four characters cleanly</td></tr></tbody></table>
    </div></article>` : "";
  const dom = new JSDOM(`<!doctype html><html data-theme="dark"><body>
    <a class="series-card" id="card" href="/courses/" data-spotlight><span id="card-title">Series</span></a>
    <p id="outside">outside</p>${article}</body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  stubMedia(window, [[/reduced-motion/, settings.reduced], [/pointer: fine/, settings.fine]]);
  const frames = stubFrames(window, 0);
  const timers = new Map();
  let nextTimer = 1;
  window.setTimeout = (fn, delay) => {
    const id = nextTimer;
    nextTimer += 1;
    timers.set(id, { fn, delay });
    return id;
  };
  window.clearTimeout = (id) => { timers.delete(id); };
  if (settings.mathPromise) {
    window.MathJax = { startup: { promise: settings.mathPromise } };
  }
  const dialogs = window.HTMLDialogElement.prototype;
  dialogs.showModal = function () { this.setAttribute("open", ""); };
  dialogs.close = function () { this.removeAttribute("open"); this.dispatchEvent(new window.Event("close")); };
  window.Element.prototype.scrollIntoView = function () { window.__scrolledTo = this; };
  window.eval(CODE_BLOCKS);
  window.eval(ENHANCE);
  return {
    window,
    $: (selector) => window.document.querySelector(selector),
    $$: (selector) => Array.from(window.document.querySelectorAll(selector)),
    flush: () => frames.tick(0),
    pendingFrames: frames.pending,
    pendingTimers: () => timers.size,
    flushTimers: () => {
      const pending = Array.from(timers.values());
      timers.clear();
      pending.forEach((entry) => entry.fn());
    },
    move: (id, x, y, pointerType) => {
      const event = new window.Event("pointermove", { bubbles: true });
      Object.assign(event, { clientX: x, clientY: y, pointerType: pointerType || "mouse" });
      window.document.getElementById(id).dispatchEvent(event);
    }
  };
}

test("articles get a reading-progress bar and other pages do not", () => {
  const view = page();
  const bar = view.$(".reading-progress");
  assert.ok(bar, "the bar is added on an article");
  assert.strictEqual(bar.getAttribute("aria-hidden"), "true");
  assert.match(bar.firstChild.style.transform, /^scaleX\(/);
  assert.strictEqual(page({ article: false }).$(".reading-progress"), null);
});

test("progress runs from the article's top to its end", () => {
  const view = page();
  const article = view.$(".post-content");
  const fill = view.$(".reading-progress > span");
  Object.defineProperty(view.window, "innerHeight", { value: 800, configurable: true });
  const at = (top) => {
    article.getBoundingClientRect = () => ({ top, height: 4800, bottom: top + 4800 });
    view.window.dispatchEvent(new view.window.Event("scroll"));
    view.flush();
    return Number(fill.style.transform.slice(7, -1));
  };
  assert.strictEqual(at(200), 0, "nothing before the article reaches the top");
  assert.strictEqual(view.$(".reading-progress").classList.contains("is-visible"), false);
  assert.strictEqual(at(-2000), 0.5);
  assert.strictEqual(view.$(".reading-progress").classList.contains("is-visible"), true);
  assert.strictEqual(at(-4000), 1);
  assert.strictEqual(at(-9000), 1, "clamped past the end");
});

test("article images open in a lightbox and give focus back on close", () => {
  const view = page();
  const figure = view.$("#figure");
  assert.ok(figure.classList.contains("is-zoomable"));
  assert.strictEqual(figure.getAttribute("role"), "button");
  assert.strictEqual(figure.tabIndex, 0);
  assert.match(figure.getAttribute("aria-label"), /模型结构图.*Enlarge image/);
  assert.strictEqual(view.$("#linked").classList.contains("is-zoomable"), false, "a linked image keeps its link");

  figure.click();
  const dialog = view.$("dialog.lightbox");
  assert.strictEqual(dialog.hasAttribute("open"), true);
  assert.match(dialog.querySelector("img").src, /\/a\.webp$/);
  assert.strictEqual(dialog.querySelector("figcaption").textContent, "模型结构图");
  assert.strictEqual(dialog.lang, "zh-CN", "the caption is announced in the article's language");

  dialog.click();
  assert.strictEqual(dialog.hasAttribute("open"), false, "a click anywhere closes it");
  assert.strictEqual(view.window.document.activeElement, figure);
  assert.strictEqual(dialog.querySelector("img").hasAttribute("src"), false);

  const key = new view.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  figure.dispatchEvent(key);
  assert.strictEqual(dialog.hasAttribute("open"), true, "Enter opens it from the keyboard");
  assert.strictEqual(key.defaultPrevented, true);
});

test("lightbox supports mouse-wheel zoom, drag-to-pan, keyboard zoom, and clean reset", () => {
  const view = page();
  const { window } = view;
  Object.defineProperty(window, "innerWidth", { value: 1000, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });

  const figure = view.$("#figure");
  figure.click();
  const dialog = view.$("dialog.lightbox");
  const large = dialog.querySelector(".lightbox-image");
  const zoomReset = dialog.querySelector(".lightbox-zoom");
  const closeButton = dialog.querySelector(".lightbox-close");

  let currentScale = 1;
  let currentTx = 0;
  let currentTy = 0;
  function syncGeom() {
    const match = large.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0(?:px)?\)\s*scale\(([-\d.]+)\)/);
    if (match) {
      currentTx = Number(match[1]);
      currentTy = Number(match[2]);
      currentScale = Number(match[3]);
    } else {
      currentTx = 0;
      currentTy = 0;
      currentScale = 1;
    }
  }
  large.getBoundingClientRect = () => {
    syncGeom();
    const w = 900 * currentScale;
    const h = 700 * currentScale;
    return {
      left: 500 + currentTx - w / 2,
      top: 400 + currentTy - h / 2,
      width: w,
      height: h
    };
  };

  assert.strictEqual(zoomReset.hidden, true, "zoom indicator stays hidden at 100%");
  assert.strictEqual(dialog.classList.contains("is-zoomed"), false);

  // Wheel up zooms in and prevents background scroll.
  const wheelIn = new window.WheelEvent("wheel", {
    deltaY: -120,
    clientX: 700,
    clientY: 400,
    bubbles: true,
    cancelable: true
  });
  dialog.dispatchEvent(wheelIn);
  assert.strictEqual(wheelIn.defaultPrevented, true);
  syncGeom();
  assert.ok(currentScale > 1.25 && currentScale < 1.35, "wheel up zooms smoothly in");
  assert.ok(currentTx < 0, "zooming right of center shifts image left to anchor cursor");
  assert.strictEqual(dialog.classList.contains("is-zoomed"), true);
  assert.strictEqual(zoomReset.hidden, false);
  assert.strictEqual(zoomReset.textContent, Math.round(currentScale * 100) + "%");

  // Zoom in strongly to test upper bound clamp (600%).
  for (let i = 0; i < 20; i += 1) {
    dialog.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -200, clientX: 500, clientY: 400, bubbles: true, cancelable: true }));
  }
  syncGeom();
  assert.strictEqual(currentScale, 6, "zoom clamps at 6x");
  assert.strictEqual(zoomReset.textContent, "600%");

  // Dragging pans the zoomed image and does not close on trailing click.
  const startTx = currentTx;
  const startTy = currentTy;
  const down = new window.Event("pointerdown", { bubbles: true, cancelable: true });
  Object.assign(down, { button: 0, pointerId: 1, clientX: 400, clientY: 300 });
  large.dispatchEvent(down);
  assert.strictEqual(dialog.classList.contains("is-dragging"), true);

  const move = new window.Event("pointermove", { bubbles: true });
  Object.assign(move, { pointerId: 1, clientX: 480, clientY: 350 });
  dialog.dispatchEvent(move);
  syncGeom();
  assert.ok(Math.abs(currentTx - (startTx + 80)) < 0.2);
  assert.ok(Math.abs(currentTy - (startTy + 50)) < 0.2);

  const up = new window.Event("pointerup", { bubbles: true });
  Object.assign(up, { pointerId: 1, clientX: 480, clientY: 350 });
  dialog.dispatchEvent(up);
  assert.strictEqual(dialog.classList.contains("is-dragging"), false);

  large.click();
  assert.strictEqual(dialog.hasAttribute("open"), true, "dragging then clicking image keeps lightbox open");

  // Double-clicking the zoomed image resets zoom back to 100% without closing.
  large.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  syncGeom();
  assert.strictEqual(currentScale, 1);
  assert.strictEqual(zoomReset.hidden, true);
  assert.strictEqual(dialog.hasAttribute("open"), true);

  // Keyboard + / - / 0 control zoom while open.
  dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true }));
  syncGeom();
  assert.strictEqual(currentScale, 1.25);
  zoomReset.click();
  syncGeom();
  assert.strictEqual(currentScale, 1, "clicking the zoom pill resets to 100%");

  // Wheel down past 1x clamps cleanly at 100%.
  dialog.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -120, clientX: 500, clientY: 400, bubbles: true, cancelable: true }));
  dialog.dispatchEvent(new window.WheelEvent("wheel", { deltaY: 240, clientX: 500, clientY: 400, bubbles: true, cancelable: true }));
  syncGeom();
  assert.strictEqual(currentScale, 1);
  assert.strictEqual(dialog.classList.contains("is-zoomed"), false);

  // Closing while zoomed resets transform so the next open starts fresh at 100%.
  dialog.dispatchEvent(new window.KeyboardEvent("keydown", { key: "+", bubbles: true, cancelable: true }));
  assert.strictEqual(dialog.classList.contains("is-zoomed"), true);
  closeButton.click();
  assert.strictEqual(dialog.hasAttribute("open"), false);
  assert.strictEqual(dialog.classList.contains("is-zoomed"), false);
  assert.strictEqual(large.style.transform, "");
});

test("code blocks get a header with the language and the copy button", () => {
  const view = page();
  const headers = view.$$(".code-header");
  assert.deepStrictEqual(headers.map((header) => header.querySelector(".code-language").textContent),
    ["Python", "C++", "Code"], "named languages, a neutral label otherwise, and no header on Mermaid");
  headers.forEach((header) => {
    assert.ok(header.querySelector(".code-tools .copy-code"), "the copy button sits in the header");
    assert.strictEqual(header.parentNode.firstChild, header, "the header is the first thing in the frame");
  });
  assert.strictEqual(view.$$(".copy-code").length, 3, "the button is moved, not duplicated");
  assert.strictEqual(view.$(".language-mermaid").closest(".has-code-header"), null);
});

test("only long code blocks fold, and folding is announced", () => {
  const view = page();
  const folds = view.$$(".code-fold");
  assert.strictEqual(folds.length, 1, "the 45-line block folds; the short ones do not");
  const fold = folds[0];
  const frame = fold.closest(".has-code-header");
  assert.ok(frame.classList.contains("is-folded"), "long blocks start folded");
  assert.strictEqual(fold.textContent, "Show all 45 lines");
  assert.strictEqual(fold.getAttribute("aria-expanded"), "false");
  assert.ok(view.window.document.getElementById(fold.getAttribute("aria-controls")), "aria-controls points at the code");
  assert.strictEqual(frame.querySelector("pre").textContent.split("\n").length, 46, "folding hides nothing from the DOM or the copy button");

  fold.click();
  assert.strictEqual(frame.classList.contains("is-folded"), false);
  assert.strictEqual(fold.textContent, "Collapse");
  assert.strictEqual(fold.getAttribute("aria-expanded"), "true");

  frame.getBoundingClientRect = () => ({ top: -600 });
  fold.click();
  assert.strictEqual(view.window.__scrolledTo, frame, "collapsing from below brings the block back into view");
});

test("the spotlight follows the mouse over a card and switches off elsewhere", () => {
  const view = page();
  const card = view.$("#card");
  card.getBoundingClientRect = () => ({ left: 100, top: 50 });
  view.move("card-title", 180, 90);
  view.flush();
  assert.ok(card.classList.contains("is-spotlit"));
  assert.strictEqual(card.style.getPropertyValue("--spot-x"), "80.0px");
  assert.strictEqual(card.style.getPropertyValue("--spot-y"), "40.0px");
  view.move("outside", 10, 10);
  assert.strictEqual(card.classList.contains("is-spotlit"), false);

  const touch = page();
  touch.move("card", 180, 90, "touch");
  assert.strictEqual(touch.$("#card").classList.contains("is-spotlit"), false, "touch never lights a card");
  const coarse = page({ fine: false });
  coarse.move("card", 180, 90);
  assert.strictEqual(coarse.$("#card").classList.contains("is-spotlit"), false);
});

test("article tables get scrollable wrappers and wide-column sizing classes", () => {
  const view = page();
  const narrow = view.$("#narrow-table");
  const wide = view.$("#wide-table");

  const narrowWrap = narrow.parentNode;
  const wideWrap = wide.parentNode;
  assert.ok(narrowWrap.classList.contains("table-wrap"));
  assert.strictEqual(narrowWrap.classList.contains("is-wide"), false, "3-column tables stay unflagged");
  assert.ok(wideWrap.classList.contains("table-wrap"));
  assert.ok(wideWrap.classList.contains("is-wide"), "5+ column tables get wide sizing hints");

  const wideRowCells = Array.from(wide.querySelectorAll("tbody tr td"));
  assert.strictEqual(wideRowCells[0].className, "", "first column is reserved for row headers");
  assert.ok(wideRowCells[1].classList.contains("col-compact"), "short values stay single-line");
  assert.ok(wideRowCells[2].classList.contains("col-prose"), "long text columns get generous min-width");
  assert.ok(wideRowCells[3].classList.contains("col-medium"), "medium text columns get medium min-width");
  assert.ok(wideRowCells[4].classList.contains("col-compact"));
  assert.ok(wideRowCells[5].classList.contains("col-prose"));

  Object.defineProperty(wideWrap, "clientWidth", { value: 900, configurable: true });
  Object.defineProperty(wideWrap, "scrollWidth", { value: 1400, configurable: true });
  wideWrap.scrollLeft = 0;

  // Multiple resize events stay debounced during window drag (zero layout reads per drag frame).
  view.window.dispatchEvent(new view.window.Event("resize"));
  view.window.dispatchEvent(new view.window.Event("resize"));
  view.flush();
  assert.strictEqual(wideWrap.classList.contains("is-overflowing"), false, "table sync waits until drag resize settles");
  view.flushTimers();
  view.flush();
  assert.strictEqual(wideWrap.classList.contains("is-overflowing"), true);
  assert.strictEqual(wideWrap.classList.contains("is-scrolled-left"), false);
  assert.strictEqual(wideWrap.tabIndex, 0);
  assert.strictEqual(wideWrap.getAttribute("role"), "region");
  assert.strictEqual(wideWrap.getAttribute("aria-label"), "Scrollable table");

  // Unchanged resize frames must not touch table attributes again.
  let attrWrites = 0;
  const origSetAttr = wideWrap.setAttribute.bind(wideWrap);
  wideWrap.setAttribute = function (...args) {
    attrWrites += 1;
    return origSetAttr(...args);
  };
  view.window.dispatchEvent(new view.window.Event("resize"));
  view.flushTimers();
  view.flush();
  assert.strictEqual(attrWrites, 0, "redundant resize frames skip attribute mutations");

  wideWrap.scrollLeft = 48;
  wideWrap.dispatchEvent(new view.window.Event("scroll"));
  wideWrap.dispatchEvent(new view.window.Event("scroll"));
  view.flush();
  assert.strictEqual(wideWrap.classList.contains("is-scrolled-left"), true);
  assert.strictEqual(attrWrites, 0, "table scroll updates only scrolled-left state");
});

test("off-screen content-visibility waits for MathJax and resize listeners stay debounced", async () => {
  let resolveMath;
  const mathPromise = new Promise((resolve) => { resolveMath = resolve; });
  const view = page({ mathPromise });
  const content = view.$(".post-content");

  assert.strictEqual(view.$("#figure-para").classList.contains("post-figure"), true,
    "standalone figure paragraphs are tagged for margin-safe containment");
  assert.strictEqual(view.$("#figure").getAttribute("decoding"), "async");
  assert.strictEqual(content.classList.contains("is-cv-ready"), false,
    "content-visibility stays off until MathJax finishes measuring");

  resolveMath();
  await new Promise((resolve) => setImmediate(resolve));
  view.flush();
  assert.strictEqual(content.classList.contains("is-cv-ready"), false, "waits one painted frame after MathJax");
  view.flush();
  assert.strictEqual(content.classList.contains("is-cv-ready"), true,
    "enables content-visibility: auto after initial post-MathJax paint");

  // CSS and MathJax config contracts for smooth resizing.
  const postCss = read("assets/css/post.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(postCss, /\.post-content\.is-cv-ready\s*>\s*\*\s*\{[^}]*content-visibility:\s*auto/);
  assert.match(postCss, /@media print[\s\S]*?\.post-content\.is-cv-ready\s*>\s*\*\s*\{[^}]*content-visibility:\s*visible/);
  assert.match(postCss, /\.post-content\s+mjx-container\[display="true"\]\s*\{[^}]*contain:\s*layout style/);
  assert.doesNotMatch(postCss.slice(postCss.indexOf("@media (max-width: 1240px)")), /backdrop-filter:/);
  assert.doesNotMatch(read("assets/css/main.css"), /text-rendering:\s*optimizeLegibility/);
  assert.match(read("_includes/head.html"), /enableMenu:\s*false/);

  // post-toc.js debounces resize and stops scanning headings once past threshold.
  const tocDom = new JSDOM(`<!doctype html><html><body>
    <article class="post">
      <div class="container post-body" data-post-body>
        <aside class="post-toc" data-post-toc hidden>
          <button class="post-toc-toggle" type="button" aria-expanded="false">Contents</button>
          <nav class="post-toc-nav"><ol class="post-toc-list"></ol></nav>
        </aside>
        <div class="post-main"><div class="post-content">
          <h2 id="h1">One</h2><h2 id="h2">Two</h2><h2 id="h3">Three</h2><h2 id="h4">Four</h2>
        </div></div>
      </div>
    </article></body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const tw = tocDom.window;
  stubMedia(tw, [[/max-width: 1240px/, false]]);
  const tocFrames = stubFrames(tw, 0);
  const tocTimers = new Map();
  let tocTimerId = 1;
  tw.setTimeout = (fn, delay) => { const id = tocTimerId++; tocTimers.set(id, { fn, delay }); return id; };
  tw.clearTimeout = (id) => { tocTimers.delete(id); };

  const tops = [-200, 40, 500, 1200];
  const reads = [0, 0, 0, 0];
  Array.from(tw.document.querySelectorAll("h2")).forEach((h, i) => {
    h.getBoundingClientRect = () => { reads[i] += 1; return { top: tops[i] }; };
  });

  tw.eval(read("assets/js/post-toc.js"));
  assert.deepStrictEqual(reads, [1, 1, 1, 0], "early-break stops before measuring headings further below the fold");

  // Resize does not read heading rects until the 120ms debounce finishes.
  reads.fill(0);
  tw.dispatchEvent(new tw.Event("resize"));
  tw.dispatchEvent(new tw.Event("resize"));
  tocFrames.tick(0);
  assert.deepStrictEqual(reads, [0, 0, 0, 0], "resize stays debounced during active drag");
  assert.strictEqual(tocTimers.size, 1);
  Array.from(tocTimers.values())[0].fn();
  tocFrames.tick(0);
  assert.deepStrictEqual(reads, [1, 1, 1, 0], "debounced resize updates active heading once with early break");
});

test("the contents rail and reading column sit in one centered left-TOC container", () => {
  const css = read("assets/css/post.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector) => {
    const match = css.match(new RegExp("(?:^|\\})\\s*" + selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"));
    return match ? match[1] : "";
  };
  // A sticky child inside a start-aligned grid item has no room to travel, so
  // the rail must be sticky itself and scroll its own overflow.
  assert.match(rule(".post-toc"), /position:\s*sticky/);
  assert.match(rule(".post-toc"), /grid-column:\s*1/);
  assert.match(rule(".post-toc"), /max-height:\s*calc\(100vh - \d+px\)/);
  assert.match(rule(".post-toc"), /overflow-y:\s*auto/);
  assert.match(rule(".post-body.has-post-toc"), /var\(--content-width\)/);
  assert.match(rule(".post-main"), /grid-column:\s*2/);
  assert.match(rule(".post-main"), /max-width:\s*var\(--reading-width\)/);
  assert.match(rule(".post.has-post-toc .post-header.post-container"), /padding-left:\s*calc\(/);
  assert.doesNotMatch(css, /\.post:has\(/, "article root avoids :has() to prevent full-subtree invalidation");
  assert.match(rule(".post-content .table-wrap"), /contain:\s*layout style/);
  assert.match(rule(':root[data-theme="dark"] .post-content img'), /opacity:\s*0\.9/);
  assert.doesNotMatch(rule(':root[data-theme="dark"] .post-content img'), /filter:/);
  assert.match(rule('.post-content img[src$=".svg"]'), /width:\s*100%/);
  assert.doesNotMatch(css, /\.post-toc-panel\s*\{[^}]*position:\s*sticky/);
  const narrowStart = css.indexOf("@media (max-width: 1240px)");
  assert.notStrictEqual(narrowStart, -1, "narrow TOC media query exists");
  const narrow = css.slice(narrowStart);
  assert.doesNotMatch(narrow.slice(0, narrow.indexOf("@media (max-width: 620px)")), /position:\s*static/,
    "it keeps following on narrow screens");
  const script = read("assets/js/post-toc.js");
  assert.match(script, /max-width:\s*1240px/, "TOC script matches the narrow CSS breakpoint");
  assert.match(script, /function revealActive/);
  assert.doesNotMatch(script, /scrollIntoView/, "revealing the entry must never scroll the page itself");

  // Running post-toc.js tags both .post-body and its ancestor <article class="post">.
  const tocDom = new JSDOM(`<!doctype html><html><body>
    <article class="post">
      <header class="post-header container post-container"><h1>Title</h1></header>
      <div class="container post-body" data-post-body>
        <aside class="post-toc" data-post-toc hidden>
          <button class="post-toc-toggle" type="button" aria-expanded="false">Contents</button>
          <nav class="post-toc-nav"><ol class="post-toc-list"></ol></nav>
        </aside>
        <div class="post-main"><div class="post-content"><h2>One</h2><p>Body</p><h2>Two</h2></div></div>
      </div>
    </article></body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  stubMedia(tocDom.window, [[/max-width: 1240px/, false]]);
  stubFrames(tocDom.window, 0);
  tocDom.window.eval(script);
  assert.strictEqual(tocDom.window.document.querySelector(".post-body").classList.contains("has-post-toc"), true);
  assert.strictEqual(tocDom.window.document.querySelector(".post").classList.contains("has-post-toc"), true);
});

test("each module has one job and site scripts share nothing but the theme event", () => {
  const theme = read("assets/js/theme.js");
  assert.match(theme, /new CustomEvent\("site-theme-change"/);
  assert.doesNotMatch(theme, /copy-code|post-search/, "theme.js only handles the theme");
  assert.doesNotMatch(ENHANCE, /copy-code|code-header/, "code blocks are built in one place");
  assert.match(read("blog/index.html"), /^scripts: \[blog-search\]$/m, "search is loaded by the page that has the form");
  assert.match(read("_layouts/post.html"), /^scripts: \[code-blocks, post-toc\]$/m);
  const layout = read("_layouts/default.html");
  assert.doesNotMatch(layout, /page\.(plan|quant)\b/, "the layout loads what pages declare, not per-page flags");
});
