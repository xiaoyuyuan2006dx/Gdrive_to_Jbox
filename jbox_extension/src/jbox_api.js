/**
 * SJTU Jbox (pan.sjtu.edu.cn / Tencent SMH) API client and path utilities.
 *
 * Pure ES module with zero browser-global dependencies so it can run inside
 * MV3 Service Worker, extension pages, and Node.js unit tests.
 */

export const DEFAULT_BASE_URL = "https://pan.sjtu.edu.cn";

const TOKEN_EXPIRE_CODES = new Set(["InvalidAccessToken", "AccessTokenExpired"]);
const NOT_FOUND_CODES = new Set([
  "DirOrFileNotFound",
  "NoSuchKey",
  "FileNotFound",
  "DirectoryNotFound",
  "PathNotFound",
]);

const IMAGE_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "bmp",
  "avif",
  "svg",
  "ico",
  "jfif",
]);

const MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  zip: "application/zip",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
};

const NATURAL_COLLATOR = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

export class JboxApiError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "JboxApiError";
    this.status = status;
    this.code = code;
  }
}

export class JboxAuthError extends JboxApiError {
  constructor(message, opts = {}) {
    super(message, opts);
    this.name = "JboxAuthError";
  }
}

/**
 * Normalize a remote Jbox path so it always starts with '/' and has no trailing '/'.
 */
export function normalizeRemotePath(rawPath) {
  const cleaned = String(rawPath || "").replace(/\\/g, "/").trim();
  const parts = cleaned.split("/").filter((seg) => seg && seg !== ".");
  for (const seg of parts) {
    if (seg === "..") {
      throw new Error(`非法远端路径（不允许 '..'）: ${rawPath}`);
    }
  }
  return parts.length ? `/${parts.join("/")}` : "/";
}

export function joinRemotePath(...parts) {
  const segs = [];
  for (const part of parts) {
    const cleaned = String(part || "").replace(/\\/g, "/").trim();
    for (const seg of cleaned.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        throw new Error(`非法远端路径片段: ${part}`);
      }
      segs.push(seg);
    }
  }
  return segs.length ? `/${segs.join("/")}` : "/";
}

export function parentRemotePath(remotePath) {
  const norm = normalizeRemotePath(remotePath);
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  return idx <= 0 ? "/" : norm.slice(0, idx);
}

export function baseName(remotePath) {
  const norm = normalizeRemotePath(remotePath);
  if (norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  return norm.slice(idx + 1);
}

export function encodeRemotePath(remotePath) {
  const norm = normalizeRemotePath(remotePath);
  if (norm === "/") return "";
  return norm
    .slice(1)
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function getFileExtension(filename) {
  const name = String(filename || "").trim();
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).toLowerCase();
}

export function guessMimeType(filename) {
  const ext = getFileExtension(filename);
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function isImageFilename(filename, contentType = "") {
  if (IMAGE_EXTENSIONS.has(getFileExtension(filename))) return true;
  const ct = String(contentType || "").toLowerCase();
  return ct.startsWith("image/") && !ct.includes("tiff");
}

const ZIP_FAMILY_EXTENSIONS = new Set([
  "zip",
  "cbz",
  "epub",
  "apk",
  "jar",
]);

const LIBARCHIVE_EXTENSIONS = new Set([
  "7z",
  "cb7",
  "rar",
  "cbr",
  "tgz",
  "tbz2",
  "tbz",
  "txz",
  "tzst",
  "iso",
  "cab",
  "cpio",
  "ar",
]);

const COMPOUND_TAR_SUFFIXES = [
  ".tar.gz",
  ".tar.bz2",
  ".tar.xz",
  ".tar.lzma",
  ".tar.zst",
];

export function getArchiveKind(filename) {
  const lower = String(filename || "").trim().toLowerCase();
  if (!lower) return null;
  for (const suffix of COMPOUND_TAR_SUFFIXES) {
    if (lower.endsWith(suffix)) return "libarchive";
  }
  const ext = getFileExtension(lower);
  if (ZIP_FAMILY_EXTENSIONS.has(ext)) return "zip";
  if (ext === "tar") return "tar";
  if (LIBARCHIVE_EXTENSIONS.has(ext)) return "libarchive";
  return null;
}

export function isArchiveFilename(filename) {
  return getArchiveKind(filename) !== null;
}

export function isRangeArchiveFilename(filename) {
  const kind = getArchiveKind(filename);
  return kind === "zip" || kind === "tar";
}

export function isZipFilename(filename) {
  return getFileExtension(filename) === "zip";
}

export function compareNatural(a, b) {
  return NATURAL_COLLATOR.compare(String(a || ""), String(b || ""));
}

export function formatBytes(numBytes) {
  let val = Math.max(0, Number(numBytes) || 0);
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  for (const unit of units) {
    if (val < 1024 || unit === "TiB") {
      return unit === "B" ? `${Math.round(val)} B` : `${val.toFixed(2)} ${unit}`;
    }
    val /= 1024;
  }
  return `${numBytes} B`;
}

/**
 * Parse a pan.sjtu.edu.cn web URL into the current personal space directory and optional active file.
 *
 * Confirmed real-world URL formats:
 * - Directory: https://pan.sjtu.edu.cn/web/desktop/personalSpace?path=foo%2Fbar
 * - Preview:   https://pan.sjtu.edu.cn/web/preview/media?name=img.png&path=foo%2Fbar&...
 */
export function parseJboxPageUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { route: "unknown", dirPath: "/", fileName: null };
  }

  const pathname = parsed.pathname || "/";
  const params = parsed.searchParams;
  const rawPath = params.get("path") ?? params.get("dir") ?? "";
  const rawName = params.get("name") ?? "";

  let dirPath = "/";
  if (rawPath) {
    try {
      dirPath = normalizeRemotePath(rawPath);
    } catch {
      dirPath = "/";
    }
  }

  let route = "other";
  if (pathname.includes("/web/preview/")) {
    route = "preview";
  } else if (pathname.includes("/personalSpace") || pathname.includes("/web/desktop")) {
    route = "personalSpace";
  } else if (pathname.includes("/web/share/")) {
    route = "share";
  }

  return {
    route,
    dirPath,
    fileName: rawName ? rawName.trim() : null,
  };
}

/**
 * SJTU Jbox SMH API client.
 */
export class JboxApiClient {
  constructor(userToken, { baseUrl = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch } = {}) {
    const cleaned = String(userToken || "")
      .trim()
      .replace(/^["']|["']$/g, "")
      .replace(/^UserToken=/i, "")
      .trim();
    if (!cleaned) {
      throw new JboxAuthError("未检测到交大云盘登录态（UserToken 缺失）");
    }
    this._userToken = cleaned;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this._fetch = fetchImpl.bind(globalThis);
    this._spaceCred = null;
    this._credDeadline = 0;
    this._credPromise = null;
    this._downloadUrlCache = new Map();
    this._dirCache = new Map(); // normDir -> { data, expiresAt }
    this._dirCacheTtlMs = 5 * 60 * 1000; // 5 minutes
    this._dirCacheMax = 80;
    this._ensuredDirs = new Set(["/"]);
  }

  get userToken() {
    return this._userToken;
  }

  async _extractError(res) {
    try {
      const text = await res.text();
      if (!text) return { code: "", message: "" };
      try {
        const body = JSON.parse(text);
        if (body && typeof body === "object") {
          return {
            code: String(body.code || ""),
            message: String(body.message || ""),
          };
        }
      } catch {
        // non-JSON body
      }
      return { code: "", message: text.slice(0, 300) };
    } catch {
      return { code: "", message: "" };
    }
  }

  static _isTokenExpired(status, code) {
    return status === 401 || TOKEN_EXPIRE_CODES.has(code);
  }

  async getSpaceCred({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this._spaceCred && now < this._credDeadline) {
      return this._spaceCred;
    }
    if (!forceRefresh && this._credPromise) {
      return this._credPromise;
    }

    const run = (async () => {
      const url = `${this.baseUrl}/user/v1/space/1/personal?user_token=${encodeURIComponent(
        this._userToken
      )}`;
      let res;
      try {
        res = await this._fetch(url, { method: "POST", credentials: "omit" });
      } catch (err) {
        throw new JboxAuthError(`获取云盘空间凭证网络失败: ${err?.message || err}`);
      }

      if (!res.ok) {
        const { code, message } = await this._extractError(res);
        throw new JboxAuthError(
          `获取云盘空间凭证失败 (HTTP ${res.status} ${code}): ${message || "请先在 pan.sjtu.edu.cn 重新登录"}`,
          { status: res.status, code }
        );
      }

      const data = await res.json();
      if ((data?.status ?? 0) !== 0) {
        throw new JboxAuthError(`云盘空间凭证接口错误: ${data?.message || JSON.stringify(data)}`);
      }
      for (const key of ["libraryId", "spaceId", "accessToken"]) {
        if (!data?.[key]) {
          throw new JboxAuthError(`云盘空间凭证缺少字段 ${key}`);
        }
      }

      const expiresIn = Math.max(180, Number(data.expiresIn) || 7200);
      this._spaceCred = data;
      this._credDeadline = Date.now() + (expiresIn - 120) * 1000;
      return data;
    })();

    this._credPromise = run;
    try {
      return await run;
    } finally {
      if (this._credPromise === run) {
        this._credPromise = null;
      }
    }
  }

  async _requestSmh(method, urlBuilder, { retryOn401 = true, ...fetchOpts } = {}) {
    const cred = await this.getSpaceCred({ forceRefresh: false });
    let res = await this._fetch(urlBuilder(cred), {
      method,
      credentials: "omit",
      ...fetchOpts,
    });
    if (!res.ok && retryOn401) {
      const cloned = res.clone();
      const { code } = await this._extractError(cloned);
      if (JboxApiClient._isTokenExpired(res.status, code)) {
        const freshCred = await this.getSpaceCred({ forceRefresh: true });
        res = await this._fetch(urlBuilder(freshCred), {
          method,
          credentials: "omit",
          ...fetchOpts,
        });
      }
    }
    return res;
  }

  async getQuota() {
    const url = `${this.baseUrl}/user/v1/space/1?user_token=${encodeURIComponent(this._userToken)}`;
    const res = await this._fetch(url, { method: "GET", credentials: "omit" });
    if (!res.ok) {
      const { code, message } = await this._extractError(res);
      throw new JboxApiError(`查询云盘配额失败 (HTTP ${res.status} ${code}): ${message}`, {
        status: res.status,
        code,
      });
    }
    const data = await res.json();
    if ((data?.status ?? 0) !== 0) {
      throw new JboxApiError(`查询云盘配额报错: ${data?.message || JSON.stringify(data)}`);
    }
    const optNum = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
    return {
      size: optNum(data.size),
      availableSpace: optNum(data.availableSpace),
      capacity: optNum(data.capacity),
    };
  }

  async listDirectory(
    remoteDir = "/",
    { pageSize = 200, maxPages = 100, forceRefresh = false } = {}
  ) {
    const normDir = normalizeRemotePath(remoteDir);
    const now = Date.now();
    if (!forceRefresh && this._dirCache.has(normDir)) {
      const cached = this._dirCache.get(normDir);
      if (now < cached.expiresAt) {
        // Touch LRU
        this._dirCache.delete(normDir);
        this._dirCache.set(normDir, cached);
        return { ...cached.data, fromCache: true };
      }
      this._dirCache.delete(normDir);
    }

    const encoded = encodeRemotePath(normDir);
    const suffix = encoded ? `/${encoded}` : "";

    const rawItems = [];
    let totalNum = null;

    for (let page = 1; page <= maxPages; page++) {
      const res = await this._requestSmh(
        "GET",
        (cred) =>
          `${this.baseUrl}/api/v1/directory/${cred.libraryId}/${cred.spaceId}${suffix}` +
          `?page=${page}&page_size=${pageSize}&access_token=${encodeURIComponent(cred.accessToken)}`
      );

      if (!res.ok) {
        const { code, message } = await this._extractError(res);
        if (res.status === 404 || NOT_FOUND_CODES.has(code)) {
          throw new JboxApiError(`目录不存在: ${normDir}`, { status: 404, code });
        }
        throw new JboxApiError(
          `列出目录 ${normDir} 失败 (HTTP ${res.status} ${code}): ${message}`,
          { status: res.status, code }
        );
      }

      const data = await res.json();
      if ((data?.status ?? 0) !== 0) {
        throw new JboxApiError(`列出目录 ${normDir} 返回错误: ${data?.message || JSON.stringify(data)}`);
      }

      const batch = Array.isArray(data?.contents) ? data.contents : [];
      if (data?.totalNum !== undefined && data?.totalNum !== null) {
        totalNum = Number(data.totalNum);
      }
      rawItems.push(...batch);

      if (batch.length < pageSize) break;
      if (totalNum !== null && rawItems.length >= totalNum) break;
    }

    const items = rawItems
      .filter((entry) => entry && entry.name)
      .map((entry) => {
        const name = String(entry.name);
        const type = String(entry.type || "file");
        const isDir = type === "dir" || type === "directory";
        const size = isDir ? 0 : Number(entry.size ?? 0);
        const contentType = String(entry.contentType || "");
        return {
          name,
          type,
          isDir,
          size: Number.isFinite(size) ? size : 0,
          path: joinRemotePath(normDir, name),
          contentType,
          modificationTime: String(entry.modificationTime || entry.creationTime || ""),
          crc64: entry.crc64 ? String(entry.crc64) : "",
          isImage: !isDir && isImageFilename(name, contentType),
          isZip: !isDir && isZipFilename(name),
          archiveKind: isDir ? null : getArchiveKind(name),
          isArchive: !isDir && isArchiveFilename(name),
        };
      });

    items.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return compareNatural(a.name, b.name);
    });

    const result = {
      path: normDir,
      parentPath: parentRemotePath(normDir),
      totalNum: totalNum ?? items.length,
      items,
      dirs: items.filter((i) => i.isDir),
      images: items.filter((i) => i.isImage),
      zips: items.filter((i) => i.isZip),
      archives: items.filter((i) => i.isArchive),
      fromCache: false,
    };

    if (this._dirCache.has(normDir)) {
      this._dirCache.delete(normDir);
    }
    this._dirCache.set(normDir, {
      data: result,
      expiresAt: Date.now() + this._dirCacheTtlMs,
    });
    while (this._dirCache.size > this._dirCacheMax) {
      const oldest = this._dirCache.keys().next().value;
      this._dirCache.delete(oldest);
    }

    return result;
  }

  invalidateDirCache(remoteDir = null) {
    if (remoteDir) {
      this._dirCache.delete(normalizeRemotePath(remoteDir));
    } else {
      this._dirCache.clear();
    }
  }

  async getFileDownloadInfo(remotePath, { forceRefresh = false } = {}) {
    const normPath = normalizeRemotePath(remotePath);
    const cached = this._downloadUrlCache.get(normPath);
    const now = Date.now();
    if (!forceRefresh && cached && now < cached.expiresAt) {
      return cached.info;
    }

    const encoded = encodeRemotePath(normPath);
    const res = await this._requestSmh(
      "GET",
      (cred) =>
        `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${encoded}` +
        `?info&access_token=${encodeURIComponent(cred.accessToken)}`
    );

    if (!res.ok) {
      const { code, message } = await this._extractError(res);
      if (res.status === 404 || NOT_FOUND_CODES.has(code)) {
        throw new JboxApiError(`文件不存在: ${normPath}`, { status: 404, code });
      }
      throw new JboxApiError(
        `获取文件下载链接失败 ${normPath} (HTTP ${res.status} ${code}): ${message}`,
        { status: res.status, code }
      );
    }

    const data = await res.json();
    if ((data?.status ?? 0) !== 0) {
      throw new JboxApiError(`获取文件信息失败: ${data?.message || JSON.stringify(data)}`);
    }

    let cosUrl = String(data.cosUrl || data.downloadUrl || data.url || "").trim();
    let size = data.size !== undefined && data.size !== null ? Number(data.size) : null;

    // Fallback: follow 302 redirect using a 1-byte Range request to resolve final COS URL
    if (!cosUrl) {
      const probeRes = await this._requestSmh(
        "GET",
        (cred) =>
          `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${encoded}` +
          `?access_token=${encodeURIComponent(cred.accessToken)}`,
        {
          headers: { Range: "bytes=0-0" },
          redirect: "follow",
        }
      );
      if (probeRes.ok || probeRes.status === 206) {
        cosUrl = probeRes.url || "";
        const cr = probeRes.headers.get("content-range") || "";
        const m = cr.match(/\/(\d+)$/);
        if (m && size === null) {
          size = Number(m[1]);
        }
        try {
          await probeRes.body?.cancel();
        } catch {
          // ignore
        }
      }
    }

    if (!cosUrl) {
      throw new JboxApiError(`未能从云盘接口获取到 ${normPath} 的 COS 下载直链`);
    }

    const info = {
      path: normPath,
      name: String(data.name || baseName(normPath)),
      cosUrl,
      size: Number.isFinite(size) ? size : null,
      contentType: String(data.contentType || guessMimeType(normPath)),
      crc64: data.crc64 ? String(data.crc64) : "",
    };

    // Cache COS URL for 8 minutes (typical COS presign TTL is 15-60 min)
    this._downloadUrlCache.set(normPath, {
      info,
      expiresAt: Date.now() + 8 * 60 * 1000,
    });
    return info;
  }

  invalidateDownloadUrl(remotePath) {
    if (remotePath) {
      this._downloadUrlCache.delete(normalizeRemotePath(remotePath));
    } else {
      this._downloadUrlCache.clear();
    }
  }

  async ensureDir(remoteDir) {
    const norm = normalizeRemotePath(remoteDir);
    if (norm === "/" || this._ensuredDirs.has(norm)) return;

    const segments = norm.slice(1).split("/");
    let prefix = "";
    for (const seg of segments) {
      prefix = `${prefix}/${seg}`;
      if (this._ensuredDirs.has(prefix)) continue;

      const encoded = encodeRemotePath(prefix);
      const res = await this._requestSmh(
        "PUT",
        (cred) =>
          `${this.baseUrl}/api/v1/directory/${cred.libraryId}/${cred.spaceId}/${encoded}` +
          `?conflict_resolution_strategy=ask&access_token=${encodeURIComponent(cred.accessToken)}`
      );

      if (res.ok) {
        const text = await res.text();
        if (text) {
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          if (data && (data.status ?? 0) !== 0 && data.code !== "SameNameDirectoryOrFileExists") {
            throw new JboxApiError(`创建远端目录 ${prefix} 失败: ${data.message || text}`);
          }
        }
      } else {
        const { code, message } = await this._extractError(res);
        if (code !== "SameNameDirectoryOrFileExists") {
          throw new JboxApiError(
            `创建远端目录 ${prefix} 失败 (HTTP ${res.status} ${code}): ${message}`,
            { status: res.status, code }
          );
        }
      }
      this._ensuredDirs.add(prefix);
    }
  }

  async startMultipart(remotePath, partNumbers = [1]) {
    const encoded = encodeRemotePath(remotePath);
    const batch = partNumbers.slice(0, 50);
    const res = await this._requestSmh(
      "POST",
      (cred) =>
        `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${encoded}` +
        `?multipart&conflict_resolution_strategy=rename` +
        `&access_token=${encodeURIComponent(cred.accessToken)}`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumberRange: batch }),
      }
    );
    if (!res.ok) {
      const { code, message } = await this._extractError(res);
      throw new JboxApiError(`初始化分片上传失败 ${remotePath} (HTTP ${res.status} ${code}): ${message}`, {
        status: res.status,
        code,
      });
    }
    const data = await res.json();
    if ((data?.status ?? 0) !== 0) {
      throw new JboxApiError(`初始化分片上传报错: ${data?.message || JSON.stringify(data)}`);
    }
    return data;
  }

  async renewMultipart(confirmKey, partNumbers) {
    const keyEnc = encodeURIComponent(confirmKey);
    const batch = partNumbers.slice(0, 50);
    const res = await this._requestSmh(
      "POST",
      (cred) =>
        `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${keyEnc}` +
        `?renew&access_token=${encodeURIComponent(cred.accessToken)}`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ partNumberRange: batch }),
      }
    );
    if (!res.ok) {
      const { code, message } = await this._extractError(res);
      throw new JboxApiError(`续签分片签名失败 (HTTP ${res.status} ${code}): ${message}`, {
        status: res.status,
        code,
      });
    }
    const data = await res.json();
    if ((data?.status ?? 0) !== 0) {
      throw new JboxApiError(`续签分片签名报错: ${data?.message || JSON.stringify(data)}`);
    }
    return data;
  }

  async confirmUpload(confirmKey, conflict = "overwrite") {
    const keyEnc = encodeURIComponent(confirmKey);
    const conflictEnc = encodeURIComponent(conflict || "overwrite");
    const res = await this._requestSmh(
      "POST",
      (cred) =>
        `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${keyEnc}` +
        `?confirm&conflict_resolution_strategy=${conflictEnc}` +
        `&access_token=${encodeURIComponent(cred.accessToken)}`
    );
    if (!res.ok) {
      const { code, message } = await this._extractError(res);
      throw new JboxApiError(`确认合并文件失败 (HTTP ${res.status} ${code}): ${message}`, {
        status: res.status,
        code,
      });
    }
    const data = await res.json();
    if ((data?.status ?? 0) !== 0) {
      throw new JboxApiError(`确认合并文件报错: ${data?.message || JSON.stringify(data)}`);
    }
    return data;
  }

  async deleteFile(remotePath) {
    const norm = normalizeRemotePath(remotePath);
    const encoded = encodeRemotePath(norm);
    const res = await this._requestSmh(
      "DELETE",
      (cred) =>
        `${this.baseUrl}/api/v1/file/${cred.libraryId}/${cred.spaceId}/${encoded}` +
        `?permanent=0&access_token=${encodeURIComponent(cred.accessToken)}`
    );
    if (!res.ok && res.status !== 204) {
      const { code, message } = await this._extractError(res);
      throw new JboxApiError(`将远端文件移入回收站失败 ${norm} (HTTP ${res.status} ${code}): ${message}`, {
        status: res.status,
        code,
      });
    }
    this.invalidateDirCache(parentRemotePath(norm));
    this.invalidateDownloadUrl(norm);
  }
}
