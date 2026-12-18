// Star field behind every page: drifting, twinkling stars, a gap around the
// moon, and an occasional meteor. It exists only on the dark theme (the canvas
// is transparent on light), so nothing is drawn or animated there.
(function () {
  "use strict";

  var canvas = document.querySelector("[data-starfield]");
  if (!canvas) return;
  var context = canvas.getContext("2d");
  if (!context) return;
  var root = document.documentElement;
  var moon = document.querySelector(".moon");
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  var frameInterval = 1000 / 30;
  var width = 0;
  var height = 0;
  var stars = [];
  var animationFrame = 0;
  var scrollFrame = 0;
  var lastFrame = 0;
  var resizeTimer = 0;
  var moonExclusion = null;
  var MOON_SCROLL_CUTOFF = 360;

  var palette = [
    [202, 220, 244],
    [134, 170, 216],
    [220, 214, 202]
  ];

  function isDark() {
    return root.dataset.theme !== "light";
  }

  // Stars are not drawn under the moon. The moon is only displayed on wide
  // dark screens; a hidden or scrolled-past moon excludes nothing.
  function updateMoonExclusion() {
    if (!moon || (window.scrollY || 0) > MOON_SCROLL_CUTOFF) {
      moonExclusion = null;
      return;
    }
    var rect = moon.getBoundingClientRect();
    if (!rect.width || rect.right <= 0 || rect.left >= width || rect.bottom <= 0 || rect.top >= height) {
      moonExclusion = null;
      return;
    }

    moonExclusion = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
      radiusX: rect.width / 2 + 82,
      radiusY: rect.height / 2 + 76
    };
  }

  function isNearMoon(star) {
    if (!moonExclusion) {
      return false;
    }

    var dx = (star.x - moonExclusion.x) / moonExclusion.radiusX;
    var dy = (star.y - moonExclusion.y) / moonExclusion.radiusY;
    return dx * dx + dy * dy < 1;
  }

  function rgba(color, alpha) {
    return "rgba(" + color.join(",") + "," + alpha + ")";
  }

  // Pre-render one radial glow sprite per palette colour so each frame blits a
  // tiny cached canvas instead of allocating ~70 RadialGradient objects.
  var GLOW_SPRITE_SIZE = 32;
  var glowSprites = palette.map(function (color) {
    var sprite = document.createElement("canvas");
    sprite.width = GLOW_SPRITE_SIZE;
    sprite.height = GLOW_SPRITE_SIZE;
    var ctx = sprite.getContext("2d");
    if (!ctx) return null;
    var center = GLOW_SPRITE_SIZE / 2;
    var gradient = ctx.createRadialGradient(center, center, 0, center, center, center);
    gradient.addColorStop(0, rgba(color, 1));
    gradient.addColorStop(1, rgba(color, 0));
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(center, center, center, 0, Math.PI * 2);
    ctx.fill();
    return sprite;
  });

  function createStar() {
    return {
      x: Math.random() * width,
      y: Math.random() * height,
      radius: 0.5 + Math.pow(Math.random(), 2.2) * 1.35,
      alpha: 0.26 + Math.random() * 0.42,
      phase: Math.random() * Math.PI * 2,
      pulse: 0.00025 + Math.random() * 0.0004,
      drift: 0.0005 + Math.random() * 0.001,
      color: Math.floor(Math.random() * palette.length)
    };
  }

  function populateStars() {
    var count = Math.max(64, Math.min(220, Math.round((width * height) / 11000)));
    stars = [];
    for (var index = 0; index < count; index += 1) {
      stars.push(createStar());
    }
  }

  // An occasional meteor crosses the upper sky on the dark theme. One at a
  // time, a long quiet gap between them, never while motion is reduced.
  var METEOR_GAP = [18000, 42000];
  var meteor = null;
  var nextMeteorAt = 0;

  function scheduleMeteor(time) {
    nextMeteorAt = time + METEOR_GAP[0] + Math.random() * (METEOR_GAP[1] - METEOR_GAP[0]);
  }

  function launchMeteor(time) {
    var leftward = Math.random() < 0.5;
    var angle = (leftward ? Math.PI - 0.42 : 0.42) + (Math.random() - 0.5) * 0.24;
    var speed = 0.5 + Math.random() * 0.28;
    meteor = {
      x: width * (leftward ? 0.45 + Math.random() * 0.5 : 0.05 + Math.random() * 0.5),
      y: height * (0.04 + Math.random() * 0.3),
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      length: 90 + Math.random() * 90,
      born: time,
      span: 650 + Math.random() * 450
    };
  }

  function drawMeteor(time, elapsed) {
    if (reducedMotion.matches) {
      meteor = null;
      return;
    }
    if (!nextMeteorAt) scheduleMeteor(time - METEOR_GAP[0] * 0.6);
    if (!meteor) {
      if (time < nextMeteorAt) return;
      launchMeteor(time);
      scheduleMeteor(time);
    }
    var age = (time - meteor.born) / meteor.span;
    if (age >= 1 || meteor.x < -200 || meteor.x > width + 200 || meteor.y > height + 200) {
      meteor = null;
      return;
    }
    meteor.x += meteor.vx * elapsed;
    meteor.y += meteor.vy * elapsed;
    // Fade in quickly, burn out slowly.
    var alpha = Math.min(1, age / 0.12) * (1 - age) * 0.9;
    var speed = Math.sqrt(meteor.vx * meteor.vx + meteor.vy * meteor.vy);
    var tailX = meteor.x - meteor.vx / speed * meteor.length;
    var tailY = meteor.y - meteor.vy / speed * meteor.length;
    var streak = context.createLinearGradient(meteor.x, meteor.y, tailX, tailY);
    streak.addColorStop(0, rgba([236, 243, 252], alpha));
    streak.addColorStop(0.25, rgba([170, 200, 238], alpha * 0.5));
    streak.addColorStop(1, rgba([134, 170, 216], 0));
    context.save();
    context.lineCap = "round";
    context.lineWidth = 1.4;
    context.strokeStyle = streak;
    context.beginPath();
    context.moveTo(meteor.x, meteor.y);
    context.lineTo(tailX, tailY);
    context.stroke();
    context.fillStyle = rgba([244, 248, 254], alpha);
    context.beginPath();
    context.arc(meteor.x, meteor.y, 1.3, 0, Math.PI * 2);
    context.fill();
    context.restore();
  }

  function draw(time, elapsed) {
    context.clearRect(0, 0, width, height);

    stars.forEach(function (star) {
      star.y += elapsed * star.drift;
      if (star.y > height + 2) {
        star.y = -2;
        star.x = Math.random() * width;
      }

      if (isNearMoon(star)) {
        return;
      }

      var pulse = reducedMotion.matches ? 0.82 : 0.78 + Math.sin(time * star.pulse + star.phase) * 0.22;
      var color = palette[star.color];
      var alpha = star.alpha * pulse;

      if (star.radius >= 1.25) {
        var glowRadius = star.radius * 3;
        var sprite = glowSprites[star.color];
        if (sprite && typeof context.drawImage === "function") {
          context.globalAlpha = alpha * 0.28;
          context.drawImage(sprite, star.x - glowRadius, star.y - glowRadius, glowRadius * 2, glowRadius * 2);
          context.globalAlpha = 1;
        }
      }

      context.beginPath();
      context.arc(star.x, star.y, star.radius, 0, Math.PI * 2);
      context.fillStyle = rgba(color, alpha);
      context.fill();
    });

    drawMeteor(time, elapsed);
  }

  function render(time) {
    animationFrame = 0;
    var elapsed = Math.min(time - lastFrame, 80);

    if (elapsed >= frameInterval) {
      draw(time, elapsed);
      lastFrame = time;
    }

    startAnimation();
  }

  function startAnimation() {
    if (!animationFrame && isDark() && !reducedMotion.matches && !document.hidden) {
      animationFrame = window.requestAnimationFrame(render);
    }
  }

  function stopAnimation() {
    if (animationFrame) {
      window.cancelAnimationFrame(animationFrame);
      animationFrame = 0;
    }
  }

  function resize() {
    var pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
    var nextWidth = window.innerWidth;
    var nextHeight = window.innerHeight;
    var targetW = Math.round(nextWidth * pixelRatio);
    var targetH = Math.round(nextHeight * pixelRatio);
    if (nextWidth !== width || nextHeight !== height || canvas.width !== targetW || canvas.height !== targetH) {
      width = nextWidth;
      height = nextHeight;
      canvas.width = targetW;
      canvas.height = targetH;
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      populateStars();
    }
    refresh();
  }

  // Redraw once and (re)start or stop the loop to match theme, motion
  // preference and tab visibility.
  function refresh() {
    stopAnimation();
    if (!isDark()) {
      context.clearRect(0, 0, width, height);
      return;
    }
    updateMoonExclusion();
    lastFrame = window.performance.now();
    draw(lastFrame, 0);
    startAnimation();
  }

  resize();

  window.addEventListener("resize", function () {
    stopAnimation();
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(resize, 120);
  });
  window.addEventListener("scroll", function () {
    if (!isDark()) return;
    if ((window.scrollY || 0) > MOON_SCROLL_CUTOFF) {
      if (moonExclusion !== null) {
        moonExclusion = null;
        if (reducedMotion.matches) draw(window.performance.now(), 0);
      }
      return;
    }
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(function () {
      scrollFrame = 0;
      if (!isDark()) return;
      updateMoonExclusion();
      if (reducedMotion.matches) draw(window.performance.now(), 0);
    });
  }, { passive: true });

  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("site-theme-change", refresh);
  reducedMotion.addEventListener("change", refresh);
}());
