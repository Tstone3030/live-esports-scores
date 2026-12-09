// Day / night mode. Runs in <head> so the saved theme is applied before the page paints.
(function () {
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem("theme");
    if (saved === "dark" || saved === "light") root.setAttribute("data-theme", saved);
  } catch (e) { /* storage may be blocked; fall back to the system setting */ }

  function current() {
    return root.getAttribute("data-theme") ||
      (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  }
  function label(btn) {
    var night = current() === "dark";
    btn.textContent = night ? "\u2600 Day" : "\u263E Night";
    btn.setAttribute("aria-label", night ? "Switch to day mode" : "Switch to night mode");
    btn.title = btn.getAttribute("aria-label");
  }
  document.addEventListener("DOMContentLoaded", function () {
    var buttons = document.querySelectorAll("[data-theme-toggle]");
    buttons.forEach(function (btn) {
      label(btn);
      btn.addEventListener("click", function () {
        var next = current() === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        try { localStorage.setItem("theme", next); } catch (e) { /* ignore */ }
        buttons.forEach(label);
      });
    });
  });
})();
