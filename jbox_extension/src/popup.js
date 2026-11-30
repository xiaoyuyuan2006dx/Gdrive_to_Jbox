import { formatBytes, parseJboxPageUrl } from "./jbox_api.js";
import { getNextMode, getNextTheme, loadAndSyncAppearance, saveAppearance } from "./theme.js";

const elDot = document.getElementById("status-dot");
const elStatus = document.getElementById("status-text");
const elQuotaWrap = document.getElementById("quota-wrap");
const elQuota = document.getElementById("quota-text");
const elQuotaTrack = document.getElementById("quota-bar-track");
const elQuotaFill = document.getElementById("quota-bar-fill");
const elPathHint = document.getElementById("path-hint");
const elPathHintText = document.getElementById("path-hint-text");
const elBtnOpen = document.getElementById("btn-open-gallery");
const elBtnSettings = document.getElementById("btn-open-settings");
const elBtnHelp = document.getElementById("btn-open-help");
const elBtnTheme = document.getElementById("btn-popup-theme");
const elBtnMode = document.getElementById("btn-popup-mode");
const elThemeLabel = document.getElementById("popup-theme-label");

let detectedDir = "/";
let detectedFile = null;
let activeAppearance = { theme: "obsidian", mode: "dark", cardBg: "on" };

function syncPopupAppearanceUi(next) {
  activeAppearance = next;
  if (elThemeLabel) {
    elThemeLabel.textContent = next.theme === "kotomisu" ? "琴美" : "默认";
  }
  if (elBtnMode) {
    elBtnMode.title = next.mode === "light" ? "当前：亮色（点击切暗色）" : "当前：暗色（点击切亮色）";
  }
}

if (elBtnTheme) {
  elBtnTheme.addEventListener("click", async () => {
    const updated = await saveAppearance({ theme: getNextTheme(activeAppearance.theme) });
    syncPopupAppearanceUi(updated);
  });
}

if (elBtnMode) {
  elBtnMode.addEventListener("click", async () => {
    const updated = await saveAppearance({ mode: getNextMode(activeAppearance.mode) });
    syncPopupAppearanceUi(updated);
  });
}

loadAndSyncAppearance(syncPopupAppearanceUi);

async function detectActiveTabContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url && tab.url.startsWith("https://pan.sjtu.edu.cn/")) {
      const ctx = parseJboxPageUrl(tab.url);
      detectedDir = ctx.dirPath || "/";
      detectedFile = ctx.route === "preview" ? ctx.fileName : null;
      elPathHintText.textContent = detectedDir;
      elPathHint.title = detectedDir;
      elPathHint.hidden = false;
    }
  } catch {
    // ignore if tab URL is unavailable
  }
}

async function checkAuth() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "JBOX_AUTH_STATUS" });
    if (res?.loggedIn) {
      elDot.className = "dot ok";
      elStatus.textContent = "已连接交大云盘";
      const avail = res.quota?.availableSpace;
      const cap = res.quota?.capacity;
      if (avail !== null && avail !== undefined) {
        elQuotaWrap.hidden = false;
        if (cap && cap > 0) {
          const used = Math.max(0, cap - avail);
          const usedPct = Math.min(100, Math.max(1, Math.round((used / cap) * 100)));
          elQuota.textContent = `剩余 ${formatBytes(avail)} / 共 ${formatBytes(cap)}（已用 ${usedPct}%）`;
          elQuotaFill.style.width = `${usedPct}%`;
          elQuotaTrack.hidden = false;
        } else {
          elQuota.textContent = `剩余空间: ${formatBytes(avail)}`;
        }
      }
    } else {
      elDot.className = "dot err";
      elStatus.textContent = "未登录交大云盘";
      elQuotaWrap.hidden = false;
      elQuota.textContent = "请先打开 pan.sjtu.edu.cn 完成 jAccount 登录";
    }
  } catch (err) {
    elDot.className = "dot err";
    elStatus.textContent = "状态检测异常";
    elQuotaWrap.hidden = false;
    elQuota.textContent = err?.message || String(err);
  }
}

elBtnOpen.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({
    type: "JBOX_OPEN_VIEWER_TAB",
    mode: detectedFile ? "gallery" : "jbox",
    path: detectedDir,
    fileName: detectedFile,
  });
  window.close();
});

elBtnSettings.addEventListener("click", async () => {
  const url = chrome.runtime.getURL(
    `src/viewer.html?path=${encodeURIComponent(detectedDir)}&settings=1`
  );
  await chrome.tabs.create({ url });
  window.close();
});

elBtnHelp.addEventListener("click", async () => {
  const url = chrome.runtime.getURL(
    `src/viewer.html?path=${encodeURIComponent(detectedDir)}&help=1`
  );
  await chrome.tabs.create({ url });
  window.close();
});

detectActiveTabContext();
checkAuth();
