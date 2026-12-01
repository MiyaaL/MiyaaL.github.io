(function () {
  "use strict";

  var canvas = document.querySelector("[data-starfield]");
  if (!canvas || !canvas.getContext) {
    return;
  }

  var context = canvas.getContext("2d");
  if (!context) {
    return;
  }

  var root = document.documentElement;
  var moon = document.querySelector(".moon");
  var reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  var frameInterval = 1000 / 30;
  var width = 0;
  var height = 0;
  var stars = [];
  var palette = [];
  var animationFrame = 0;
  var lastFrame = 0;
  var resizeTimer = 0;
  var moonExclusion = null;

  var palettes = {
    dark: [
      [202, 220, 244],
      [134, 170, 216],
      [220, 214, 202]
    ],
    light: [
      [52, 75, 105],
      [72, 102, 139],
      [90, 84, 105]
    ]
  };

  function currentTheme() {
    return root.dataset.theme === "light" ? "light" : "dark";
  }

  function updateMoonExclusion() {
    if (!moon || currentTheme() !== "dark") {
      moonExclusion = null;
      return;
    }

    var rect = moon.getBoundingClientRect();
    if (rect.right <= 0 || rect.left >= width || rect.bottom <= 0 || rect.top >= height) {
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
    if (currentTheme() !== "dark" || reducedMotion.matches) {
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
        var glow = context.createRadialGradient(star.x, star.y, 0, star.x, star.y, glowRadius);
        glow.addColorStop(0, rgba(color, alpha * 0.28));
        glow.addColorStop(1, rgba(color, 0));
        context.beginPath();
        context.arc(star.x, star.y, glowRadius, 0, Math.PI * 2);
        context.fillStyle = glow;
        context.fill();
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
    if (!animationFrame && !reducedMotion.matches && !document.hidden) {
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
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    updateMoonExclusion();
    populateStars();
    draw(window.performance.now(), 0);
  }

  function setTheme(theme) {
    palette = palettes[theme] || palettes.dark;
    updateMoonExclusion();
    stars.forEach(function (star) {
      star.color = Math.floor(Math.random() * palette.length);
    });
    draw(window.performance.now(), 0);
  }

  function handleMotionChange() {
    if (reducedMotion.matches) {
      stopAnimation();
      draw(window.performance.now(), 0);
    } else {
      lastFrame = window.performance.now();
      startAnimation();
    }
  }

  palette = palettes[currentTheme()];
  resize();
  lastFrame = window.performance.now();
  startAnimation();

  window.addEventListener("resize", function () {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(resize, 120);
  });
  window.addEventListener("scroll", function () {
    updateMoonExclusion();
    if (reducedMotion.matches) {
      draw(window.performance.now(), 0);
    }
  }, { passive: true });

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      stopAnimation();
    } else {
      lastFrame = window.performance.now();
      startAnimation();
    }
  });

  window.addEventListener("site-theme-change", function (event) {
    setTheme(event.detail.theme);
  });

  if (typeof reducedMotion.addEventListener === "function") {
    reducedMotion.addEventListener("change", handleMotionChange);
  } else if (typeof reducedMotion.addListener === "function") {
    reducedMotion.addListener(handleMotionChange);
  }
}());
