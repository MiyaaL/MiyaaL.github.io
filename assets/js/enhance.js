// Small page enhancements that sit on top of the static HTML:
//   - a reading-progress bar on articles,
//   - click-to-enlarge for article images with wheel zoom and drag-pan,
//   - scrollable wrappers and column sizing hints for article tables,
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
    var resizeTimer = 0;
    var lastTransform = "";
    var lastVisible = null;
    function update() {
      ticking = false;
      var rect = article.getBoundingClientRect();
      var viewport = window.innerHeight || root.clientHeight;
      // 0 when the article's top reaches the top of the window, 1 when its end
      // reaches the bottom of the window.
      var distance = rect.height - viewport;
      var progress = distance > 0 ? -rect.top / distance : (rect.top <= 0 ? 1 : 0);
      progress = Math.max(0, Math.min(1, progress));
      var transform = "scaleX(" + progress.toFixed(4) + ")";
      if (transform !== lastTransform) {
        lastTransform = transform;
        fill.style.transform = transform;
      }
      var visible = rect.top < 0;
      if (visible !== lastVisible) {
        lastVisible = visible;
        bar.classList.toggle("is-visible", visible);
      }
    }
    function request() {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(update);
      }
    }
    function onResize() {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(request, 120);
    }
    window.addEventListener("scroll", request, { passive: true });
    window.addEventListener("resize", onResize);
    update();
  }

  // ---- Image lightbox -----------------------------------------------------
  function initLightbox() {
    var images = document.querySelectorAll(".post-content img");
    if (!images.length) return;

    var MIN_SCALE = 1;
    var MAX_SCALE = 6;
    var DRAG_THRESHOLD = 4;

    var dialog = document.createElement("dialog");
    dialog.className = "lightbox";
    dialog.setAttribute("aria-label", "Enlarged image");
    dialog.innerHTML =
      '<figure class="lightbox-figure"><img class="lightbox-image" alt="" draggable="false">' +
      '<figcaption class="lightbox-caption"></figcaption></figure>' +
      '<button class="lightbox-zoom" type="button" aria-label="Reset zoom" hidden>100%</button>' +
      '<button class="lightbox-close" type="button" aria-label="Close enlarged image">×</button>';
    document.body.appendChild(dialog);
    var large = dialog.querySelector(".lightbox-image");
    var caption = dialog.querySelector(".lightbox-caption");
    var zoomReset = dialog.querySelector(".lightbox-zoom");
    var closeButton = dialog.querySelector(".lightbox-close");
    var opener = null;

    var scale = 1;
    var tx = 0;
    var ty = 0;
    var dragging = false;
    var dragged = false;
    var dragPointerId = null;
    var dragStartX = 0;
    var dragStartY = 0;
    var dragOriginX = 0;
    var dragOriginY = 0;

    function clampPan(nextScale, nextTx, nextTy, rect) {
      if (nextScale <= MIN_SCALE) return { x: 0, y: 0 };
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return { x: nextTx, y: nextTy };
      }
      var baseW = rect.width / scale;
      var baseH = rect.height / scale;
      var scaledW = baseW * nextScale;
      var scaledH = baseH * nextScale;
      var viewW = window.innerWidth || root.clientWidth;
      var viewH = window.innerHeight || root.clientHeight;
      var maxX = scaledW > viewW ? (scaledW - viewW) / 2 + 24 : 0;
      var maxY = scaledH > viewH ? (scaledH - viewH) / 2 + 24 : 0;
      return {
        x: Math.max(-maxX, Math.min(maxX, nextTx)),
        y: Math.max(-maxY, Math.min(maxY, nextTy))
      };
    }

    function applyTransform() {
      var zoomed = scale > MIN_SCALE;
      dialog.classList.toggle("is-zoomed", zoomed);
      zoomReset.hidden = !zoomed;
      zoomReset.textContent = Math.round(scale * 100) + "%";
      if (!zoomed) {
        large.style.transform = "";
      } else {
        large.style.transform =
          "translate3d(" + tx.toFixed(1) + "px, " + ty.toFixed(1) + "px, 0) scale(" + scale.toFixed(4) + ")";
      }
    }

    function resetZoom() {
      scale = MIN_SCALE;
      tx = 0;
      ty = 0;
      dragging = false;
      dragPointerId = null;
      dialog.classList.remove("is-dragging");
      applyTransform();
    }

    function zoomTo(targetScale, clientX, clientY) {
      var nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, targetScale));
      if (nextScale <= MIN_SCALE + 0.01) {
        resetZoom();
        return;
      }
      var rect = large.getBoundingClientRect();
      var ratio = nextScale / scale;
      var nextTx = tx;
      var nextTy = ty;
      if (rect.width > 0 && rect.height > 0 && typeof clientX === "number" && typeof clientY === "number") {
        var cx = rect.left + rect.width / 2;
        var cy = rect.top + rect.height / 2;
        nextTx = tx + (1 - ratio) * (clientX - cx);
        nextTy = ty + (1 - ratio) * (clientY - cy);
      }
      var clamped = clampPan(nextScale, nextTx, nextTy, rect);
      scale = nextScale;
      tx = clamped.x;
      ty = clamped.y;
      applyTransform();
    }

    function open(image) {
      opener = image;
      dragged = false;
      resetZoom();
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

    dialog.addEventListener("wheel", function (event) {
      if (!dialog.hasAttribute("open")) return;
      event.preventDefault();
      var delta = event.deltaY;
      if (event.deltaMode === 1) delta *= 28;
      else if (event.deltaMode === 2) delta *= 320;
      delta = Math.max(-240, Math.min(240, delta));
      if (!delta) return;
      zoomTo(scale * Math.exp(-delta * 0.0022), event.clientX, event.clientY);
    }, { passive: false });

    large.addEventListener("pointerdown", function (event) {
      if (scale <= MIN_SCALE || event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      dragged = false;
      dragPointerId = event.pointerId;
      dragStartX = event.clientX;
      dragStartY = event.clientY;
      dragOriginX = tx;
      dragOriginY = ty;
      dialog.classList.add("is-dragging");
      if (large.setPointerCapture && event.pointerId != null) {
        try { large.setPointerCapture(event.pointerId); } catch (_) { /* synthetic events */ }
      }
    });

    dialog.addEventListener("pointermove", function (event) {
      if (!dragging) return;
      if (dragPointerId != null && event.pointerId != null && event.pointerId !== dragPointerId) return;
      var dx = event.clientX - dragStartX;
      var dy = event.clientY - dragStartY;
      if (Math.hypot(dx, dy) > DRAG_THRESHOLD) dragged = true;
      var clamped = clampPan(scale, dragOriginX + dx, dragOriginY + dy, large.getBoundingClientRect());
      tx = clamped.x;
      ty = clamped.y;
      applyTransform();
    });

    function endDrag(event) {
      if (!dragging) return;
      if (dragPointerId != null && event && event.pointerId != null && event.pointerId !== dragPointerId) return;
      dragging = false;
      dragPointerId = null;
      dialog.classList.remove("is-dragging");
    }

    dialog.addEventListener("pointerup", endDrag);
    dialog.addEventListener("pointercancel", endDrag);

    large.addEventListener("dblclick", function (event) {
      if (scale <= MIN_SCALE) return;
      event.stopPropagation();
      resetZoom();
    });

    zoomReset.addEventListener("click", function (event) {
      event.stopPropagation();
      resetZoom();
    });

    closeButton.addEventListener("click", function (event) {
      event.stopPropagation();
      dialog.close();
    });

    dialog.addEventListener("keydown", function (event) {
      if (!dialog.hasAttribute("open")) return;
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomTo(scale * 1.25);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomTo(scale / 1.25);
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    });

    // At 1x a click anywhere closes it; while zoomed, clicking the backdrop
    // closes it while dragging or interacting with the image stays open.
    dialog.addEventListener("click", function (event) {
      if (dragged) {
        dragged = false;
        return;
      }
      if (scale > MIN_SCALE && event.target === large) return;
      dialog.close();
    });

    dialog.addEventListener("close", function () {
      dragged = false;
      resetZoom();
      large.removeAttribute("src");
      if (opener) opener.focus({ preventScroll: true });
      opener = null;
    });
  }

  // ---- Scrollable article tables ------------------------------------------
  function initTables() {
    var tables = document.querySelectorAll(".post-content table");
    if (!tables.length) return;
    var items = [];

    tables.forEach(function (table) {
      if (table.closest(".table-wrap")) return;
      var wrap = document.createElement("div");
      wrap.className = "table-wrap";
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);

      var rows = Array.from(table.querySelectorAll("tr"));
      var colCount = 0;
      rows.forEach(function (row) {
        if (row.children.length > colCount) colCount = row.children.length;
      });

      if (colCount >= 5) {
        wrap.classList.add("is-wide");
        var maxLen = [];
        for (var i = 0; i < colCount; i += 1) maxLen.push(0);
        var bodyRows = Array.from(table.querySelectorAll("tbody tr"));
        var dataRows = bodyRows.length ? bodyRows : rows.slice(1);
        dataRows.forEach(function (row) {
          Array.from(row.children).forEach(function (cell, col) {
            var len = cell.textContent.trim().length;
            if (len > maxLen[col]) maxLen[col] = len;
          });
        });
        rows.forEach(function (row) {
          Array.from(row.children).forEach(function (cell, col) {
            if (col === 0) return;
            if (maxLen[col] > 24) cell.classList.add("col-prose");
            else if (maxLen[col] > 14) cell.classList.add("col-medium");
            else if (cell.tagName === "TD") cell.classList.add("col-compact");
          });
        });
      }

      var item = {
        wrap: wrap,
        table: table,
        overflowing: null,
        scrolledLeft: null,
        scrollFrame: 0
      };
      items.push(item);

      wrap.addEventListener("scroll", function () {
        if (item.scrollFrame) return;
        item.scrollFrame = window.requestAnimationFrame(function () {
          item.scrollFrame = 0;
          var nextScrolled = Boolean(item.overflowing) && wrap.scrollLeft > 1;
          if (nextScrolled !== item.scrolledLeft) {
            item.scrolledLeft = nextScrolled;
            wrap.classList.toggle("is-scrolled-left", nextScrolled);
          }
        });
      }, { passive: true });
    });

    if (!items.length) return;

    function syncAll() {
      // Read every table before mutating any DOM state so layout runs at most once.
      var measured = items.map(function (item) {
        var overflows = item.wrap.scrollWidth > item.wrap.clientWidth + 1;
        var scrolledLeft = overflows && item.wrap.scrollLeft > 1;
        return { item: item, overflows: overflows, scrolledLeft: scrolledLeft };
      });

      measured.forEach(function (entry) {
        var item = entry.item;
        var wrap = item.wrap;
        if (entry.overflows !== item.overflowing) {
          item.overflowing = entry.overflows;
          wrap.classList.toggle("is-overflowing", entry.overflows);
          if (entry.overflows) {
            wrap.tabIndex = 0;
            wrap.setAttribute("role", "region");
            wrap.setAttribute("aria-label", "Scrollable table");
          } else {
            wrap.removeAttribute("tabindex");
            wrap.removeAttribute("role");
            wrap.removeAttribute("aria-label");
          }
        }
        if (entry.scrolledLeft !== item.scrolledLeft) {
          item.scrolledLeft = entry.scrolledLeft;
          wrap.classList.toggle("is-scrolled-left", entry.scrolledLeft);
        }
      });
    }

    var syncFrame = 0;
    var resizeTimer = 0;
    function scheduleSync() {
      if (syncFrame) return;
      syncFrame = window.requestAnimationFrame(function () {
        syncFrame = 0;
        syncAll();
      });
    }
    function scheduleDebouncedSync() {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(scheduleSync, 120);
    }

    if (typeof window.ResizeObserver === "function") {
      var observer = new window.ResizeObserver(scheduleDebouncedSync);
      items.forEach(function (item) {
        observer.observe(item.table);
      });
    }

    syncAll();
    window.addEventListener("resize", scheduleDebouncedSync);
    window.addEventListener("load", scheduleSync);
    var mj = window.MathJax;
    if (mj && mj.startup && mj.startup.promise && typeof mj.startup.promise.then === "function") {
      mj.startup.promise.then(scheduleSync, scheduleSync);
    }
  }

  // ---- Off-screen article block skipping ----------------------------------
  function initContentVisibility() {
    var article = document.querySelector(".post-content");
    if (!article) return;

    article.querySelectorAll("img").forEach(function (img) {
      if (!img.hasAttribute("decoding")) img.setAttribute("decoding", "async");
    });

    // Tag image-only paragraphs so paint containment keeps exact vertical
    // margins and gives off-screen figures an accurate height hint.
    Array.from(article.children).forEach(function (node) {
      if (node.tagName !== "P" || node.children.length !== 1 || node.textContent.trim()) return;
      var only = node.firstElementChild;
      var isFigure = only.tagName === "IMG" ||
        (only.tagName === "A" && only.children.length === 1 && only.firstElementChild.tagName === "IMG");
      if (isFigure) node.classList.add("post-figure");
    });

    var activated = false;
    function activate() {
      if (activated) return;
      activated = true;
      // Wait two frames so the post-load / post-MathJax pass renders once and
      // records each block's true last-remembered-size before skipping off-screen ones.
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(function () {
          article.classList.add("is-cv-ready");
        });
      });
    }

    var waits = [];
    if (document.readyState !== "complete") {
      waits.push(new Promise(function (resolve) {
        window.addEventListener("load", resolve, { once: true });
      }));
    }
    var mj = window.MathJax;
    if (mj && mj.startup && mj.startup.promise && typeof mj.startup.promise.then === "function") {
      waits.push(mj.startup.promise.catch(function () {}));
    }
    Promise.all(waits).then(activate, activate);
  }

  // ---- Card spotlight -----------------------------------------------------
  // Cards opt in with a data-spotlight attribute; this script knows no page.
  var SPOTLIGHT = "[data-spotlight]";

  function initSpotlight() {
    if (!finePointer.matches) return;
    var current = null;
    var lastTarget = null;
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
      var target = event.target;
      if (target !== lastTarget) {
        lastTarget = target;
        var card = target && target.closest ? target.closest(SPOTLIGHT) : null;
        if (card !== current) {
          if (current) current.classList.remove("is-spotlit");
          current = card;
          if (current) current.classList.add("is-spotlit");
        }
      }
      if (!current) return;
      point = { x: event.clientX, y: event.clientY };
      if (!frame) frame = window.requestAnimationFrame(paint);
    }, { passive: true });

    root.addEventListener("mouseleave", function () {
      if (current) current.classList.remove("is-spotlit");
      current = null;
      lastTarget = null;
    });
  }

  [initProgress, initLightbox, initTables, initContentVisibility, initSpotlight].forEach(function (init) {
    try {
      init();
    } catch (error) {
      // One enhancement failing must not take the others, or the page, with it.
      console.error("Enhancement failed:", error);
    }
  });
}());
