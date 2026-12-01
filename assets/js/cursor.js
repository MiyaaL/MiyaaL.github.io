// Stardust cursor: the pointer becomes a small glowing dot and scatters a
// short-lived trail of star dust while it moves.
//
// It only switches on for a real mouse (fine pointer with hover) and never
// when the visitor asks for reduced motion. Inside reading and working areas
// (article text, form fields, dialogs, the Plan and Quant apps) the system
// cursor comes back and the trail thins out, so selecting text and operating
// controls stay exactly as they were.
(function () {
  "use strict";

  var root = document.documentElement;
  if (!window.matchMedia || !document.body) {
    return;
  }

  var finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  // Areas where the system cursor returns and the trail is thinned. This list
  // is the only place that decides it: the stylesheet just follows the
  // .cursor-calm class set from it, so the two cannot disagree.
  var CALM = [
    ".post-content", "pre", "code", "input", "textarea", "select", "dialog",
    "[contenteditable='true']", "[data-plan-app]", "[data-quant-app]", "[data-cursor='system']"
  ].join(",");
  // Things that can be clicked: the dot opens into a ring over them.
  var INTERACTIVE = "a[href], button, summary, label, [role='button'], [data-cursor='pointer']";

  var palettes = {
    dark: [[226, 236, 250], [150, 186, 232], [236, 224, 196]],
    light: [[36, 93, 166], [84, 120, 176], [120, 104, 150]]
  };

  var TRAIL_SPACING = 9;      // px of travel per particle
  var MAX_PER_MOVE = 3;       // particles emitted by one pointer event
  var MAX_PARTICLES = 140;
  var CALM_DENSITY = 0.25;    // share of particles kept inside calm areas

  var canvas = null;
  var context = null;
  var dot = null;
  var particles = [];
  var frame = 0;
  var lastTime = 0;
  var lastX = null;
  var lastY = null;
  var carry = 0;
  var width = 0;
  var height = 0;
  var active = false;
  var calm = false;

  function allowed() {
    return finePointer.matches && !reducedMotion.matches;
  }

  function palette() {
    return root.dataset.theme === "light" ? palettes.light : palettes.dark;
  }

  function resize() {
    if (!canvas) return;
    var ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function build() {
    var element = document.createElement("canvas");
    var drawing = element.getContext && element.getContext("2d");
    if (!drawing) {
      return false;
    }
    canvas = element;
    context = drawing;
    canvas.className = "cursor-trail";
    canvas.setAttribute("aria-hidden", "true");
    dot = document.createElement("div");
    dot.className = "cursor-dot";
    dot.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);
    document.body.appendChild(dot);
    resize();
    return true;
  }

  function enable() {
    if (active || !allowed()) return;
    if (!canvas && !build()) return;
    active = true;
    // The system cursor is only hidden once the replacement is on screen.
    root.classList.add("has-cursor");
  }

  function disable() {
    active = false;
    root.classList.remove("has-cursor", "cursor-visible");
    particles = [];
    lastX = lastY = null;
    if (frame) {
      window.cancelAnimationFrame(frame);
      frame = 0;
    }
    if (context) context.clearRect(0, 0, width, height);
  }

  function emit(x, y, dx, dy) {
    var colours = palette();
    var big = Math.random() < 0.22;
    particles.push({
      x: x + (Math.random() - 0.5) * 6,
      y: y + (Math.random() - 0.5) * 6,
      // Drift a little against the direction of travel, then settle downward.
      vx: -dx * 0.012 + (Math.random() - 0.5) * 0.035,
      vy: -dy * 0.012 + (Math.random() - 0.5) * 0.035,
      size: big ? 1.5 + Math.random() * 0.9 : 0.6 + Math.random() * 0.8,
      sparkle: big,
      life: 0,
      span: 420 + Math.random() * 280,
      phase: Math.random() * Math.PI * 2,
      colour: colours[Math.floor(Math.random() * colours.length)]
    });
    if (particles.length > MAX_PARTICLES) {
      particles.splice(0, particles.length - MAX_PARTICLES);
    }
  }

  function draw(time) {
    frame = 0;
    var elapsed = Math.min(time - lastTime, 48);
    lastTime = time;
    context.clearRect(0, 0, width, height);

    particles = particles.filter(function (particle) {
      particle.life += elapsed;
      return particle.life < particle.span;
    });
    particles.forEach(function (particle) {
      particle.vy += 0.00022 * elapsed;
      particle.x += particle.vx * elapsed;
      particle.y += particle.vy * elapsed;
      var progress = particle.life / particle.span;
      var twinkle = 0.72 + Math.sin(time * 0.02 + particle.phase) * 0.28;
      var alpha = (1 - progress) * (1 - progress) * twinkle;
      var size = particle.size * (1 - progress * 0.45);
      var colour = "rgba(" + particle.colour.join(",") + ",";
      context.fillStyle = colour + alpha.toFixed(3) + ")";
      context.beginPath();
      context.arc(particle.x, particle.y, size, 0, Math.PI * 2);
      context.fill();
      if (particle.sparkle) {
        // A four-point glint on the larger grains.
        var reach = size * 3.2;
        context.strokeStyle = colour + (alpha * 0.55).toFixed(3) + ")";
        context.lineWidth = 0.6;
        context.beginPath();
        context.moveTo(particle.x - reach, particle.y);
        context.lineTo(particle.x + reach, particle.y);
        context.moveTo(particle.x, particle.y - reach);
        context.lineTo(particle.x, particle.y + reach);
        context.stroke();
      }
    });

    if (particles.length) schedule();
  }

  function schedule() {
    if (!frame) {
      frame = window.requestAnimationFrame(draw);
    }
  }

  function closest(target, selector) {
    return target && target.closest ? target.closest(selector) : null;
  }

  function onMove(event) {
    if (event.pointerType && event.pointerType !== "mouse") {
      // A touch or pen on a hybrid device: step aside until the mouse returns.
      if (active) root.classList.remove("cursor-visible");
      lastX = lastY = null;
      return;
    }
    if (!active) {
      enable();
      if (!active) return;
    }

    var x = event.clientX;
    var y = event.clientY;
    var target = event.target;
    calm = Boolean(closest(target, CALM));
    root.classList.toggle("cursor-calm", calm);
    root.classList.toggle("cursor-over-link", !calm && Boolean(closest(target, INTERACTIVE)));
    root.classList.add("cursor-visible");
    dot.style.transform = "translate3d(" + x + "px," + y + "px,0)";

    if (lastX == null) {
      lastX = x;
      lastY = y;
      return;
    }
    var dx = x - lastX;
    var dy = y - lastY;
    var distance = Math.sqrt(dx * dx + dy * dy);
    carry += distance;
    var count = Math.min(MAX_PER_MOVE, Math.floor(carry / TRAIL_SPACING));
    if (count > 0) {
      // A fast flick is capped at MAX_PER_MOVE; the distance it could not
      // spend is dropped, or it would keep shedding dust after the hand stops.
      carry = Math.min(carry - count * TRAIL_SPACING, TRAIL_SPACING - 1);
      for (var index = 0; index < count; index += 1) {
        if (calm && Math.random() > CALM_DENSITY) continue;
        var along = (index + 1) / count;
        emit(lastX + dx * along, lastY + dy * along, dx, dy);
      }
      if (particles.length) {
        if (!frame) lastTime = window.performance.now();
        schedule();
      }
    }
    lastX = x;
    lastY = y;
  }

  function onLeave() {
    root.classList.remove("cursor-visible");
    lastX = lastY = null;
  }

  function onPress(event) {
    if (event.pointerType && event.pointerType !== "mouse") return;
    root.classList.toggle("cursor-pressed", event.type === "pointerdown");
  }

  function onPreferenceChange() {
    if (!allowed()) disable();
  }

  var moveEvent = window.PointerEvent ? "pointermove" : "mousemove";
  document.addEventListener(moveEvent, onMove, { passive: true });
  document.addEventListener("pointerdown", onPress, { passive: true });
  document.addEventListener("pointerup", onPress, { passive: true });
  root.addEventListener("mouseleave", onLeave);
  window.addEventListener("blur", onLeave);
  window.addEventListener("resize", resize);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) onLeave();
  });

  [finePointer, reducedMotion].forEach(function (query) {
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", onPreferenceChange);
    } else if (typeof query.addListener === "function") {
      query.addListener(onPreferenceChange);
    }
  });
}());
