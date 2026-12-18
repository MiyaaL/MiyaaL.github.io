// Stardust cursor: the pointer becomes a small glowing dot and scatters a
// short-lived trail of star dust while it moves.
//
// The dot itself is a CSS cursor image (see main.css), drawn by the operating
// system, so it never lags behind the hand. This script only decides when the
// effect is on and paints the dust, which is meant to trail.
//
// It only switches on for a real mouse (fine pointer with hover) and never
// when the visitor asks for reduced motion. Inside reading and working areas
// (article text, form fields, dialogs, anything marked data-cursor="system") the normal
// system cursors come back and the trail thins out.
(function () {
  "use strict";

  var root = document.documentElement;
  var finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  // Areas where the system cursor returns and the trail is thinned: reading
  // text, form controls, dialogs, and anything a page marks data-cursor="system".
  // The stylesheet only follows the .cursor-calm class set from this list.
  var CALM = [
    ".post-content", "pre", "code", "input", "textarea", "select", "dialog",
    "[contenteditable='true']", "[data-cursor='system']"
  ].join(",");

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
  var lastTarget = null;
  var resizeTimer = 0;

  function allowed() {
    return finePointer.matches && !reducedMotion.matches;
  }

  function palette() {
    return root.dataset.theme === "light" ? palettes.light : palettes.dark;
  }

  function resize() {
    if (!canvas) return;
    var nextWidth = window.innerWidth;
    var nextHeight = window.innerHeight;
    var ratio = Math.min(window.devicePixelRatio || 1, 2);
    var targetW = Math.round(nextWidth * ratio);
    var targetH = Math.round(nextHeight * ratio);
    if (nextWidth === width && nextHeight === height && canvas.width === targetW && canvas.height === targetH) {
      return;
    }
    width = nextWidth;
    height = nextHeight;
    canvas.width = targetW;
    canvas.height = targetH;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  function onResize() {
    if (!canvas) return;
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(resize, 120);
  }

  function build() {
    canvas = document.createElement("canvas");
    context = canvas.getContext("2d");
    canvas.className = "cursor-trail";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);
    resize();
  }

  function enable() {
    if (active || !allowed()) return;
    if (!canvas) build();
    else resize();
    active = true;
    root.classList.add("has-cursor");
  }

  function disable() {
    active = false;
    calm = false;
    lastTarget = null;
    root.classList.remove("has-cursor", "cursor-calm");
    particles = [];
    lastX = lastY = null;
    if (resizeTimer) {
      window.clearTimeout(resizeTimer);
      resizeTimer = 0;
    }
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

  function onMove(event) {
    if (event.pointerType && event.pointerType !== "mouse") {
      // A touch or pen on a hybrid device: no dust until the mouse returns.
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
    if (target !== lastTarget) {
      lastTarget = target;
      var nextCalm = Boolean(target && target.closest && target.closest(CALM));
      if (nextCalm !== calm) {
        calm = nextCalm;
        root.classList.toggle("cursor-calm", calm);
      }
    }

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
    lastX = lastY = null;
    lastTarget = null;
  }

  function onPreferenceChange() {
    if (!allowed()) disable();
  }

  document.addEventListener("pointermove", onMove, { passive: true });
  root.addEventListener("mouseleave", onLeave);
  window.addEventListener("blur", onLeave);
  window.addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) onLeave();
  });

  finePointer.addEventListener("change", onPreferenceChange);
  reducedMotion.addEventListener("change", onPreferenceChange);
}());
