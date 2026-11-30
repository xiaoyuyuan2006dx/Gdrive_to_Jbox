/**
 * MV3 Background Service Worker for Jbox Stream Previewer.
 *
 * Responsibilities:
 * - Read UserToken securely via chrome.cookies (handles UserToken / user_token,
 *   parent domain .sjtu.edu.cn, sub-paths, cookieStoreId, and partitioned cookies),
 *   with fallback to reading pan.sjtu.edu.cn localStorage/sessionStorage via content script.
 * - Never expose raw UserToken to webpage DOM or persist it in logs.
 * - Manage JboxApiClient instances and cache SMH space credentials, directory listings & COS URLs.
 * - Expose SMH upload / directory / recycle-bin operations for browser-local unpack & replace (≤ 5 GiB).
 */

import { DEFAULT_BASE_URL, JboxApiClient, JboxAuthError } from "./jbox_api.js";
import {
  DEFAULT_UNPACK_SETTINGS,
  UNPACK_SETTINGS_KEY,
  normalizeUnpackSettings,
} from "./unpack_engine.js";

let cachedToken = null;
let cachedClient = null;

function isUserTokenKey(name) {
  const norm = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return norm === "usertoken";
}

async function safeGetAllCookies(details) {
  try {
    return (await chrome.cookies.getAll(details)) || [];
  } catch {
    return [];
  }
}

async function readUserTokenFromCookies(sender) {
  const storeId = sender?.tab?.cookieStoreId;
  const queries = [
    { url: `${DEFAULT_BASE_URL}/web/desktop/personalSpace` },
    { url: DEFAULT_BASE_URL },
    { domain: "pan.sjtu.edu.cn" },
    { domain: "sjtu.edu.cn" },
  ];

  const allCookies = [];
  const seenKey = new Set();

  const addBatch = (list) => {
    for (const c of list) {
      const k = `${c.domain}|${c.path}|${c.name}|${c.storeId || ""}`;
      if (!seenKey.has(k)) {
        seenKey.add(k);
        allCookies.push(c);
      }
    }
  };

  for (const q of queries) {
    const withStore = storeId ? { ...q, storeId } : q;
    addBatch(await safeGetAllCookies(withStore));
    addBatch(await safeGetAllCookies({ ...withStore, partitionKey: {} }));
  }

  const matched =
    allCookies.find((c) => c.domain.includes("pan.sjtu.edu.cn") && isUserTokenKey(c.name) && c.value) ||
    allCookies.find((c) => isUserTokenKey(c.name) && c.value);

  const cookieNames = Array.from(new Set(allCookies.map((c) => c.name))).sort();
  return {
    token: matched?.value || null,
    cookieNames,
  };
}

async function readUserTokenFromPageStorage(sender) {
  const candidateTabIds = [];
  if (sender?.tab?.id) {
    candidateTabIds.push(sender.tab.id);
  }
  try {
    const tabs = await chrome.tabs.query({ url: "https://pan.sjtu.edu.cn/*" });
    for (const tab of tabs) {
      if (tab.id && !candidateTabIds.includes(tab.id)) {
        candidateTabIds.push(tab.id);
      }
    }
  } catch {
    // ignore
  }

  let storageKeys = [];
  for (const tabId of candidateTabIds) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: "JBOX_READ_PAGE_TOKEN" });
      if (res?.token) {
        return { token: res.token, storageKeys: res.storageKeys || [] };
      }
      if (Array.isArray(res?.storageKeys) && res.storageKeys.length > 0) {
        storageKeys = res.storageKeys;
      }
    } catch {
      // Tab might not have content script injected yet
    }
  }
  return { token: null, storageKeys };
}

async function getJboxClient(sender) {
  const { token: cookieToken, cookieNames } = await readUserTokenFromCookies(sender);
  let token = cookieToken;
  let storageKeys = [];

  if (!token) {
    const pageRes = await readUserTokenFromPageStorage(sender);
    token = pageRes.token;
    storageKeys = pageRes.storageKeys;
  }

  if (!token) {
    cachedToken = null;
    cachedClient = null;
    const diagParts = [];
    if (cookieNames.length) diagParts.push(`Cookie键名: ${cookieNames.join(", ")}`);
    if (storageKeys.length) diagParts.push(`Storage键名: ${storageKeys.slice(0, 15).join(", ")}`);
    const diag = diagParts.length
      ? `（诊断信息 — ${diagParts.join("；")}）`
      : "（未检测到任何 sjtu.edu.cn Cookie）";
    throw new JboxAuthError(
      `未检测到交大云盘登录态（UserToken），请先在 pan.sjtu.edu.cn 刷新或重新登录${diag}`
    );
  }

  if (cachedClient && cachedToken === token) {
    return cachedClient;
  }
  cachedToken = token;
  cachedClient = new JboxApiClient(token, { baseUrl: DEFAULT_BASE_URL });
  return cachedClient;
}

async function loadUnpackSettings() {
  const stored = await chrome.storage.local.get(UNPACK_SETTINGS_KEY);
  return normalizeUnpackSettings(stored[UNPACK_SETTINGS_KEY] || DEFAULT_UNPACK_SETTINGS);
}

async function saveUnpackSettings(nextSettings) {
  const normalized = normalizeUnpackSettings(nextSettings);
  await chrome.storage.local.set({ [UNPACK_SETTINGS_KEY]: normalized });
  return normalized;
}

async function handleMessage(msg, sender) {
  switch (msg?.type) {
    case "JBOX_AUTH_STATUS": {
      try {
        const client = await getJboxClient(sender);
        await client.getSpaceCred();
        let quota = null;
        try {
          quota = await client.getQuota();
        } catch {
          quota = null;
        }
        return { ok: true, loggedIn: true, quota };
      } catch (err) {
        return {
          ok: true,
          loggedIn: false,
          error: err?.message || "未登录",
        };
      }
    }

    case "JBOX_GET_QUOTA": {
      const client = await getJboxClient(sender);
      const data = await client.getQuota();
      return { ok: true, data };
    }

    case "JBOX_LIST_DIR": {
      const client = await getJboxClient(sender);
      const data = await client.listDirectory(msg.path || "/", {
        forceRefresh: Boolean(msg.forceRefresh),
      });
      return { ok: true, data };
    }

    case "JBOX_CLEAR_API_CACHE": {
      if (cachedClient) {
        cachedClient.invalidateDirCache();
        cachedClient.invalidateDownloadUrl();
      }
      return { ok: true };
    }

    case "JBOX_GET_FILE_INFO": {
      const client = await getJboxClient(sender);
      const info = await client.getFileDownloadInfo(msg.path, {
        forceRefresh: Boolean(msg.forceRefresh),
      });
      return { ok: true, data: info };
    }

    case "JBOX_ENSURE_DIR": {
      const client = await getJboxClient(sender);
      await client.ensureDir(msg.path);
      return { ok: true };
    }

    case "JBOX_START_MULTIPART": {
      const client = await getJboxClient(sender);
      const data = await client.startMultipart(msg.path, msg.partNumbers || [1]);
      return { ok: true, data };
    }

    case "JBOX_RENEW_MULTIPART": {
      const client = await getJboxClient(sender);
      const data = await client.renewMultipart(msg.confirmKey, msg.partNumbers || [1]);
      return { ok: true, data };
    }

    case "JBOX_CONFIRM_UPLOAD": {
      const client = await getJboxClient(sender);
      const data = await client.confirmUpload(msg.confirmKey, msg.conflict || "overwrite");
      return { ok: true, data };
    }

    case "JBOX_DELETE_FILE": {
      const client = await getJboxClient(sender);
      await client.deleteFile(msg.path);
      return { ok: true };
    }

    case "JBOX_OPEN_VIEWER_TAB": {
      const params = new URLSearchParams();
      if (msg.mode) params.set("mode", msg.mode);
      if (msg.path) params.set("path", msg.path);
      if (msg.fileName) params.set("file", msg.fileName);
      if (msg.zipPath) params.set("zip", msg.zipPath);
      if (msg.zipSize !== undefined && msg.zipSize !== null) {
        params.set("zipSize", String(msg.zipSize));
      }
      const viewerUrl = chrome.runtime.getURL(`src/viewer.html?${params.toString()}`);
      await chrome.tabs.create({ url: viewerUrl });
      return { ok: true };
    }

    case "UNPACK_GET_SETTINGS": {
      const settings = await loadUnpackSettings();
      return { ok: true, data: settings };
    }

    case "UNPACK_SAVE_SETTINGS": {
      const settings = await saveUnpackSettings(msg.settings);
      return { ok: true, data: settings };
    }

    default:
      return { ok: false, error: `未知消息类型: ${msg?.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((res) => sendResponse(res))
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err?.message || String(err),
        isAuthError: err instanceof JboxAuthError,
      });
    });
  return true;
});
