/**
 * Jbox Stream Previewer Workbench — UI v2 (runs inside chrome-extension://<id>/src/viewer.html).
 *
 * Key behaviors in v2:
 * - Directory view NEVER auto-opens image #1; PhotoSwipe auto-opens ONLY when arriving from
 *   pan.sjtu.edu.cn/web/preview/media?name=... with an explicit focusFileName.
 * - Full-card clickable archive tiles with semantic Range (emerald) vs WASM (amber) badges.
 * - Shimmer skeleton thumbnails with smooth opacity fade-in and zero-refetch search filtering.
 * - 4-tab "使用说明" Help modal + "/" quick search focus + clean Esc close stack.
 * - 4-layer caching + browser-local streaming unpack & replace (≤ 5 GiB).
 */

import { openRemoteArchive } from "./archive_reader.js";
import {
  DOC_PREVIEW_MAX_BYTES,
  DocViewerController,
  buildJboxNativeDirUrl,
  buildJboxNativePreviewUrl,
  detectDocLanguage,
  getJboxNativeActionLabel,
  isJboxNativePreviewFilename,
  isReadableDocFilename,
} from "./doc_viewer.js";
import { StreamGalleryController } from "./gallery_controller.js";
import {
  baseName,
  formatBytes,
  getFileExtension,
  isRangeArchiveFilename,
  normalizeRemotePath,
  parentRemotePath,
} from "./jbox_api.js";
import { PersistentMediaCache } from "./media_cache.js";
import { getNextMode, getNextTheme, loadAndSyncAppearance, saveAppearance } from "./theme.js";
import {
  checkLocalUnpackEligibility,
  computeUnpackPlan,
  runLocalUnpackAndReplace,
} from "./unpack_engine.js";

// --- Reusable Inline SVG Icons (MV3 CSP safe, zero raw emoji noise) ---
const SVG_ICONS = {
  home: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><polyline points="9 22 9 12 15 12 15 22"></polyline></svg>`,
  archive: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path><polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline><line x1="12" y1="22.08" x2="12" y2="12"></line></svg>`,
  chevronRight: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>`,
  folder: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`,
  bolt: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>`,
  cpu: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect></svg>`,
  download: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`,
  image: `<svg class="icon-svg lg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  fileText: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`,
  film: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18"></rect><line x1="7" y1="2" x2="7" y2="22"></line><line x1="17" y1="2" x2="17" y2="22"></line><line x1="2" y1="12" x2="22" y2="12"></line></svg>`,
  music: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
  file: `<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path><polyline points="13 2 13 9 20 9"></polyline></svg>`,
  code: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>`,
  externalLink: `<svg class="icon-svg sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>`,
};

function getFileIconSvg(filename) {
  const ext = getFileExtension(filename);
  if (["mp4", "mkv", "webm", "mov", "avi", "flv", "m4v"].includes(ext)) return SVG_ICONS.film;
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac"].includes(ext)) return SVG_ICONS.music;
  if (isReadableDocFilename(filename) || ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx"].includes(ext)) {
    return SVG_ICONS.fileText;
  }
  return SVG_ICONS.file;
}

function getArchiveMonogram(filename) {
  const lower = String(filename || "").toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "TGZ";
  if (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2")) return "TBZ2";
  if (lower.endsWith(".tar.xz") || lower.endsWith(".txz")) return "TXZ";
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) return "TZST";
  const ext = getFileExtension(lower).toUpperCase();
  return ext.slice(0, 4) || "ARC";
}

// --- DOM Elements ---
const elModeBadge = document.getElementById("mode-badge");
const elSearch = document.getElementById("search-input");
const elBreadcrumbs = document.getElementById("breadcrumbs");
const elStatsPill = document.getElementById("stats-pill");
const elBtnReturnJbox = document.getElementById("btn-return-jbox");
const elBtnPlayAllZipImages = document.getElementById("btn-play-all-zip-images");
const elZipAllImgCount = document.getElementById("zip-all-img-count");
const elBtnRelayUnpack = document.getElementById("btn-relay-unpack");
const elBtnRefresh = document.getElementById("btn-refresh");
const elBtnModeToggle = document.getElementById("btn-mode-toggle");
const elBtnThemeToggle = document.getElementById("btn-theme-toggle");
const elBtnHelp = document.getElementById("btn-help");
const elBtnSettings = document.getElementById("btn-settings");
const elBtnBackJbox = document.getElementById("btn-back-jbox");
const elThemeCards = Array.from(document.querySelectorAll("[data-theme-choice]"));
const elModeBtns = Array.from(document.querySelectorAll("[data-mode-choice]"));

const elRelayBanner = document.getElementById("relay-banner");
const elRelayBannerText = document.getElementById("relay-banner-text");
const elRelayProgressBar = document.getElementById("relay-progress-bar");
const elBtnRelayDismiss = document.getElementById("btn-relay-dismiss");
const elBtnUnpackCancel = document.getElementById("btn-unpack-cancel");
const elBtnUnpackOpenDest = document.getElementById("btn-unpack-open-dest");

const elStateLoading = document.getElementById("state-loading");
const elLoadingText = document.getElementById("loading-text");
const elStateError = document.getElementById("state-error");
const elErrorTitle = document.getElementById("error-title");
const elErrorDetail = document.getElementById("error-detail");
const elBtnErrorRetry = document.getElementById("btn-error-retry");
const elContentView = document.getElementById("content-view");
const elStateEmpty = document.getElementById("state-empty");

const elSecDirs = document.getElementById("sec-dirs");
const elCountDirs = document.getElementById("count-dirs");
const elListDirs = document.getElementById("list-dirs");

const elSecZips = document.getElementById("sec-zips");
const elCountZips = document.getElementById("count-zips");
const elListZips = document.getElementById("list-zips");

const elSecImages = document.getElementById("sec-images");
const elCountImages = document.getElementById("count-images");
const elGridImages = document.getElementById("grid-images");

const elSecFiles = document.getElementById("sec-files");
const elCountFiles = document.getElementById("count-files");
const elListFiles = document.getElementById("list-files");

// Help modal elements
const elHelpModal = document.getElementById("help-modal");
const elBtnHelpClose = document.getElementById("btn-help-close");
const elBtnHelpOk = document.getElementById("btn-help-ok");
const elBtnHelpOpenSettings = document.getElementById("btn-help-open-settings");

// Settings modal elements
const elSettingsModal = document.getElementById("settings-modal");
const elBtnSettingsClose = document.getElementById("btn-settings-close");
const elBtnCfgCancel = document.getElementById("btn-cfg-cancel");
const elBtnCfgSave = document.getElementById("btn-cfg-save");
const elCfgConflict = document.getElementById("cfg-conflict");
const elCfgDeleteSource = document.getElementById("cfg-delete-source");
const elCfgCardBg = document.getElementById("cfg-card-bg");
const elCfgStatus = document.getElementById("cfg-status");
const elCacheStatsText = document.getElementById("cache-stats-text");
const elBtnClearCache = document.getElementById("btn-clear-cache");
const elToast = document.getElementById("toast");

// --- State ---
const urlParams = new URLSearchParams(window.location.search);
const isOverlay = urlParams.get("overlay") === "1" && window.parent !== window;

const gallery = new StreamGalleryController();
const mediaCache = new PersistentMediaCache();
const docViewer = new DocViewerController({ onToast: showToast });

const state = {
  view: "jbox", // "jbox" | "archive"
  jboxPath: normalizeRemotePath(urlParams.get("path") || "/"),
  jboxListing: null,
  archiveContext: null,
  searchQuery: "",
  thumbObserver: null,
  sessionThumbs: new Map(), // key -> { url, blob, width, height }
  unpackAbortController: null,
  lastUnpackDestDir: null,
};

// Concurrency limiter for viewport thumbnail loading
const thumbQueue = [];
let activeThumbLoads = 0;
const MAX_CONCURRENT_THUMBS = 6;

function enqueueThumbLoad(fn) {
  thumbQueue.push(fn);
  pumpThumbQueue();
}

function pumpThumbQueue() {
  while (activeThumbLoads < MAX_CONCURRENT_THUMBS && thumbQueue.length > 0) {
    const task = thumbQueue.shift();
    activeThumbLoads += 1;
    Promise.resolve()
      .then(task)
      .catch(() => {})
      .finally(() => {
        activeThumbLoads -= 1;
        pumpThumbQueue();
      });
  }
}

function resetThumbObserverOnly() {
  thumbQueue.length = 0;
  if (state.thumbObserver) {
    state.thumbObserver.disconnect();
    state.thumbObserver = null;
  }
}

function clearSessionThumbs() {
  resetThumbObserverOnly();
  for (const entry of state.sessionThumbs.values()) {
    if (entry?.url) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // ignore
      }
    }
  }
  state.sessionThumbs.clear();
}

// --- Helpers ---
let toastTimer = null;
function showToast(text, duration = 2600) {
  elToast.textContent = text;
  elToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    elToast.hidden = true;
  }, duration);
}

async function sendBg(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res?.ok) {
    throw new Error(res?.error || "扩展后台通信失败");
  }
  return res;
}

function showLoading(message) {
  elLoadingText.textContent = message;
  elStateLoading.hidden = false;
  elStateError.hidden = true;
  elContentView.hidden = true;
}

function showError(title, detail) {
  elErrorTitle.textContent = title;
  elErrorDetail.textContent = detail;
  elStateLoading.hidden = true;
  elStateError.hidden = false;
  elContentView.hidden = true;
}

function showContent() {
  elStateLoading.hidden = true;
  elStateError.hidden = true;
  elContentView.hidden = false;
}

function closeOverlay() {
  if (!isOverlay) return;
  window.parent.postMessage({ source: "jbox-stream-viewer", action: "close" }, "https://pan.sjtu.edu.cn");
}

function returnToJboxPage() {
  if (isOverlay) {
    closeOverlay();
    return;
  }
  window.location.href = buildJboxNativeDirUrl(state.jboxPath);
}

function triggerBrowserDownload(url, filename) {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || "download";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function loadJboxImageBlob(imgItem) {
  const mem = state.sessionThumbs.get(imgItem.path);
  if (mem?.blob) {
    return mem.blob;
  }

  const cacheDesc = {
    path: imgItem.path,
    size: imgItem.size,
    mtime: imgItem.modificationTime || "",
  };
  const diskBlob = await mediaCache.getBlob(cacheDesc);
  if (diskBlob) {
    return diskBlob;
  }

  const infoRes = await sendBg({ type: "JBOX_GET_FILE_INFO", path: imgItem.path });
  let url = infoRes.data.cosUrl;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1) {
      const refreshed = await sendBg({
        type: "JBOX_GET_FILE_INFO",
        path: imgItem.path,
        forceRefresh: true,
      });
      url = refreshed.data.cosUrl;
    }
    const res = await fetch(url, { credentials: "omit", cache: "force-cache" });
    if (res.status === 403 && attempt === 0) {
      continue;
    }
    if (!res.ok) {
      throw new Error(`拉取图片失败 (HTTP ${res.status})`);
    }
    const blob = await res.blob();
    mediaCache.putBlob(cacheDesc, blob).catch(() => {});
    return blob;
  }

  throw new Error("拉取图片失败");
}

async function loadJboxDocBytes(fileItem) {
  const infoRes = await sendBg({ type: "JBOX_GET_FILE_INFO", path: fileItem.path });
  let url = infoRes.data.cosUrl;
  const knownSize = Number(fileItem.size || infoRes.data.size || 0);
  const usePartialRange = knownSize > DOC_PREVIEW_MAX_BYTES;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1) {
      const refreshed = await sendBg({
        type: "JBOX_GET_FILE_INFO",
        path: fileItem.path,
        forceRefresh: true,
      });
      url = refreshed.data.cosUrl;
    }

    const headers = usePartialRange ? { Range: `bytes=0-${DOC_PREVIEW_MAX_BYTES - 1}` } : undefined;
    const res = await fetch(url, { credentials: "omit", headers });
    if (res.status === 403 && attempt === 0) {
      continue;
    }
    if (!res.ok && res.status !== 206) {
      throw new Error(`读取文档失败 (HTTP ${res.status})`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > DOC_PREVIEW_MAX_BYTES) {
      return { bytes: buf.subarray(0, DOC_PREVIEW_MAX_BYTES), truncated: true };
    }
    return {
      bytes: buf,
      truncated: usePartialRange && knownSize > buf.byteLength,
    };
  }
  throw new Error("读取文档失败");
}

function openJboxDocument(fileItem) {
  docViewer.open({
    name: fileItem.name,
    displayPath: fileItem.path,
    size: fileItem.size,
    sourceLabel: "云盘直读",
    nativeUrl: buildJboxNativePreviewUrl(fileItem.path),
    loadBytes: () => loadJboxDocBytes(fileItem),
    onDownload: async () => {
      const infoRes = await sendBg({ type: "JBOX_GET_FILE_INFO", path: fileItem.path });
      triggerBrowserDownload(infoRes.data.cosUrl, fileItem.name);
      showToast(`开始下载: ${fileItem.name}`);
    },
  });
}

function openArchiveDocument(fileItem) {
  const ctx = state.archiveContext;
  docViewer.open({
    name: fileItem.name,
    displayPath: `${ctx?.name || ""} / ${fileItem.path}`,
    size: fileItem.size,
    sourceLabel: ctx?.mode === "range" ? "压缩包 Range 直读" : "压缩包 WASM 直读",
    nativeUrl: null,
    loadBytes: async () => {
      const blob = await fileItem.extractBlob();
      const truncated = blob.size > DOC_PREVIEW_MAX_BYTES;
      const sliced = truncated ? blob.slice(0, DOC_PREVIEW_MAX_BYTES) : blob;
      const bytes = new Uint8Array(await sliced.arrayBuffer());
      return { bytes, truncated };
    },
    onDownload: async () => {
      const blob = await fileItem.extractBlob();
      const url = URL.createObjectURL(blob);
      triggerBrowserDownload(url, fileItem.name);
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      showToast(`已按需提取: ${fileItem.name}`);
    },
  });
}

function maybeFocusSpecificPreviewImage(autoOpenGallery, focusFileName) {
  // v2 rule: NEVER auto-open image #1 on a normal directory; ONLY auto-open when an explicit
  // focusFileName is supplied (e.g., arriving from /web/preview/media?name=...).
  if (!autoOpenGallery || !focusFileName || !state.jboxListing?.images?.length) return;
  const idx = state.jboxListing.images.findIndex((img) => img.name === focusFileName);
  if (idx >= 0) {
    openJboxGallery(state.jboxListing.images, idx);
  } else {
    showToast(`未在当前目录找到 ${focusFileName}，已展示目录画廊`);
  }
}

// --- Jbox Directory Mode ---
async function closeActiveArchive() {
  if (state.archiveContext?.close) {
    try {
      await state.archiveContext.close();
    } catch {
      // ignore
    }
  }
  state.archiveContext = null;
}

async function loadJboxDirectory(
  remotePath,
  { autoOpenGallery = false, focusFileName = null, forceRefresh = false } = {}
) {
  const normTarget = normalizeRemotePath(remotePath || "/");

  if (!forceRefresh && state.view === "jbox" && state.jboxListing && state.jboxPath === normTarget) {
    showContent();
    maybeFocusSpecificPreviewImage(autoOpenGallery, focusFileName);
    return;
  }

  await closeActiveArchive();
  clearSessionThumbs();
  state.view = "jbox";
  state.jboxPath = normTarget;
  state.searchQuery = "";
  elSearch.value = "";

  elModeBadge.textContent = "云盘目录";
  elModeBadge.className = "mode-badge";
  elBtnBackJbox.hidden = true;
  elBtnPlayAllZipImages.hidden = true;
  elBtnRelayUnpack.hidden = true;
  showLoading(
    forceRefresh
      ? `正在刷新交大云盘目录 ${state.jboxPath} ...`
      : `正在读取交大云盘目录 ${state.jboxPath} ...`
  );

  try {
    const res = await sendBg({
      type: "JBOX_LIST_DIR",
      path: state.jboxPath,
      forceRefresh: Boolean(forceRefresh),
    });
    state.jboxListing = res.data;
    renderJboxDirectory();
    showContent();
    maybeFocusSpecificPreviewImage(autoOpenGallery, focusFileName);
  } catch (err) {
    showError("读取交大云盘目录失败", err?.message || String(err));
  }
}

function renderJboxBreadcrumbs() {
  elBreadcrumbs.innerHTML = "";
  const segments = state.jboxPath === "/" ? [] : state.jboxPath.slice(1).split("/");

  const makeCrumb = (label, targetPath, isActive, iconHtml = "") => {
    const btn = document.createElement("button");
    btn.className = `crumb-btn${isActive ? " active" : ""}`;
    btn.title = targetPath;
    if (iconHtml) {
      btn.innerHTML = iconHtml;
      const sp = document.createElement("span");
      sp.textContent = label;
      btn.appendChild(sp);
    } else {
      btn.textContent = label;
    }
    btn.addEventListener("click", () => {
      if (!isActive) loadJboxDirectory(targetPath);
    });
    return btn;
  };

  elBreadcrumbs.appendChild(makeCrumb("全部文件", "/", segments.length === 0, SVG_ICONS.home));
  let acc = "";
  segments.forEach((seg, i) => {
    const sep = document.createElement("span");
    sep.className = "crumb-sep";
    sep.innerHTML = SVG_ICONS.chevronRight;
    elBreadcrumbs.appendChild(sep);
    acc += `/${seg}`;
    elBreadcrumbs.appendChild(makeCrumb(seg, acc, i === segments.length - 1));
  });
}

function matchesSearch(name) {
  const q = state.searchQuery.trim().toLowerCase();
  if (!q) return true;
  return String(name || "").toLowerCase().includes(q);
}

function openJboxGallery(images, startIndex = 0) {
  if (!images.length) return;
  const descriptors = images.map((img) => {
    const mem = state.sessionThumbs.get(img.path);
    return {
      name: img.name,
      size: img.size,
      width: mem?.width,
      height: mem?.height,
      initialUrl: mem?.url || null,
      initialBlob: mem?.blob || null,
      subtitle: state.jboxPath,
      load: async () => {
        const blob = await loadJboxImageBlob(img);
        return {
          url: URL.createObjectURL(blob),
          blob,
          isObjectUrl: true,
        };
      },
      download: async () => {
        const blob = await loadJboxImageBlob(img);
        const url = URL.createObjectURL(blob);
        triggerBrowserDownload(url, img.name);
        setTimeout(() => URL.revokeObjectURL(url), 15000);
        showToast(`开始下载: ${img.name}`);
      },
    };
  });
  gallery.open(descriptors, startIndex);
}

function setupLazyThumbnail(imgWrap, loaderFn) {
  if (!state.thumbObserver) {
    state.thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          state.thumbObserver.unobserve(el);
          const load = el._jboxThumbLoader;
          if (typeof load === "function") {
            enqueueThumbLoad(() => load(el));
          }
        }
      },
      { root: document.getElementById("main-content"), rootMargin: "240px" }
    );
  }
  imgWrap._jboxThumbLoader = loaderFn;
  state.thumbObserver.observe(imgWrap);
}

function attachThumbImageElement(wrapEl, cacheKey, blob, altText, dimsEl = null, existingUrl = null) {
  const url = existingUrl || URL.createObjectURL(blob);
  const existing = state.sessionThumbs.get(cacheKey);
  if (!existing) {
    state.sessionThumbs.set(cacheKey, { url, blob, width: 0, height: 0 });
  }
  const extTag = getFileExtension(altText).toUpperCase();

  const imgEl = document.createElement("img");
  imgEl.className = "img-thumb";
  imgEl.alt = altText;
  imgEl.decoding = "async";
  imgEl.loading = "lazy";

  let painted = false;
  const markLoaded = () => {
    if (painted) return;
    painted = true;
    imgEl.classList.add("is-loaded");
    wrapEl.classList.remove("is-loading");
    if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      const entry = state.sessionThumbs.get(cacheKey);
      if (entry) {
        entry.width = imgEl.naturalWidth;
        entry.height = imgEl.naturalHeight;
      }
      if (dimsEl) {
        dimsEl.textContent = `${imgEl.naturalWidth}×${imgEl.naturalHeight}`;
      }
    }
  };

  imgEl.onload = () => {
    if (typeof imgEl.decode === "function") {
      imgEl.decode().then(markLoaded, markLoaded);
    } else {
      markLoaded();
    }
  };
  imgEl.src = url;

  wrapEl.innerHTML = "";
  wrapEl.appendChild(imgEl);
  if (extTag) {
    const tag = document.createElement("span");
    tag.className = "img-ext-tag";
    tag.textContent = extTag;
    wrapEl.appendChild(tag);
  }
  if (imgEl.complete && imgEl.naturalWidth > 0) {
    markLoaded();
  }
}

function renderJboxDirectory() {
  resetThumbObserverOnly();
  const listing = state.jboxListing;
  if (!listing) return;

  renderJboxBreadcrumbs();

  const allArchives = listing.archives || listing.zips || [];
  const dirs = listing.dirs.filter((d) => matchesSearch(d.name));
  const archives = allArchives.filter((z) => matchesSearch(z.name));
  const images = listing.images.filter((img) => matchesSearch(img.name));
  const others = listing.items.filter(
    (item) => !item.isDir && !item.isArchive && !item.isZip && !item.isImage && matchesSearch(item.name)
  );

  elStatsPill.innerHTML = "";
  const baseStats = document.createTextNode(
    `共 ${listing.items.length} 项 · 图片 ${listing.images.length} · 压缩包 ${allArchives.length}`
  );
  elStatsPill.appendChild(baseStats);
  if (listing.fromCache) {
    const tag = document.createElement("span");
    tag.className = "stat-highlight";
    tag.textContent = "· 缓存命中";
    elStatsPill.appendChild(tag);
  }

  // Dirs (batched via DocumentFragment)
  elListDirs.innerHTML = "";
  elCountDirs.textContent = String(dirs.length);
  elSecDirs.hidden = dirs.length === 0;
  if (dirs.length > 0) {
    const frag = document.createDocumentFragment();
    for (const dir of dirs) {
      const card = document.createElement("button");
      card.className = "dir-card";
      card.title = dir.path;
      card.innerHTML = `
        <span class="dir-icon-box">${SVG_ICONS.folder}</span>
        <span class="dir-name"></span>
        <span class="dir-chevron">${SVG_ICONS.chevronRight}</span>
      `;
      card.querySelector(".dir-name").textContent = dir.name;
      card.addEventListener("click", () => loadJboxDirectory(dir.path));
      frag.appendChild(card);
    }
    elListDirs.appendChild(frag);
  }

  // Archives (full-card clickable, batched via DocumentFragment)
  elListZips.innerHTML = "";
  elCountZips.textContent = String(archives.length);
  elSecZips.hidden = archives.length === 0;
  if (archives.length > 0) {
    const frag = document.createDocumentFragment();
    for (const archItem of archives) {
      const isRange = isRangeArchiveFilename(archItem.name);
      const kindClass = isRange ? "is-range" : "is-wasm";
      const card = document.createElement("button");
      card.type = "button";
      card.className = `zip-card ${kindClass}`;
      card.innerHTML = `
        <span class="archive-monogram ${kindClass}"></span>
        <div class="zip-info">
          <div class="zip-name"></div>
          <div class="zip-meta-row">
            <span class="zip-size"></span>
            <span class="engine-badge ${kindClass}">${
              isRange ? `${SVG_ICONS.bolt} Range 秒开` : `${SVG_ICONS.cpu} WASM 解压`
            }</span>
          </div>
        </div>
        <span class="zip-cta-pill">预览 ${SVG_ICONS.chevronRight}</span>
      `;
      card.querySelector(".archive-monogram").textContent = getArchiveMonogram(archItem.name);
      card.querySelector(".zip-name").textContent = archItem.name;
      card.querySelector(".zip-name").title = archItem.name;
      card.querySelector(".zip-size").textContent = formatBytes(archItem.size);
      card.addEventListener("click", () => {
        openArchivePreview(archItem.path, archItem.size);
      });
      frag.appendChild(card);
    }
    elListZips.appendChild(frag);
  }

  // Images (batched via DocumentFragment)
  elGridImages.innerHTML = "";
  elCountImages.textContent = String(images.length);
  elSecImages.hidden = images.length === 0;
  if (images.length > 0) {
    const frag = document.createDocumentFragment();
    images.forEach((imgItem, idx) => {
      const card = document.createElement("div");
      card.className = "img-card";
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.setAttribute("aria-label", `查看图片 ${imgItem.name}`);
      card.innerHTML = `
        <div class="img-thumb-wrap is-loading"></div>
        <div class="img-meta">
          <div class="img-name"></div>
          <div class="img-sub-row">
            <span class="img-size"></span>
            <span class="img-dims"></span>
          </div>
        </div>
      `;
      card.querySelector(".img-name").textContent = imgItem.name;
      card.querySelector(".img-name").title = imgItem.name;
      card.querySelector(".img-size").textContent = formatBytes(imgItem.size);
      const dimsEl = card.querySelector(".img-dims");
      const openCurrent = () => openJboxGallery(images, idx);
      card.addEventListener("click", openCurrent);
      card.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          openCurrent();
        }
      });

      const thumbWrap = card.querySelector(".img-thumb-wrap");
      const cachedThumb = state.sessionThumbs.get(imgItem.path);
      if (cachedThumb) {
        if (cachedThumb.width && cachedThumb.height) {
          dimsEl.textContent = `${cachedThumb.width}×${cachedThumb.height}`;
        }
        attachThumbImageElement(thumbWrap, imgItem.path, cachedThumb.blob, imgItem.name, dimsEl, cachedThumb.url);
      } else {
        setupLazyThumbnail(thumbWrap, async (wrapEl) => {
          try {
            const blob = await loadJboxImageBlob(imgItem);
            attachThumbImageElement(wrapEl, imgItem.path, blob, imgItem.name, dimsEl);
          } catch {
            wrapEl.classList.remove("is-loading");
            wrapEl.innerHTML = `<div class="img-placeholder">${SVG_ICONS.image}<span class="img-placeholder-pill">点击查看</span></div>`;
          }
        });
      }

      frag.appendChild(card);
    });
    elGridImages.appendChild(frag);
  }

  // Other files & documents (VS Code reader + native Jbox preview jump)
  elListFiles.innerHTML = "";
  elCountFiles.textContent = String(others.length);
  elSecFiles.hidden = others.length === 0;
  if (others.length > 0) {
    const frag = document.createDocumentFragment();
    for (const fileItem of others) {
      const ext = getFileExtension(fileItem.name);
      const docLang = detectDocLanguage(fileItem.name);
      const isNative = !docLang && isJboxNativePreviewFilename(fileItem.name);
      const nativeUrl = buildJboxNativePreviewUrl(fileItem.path);

      const row = document.createElement("div");
      row.className = `file-row${docLang || isNative ? " is-interactive" : ""}`;
      row.innerHTML = `
        <div class="file-row-left">
          <span class="file-row-icon">${getFileIconSvg(fileItem.name)}</span>
          ${docLang ? `<span class="file-lang-dot" title="${docLang.label}"></span>` : ""}
          ${ext ? `<span class="file-ext-pill"></span>` : ""}
          <span class="file-row-name"></span>
        </div>
        <div class="file-row-right">
          <span class="file-row-size"></span>
          <div class="file-row-actions"></div>
        </div>
      `;

      if (docLang) {
        row.querySelector(".file-lang-dot").style.backgroundColor = docLang.color;
      }
      if (ext) row.querySelector(".file-ext-pill").textContent = ext.slice(0, 6);
      const nameEl = row.querySelector(".file-row-name");
      nameEl.textContent = fileItem.name;
      nameEl.title = docLang
        ? `${fileItem.name} · 点击在线阅读 (${docLang.label})`
        : isNative
        ? `${fileItem.name} · 点击跳转原交大云盘预览`
        : fileItem.name;
      row.querySelector(".file-row-size").textContent = formatBytes(fileItem.size);

      const actionsEl = row.querySelector(".file-row-actions");

      if (docLang) {
        const readBtn = document.createElement("button");
        readBtn.type = "button";
        readBtn.className = "btn btn-small btn-row-action";
        readBtn.innerHTML = `${SVG_ICONS.code}<span>阅读</span>`;
        readBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openJboxDocument(fileItem);
        });
        actionsEl.appendChild(readBtn);

        row.addEventListener("click", () => openJboxDocument(fileItem));
      } else if (isNative) {
        const openLink = document.createElement("a");
        openLink.className = "btn btn-small btn-row-action";
        openLink.href = nativeUrl;
        openLink.target = "_blank";
        openLink.rel = "noopener";
        openLink.innerHTML = `${SVG_ICONS.externalLink}<span>${getJboxNativeActionLabel(fileItem.name)}</span>`;
        openLink.addEventListener("click", (ev) => ev.stopPropagation());
        actionsEl.appendChild(openLink);

        row.addEventListener("click", () => {
          window.open(nativeUrl, "_blank", "noopener");
        });
      }

      if (!isNative) {
        const jumpIcon = document.createElement("a");
        jumpIcon.className = "btn btn-small btn-icon";
        jumpIcon.href = nativeUrl;
        jumpIcon.target = "_blank";
        jumpIcon.rel = "noopener";
        jumpIcon.title = "在原交大云盘页面打开 / 预览";
        jumpIcon.setAttribute("aria-label", "在原交大云盘页面打开");
        jumpIcon.innerHTML = SVG_ICONS.externalLink;
        jumpIcon.addEventListener("click", (ev) => ev.stopPropagation());
        actionsEl.appendChild(jumpIcon);
      }

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn btn-small btn-ghost";
      dlBtn.innerHTML = `${SVG_ICONS.download}<span>下载</span>`;
      dlBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        try {
          const infoRes = await sendBg({ type: "JBOX_GET_FILE_INFO", path: fileItem.path });
          triggerBrowserDownload(infoRes.data.cosUrl, fileItem.name);
          showToast(`开始下载: ${fileItem.name}`);
        } catch (err) {
          showToast(`下载失败: ${err?.message || err}`, 3500);
        }
      });
      actionsEl.appendChild(dlBtn);

      frag.appendChild(row);
    }
    elListFiles.appendChild(frag);
  }

  elStateEmpty.hidden = dirs.length + archives.length + images.length + others.length > 0;
}

// --- Unified Multi-Format Archive Preview Mode ---
function updateArchiveStatsPill(stats) {
  const ctx = state.archiveContext;
  if (!ctx) return;
  const totalSize = ctx.size || ctx.rangeReader?.size || 0;
  elStatsPill.innerHTML = "";
  if (ctx.mode === "range") {
    const fetched = stats?.bytesFetched ?? ctx.rangeReader?.stats?.bytesFetched ?? 0;
    const savedPct =
      totalSize > 0 ? Math.max(0, (1 - fetched / totalSize) * 100).toFixed(2) : "0.00";
    elStatsPill.appendChild(
      document.createTextNode(
        `原包 ${formatBytes(totalSize)} · ${ctx.tree.fileCount} 文件 / ${ctx.tree.imageCount} 图 · 已拉取 ${formatBytes(
          fetched
        )}`
      )
    );
    const hl = document.createElement("span");
    hl.className = "stat-highlight";
    hl.textContent = `省流 ${savedPct}%`;
    elStatsPill.appendChild(hl);
  } else {
    elStatsPill.textContent = `WASM 已载入 ${formatBytes(totalSize)} · 共 ${ctx.tree.fileCount} 文件 / ${ctx.tree.imageCount} 图`;
  }
}

async function loadArchiveImageBlob(fileItem) {
  const ctx = state.archiveContext;
  const cacheKey = `${ctx?.remotePath || ""}::${fileItem.path}`;
  const mem = state.sessionThumbs.get(cacheKey);
  if (mem?.blob) {
    return mem.blob;
  }

  const cacheDesc = {
    path: cacheKey,
    size: fileItem.size,
    mtime: `${ctx?.size || 0}_${fileItem.lastModDate || ""}`,
  };
  const diskBlob = await mediaCache.getBlob(cacheDesc);
  if (diskBlob) {
    return diskBlob;
  }

  const blob = await fileItem.extractBlob();
  mediaCache.putBlob(cacheDesc, blob).catch(() => {});
  return blob;
}

async function openArchivePreview(remoteArchivePath, knownSize = null, { forceRefresh = false } = {}) {
  const normPath = normalizeRemotePath(remoteArchivePath);

  if (!forceRefresh && state.view === "archive" && state.archiveContext?.remotePath === normPath) {
    showContent();
    return;
  }

  await closeActiveArchive();
  clearSessionThumbs();

  const archName = baseName(normPath);
  const isRange = isRangeArchiveFilename(archName);
  state.view = "archive";
  state.jboxPath = parentRemotePath(normPath);
  state.searchQuery = "";
  elSearch.value = "";

  elModeBadge.textContent = isRange ? "Range 秒开" : "WASM 解压";
  elModeBadge.className = `mode-badge ${isRange ? "range-mode" : "wasm-mode"}`;
  elBtnBackJbox.hidden = false;
  elBtnRelayUnpack.hidden = false;
  showLoading(
    isRange
      ? `正在通过 HTTP Range 秒开 ${archName} 目录树...`
      : `正在流式载入 ${archName} 并解析压缩包...`
  );

  try {
    const infoRes = await sendBg({
      type: "JBOX_GET_FILE_INFO",
      path: normPath,
      forceRefresh: Boolean(forceRefresh),
    });
    const exactSize = knownSize && Number(knownSize) > 0 ? Number(knownSize) : infoRes.data.size;
    let initialUrl = infoRes.data.cosUrl;

    const getUrl = async (refresh) => {
      if (!refresh && initialUrl) {
        const u = initialUrl;
        initialUrl = null;
        return u;
      }
      const refreshed = await sendBg({
        type: "JBOX_GET_FILE_INFO",
        path: normPath,
        forceRefresh: Boolean(refresh),
      });
      return refreshed.data.cosUrl;
    };

    const opened = await openRemoteArchive({
      remotePath: normPath,
      name: archName,
      size: exactSize,
      getUrl,
      onStats: (stats) => updateArchiveStatsPill(stats),
      onProgress: (p) => {
        if (p.phase === "downloading") {
          const pct = p.total > 0 ? Math.min(100, Math.round((p.loaded / p.total) * 100)) : 0;
          elLoadingText.textContent = `正在流式拉取 ${archName}... ${pct}% (${formatBytes(
            p.loaded
          )} / ${formatBytes(p.total)})`;
        } else if (p.phase === "parsing") {
          elLoadingText.textContent = `正在使用 WASM 解析 ${archName} 内部目录树...`;
        } else if (p.phase === "scanning") {
          elLoadingText.textContent = `正在跳读 TAR 目录头 (${p.entries || 0} 项)...`;
        }
      },
      confirmLargeDownload: async (name, bytes) =>
        window.confirm(
          `压缩包 ${name} 体积较大 (${formatBytes(
            bytes
          )})。\n\n该格式需要载入浏览器内存后解压，确定继续吗？`
        ),
      requestPassword: async (name) =>
        window.prompt(`压缩包 ${name} 已加密，请输入解压密码：`, ""),
    });

    state.archiveContext = {
      remotePath: normPath,
      name: archName,
      kind: opened.kind,
      mode: opened.mode,
      size: exactSize || opened.size || 0,
      rangeReader: opened.rangeReader || null,
      bytesFetched: opened.bytesFetched || 0,
      close: opened.close,
      tree: opened.tree,
      currentFolder: opened.tree.defaultRootPath,
    };

    renderArchiveFolder();
    updateArchiveStatsPill(opened.rangeReader?.stats);
    showContent();
  } catch (err) {
    showError(`在线打开 ${archName} 失败`, err?.message || String(err));
  }
}

function renderArchiveBreadcrumbs() {
  const ctx = state.archiveContext;
  if (!ctx) return;
  elBreadcrumbs.innerHTML = "";

  const makeCrumb = (label, targetFolder, isActive, iconHtml = "") => {
    const btn = document.createElement("button");
    btn.className = `crumb-btn${isActive ? " active" : ""}`;
    btn.title = targetFolder || "/";
    if (iconHtml) {
      btn.innerHTML = iconHtml;
      const sp = document.createElement("span");
      sp.textContent = label;
      btn.appendChild(sp);
    } else {
      btn.textContent = label;
    }
    btn.addEventListener("click", () => {
      if (!isActive) {
        ctx.currentFolder = targetFolder;
        state.searchQuery = "";
        elSearch.value = "";
        renderArchiveFolder();
      }
    });
    return btn;
  };

  const segments = ctx.currentFolder ? ctx.currentFolder.split("/") : [];
  elBreadcrumbs.appendChild(makeCrumb(ctx.name, "", segments.length === 0, SVG_ICONS.archive));

  let acc = "";
  segments.forEach((seg, idx) => {
    const sep = document.createElement("span");
    sep.className = "crumb-sep";
    sep.innerHTML = SVG_ICONS.chevronRight;
    elBreadcrumbs.appendChild(sep);
    acc = acc ? `${acc}/${seg}` : seg;
    elBreadcrumbs.appendChild(makeCrumb(seg, acc, idx === segments.length - 1));
  });
}

function openArchiveGallery(imageItems, startIndex = 0) {
  if (!imageItems.length) return;
  const ctx = state.archiveContext;
  const descriptors = imageItems.map((fileItem) => {
    const cacheKey = `${ctx?.remotePath || ""}::${fileItem.path}`;
    const mem = state.sessionThumbs.get(cacheKey);
    return {
      name: fileItem.name,
      size: fileItem.size,
      width: mem?.width,
      height: mem?.height,
      initialUrl: mem?.url || null,
      initialBlob: mem?.blob || null,
      subtitle: fileItem.parentPath || ctx?.name || "",
      load: async () => {
        const blob = await loadArchiveImageBlob(fileItem);
        return {
          url: URL.createObjectURL(blob),
          blob,
          isObjectUrl: true,
        };
      },
      download: async () => {
        const blob = await loadArchiveImageBlob(fileItem);
        const url = URL.createObjectURL(blob);
        triggerBrowserDownload(url, fileItem.name);
        setTimeout(() => URL.revokeObjectURL(url), 15000);
        showToast(`已提取下载: ${fileItem.name}`);
      },
    };
  });
  gallery.open(descriptors, startIndex);
}

function renderArchiveFolder() {
  resetThumbObserverOnly();
  const ctx = state.archiveContext;
  if (!ctx) return;

  renderArchiveBreadcrumbs();

  const node = ctx.tree.folderMap.get(ctx.currentFolder) || { dirs: [], files: [], images: [] };
  const dirs = node.dirs.filter((d) => matchesSearch(d.name));
  const images = node.images.filter((img) => matchesSearch(img.name));
  const others = node.files.filter((f) => !f.isImage && matchesSearch(f.name));

  const allImages = ctx.tree.allImages;
  elZipAllImgCount.textContent = String(allImages.length);
  elBtnPlayAllZipImages.hidden = allImages.length === 0 || allImages.length === images.length;
  elBtnPlayAllZipImages.onclick = () => openArchiveGallery(allImages, 0);

  elSecZips.hidden = true;

  // Subfolders inside archive (batched via DocumentFragment)
  elListDirs.innerHTML = "";
  elCountDirs.textContent = String(dirs.length);
  elSecDirs.hidden = dirs.length === 0;
  if (dirs.length > 0) {
    const frag = document.createDocumentFragment();
    for (const dir of dirs) {
      const card = document.createElement("button");
      card.className = "dir-card";
      card.title = dir.path;
      card.innerHTML = `
        <span class="dir-icon-box">${SVG_ICONS.folder}</span>
        <span class="dir-name"></span>
        <span class="dir-chevron">${SVG_ICONS.chevronRight}</span>
      `;
      card.querySelector(".dir-name").textContent = dir.name;
      card.addEventListener("click", () => {
        ctx.currentFolder = dir.path;
        state.searchQuery = "";
        elSearch.value = "";
        renderArchiveFolder();
      });
      frag.appendChild(card);
    }
    elListDirs.appendChild(frag);
  }

  // Images inside archive (batched via DocumentFragment)
  elGridImages.innerHTML = "";
  elCountImages.textContent = String(images.length);
  elSecImages.hidden = images.length === 0;
  if (images.length > 0) {
    const frag = document.createDocumentFragment();
    images.forEach((imgItem, idx) => {
      const card = document.createElement("div");
      card.className = "img-card";
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.setAttribute("aria-label", `查看图片 ${imgItem.name}`);
      card.innerHTML = `
        <div class="img-thumb-wrap is-loading"></div>
        <div class="img-meta">
          <div class="img-name"></div>
          <div class="img-sub-row">
            <span class="img-size"></span>
            <span class="img-dims"></span>
          </div>
        </div>
      `;
      card.querySelector(".img-name").textContent = imgItem.name;
      card.querySelector(".img-name").title = imgItem.path;
      card.querySelector(".img-size").textContent = formatBytes(imgItem.size);
      const dimsEl = card.querySelector(".img-dims");
      const openCurrent = () => openArchiveGallery(images, idx);
      card.addEventListener("click", openCurrent);
      card.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          openCurrent();
        }
      });

      const thumbWrap = card.querySelector(".img-thumb-wrap");
      const cacheKey = `${ctx.remotePath}::${imgItem.path}`;
      const cachedThumb = state.sessionThumbs.get(cacheKey);
      if (cachedThumb) {
        if (cachedThumb.width && cachedThumb.height) {
          dimsEl.textContent = `${cachedThumb.width}×${cachedThumb.height}`;
        }
        attachThumbImageElement(thumbWrap, cacheKey, cachedThumb.blob, imgItem.name, dimsEl, cachedThumb.url);
      } else if (imgItem.size <= 12 * 1024 * 1024) {
        setupLazyThumbnail(thumbWrap, async (wrapEl) => {
          try {
            const blob = await loadArchiveImageBlob(imgItem);
            attachThumbImageElement(wrapEl, cacheKey, blob, imgItem.name, dimsEl);
          } catch {
            wrapEl.classList.remove("is-loading");
            wrapEl.innerHTML = `<div class="img-placeholder">${SVG_ICONS.image}<span class="img-placeholder-pill">点击查看</span></div>`;
          }
        });
      } else {
        thumbWrap.classList.remove("is-loading");
        thumbWrap.innerHTML = `<div class="img-placeholder">${SVG_ICONS.image}<span>大图 · ${formatBytes(
          imgItem.size
        )}</span><span class="img-placeholder-pill">点击全屏加载</span></div>`;
      }

      frag.appendChild(card);
    });
    elGridImages.appendChild(frag);
  }

  // Other files & documents inside archive (supports VS Code online read!)
  elListFiles.innerHTML = "";
  elCountFiles.textContent = String(others.length);
  elSecFiles.hidden = others.length === 0;
  if (others.length > 0) {
    const frag = document.createDocumentFragment();
    for (const fileItem of others) {
      const ext = getFileExtension(fileItem.name);
      const docLang = detectDocLanguage(fileItem.name);
      const row = document.createElement("div");
      row.className = `file-row${docLang ? " is-interactive" : ""}`;
      row.innerHTML = `
        <div class="file-row-left">
          <span class="file-row-icon">${getFileIconSvg(fileItem.name)}</span>
          ${docLang ? `<span class="file-lang-dot" title="${docLang.label}"></span>` : ""}
          ${ext ? `<span class="file-ext-pill"></span>` : ""}
          <span class="file-row-name"></span>
        </div>
        <div class="file-row-right">
          <span class="file-row-size"></span>
          <div class="file-row-actions"></div>
        </div>
      `;
      if (docLang) {
        row.querySelector(".file-lang-dot").style.backgroundColor = docLang.color;
      }
      if (ext) row.querySelector(".file-ext-pill").textContent = ext.slice(0, 6);
      const nameEl = row.querySelector(".file-row-name");
      nameEl.textContent = fileItem.name;
      nameEl.title = docLang ? `${fileItem.path} · 点击在线阅读 (${docLang.label})` : fileItem.path;
      row.querySelector(".file-row-size").textContent = formatBytes(fileItem.size);

      const actionsEl = row.querySelector(".file-row-actions");
      if (docLang) {
        const readBtn = document.createElement("button");
        readBtn.type = "button";
        readBtn.className = "btn btn-small btn-row-action";
        readBtn.innerHTML = `${SVG_ICONS.code}<span>阅读</span>`;
        readBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openArchiveDocument(fileItem);
        });
        actionsEl.appendChild(readBtn);
        row.addEventListener("click", () => openArchiveDocument(fileItem));
      }

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "btn btn-small btn-ghost";
      dlBtn.innerHTML = `${SVG_ICONS.download}<span>提取下载</span>`;
      const dlLabel = dlBtn.querySelector("span");
      dlBtn.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        dlBtn.disabled = true;
        dlLabel.textContent = "提取中...";
        try {
          const blob = await fileItem.extractBlob((done, total) => {
            if (total > 0) {
              const pct = Math.min(100, Math.round((done / total) * 100));
              dlLabel.textContent = `${pct}%`;
            }
          });
          const url = URL.createObjectURL(blob);
          triggerBrowserDownload(url, fileItem.name);
          setTimeout(() => URL.revokeObjectURL(url), 15000);
          showToast(`已按需提取: ${fileItem.name}`);
        } catch (err) {
          showToast(`提取失败: ${err?.message || err}`, 3500);
        } finally {
          dlBtn.disabled = false;
          dlLabel.textContent = "提取下载";
        }
      });
      actionsEl.appendChild(dlBtn);
      frag.appendChild(row);
    }
    elListFiles.appendChild(frag);
  }

  elStateEmpty.hidden = dirs.length + images.length + others.length > 0;
}

// --- 2×2 Appearance Sync (Skin × Dark/Light + Card-Art Background) ---
let activeAppearance = { theme: "obsidian", mode: "dark", cardBg: "on" };
let draftAppearance = { ...activeAppearance };

function syncSettingsModalDraftUi(draft) {
  for (const card of elThemeCards) {
    card.setAttribute("aria-checked", card.dataset.themeChoice === draft.theme ? "true" : "false");
  }
  for (const btn of elModeBtns) {
    btn.setAttribute("aria-checked", btn.dataset.modeChoice === draft.mode ? "true" : "false");
  }
  if (elCfgCardBg) {
    elCfgCardBg.checked = draft.cardBg !== "off";
  }
}

function syncAppearanceUi(next) {
  activeAppearance = { ...next };
  const isKotoMisu = next.theme === "kotomisu";
  const isLight = next.mode === "light";

  if (elBtnThemeToggle) {
    elBtnThemeToggle.title = isKotoMisu
      ? "当前皮肤：琴音 × 美玲（点击切回默认皮肤）"
      : "当前皮肤：默认（点击切换为琴音 × 美玲皮肤）";
  }
  if (elBtnModeToggle) {
    elBtnModeToggle.title = isLight ? "当前：亮色模式（点击切为暗色）" : "当前：暗色模式（点击切为亮色）";
  }
  if (elSettingsModal.hidden) {
    draftAppearance = { ...activeAppearance };
    syncSettingsModalDraftUi(draftAppearance);
  }
}

if (elBtnThemeToggle) {
  elBtnThemeToggle.addEventListener("click", async () => {
    const nextTheme = getNextTheme(activeAppearance.theme);
    const updated = await saveAppearance({ theme: nextTheme }, { animate: false });
    syncAppearanceUi(updated);
    showToast(nextTheme === "kotomisu" ? "已切换皮肤：琴音 × 美玲" : "已切换皮肤：默认");
  });
}

if (elBtnModeToggle) {
  elBtnModeToggle.addEventListener("click", async () => {
    const nextMode = getNextMode(activeAppearance.mode);
    const updated = await saveAppearance({ mode: nextMode }, { animate: false });
    syncAppearanceUi(updated);
    showToast(nextMode === "light" ? "已切换为亮色模式" : "已切换为暗色模式");
  });
}

// Inside Settings modal: edit draft ONLY (no laggy live repaint; applied on "保存" + refresh)
for (const card of elThemeCards) {
  card.addEventListener("click", () => {
    draftAppearance.theme = card.dataset.themeChoice || "obsidian";
    syncSettingsModalDraftUi(draftAppearance);
  });
}

for (const btn of elModeBtns) {
  btn.addEventListener("click", () => {
    draftAppearance.mode = btn.dataset.modeChoice || "dark";
    syncSettingsModalDraftUi(draftAppearance);
  });
}

if (elCfgCardBg) {
  elCfgCardBg.addEventListener("change", () => {
    draftAppearance.cardBg = elCfgCardBg.checked ? "on" : "off";
    syncSettingsModalDraftUi(draftAppearance);
  });
}

loadAndSyncAppearance(syncAppearanceUi);

// --- Concise Help Modal ("使用说明") ---
function openHelpModal() {
  elHelpModal.hidden = false;
}

// --- Settings & Local Streaming Unpack-and-Replace (≤ 5 GiB) ---
async function refreshCacheStatsUi() {
  if (!elCacheStatsText) return;
  try {
    const stats = await mediaCache.getStats();
    elCacheStatsText.textContent = `已缓存 ${stats.count} 张图片 · 占用 ${formatBytes(stats.totalBytes)}`;
  } catch {
    elCacheStatsText.textContent = "缓存统计暂不可用";
  }
}

async function openSettingsModal() {
  elCfgStatus.hidden = true;
  draftAppearance = { ...activeAppearance };
  syncSettingsModalDraftUi(draftAppearance);
  refreshCacheStatsUi();
  try {
    const res = await sendBg({ type: "UNPACK_GET_SETTINGS" });
    const cfg = res.data;
    elCfgConflict.value = cfg.conflict;
    elCfgDeleteSource.checked = cfg.deleteSourceArchive;
  } catch (err) {
    showToast(`读取设置失败: ${err?.message || err}`);
  }
  elSettingsModal.hidden = false;
}

function collectSettingsFromModal() {
  return {
    conflict: elCfgConflict.value,
    concurrency: 6,
    deleteSourceArchive: elCfgDeleteSource.checked,
    avoidNestedRoot: true,
  };
}

function setCfgStatus(text, isOk) {
  elCfgStatus.textContent = text;
  elCfgStatus.className = `cfg-status ${isOk ? "ok" : "err"}`;
  elCfgStatus.hidden = false;
}

function buildBackgroundApiBridge() {
  return {
    getQuota: async () => (await sendBg({ type: "JBOX_GET_QUOTA" })).data,
    listDirectory: async (path, opts) =>
      (await sendBg({ type: "JBOX_LIST_DIR", path, forceRefresh: Boolean(opts?.forceRefresh) })).data,
    ensureDir: async (path) => {
      await sendBg({ type: "JBOX_ENSURE_DIR", path });
    },
    startMultipart: async (path, partNumbers) =>
      (await sendBg({ type: "JBOX_START_MULTIPART", path, partNumbers })).data,
    renewMultipart: async (confirmKey, partNumbers) =>
      (await sendBg({ type: "JBOX_RENEW_MULTIPART", confirmKey, partNumbers })).data,
    confirmUpload: async (confirmKey, conflict) =>
      (await sendBg({ type: "JBOX_CONFIRM_UPLOAD", confirmKey, conflict })).data,
    deleteFile: async (path) => {
      await sendBg({ type: "JBOX_DELETE_FILE", path });
    },
  };
}

async function handleLocalUnpackClick() {
  const ctx = state.archiveContext;
  if (!ctx) return;

  if (state.unpackAbortController) {
    showToast("当前已有一个解包替换任务正在运行，请等待完成或先停止");
    return;
  }

  const eligibility = checkLocalUnpackEligibility(ctx.size, ctx.tree.totalUncompressedSize);
  if (!eligibility.allowed) {
    window.alert(`无法执行本地解包替换\n\n${eligibility.reason}`);
    return;
  }

  try {
    const cfgRes = await sendBg({ type: "UNPACK_GET_SETTINGS" });
    const cfg = cfgRes.data;
    const plan = computeUnpackPlan(ctx.remotePath, ctx.tree, {
      avoidNestedRoot: cfg.avoidNestedRoot,
    });

    const confirmed = window.confirm(
      `确认在本地浏览器执行流式解包替换？\n\n` +
        `源压缩包: ${ctx.remotePath} (${formatBytes(ctx.size)})\n` +
        `解包目标: ${plan.displayDestRoot}\n` +
        `包含文件: ${plan.totalFiles} 个（合计 ${formatBytes(plan.totalBytes)}）\n` +
        `校验通过后移入回收站: ${cfg.deleteSourceArchive ? "是（permanent=0，可恢复）" : "否（保留原包）"}\n\n` +
        `提示：执行期间请勿关闭当前标签页；若中途失败或取消，绝不会删除原压缩包。`
    );
    if (!confirmed) return;

    const controller = new AbortController();
    state.unpackAbortController = controller;
    state.lastUnpackDestDir = plan.displayDestRoot;

    elBtnRelayUnpack.disabled = true;
    elBtnUnpackCancel.hidden = false;
    elBtnUnpackOpenDest.hidden = true;
    elRelayBanner.hidden = false;
    elRelayBannerText.textContent = "正在准备本地流式解包替换...";
    elRelayProgressBar.style.width = "3%";

    const result = await runLocalUnpackAndReplace({
      remoteArchivePath: ctx.remotePath,
      archiveSize: ctx.size,
      tree: ctx.tree,
      settings: cfg,
      api: buildBackgroundApiBridge(),
      signal: controller.signal,
      onProgress: (p) => {
        const pct =
          p.stage === "done"
            ? 100
            : p.totalBytes > 0
            ? Math.min(98, Math.max(4, Math.round((p.doneBytes / p.totalBytes) * 100)))
            : p.totalFiles > 0
            ? Math.min(98, Math.max(4, Math.round((p.doneFiles / p.totalFiles) * 100)))
            : 5;
        elRelayProgressBar.style.width = `${pct}%`;
        elRelayBannerText.textContent = `[${pct}%] ${p.message || ""}`;
      },
    });

    elBtnUnpackOpenDest.hidden = false;
    showToast(
      result.sourceDeleted
        ? "本地解包替换完成，原压缩包已安全移入回收站"
        : "本地解包完成并已全量校验"
    );
  } catch (err) {
    if (err?.name === "AbortError") {
      elRelayBannerText.textContent = "已手动停止解包任务（原压缩包已安全保留，下次运行可自动跳过已传文件）";
      showToast("已停止解包任务，原压缩包未受影响");
    } else {
      elRelayBannerText.textContent = `解包失败（原压缩包已安全保留）: ${err?.message || err}`;
      showToast(`解包失败: ${err?.message || err}`, 4000);
    }
  } finally {
    state.unpackAbortController = null;
    elBtnRelayUnpack.disabled = false;
    elBtnUnpackCancel.hidden = true;
  }
}

// --- Event Wiring ---
if (elBtnReturnJbox) {
  elBtnReturnJbox.addEventListener("click", returnToJboxPage);
}

elBtnBackJbox.addEventListener("click", () => {
  loadJboxDirectory(state.jboxPath);
});

elBtnRefresh.addEventListener("click", () => {
  if (state.view === "archive" && state.archiveContext) {
    openArchivePreview(state.archiveContext.remotePath, state.archiveContext.size, {
      forceRefresh: true,
    });
  } else {
    loadJboxDirectory(state.jboxPath, { forceRefresh: true });
  }
});

elBtnErrorRetry.addEventListener("click", () => {
  elBtnRefresh.click();
});

let searchDebounceTimer = null;
elSearch.addEventListener("input", () => {
  state.searchQuery = elSearch.value;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    if (state.view === "archive") {
      renderArchiveFolder();
    } else {
      renderJboxDirectory();
    }
  }, 90);
});

// Help modal events
elBtnHelp.addEventListener("click", () => openHelpModal());
elBtnHelpClose.addEventListener("click", () => (elHelpModal.hidden = true));
elBtnHelpOk.addEventListener("click", () => (elHelpModal.hidden = true));
elBtnHelpOpenSettings.addEventListener("click", () => {
  elHelpModal.hidden = true;
  openSettingsModal();
});
elHelpModal.addEventListener("click", (ev) => {
  if (ev.target === elHelpModal) elHelpModal.hidden = true;
});

// Settings modal events
elBtnSettings.addEventListener("click", openSettingsModal);
elBtnSettingsClose.addEventListener("click", () => (elSettingsModal.hidden = true));
elBtnCfgCancel.addEventListener("click", () => (elSettingsModal.hidden = true));
elSettingsModal.addEventListener("click", (ev) => {
  if (ev.target === elSettingsModal) elSettingsModal.hidden = true;
});

if (elBtnClearCache) {
  elBtnClearCache.addEventListener("click", async () => {
    await mediaCache.clear();
    clearSessionThumbs();
    await sendBg({ type: "JBOX_CLEAR_API_CACHE" }).catch(() => {});
    await refreshCacheStatsUi();
    showToast("已清空本地图片与目录缓存");
  });
}

elBtnCfgSave.addEventListener("click", async () => {
  const cfg = collectSettingsFromModal();
  const appearanceChanged =
    draftAppearance.theme !== activeAppearance.theme ||
    draftAppearance.mode !== activeAppearance.mode ||
    draftAppearance.cardBg !== activeAppearance.cardBg;

  try {
    await sendBg({ type: "UNPACK_SAVE_SETTINGS", settings: cfg });
    if (appearanceChanged) {
      await saveAppearance(draftAppearance, { animate: false });
      elSettingsModal.hidden = true;
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("path", state.jboxPath);
      if (state.view === "archive" && state.archiveContext?.remotePath) {
        nextUrl.searchParams.set("zip", state.archiveContext.remotePath);
        if (state.archiveContext.size) {
          nextUrl.searchParams.set("zipSize", String(state.archiveContext.size));
        }
      } else {
        nextUrl.searchParams.delete("zip");
        nextUrl.searchParams.delete("zipSize");
      }
      nextUrl.searchParams.delete("settings");
      nextUrl.searchParams.delete("help");
      window.location.replace(nextUrl.toString());
      return;
    }
    elSettingsModal.hidden = true;
    showToast("设置已保存");
  } catch (err) {
    setCfgStatus(`保存失败: ${err?.message || err}`, false);
  }
});

elBtnRelayUnpack.addEventListener("click", handleLocalUnpackClick);
elBtnUnpackCancel.addEventListener("click", () => {
  if (state.unpackAbortController) {
    state.unpackAbortController.abort();
  }
});
elBtnUnpackOpenDest.addEventListener("click", () => {
  if (state.lastUnpackDestDir) {
    loadJboxDirectory(state.lastUnpackDestDir, { forceRefresh: true });
  }
});
elBtnRelayDismiss.addEventListener("click", () => {
  elRelayBanner.hidden = true;
});

// Global shortcuts: "/" focuses search; Esc closes docViewer -> help -> settings -> gallery -> overlay
window.addEventListener("keydown", (ev) => {
  if (
    ev.key === "/" &&
    !ev.ctrlKey &&
    !ev.metaKey &&
    !ev.altKey &&
    !gallery.isOpen &&
    !docViewer.isOpen &&
    elHelpModal.hidden &&
    elSettingsModal.hidden
  ) {
    const tag = document.activeElement?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      ev.preventDefault();
      elSearch.focus();
      elSearch.select();
      return;
    }
  }

  if (ev.key !== "Escape") return;
  if (docViewer.isOpen) {
    docViewer.close();
    return;
  }
  if (!elHelpModal.hidden) {
    elHelpModal.hidden = true;
    return;
  }
  if (!elSettingsModal.hidden) {
    elSettingsModal.hidden = true;
    return;
  }
  if (gallery.isOpen) {
    return;
  }
  if (isOverlay) {
    closeOverlay();
  }
});

window.addEventListener("message", (ev) => {
  if (ev.origin !== "https://pan.sjtu.edu.cn") return;
  const msg = ev.data;
  if (!msg || msg.source !== "jbox-stream-content") return;

  if (msg.action === "open_dir") {
    loadJboxDirectory(msg.path || "/", {
      autoOpenGallery: Boolean(msg.autoOpenGallery),
      focusFileName: msg.fileName || null,
    });
  } else if (msg.action === "open_zip") {
    openArchivePreview(msg.zipPath, msg.zipSize || null);
  } else if (msg.action === "open_settings") {
    openSettingsModal();
  } else if (msg.action === "open_help") {
    openHelpModal();
  }
});

// --- Bootstrap ---
(async function init() {
  const initialArchive = urlParams.get("zip");
  const initialArchiveSize = urlParams.get("zipSize");
  const initialMode = urlParams.get("mode");
  const initialFile = urlParams.get("file");
  const openSettings = urlParams.get("settings") === "1";
  const openHelp = urlParams.get("help") === "1";

  if (initialArchive) {
    await openArchivePreview(
      initialArchive,
      initialArchiveSize ? Number(initialArchiveSize) : null
    );
  } else {
    await loadJboxDirectory(state.jboxPath, {
      autoOpenGallery: initialMode === "gallery" && Boolean(initialFile),
      focusFileName: initialFile || null,
    });
  }

  if (openHelp) {
    openHelpModal();
  } else if (openSettings) {
    await openSettingsModal();
  }
})();
