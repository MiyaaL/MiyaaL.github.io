// Small page enhancements that sit on top of the static HTML:
//   - a reading-progress bar on articles,
//   - click-to-enlarge for article images,
//   - a header with the language name on code blocks, and folding for long ones,
//   - a soft spotlight that follows the mouse across cards.
// Each one is independent and does nothing on pages that lack its markup.
(function () {
  "use strict";

  var root = document.documentElement;
  var reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };
  var finePointer = window.matchMedia ? window.matchMedia("(hover: hover) and (pointer: fine)") : { matches: false };

  // ---- Reading progress ---------------------------------------------------
  function initProgress() {
    var article = document.querySelector(".post-content");
    if (!article) return;
    var bar = document.createElement("div");
    bar.className = "reading-progress";
    bar.setAttribute("aria-hidden", "true");
    var fill = document.createElement("span");
    bar.appendChild(fill);
    document.body.appendChild(bar);

    var ticking = false;
    function update() {
      ticking = false;
      var rect = article.getBoundingClientRect();
      var viewport = window.innerHeight || root.clientHeight;
      // 0 when the article's top reaches the top of the window, 1 when its end
      // reaches the bottom of the window.
      var distance = rect.height - viewport;
      var progress = distance > 0 ? -rect.top / distance : (rect.top <= 0 ? 1 : 0);
      progress = Math.max(0, Math.min(1, progress));
      fill.style.transform = "scaleX(" + progress.toFixed(4) + ")";
      bar.classList.toggle("is-visible", rect.top < 0);
    }
    function request() {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(update);
      }
    }
    window.addEventListener("scroll", request, { passive: true });
    window.addEventListener("resize", request);
    update();
  }

  // ---- Image lightbox -----------------------------------------------------
  function initLightbox() {
    var images = Array.prototype.slice.call(document.querySelectorAll(".post-content img"));
    if (!images.length || typeof HTMLDialogElement === "undefined") return;

    var dialog = document.createElement("dialog");
    dialog.className = "lightbox";
    dialog.setAttribute("aria-label", "Enlarged image");
    dialog.innerHTML =
      '<figure class="lightbox-figure"><img class="lightbox-image" alt="">' +
      '<figcaption class="lightbox-caption"></figcaption></figure>' +
      '<button class="lightbox-close" type="button" aria-label="Close enlarged image">×</button>';
    document.body.appendChild(dialog);
    var large = dialog.querySelector(".lightbox-image");
    var caption = dialog.querySelector(".lightbox-caption");
    var opener = null;

    function open(image) {
      opener = image;
      large.src = image.currentSrc || image.src;
      large.alt = image.alt || "";
      caption.textContent = image.alt || "";
      caption.hidden = !image.alt;
      if (image.closest("[lang]")) dialog.lang = image.closest("[lang]").lang;
      dialog.showModal();
    }

    images.forEach(function (image) {
      // Images that are already links keep their own behaviour.
      if (image.closest("a")) return;
      image.classList.add("is-zoomable");
      image.tabIndex = 0;
      image.setAttribute("role", "button");
      image.setAttribute("aria-label", (image.alt ? image.alt + ". " : "") + "Enlarge image");
      image.addEventListener("click", function () { open(image); });
      image.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open(image);
        }
      });
    });

    // A click anywhere closes it: on the backdrop, the picture or the button.
    dialog.addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("close", function () {
      large.removeAttribute("src");
      if (opener) opener.focus({ preventScroll: true });
      opener = null;
    });
  }

  // ---- Code block headers -------------------------------------------------
  var LANGUAGE_NAMES = {
    js: "JavaScript", javascript: "JavaScript", ts: "TypeScript", typescript: "TypeScript",
    py: "Python", python: "Python", cpp: "C++", "c++": "C++", c: "C", cuda: "CUDA",
    sh: "Shell", bash: "Shell", shell: "Shell", zsh: "Shell", console: "Console",
    yaml: "YAML", yml: "YAML", json: "JSON", toml: "TOML", html: "HTML", css: "CSS",
    sql: "SQL", rust: "Rust", go: "Go", java: "Java", ruby: "Ruby", rb: "Ruby",
    markdown: "Markdown", md: "Markdown", diff: "Diff", text: "Text", plaintext: "Text", txt: "Text",
    latex: "LaTeX", tex: "LaTeX", makefile: "Makefile", dockerfile: "Dockerfile", asm: "Assembly"
  };
  var FOLD_AFTER_LINES = 30;
  var FOLDED_LINES = 14;

  function languageOf(frame, pre) {
    var holders = [frame, pre, pre.querySelector("code")];
    for (var index = 0; index < holders.length; index += 1) {
      var match = holders[index] && String(holders[index].className).match(/(?:^|\s)language-([\w+#-]+)/);
      if (match) return match[1].toLowerCase();
    }
    return "";
  }

  function initCodeBlocks() {
    var frames = Array.prototype.slice.call(document.querySelectorAll(".post-content .highlighter-rouge, .post-content .code-frame"));
    frames.forEach(function (frame, frameIndex) {
      var pre = frame.querySelector("pre");
      if (!pre || frame.querySelector(".code-header") || pre.classList.contains("mermaid")) return;
      var language = languageOf(frame, pre);
      if (language === "mermaid") return;

      var header = document.createElement("div");
      header.className = "code-header";
      var label = document.createElement("span");
      label.className = "code-language";
      label.textContent = LANGUAGE_NAMES[language] || (language ? language : "Code");
      header.appendChild(label);
      var tools = document.createElement("span");
      tools.className = "code-tools";
      header.appendChild(tools);

      // The copy button already exists (main.js); it moves into the header.
      var copy = frame.querySelector(".copy-code");
      if (copy) tools.appendChild(copy);
      frame.insertBefore(header, frame.firstChild);
      frame.classList.add("has-code-header");

      var lines = pre.textContent.replace(/\n$/, "").split("\n").length;
      if (lines <= FOLD_AFTER_LINES) return;
      var body = pre.closest(".highlight") || pre;
      if (!body.id) body.id = "code-block-" + (frameIndex + 1);
      var fold = document.createElement("button");
      fold.type = "button";
      fold.className = "code-fold";
      fold.setAttribute("aria-controls", body.id);
      tools.insertBefore(fold, tools.firstChild);
      frame.style.setProperty("--code-folded-lines", String(FOLDED_LINES));

      function setFolded(folded) {
        frame.classList.toggle("is-folded", folded);
        fold.setAttribute("aria-expanded", folded ? "false" : "true");
        fold.textContent = folded ? "Show all " + lines + " lines" : "Collapse";
      }
      fold.addEventListener("click", function () {
        var folding = !frame.classList.contains("is-folded");
        setFolded(folding);
        // Collapsing a block that extends above the window would otherwise
        // leave the reader somewhere further down the page.
        if (folding && frame.getBoundingClientRect().top < 0) {
          frame.scrollIntoView({ block: "start", behavior: reducedMotion.matches ? "auto" : "smooth" });
        }
      });
      setFolded(true);
    });
  }

  // ---- Card spotlight -----------------------------------------------------
  // Raised cards only: each has its own border, radius and background.
  var SPOTLIGHT = ".series-card, .plan-progress-item, .plan-chart-panel, .quant-kpi, [data-spotlight]";

  function initSpotlight() {
    if (!finePointer.matches) return;
    var current = null;
    var frame = 0;
    var point = null;

    function paint() {
      frame = 0;
      if (!current || !point) return;
      var rect = current.getBoundingClientRect();
      current.style.setProperty("--spot-x", (point.x - rect.left).toFixed(1) + "px");
      current.style.setProperty("--spot-y", (point.y - rect.top).toFixed(1) + "px");
    }

    document.addEventListener("pointermove", function (event) {
      if (event.pointerType && event.pointerType !== "mouse") return;
      var card = event.target && event.target.closest ? event.target.closest(SPOTLIGHT) : null;
      if (card !== current) {
        if (current) current.classList.remove("is-spotlit");
        current = card;
        if (current) current.classList.add("is-spotlit");
      }
      if (!current) return;
      point = { x: event.clientX, y: event.clientY };
      if (!frame) frame = window.requestAnimationFrame(paint);
    }, { passive: true });

    root.addEventListener("mouseleave", function () {
      if (current) current.classList.remove("is-spotlit");
      current = null;
    });
  }

  [initProgress, initLightbox, initCodeBlocks, initSpotlight].forEach(function (init) {
    try {
      init();
    } catch (error) {
      // One enhancement failing must not take the others, or the page, with it.
      if (window.console && console.error) console.error("Enhancement failed:", error);
    }
  });
}());
