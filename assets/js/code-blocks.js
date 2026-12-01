// Code blocks in articles: a header with the language name and a copy button,
// and folding for long blocks. Mermaid sources are left for mermaid-init.js.
(function () {
  "use strict";

  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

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

  function copyButton(pre) {
    var button = document.createElement("button");
    button.className = "copy-code";
    button.type = "button";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code");
    button.addEventListener("click", function () {
      navigator.clipboard.writeText(pre.textContent).then(function () {
        button.textContent = "Copied";
        window.setTimeout(function () {
          button.textContent = "Copy";
        }, 1600);
      }).catch(function () {
        button.textContent = "Copy failed";
      });
    });
    return button;
  }

  function foldButton(frame, pre, lines, index) {
    var body = pre.closest(".highlight") || pre;
    if (!body.id) body.id = "code-block-" + (index + 1);
    var fold = document.createElement("button");
    fold.type = "button";
    fold.className = "code-fold";
    fold.setAttribute("aria-controls", body.id);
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
    return fold;
  }

  document.querySelectorAll(".post-content pre").forEach(function (pre, index) {
    if (pre.classList.contains("mermaid") || pre.querySelector(".language-mermaid")) return;

    // Rouge wraps highlighted code in .highlighter-rouge; plain <pre> gets a frame.
    var frame = pre.closest(".highlighter-rouge");
    if (!frame) {
      frame = document.createElement("div");
      frame.className = "code-frame";
      pre.parentNode.insertBefore(frame, pre);
      frame.appendChild(pre);
    }

    var language = languageOf(frame, pre);
    if (language === "mermaid") return;
    var header = document.createElement("div");
    header.className = "code-header";
    var label = document.createElement("span");
    label.className = "code-language";
    label.textContent = LANGUAGE_NAMES[language] || language || "Code";
    var tools = document.createElement("span");
    tools.className = "code-tools";
    header.appendChild(label);
    header.appendChild(tools);

    var lines = pre.textContent.replace(/\n$/, "").split("\n").length;
    if (lines > FOLD_AFTER_LINES) tools.appendChild(foldButton(frame, pre, lines, index));
    tools.appendChild(copyButton(pre));
    frame.insertBefore(header, frame.firstChild);
    frame.classList.add("has-code-header");
  });
}());
