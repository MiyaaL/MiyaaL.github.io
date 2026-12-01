// Small page enhancements that sit on top of the static HTML:
//   - a reading-progress bar on articles,
//   - click-to-enlarge for article images,
//   - a soft spotlight that follows the mouse across cards.
// Each one is independent and does nothing on pages that lack its markup.
(function () {
  "use strict";

  var root = document.documentElement;
  var finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");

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
    var images = document.querySelectorAll(".post-content img");
    if (!images.length) return;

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

  // ---- Card spotlight -----------------------------------------------------
  // Cards opt in with a data-spotlight attribute; this script knows no page.
  var SPOTLIGHT = "[data-spotlight]";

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
      var card = event.target.closest(SPOTLIGHT);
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

  [initProgress, initLightbox, initSpotlight].forEach(function (init) {
    try {
      init();
    } catch (error) {
      // One enhancement failing must not take the others, or the page, with it.
      console.error("Enhancement failed:", error);
    }
  });
}());
