/**
 * Lightweight Content Script injected on https://pan.sjtu.edu.cn/*
 *
 * - Focused preview-enhancer dock on pan.sjtu.edu.cn:
 *   * Single cute honey-yellow "开始使用" button block to enter the preview workbench
 *   * "?" button opens a lightweight on-page intro popover with a playful developer-support joke
 *     (never forces jumping straight into the extension overlay)
 * - Near-zero-latency inline archive badges via rAF-batched incremental MutationObserver
 * - Warm fullscreen extension overlay iframe (persists cache across Esc/reopen)
 */

(() => {
  if (window.__JBOX_STREAM_PREVIEWER_LOADED__) return;
  window.__JBOX_STREAM_PREVIEWER_LOADED__ = true;

  const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
  const BRAND_ICON_URL = chrome.runtime.getURL("icons/icon48.png");
  const GITHUB_REPO_URL = "https://github.com/xiaoyuyuan2006dx/Gdrive_to_Jbox";
  const THEME_STORAGE_KEY = "jbox_theme_v1";
  const MODE_STORAGE_KEY = "jbox_mode_v1";
  const ARCHIVE_NAME_RE =
    /^[^/\\<>:"|?*\n\r]+\.(zip|cbz|epub|apk|jar|tar|tar\.gz|tgz|tar\.bz2|tbz2|tbz|tar\.xz|txz|tar\.lzma|tar\.zst|tzst|7z|cb7|rar|cbr|iso|cab|cpio|ar)$/i;
  const RANGE_ARCHIVE_RE = /^[^/\\<>:"|?*\n\r]+\.(zip|cbz|epub|apk|jar|tar)$/i;
  const CANDIDATE_SELECTOR = "span, a, div[title], p, td";

  const ICONS = {
    chevron: `<svg class="jbox-sp-toggle-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`,
    sparkle: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.5l2.2 6.3 6.3 2.2-6.3 2.2L12 19.5l-2.2-6.3-6.3-2.2 6.3-2.2L12 2.5z"/></svg>`,
    help: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`,
    close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
    arrowRight: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>`,
    extLink: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`,
  };

  let lastHref = "";
  let overlayRoot = null;
  let overlayIframe = null;
  let overlayLoaded = false;
  let isCollapsed = false;
  let dockEl = null;
  let primaryBtnEl = null;
  let introPopoverEl = null;
  let helpBtnEl = null;
  let currentTheme = "obsidian";
  let currentMode = "dark";

  // Incremental rAF scan queue for near-instant inline badge injection
  let scanRafId = 0;
  let needsFullScan = false;
  const pendingScanRoots = new Set();

  function applyHostTheme(rawTheme, rawMode) {
    if (rawTheme !== undefined) {
      currentTheme = rawTheme === "kotomisu" ? "kotomisu" : "obsidian";
    }
    if (rawMode !== undefined) {
      currentMode = rawMode === "light" ? "light" : "dark";
    }
    document.documentElement.setAttribute("data-jbox-sp-theme", currentTheme);
    document.documentElement.setAttribute("data-jbox-sp-mode", currentMode);
    if (dockEl) {
      dockEl.setAttribute("data-theme", currentTheme);
      dockEl.setAttribute("data-mode", currentMode);
    }
    if (introPopoverEl) {
      introPopoverEl.setAttribute("data-theme", currentTheme);
      introPopoverEl.setAttribute("data-mode", currentMode);
    }
    if (overlayRoot) {
      overlayRoot.setAttribute("data-theme", currentTheme);
      overlayRoot.setAttribute("data-mode", currentMode);
    }
  }

  try {
    chrome.storage.local
      .get([THEME_STORAGE_KEY, MODE_STORAGE_KEY])
      .then((res) => {
        applyHostTheme(res?.[THEME_STORAGE_KEY], res?.[MODE_STORAGE_KEY]);
      })
      .catch(() => {});
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (THEME_STORAGE_KEY in changes || MODE_STORAGE_KEY in changes) {
        applyHostTheme(
          THEME_STORAGE_KEY in changes ? changes[THEME_STORAGE_KEY].newValue : undefined,
          MODE_STORAGE_KEY in changes ? changes[MODE_STORAGE_KEY].newValue : undefined
        );
      }
    });
  } catch {
    // ignore storage errors
  }

  function normalizeRemotePath(rawPath) {
    const cleaned = String(rawPath || "").replace(/\\/g, "/").trim();
    const parts = cleaned.split("/").filter((seg) => seg && seg !== "." && seg !== "..");
    return parts.length ? `/${parts.join("/")}` : "/";
  }

  function joinRemotePath(dir, name) {
    const base = normalizeRemotePath(dir);
    const cleanName = String(name || "").replace(/^\/+|\/+$/g, "");
    if (!cleanName) return base;
    return base === "/" ? `/${cleanName}` : `${base}/${cleanName}`;
  }

  function getPageContext() {
    let parsed;
    try {
      parsed = new URL(window.location.href);
    } catch {
      return { route: "unknown", dirPath: "/", fileName: null };
    }
    const pathname = parsed.pathname || "/";
    const params = parsed.searchParams;
    const rawPath = params.get("path") ?? params.get("dir") ?? "";
    const rawName = params.get("name") ?? "";
    const dirPath = rawPath ? normalizeRemotePath(rawPath) : "/";

    let route = "other";
    if (pathname.includes("/web/preview/")) {
      route = "preview";
    } else if (pathname.includes("/personalSpace") || pathname.includes("/web/desktop")) {
      route = "personalSpace";
    }
    return {
      route,
      dirPath,
      fileName: rawName ? rawName.trim() : null,
    };
  }

  // --- Fullscreen Extension Overlay Iframe (Kept Warm Across Close/Reopen) ---
  function closeOverlay() {
    if (!overlayRoot) return;
    overlayRoot.style.display = "none";
    document.documentElement.classList.remove("jbox-sp-lock-scroll");
  }

  function openOverlay({
    mode = "jbox",
    path = "/",
    fileName = null,
    zipPath = null,
    openHelp = false,
  } = {}) {
    closeIntroPopover();
    const normPath = normalizeRemotePath(path);
    const normZip = zipPath ? normalizeRemotePath(zipPath) : null;

    if (!overlayRoot) {
      const params = new URLSearchParams();
      params.set("overlay", "1");
      if (mode) params.set("mode", mode);
      params.set("path", normPath);
      if (fileName) params.set("file", fileName);
      if (normZip) params.set("zip", normZip);
      if (openHelp) params.set("help", "1");

      const targetUrl = chrome.runtime.getURL(`src/viewer.html?${params.toString()}`);

      overlayRoot = document.createElement("div");
      overlayRoot.id = "jbox-sp-overlay-root";
      overlayRoot.className = "jbox-sp-overlay-root";
      overlayRoot.setAttribute("data-theme", currentTheme);
      overlayRoot.setAttribute("data-mode", currentMode);

      overlayIframe = document.createElement("iframe");
      overlayIframe.className = "jbox-sp-overlay-iframe";
      overlayIframe.allow = "fullscreen";
      overlayIframe.addEventListener("load", () => {
        overlayLoaded = true;
      });
      overlayIframe.src = targetUrl;

      overlayRoot.appendChild(overlayIframe);
      document.documentElement.appendChild(overlayRoot);
      document.documentElement.classList.add("jbox-sp-lock-scroll");
      return;
    }

    overlayRoot.style.display = "";
    document.documentElement.classList.add("jbox-sp-lock-scroll");

    if (overlayIframe?.contentWindow && overlayLoaded) {
      if (openHelp) {
        overlayIframe.contentWindow.postMessage(
          { source: "jbox-stream-content", action: "open_help" },
          EXTENSION_ORIGIN
        );
      } else if (normZip) {
        overlayIframe.contentWindow.postMessage(
          { source: "jbox-stream-content", action: "open_zip", zipPath: normZip },
          EXTENSION_ORIGIN
        );
      } else {
        overlayIframe.contentWindow.postMessage(
          {
            source: "jbox-stream-content",
            action: "open_dir",
            path: normPath,
            autoOpenGallery: mode === "gallery" && Boolean(fileName),
            fileName: fileName || null,
          },
          EXTENSION_ORIGIN
        );
      }
      try {
        overlayIframe.focus();
      } catch {
        // ignore
      }
    }
  }

  function launchWorkbenchFromContext() {
    const ctx = getPageContext();
    if (ctx.route === "preview" && ctx.fileName) {
      openOverlay({
        mode: "gallery",
        path: ctx.dirPath,
        fileName: ctx.fileName,
      });
    } else {
      openOverlay({
        mode: "jbox",
        path: ctx.dirPath,
        fileName: null,
      });
    }
  }

  window.addEventListener("message", (ev) => {
    if (ev.origin !== EXTENSION_ORIGIN) return;
    if (ev.data?.source === "jbox-stream-viewer" && ev.data?.action === "close") {
      closeOverlay();
    }
  });

  // Fallback token lookup from pan.sjtu.edu.cn page cookie / localStorage / sessionStorage
  function extractTokenFromValue(val) {
    if (!val || typeof val !== "string") return null;
    const trimmed = val.trim().replace(/^["']|["']$/g, "");
    if (!trimmed) return null;
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const obj = JSON.parse(trimmed);
        for (const k of Object.keys(obj || {})) {
          const norm = k.toLowerCase().replace(/[^a-z0-9]/g, "");
          if (norm === "usertoken" && typeof obj[k] === "string" && obj[k].trim()) {
            return obj[k].trim();
          }
          if (obj[k] && typeof obj[k] === "object") {
            for (const nk of Object.keys(obj[k])) {
              const nnorm = nk.toLowerCase().replace(/[^a-z0-9]/g, "");
              if (nnorm === "usertoken" && typeof obj[k][nk] === "string" && obj[k][nk].trim()) {
                return obj[k][nk].trim();
              }
            }
          }
        }
      } catch {
        // not JSON
      }
      return null;
    }
    return trimmed;
  }

  function readTokenFromPageContext() {
    try {
      const pairs = (document.cookie || "").split(";");
      for (const pair of pairs) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const norm = name.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (norm === "usertoken") {
          const val = decodeURIComponent(pair.slice(eq + 1).trim());
          if (val) return { token: val, storageKeys: [] };
        }
      }
    } catch {
      // ignore
    }

    const keys = [];
    for (const store of [window.localStorage, window.sessionStorage]) {
      try {
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (!k) continue;
          keys.push(k);
          const v = store.getItem(k);
          const norm = k.toLowerCase().replace(/[^a-z0-9]/g, "");
          if (norm === "usertoken") {
            const direct = extractTokenFromValue(v);
            if (direct) return { token: direct, storageKeys: keys };
          } else if (v && /user_?token/i.test(v)) {
            const nested = extractTokenFromValue(v);
            if (nested) return { token: nested, storageKeys: keys };
          }
        }
      } catch {
        // ignore
      }
    }
    return { token: null, storageKeys: Array.from(new Set(keys)).sort() };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "JBOX_READ_PAGE_TOKEN") {
      sendResponse(readTokenFromPageContext());
    }
  });

  // --- On-Page Intro Popover ("?" button — concise intro + playful support joke) ---
  function closeIntroPopover() {
    if (!introPopoverEl) return;
    introPopoverEl.classList.remove("is-open");
    if (helpBtnEl) helpBtnEl.setAttribute("aria-expanded", "false");
  }

  function toggleIntroPopover() {
    if (!introPopoverEl) mountIntroPopover();
    const willOpen = !introPopoverEl.classList.contains("is-open");
    introPopoverEl.classList.toggle("is-open", willOpen);
    if (helpBtnEl) helpBtnEl.setAttribute("aria-expanded", willOpen ? "true" : "false");
  }

  function mountIntroPopover() {
    if (introPopoverEl && document.body.contains(introPopoverEl)) return;

    introPopoverEl = document.createElement("div");
    introPopoverEl.id = "jbox-sp-intro-popover";
    introPopoverEl.className = "jbox-sp-intro-popover";
    introPopoverEl.setAttribute("role", "dialog");
    introPopoverEl.setAttribute("aria-label", "Jbox Stream Previewer 简介说明");
    introPopoverEl.setAttribute("data-theme", currentTheme);
    introPopoverEl.setAttribute("data-mode", currentMode);

    introPopoverEl.innerHTML = `
      <div class="jbox-sp-intro-head">
        <div class="jbox-sp-intro-brand">
          <img class="jbox-sp-intro-icon" src="${BRAND_ICON_URL}" alt="" />
          <div>
            <div class="jbox-sp-intro-title">Jbox Stream Previewer</div>
            <div class="jbox-sp-intro-sub">专注补齐交大云盘预览体验的小工具</div>
          </div>
        </div>
        <button type="button" class="jbox-sp-intro-close" aria-label="关闭简介">${ICONS.close}</button>
      </div>
      <div class="jbox-sp-intro-body">
        <ul class="jbox-sp-intro-list">
          <li><strong>图片画廊灯箱</strong><span>缩略图快速浏览，支持滚轮/+/- 缩放与 R 旋转连看</span></li>
          <li><strong>压缩包在线预览</strong><span>ZIP/TAR 免下载秒开，7Z/RAR/TGZ 支持在线解压与 ≤5G 本地解包</span></li>
          <li><strong>VS Code 文档阅读</strong><span>Markdown、Python、C/C++ 等高亮直读，Office/影音一键回原云盘</span></li>
        </ul>
        <div class="jbox-sp-intro-joke">
          <div class="jbox-sp-intro-joke-title">🍋 支持开发者（才怪，完全免费！）</div>
          <p>如果你用得开心，可以在心里默默感谢小芋圆、顺便给琴音投喂一份布丁 🍮 — 当然，去 GitHub 点颗免费的 Star ⭐ 我们会开心一整天！</p>
        </div>
      </div>
      <div class="jbox-sp-intro-foot">
        <div class="jbox-sp-intro-meta">
          <a href="${GITHUB_REPO_URL}" target="_blank" rel="noopener" class="jbox-sp-intro-link">
            <span>GitHub 仓库</span>${ICONS.extLink}
          </a>
          <span class="jbox-sp-intro-copy">© 2026 xiaoyuyuan2006dx × Antigravity</span>
        </div>
        <button type="button" class="jbox-sp-btn jbox-sp-btn-enter jbox-sp-intro-start">
          <span>开始使用</span>${ICONS.arrowRight}
        </button>
      </div>
    `;

    introPopoverEl.querySelector(".jbox-sp-intro-close").addEventListener("click", closeIntroPopover);
    introPopoverEl.querySelector(".jbox-sp-intro-start").addEventListener("click", launchWorkbenchFromContext);

    document.body.appendChild(introPopoverEl);
  }

  document.addEventListener("click", (ev) => {
    if (!introPopoverEl || !introPopoverEl.classList.contains("is-open")) return;
    if (introPopoverEl.contains(ev.target)) return;
    if (dockEl && dockEl.contains(ev.target)) return;
    closeIntroPopover();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && introPopoverEl?.classList.contains("is-open")) {
      closeIntroPopover();
    }
  });

  // --- Clean Bottom-Right Floating Dock ---
  function updateDockLabels() {
    if (!primaryBtnEl) return;
    const ctx = getPageContext();
    if (ctx.route === "preview" && ctx.fileName) {
      primaryBtnEl.title = `开始使用 · 从 ${ctx.fileName} 进入画廊灯箱 (${ctx.dirPath})`;
    } else {
      primaryBtnEl.title = `开始使用 · 打开当前目录增强预览 (${ctx.dirPath})`;
    }
  }

  function mountFloatingDock() {
    if (!document.body || document.getElementById("jbox-sp-dock")) return;

    dockEl = document.createElement("div");
    dockEl.id = "jbox-sp-dock";
    dockEl.className = "jbox-sp-dock";
    dockEl.setAttribute("data-theme", currentTheme);
    dockEl.setAttribute("data-mode", currentMode);

    const btnToggle = document.createElement("button");
    btnToggle.type = "button";
    btnToggle.className = "jbox-sp-btn jbox-sp-toggle";
    btnToggle.title = "收起 / 展开预览助手";
    btnToggle.innerHTML =
      `<span class="jbox-sp-brand-emblem" aria-hidden="true">` +
      `<span class="jbox-sp-brand-dot is-primary"></span>` +
      `<span class="jbox-sp-brand-dot is-secondary"></span>` +
      `</span>${ICONS.chevron}`;

    const group = document.createElement("div");
    group.className = "jbox-sp-group";

    primaryBtnEl = document.createElement("button");
    primaryBtnEl.type = "button";
    primaryBtnEl.className = "jbox-sp-btn jbox-sp-btn-enter";
    primaryBtnEl.innerHTML = `${ICONS.sparkle}<span>开始使用</span>`;
    primaryBtnEl.addEventListener("click", launchWorkbenchFromContext);

    helpBtnEl = document.createElement("button");
    helpBtnEl.type = "button";
    helpBtnEl.className = "jbox-sp-btn jbox-sp-btn-icon";
    helpBtnEl.innerHTML = ICONS.help;
    helpBtnEl.title = "简介说明";
    helpBtnEl.setAttribute("aria-label", "简介说明");
    helpBtnEl.setAttribute("aria-expanded", "false");
    helpBtnEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleIntroPopover();
    });

    btnToggle.addEventListener("click", () => {
      isCollapsed = !isCollapsed;
      dockEl.classList.toggle("jbox-sp-collapsed", isCollapsed);
      if (isCollapsed) closeIntroPopover();
    });

    group.appendChild(primaryBtnEl);
    group.appendChild(helpBtnEl);
    dockEl.appendChild(btnToggle);
    dockEl.appendChild(group);
    document.body.appendChild(dockEl);

    updateDockLabels();
  }

  // --- Fast Incremental Inline Archive Row Badge Scanner ---
  function maybeInjectArchiveBadge(el) {
    if (!el || el.nodeType !== 1) return;
    if (el.dataset.jboxSpZipScanned === "1") return;
    if (el.children.length > 0) return;
    if (el.closest("#jbox-sp-dock, #jbox-sp-intro-popover, #jbox-sp-overlay-root")) return;

    const text = (el.textContent || "").trim();
    if (!text || text.length > 260 || !ARCHIVE_NAME_RE.test(text)) return;

    el.dataset.jboxSpZipScanned = "1";
    const parent = el.parentElement;
    if (!parent || parent.querySelector(".jbox-sp-inline-zip-btn")) return;

    const isRange = RANGE_ARCHIVE_RE.test(text);
    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = `jbox-sp-inline-zip-btn${isRange ? "" : " is-wasm"}`;
    badge.innerHTML = `<span class="jbox-sp-inline-dot"></span><span>${
      isRange ? "秒开预览" : "解压预览"
    }</span>`;
    badge.title = isRange
      ? `免下载通过 HTTP Range 秒开 ${text}`
      : `使用 WASM 在线解压预览 ${text}`;
    badge.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const latestCtx = getPageContext();
      const remoteZipPath = joinRemotePath(latestCtx.dirPath, text);
      openOverlay({
        mode: "zip",
        path: latestCtx.dirPath,
        zipPath: remoteZipPath,
      });
    });

    el.insertAdjacentElement("afterend", badge);
  }

  function scanRoot(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches(CANDIDATE_SELECTOR)) {
      maybeInjectArchiveBadge(root);
    }
    const nodes = root.querySelectorAll ? root.querySelectorAll(CANDIDATE_SELECTOR) : [];
    for (const el of nodes) {
      maybeInjectArchiveBadge(el);
    }
  }

  function flushPendingScans() {
    scanRafId = 0;
    const ctx = getPageContext();
    if (ctx.route === "preview") {
      needsFullScan = false;
      pendingScanRoots.clear();
      return;
    }

    if (needsFullScan) {
      needsFullScan = false;
      pendingScanRoots.clear();
      if (document.body) scanRoot(document.body);
      return;
    }

    for (const node of pendingScanRoots) {
      if (document.body && document.body.contains(node)) {
        scanRoot(node);
      }
    }
    pendingScanRoots.clear();
  }

  function scheduleScan(rootNode = null) {
    if (rootNode) {
      if (!needsFullScan) pendingScanRoots.add(rootNode);
    } else {
      needsFullScan = true;
      pendingScanRoots.clear();
    }
    if (!scanRafId) {
      scanRafId = window.requestAnimationFrame(flushPendingScans);
    }
  }

  function checkRouteChange() {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      updateDockLabels();
      scheduleScan();
    }
  }

  // --- Init ---
  function bootstrap() {
    mountFloatingDock();
    checkRouteChange();
    scheduleScan();

    const observer = new MutationObserver((mutations) => {
      if (!document.getElementById("jbox-sp-dock") && document.body) {
        mountFloatingDock();
      }
      for (const m of mutations) {
        if (m.addedNodes && m.addedNodes.length > 0) {
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1) continue;
            if (
              n.id === "jbox-sp-dock" ||
              n.id === "jbox-sp-intro-popover" ||
              n.id === "jbox-sp-overlay-root" ||
              n.classList?.contains("jbox-sp-inline-zip-btn")
            ) {
              continue;
            }
            scheduleScan(n);
          }
        }
      }
    });

    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  window.addEventListener("popstate", checkRouteChange);
  window.addEventListener("hashchange", checkRouteChange);
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    window.navigation.addEventListener("navigatesuccess", checkRouteChange);
  }
  setInterval(checkRouteChange, 450);

  if (document.body) {
    bootstrap();
  } else {
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
  }
})();
