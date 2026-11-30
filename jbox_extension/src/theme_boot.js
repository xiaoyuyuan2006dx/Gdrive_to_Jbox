// Synchronous zero-FOUT theme & color-mode bootstrap (MV3 CSP safe external script in <head>)
try {
  var root = document.documentElement;
  var cachedTheme = window.localStorage.getItem("jbox_theme_v1");
  var cachedMode = window.localStorage.getItem("jbox_mode_v1");
  var cachedBg = window.localStorage.getItem("jbox_bg_v1");
  root.setAttribute("data-theme", cachedTheme === "kotomisu" ? "kotomisu" : "obsidian");
  root.setAttribute("data-mode", cachedMode === "light" ? "light" : "dark");
  root.setAttribute("data-card-bg", cachedBg === "off" ? "off" : "on");
} catch (_) {
  var r = document.documentElement;
  r.setAttribute("data-theme", "obsidian");
  r.setAttribute("data-mode", "dark");
  r.setAttribute("data-card-bg", "on");
}
