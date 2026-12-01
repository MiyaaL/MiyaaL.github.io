// Theme: applies the stored or system colour scheme, cycles it from the header
// toggle, and announces every change as a `site-theme-change` event so other
// scripts (star field, Mermaid) can follow without knowing about each other.
// The first paint is handled by the inline script in _includes/head.html.
(function () {
  "use strict";

  var root = document.documentElement;
  var themeToggle = document.querySelector(".theme-toggle");
  var themeColor = document.querySelector('meta[name="theme-color"]');
  var colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
  var modes = ["system", "light", "dark"];
  var modeLabels = {
    system: "System",
    light: "Light",
    dark: "Dark"
  };

  function readThemeMode() {
    try {
      var stored = localStorage.getItem("theme-mode");
      return modes.indexOf(stored) >= 0 ? stored : "system";
    } catch (_) {
      return "system";
    }
  }

  function resolvedTheme(mode) {
    return mode === "system" ? (colorScheme.matches ? "dark" : "light") : mode;
  }

  function applyThemeMode(mode, persist) {
    var theme = resolvedTheme(mode);
    root.dataset.themeMode = mode;
    root.dataset.theme = theme;

    if (persist) {
      try {
        localStorage.setItem("theme-mode", mode);
      } catch (_) {
        // The theme still works when storage is unavailable.
      }
    }

    if (themeToggle) {
      themeToggle.title = "Theme: " + modeLabels[mode] + " (click to change)";
      themeToggle.setAttribute("aria-label", "Current theme: " + modeLabels[mode] + "; click to change");
    }

    if (themeColor) {
      themeColor.setAttribute("content", theme === "dark" ? "#070b13" : "#f4f6f9");
    }

    window.dispatchEvent(new CustomEvent("site-theme-change", {
      detail: { theme: theme }
    }));
  }

  var initialMode = readThemeMode();
  applyThemeMode(initialMode, false);

  if (themeToggle) {
    themeToggle.addEventListener("click", function () {
      var currentMode = readThemeMode();
      var nextMode = modes[(modes.indexOf(currentMode) + 1) % modes.length];
      applyThemeMode(nextMode, true);
    });
  }

  function handleSystemThemeChange() {
    if (readThemeMode() === "system") {
      applyThemeMode("system", false);
    }
  }

  colorScheme.addEventListener("change", handleSystemThemeChange);
}());
