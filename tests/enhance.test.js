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
      <img id="figure" src="/a.webp" alt="模型结构图">
      <a href="/x"><img id="linked" src="/b.webp" alt="linked"></a>
      <div class="language-python highlighter-rouge"><div class="highlight"><pre class="highlight"><code>print(1)\n</code></pre></div></div>
      <div class="language-cpp highlighter-rouge"><div class="highlight"><pre class="highlight"><code>${longCode}\n</code></pre></div></div>
      <pre><code>plain</code></pre>
      <pre><code class="language-mermaid">graph TD</code></pre>
    </div></article>` : "";
  const dom = new JSDOM(`<!doctype html><html data-theme="dark"><body>
    <a class="series-card" id="card" href="/courses/" data-spotlight><span id="card-title">Series</span></a>
    <p id="outside">outside</p>${article}</body></html>`, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  stubMedia(window, [[/reduced-motion/, settings.reduced], [/pointer: fine/, settings.fine]]);
  const frames = stubFrames(window, 0);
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

test("the contents rail itself is the sticky element", () => {
  const css = read("assets/css/post.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector) => {
    const match = css.match(new RegExp("(?:^|\\})\\s*" + selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*\\{([^}]*)\\}"));
    return match ? match[1] : "";
  };
  // A sticky child inside a start-aligned grid item has no room to travel, so
  // the rail must be sticky itself and scroll its own overflow.
  assert.match(rule(".post-toc"), /position:\s*sticky/);
  assert.match(rule(".post-toc"), /max-height:\s*calc\(100vh - \d+px\)/);
  assert.match(rule(".post-toc"), /overflow-y:\s*auto/);
  assert.doesNotMatch(css, /\.post-toc-panel\s*\{[^}]*position:\s*sticky/);
  const narrowStart = css.indexOf("@media (max-width: 1160px)");
  assert.notStrictEqual(narrowStart, -1, "narrow TOC media query exists");
  const narrow = css.slice(narrowStart);
  assert.doesNotMatch(narrow.slice(0, narrow.indexOf("@media (max-width: 620px)")), /position:\s*static/,
    "it keeps following on narrow screens");
  const script = read("assets/js/post-toc.js");
  assert.match(script, /max-width:\s*1160px/, "TOC script matches the narrow CSS breakpoint");
  assert.match(script, /function revealActive/);
  assert.doesNotMatch(script, /scrollIntoView/, "revealing the entry must never scroll the page itself");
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
