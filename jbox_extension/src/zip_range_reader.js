/**
 * Zero-download HTTP Range Reader for Tencent COS + @zip.js/zip.js (ZIP64 supported).
 *
 * Key design features:
 * 1. Never sends HEAD requests (COS GET-presigned URLs reject HEAD with 403 SignatureDoesNotMatch).
 * 2. Aligned block LRU cache (default 256 KiB blocks, 16 MiB cap) coalesces Central Directory
 *    and metadata reads into minimal HTTP Range roundtrips.
 * 3. Automatically refreshes expired COS presigned URLs on HTTP 403 and retries seamlessly.
 * 4. Strict HTTP 206 guard: aborts immediately if upstream ignores Range and returns 200 OK.
 * 5. UTF-8 -> GB18030 filename decoding fallback for both Colab UTF-8 and Windows Chinese ZIPs.
 */

import * as zip from "../vendor/zipjs/zip-core-external.min.js";
import { compareNatural, isImageFilename } from "./jbox_api.js";

let _zipConfigured = false;

export function ensureZipConfigured() {
  if (_zipConfigured) return;
  // Disable blob: Web Workers for strict MV3 CSP compliance; browser native
  // DecompressionStream handles deflate off-main-thread, and ZIP_STORED is zero-CPU.
  zip.configure({
    useWebWorkers: false,
    useCompressionStream: true,
  });
  _zipConfigured = true;
}

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
let gb18030Decoder = null;
try {
  gb18030Decoder = new TextDecoder("gb18030");
} catch {
  gb18030Decoder = null;
}
const latin1Decoder = new TextDecoder("iso-8859-1");

/**
 * Decode non-UTF8-flagged ZIP entry filenames cleanly (UTF-8 first, then GB18030 for Windows ZIPs).
 */
export function decodeZipFilename(bytes, encoding) {
  if (!(bytes instanceof Uint8Array)) {
    return String(bytes || "");
  }
  if (encoding && encoding.toLowerCase().replace(/[^a-z0-9]/g, "") === "utf8") {
    return new TextDecoder("utf-8").decode(bytes);
  }
  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    if (gb18030Decoder) {
      try {
        return gb18030Decoder.decode(bytes);
      } catch {
        // fall through
      }
    }
    return latin1Decoder.decode(bytes);
  }
}

export class JboxCosRangeReader extends zip.Reader {
  /**
   * @param {object} opts
   * @param {number|null} [opts.size] Known exact ZIP byte size from SMH API (avoids probe request).
   * @param {(forceRefresh: boolean) => Promise<string>} opts.getUrl Async callback returning COS URL.
   * @param {typeof fetch} [opts.fetchImpl] Custom fetch implementation (for unit tests).
   * @param {number} [opts.blockSize] Aligned cache block size in bytes (default 256 KiB).
   * @param {number} [opts.maxCacheBytes] Max LRU cache memory in bytes (default 16 MiB).
   * @param {(stats: {requests: number, bytesFetched: number, cacheHits: number, refreshes: number}) => void} [opts.onStats]
   */
  constructor({
    size = null,
    getUrl,
    fetchImpl = globalThis.fetch,
    blockSize = 256 * 1024,
    maxCacheBytes = 16 * 1024 * 1024,
    onStats = null,
  }) {
    super();
    if (typeof getUrl !== "function") {
      throw new Error("JboxCosRangeReader requires a getUrl(forceRefresh) callback");
    }
    this._knownSize = Number.isFinite(Number(size)) && Number(size) >= 0 ? Number(size) : null;
    this._getUrl = getUrl;
    this._fetch = fetchImpl.bind(globalThis);
    this._blockSize = Math.max(16 * 1024, Number(blockSize) || 256 * 1024);
    this._maxBlocks = Math.max(4, Math.floor((Number(maxCacheBytes) || 16 * 1024 * 1024) / this._blockSize));
    this._onStats = typeof onStats === "function" ? onStats : null;

    this._blockCache = new Map(); // blockIndex -> Uint8Array (Map maintains LRU insertion order)
    this._inflightBlocks = new Map(); // blockIndex -> Promise<Uint8Array>
    this._currentUrl = null;
    this.stats = {
      requests: 0,
      bytesFetched: 0,
      cacheHits: 0,
      refreshes: 0,
    };
  }

  _emitStats() {
    if (this._onStats) {
      this._onStats({ ...this.stats });
    }
  }

  async _resolveUrl(forceRefresh = false) {
    if (!forceRefresh && this._currentUrl) {
      return this._currentUrl;
    }
    if (forceRefresh) {
      this.stats.refreshes += 1;
    }
    const url = await this._getUrl(forceRefresh);
    if (!url) {
      throw new Error("无法获取 ZIP 文件的 COS 下载直链");
    }
    this._currentUrl = url;
    return url;
  }

  async _fetchRangeBytes(start, end) {
    if (start > end || start < 0) {
      return new Uint8Array(0);
    }
    const expectedLen = end - start + 1;
    let lastErr = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const url = await this._resolveUrl(attempt > 0);
      const controller = new AbortController();
      this.stats.requests += 1;

      let res;
      try {
        res = await this._fetch(url, {
          method: "GET",
          headers: {
            Range: `bytes=${start}-${end}`,
          },
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
      } catch (err) {
        lastErr = err;
        if (attempt === 0) continue;
        throw new Error(`HTTP Range 请求网络失败 (${start}-${end}): ${err?.message || err}`);
      }

      if (res.status === 403 && attempt === 0) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        this._currentUrl = null;
        continue;
      }

      if (res.status === 200) {
        const cl = Number(res.headers.get("content-length") || 0);
        const isWholeSmallFile = start === 0 && cl > 0 && cl <= Math.max(expectedLen * 2, 4 * 1024 * 1024);
        if (!isWholeSmallFile) {
          controller.abort();
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          throw new Error(
            "远端服务器未按 Range 分片返回（返回了 HTTP 200 整文件），已自动中止请求以防止内存溢出"
          );
        }
        const full = new Uint8Array(await res.arrayBuffer());
        this.stats.bytesFetched += full.byteLength;
        this._emitStats();
        return full.subarray(start, Math.min(full.byteLength, end + 1));
      }

      if (res.status !== 206) {
        let detail = "";
        try {
          detail = (await res.text()).slice(0, 200);
        } catch {
          // ignore
        }
        throw new Error(`HTTP Range 请求失败 (HTTP ${res.status}): ${detail}`);
      }

      const buf = new Uint8Array(await res.arrayBuffer());
      this.stats.bytesFetched += buf.byteLength;
      this._emitStats();
      return buf;
    }

    throw lastErr || new Error(`HTTP Range 请求失败 (${start}-${end})`);
  }

  async init() {
    if (this._knownSize !== null) {
      this.size = this._knownSize;
      return;
    }

    // Probe total size with a 1-byte GET Range request (never HEAD!)
    for (let attempt = 0; attempt < 2; attempt++) {
      const url = await this._resolveUrl(attempt > 0);
      this.stats.requests += 1;
      const res = await this._fetch(url, {
        method: "GET",
        headers: { Range: "bytes=0-0" },
        credentials: "omit",
        cache: "no-store",
      });

      if (res.status === 403 && attempt === 0) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        this._currentUrl = null;
        continue;
      }

      if (res.status === 206) {
        const cr = res.headers.get("content-range") || "";
        const match = cr.match(/\/(\d+)$/);
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (!match) {
          throw new Error(`服务器返回 206 但缺少有效的 Content-Range: ${cr}`);
        }
        this.size = Number(match[1]);
        this.stats.bytesFetched += 1;
        this._emitStats();
        return;
      }

      if (res.status === 200) {
        const cl = Number(res.headers.get("content-length") || 0);
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (cl > 0) {
          this.size = cl;
          return;
        }
      }

      throw new Error(`探测 ZIP 文件大小失败 (HTTP ${res.status})`);
    }
  }

  _touchCache(blockIdx, data) {
    if (this._blockCache.has(blockIdx)) {
      this._blockCache.delete(blockIdx);
    }
    this._blockCache.set(blockIdx, data);
    while (this._blockCache.size > this._maxBlocks) {
      const oldestKey = this._blockCache.keys().next().value;
      this._blockCache.delete(oldestKey);
    }
  }

  async _getBlock(blockIdx) {
    if (this._blockCache.has(blockIdx)) {
      const cached = this._blockCache.get(blockIdx);
      this._touchCache(blockIdx, cached);
      this.stats.cacheHits += 1;
      this._emitStats();
      return cached;
    }

    if (this._inflightBlocks.has(blockIdx)) {
      return this._inflightBlocks.get(blockIdx);
    }

    const start = blockIdx * this._blockSize;
    const end = Math.min(this.size - 1, start + this._blockSize - 1);
    const promise = this._fetchRangeBytes(start, end)
      .then((data) => {
        this._touchCache(blockIdx, data);
        return data;
      })
      .finally(() => {
        this._inflightBlocks.delete(blockIdx);
      });

    this._inflightBlocks.set(blockIdx, promise);
    return promise;
  }

  async readUint8Array(index, length) {
    if (index < 0 || index >= this.size || length <= 0) {
      return new Uint8Array(0);
    }
    const clampedLen = Math.min(length, this.size - index);

    // Large contiguous reads (e.g. extracting a large image/video entry) bypass block cache
    // so we don't evict Central Directory metadata blocks.
    if (clampedLen > this._blockSize * 2) {
      return this._fetchRangeBytes(index, index + clampedLen - 1);
    }

    const firstBlock = Math.floor(index / this._blockSize);
    const lastBlock = Math.floor((index + clampedLen - 1) / this._blockSize);

    if (firstBlock === lastBlock) {
      const block = await this._getBlock(firstBlock);
      const offsetInBlock = index - firstBlock * this._blockSize;
      return block.subarray(offsetInBlock, offsetInBlock + clampedLen);
    }

    const blocks = [];
    for (let b = firstBlock; b <= lastBlock; b++) {
      blocks.push(await this._getBlock(b));
    }

    const out = new Uint8Array(clampedLen);
    let outPos = 0;
    for (let i = 0; i < blocks.length; i++) {
      const bIdx = firstBlock + i;
      const block = blocks[i];
      const sliceStart = i === 0 ? index - bIdx * this._blockSize : 0;
      const take = Math.min(block.byteLength - sliceStart, clampedLen - outPos);
      out.set(block.subarray(sliceStart, sliceStart + take), outPos);
      outPos += take;
    }
    return out;
  }

  clearCache() {
    this._blockCache.clear();
  }
}

/**
 * Open a remote ZIP on Tencent COS via JboxCosRangeReader and return reader + entries + tree.
 */
export async function openRemoteZip({ size = null, getUrl, fetchImpl, onStats = null }) {
  ensureZipConfigured();
  const rangeReader = new JboxCosRangeReader({ size, getUrl, fetchImpl, onStats });
  const zipReader = new zip.ZipReader(rangeReader, {
    useWebWorkers: false,
    decodeText: decodeZipFilename,
  });

  const entries = await zipReader.getEntries({
    decodeText: decodeZipFilename,
  });

  const tree = buildZipTree(entries);
  return {
    zipReader,
    rangeReader,
    entries,
    tree,
    BlobWriter: zip.BlobWriter,
    Uint8ArrayWriter: zip.Uint8ArrayWriter,
  };
}

/**
 * Normalize a ZIP entry path safely (strip leading '/', ignore '..' segments).
 */
export function normalizeZipEntryPath(rawFilename) {
  const cleaned = String(rawFilename || "").replace(/\\/g, "/").trim();
  const parts = cleaned.split("/").filter((seg) => seg && seg !== "." && seg !== "..");
  return parts.join("/");
}

/**
 * Build a navigable folder map + naturally-sorted image list from zip.js Entry objects.
 */
export function buildZipTree(entries) {
  const folders = new Map(); // folderPath ("" for root, or "a/b") -> { dirs: Set<string>, files: Array }
  const ensureFolder = (dirPath) => {
    if (!folders.has(dirPath)) {
      folders.set(dirPath, { dirNames: new Set(), files: [] });
    }
    return folders.get(dirPath);
  };
  ensureFolder("");

  const allFiles = [];
  let totalUncompressedSize = 0;

  for (const entry of entries) {
    const norm = normalizeZipEntryPath(entry.filename);
    if (!norm) continue;
    // Skip macOS AppleDouble resource fork metadata clutter
    if (norm === "__MACOSX" || norm.startsWith("__MACOSX/")) continue;

    const parts = norm.split("/");
    if (entry.directory) {
      let cur = "";
      for (const seg of parts) {
        const node = ensureFolder(cur);
        node.dirNames.add(seg);
        cur = cur ? `${cur}/${seg}` : seg;
        ensureFolder(cur);
      }
      continue;
    }

    // Ensure all parent folders exist (handles ZIPs without explicit directory entries)
    let parentPath = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      ensureFolder(parentPath).dirNames.add(seg);
      parentPath = parentPath ? `${parentPath}/${seg}` : seg;
      ensureFolder(parentPath);
    }

    const name = parts[parts.length - 1];
    if (name.startsWith("._")) continue; // macOS metadata file

    const fileItem = {
      name,
      path: norm,
      parentPath,
      size: Number(entry.uncompressedSize || 0),
      compressedSize: Number(entry.compressedSize || 0),
      isImage: isImageFilename(name),
      encrypted: Boolean(entry.encrypted),
      lastModDate: entry.lastModDate ? entry.lastModDate.toISOString() : "",
      entry,
    };

    ensureFolder(parentPath).files.push(fileItem);
    allFiles.push(fileItem);
    totalUncompressedSize += fileItem.size;
  }

  // Finalize sorted view per folder
  const folderMap = new Map();
  for (const [dirPath, node] of folders.entries()) {
    const dirs = Array.from(node.dirNames)
      .sort(compareNatural)
      .map((name) => ({
        name,
        path: dirPath ? `${dirPath}/${name}` : name,
        isDir: true,
      }));
    const files = node.files.slice().sort((a, b) => compareNatural(a.name, b.name));
    folderMap.set(dirPath, {
      path: dirPath,
      dirs,
      files,
      images: files.filter((f) => f.isImage),
    });
  }

  const allImages = allFiles
    .filter((f) => f.isImage)
    .sort((a, b) => compareNatural(a.path, b.path));

  // Detect single top-level wrapper folder (common for gdrive_to_jbox single-pack zips)
  const rootNode = folderMap.get("");
  const defaultRootPath =
    rootNode && rootNode.files.length === 0 && rootNode.dirs.length === 1
      ? rootNode.dirs[0].path
      : "";

  return {
    folderMap,
    allFiles,
    allImages,
    fileCount: allFiles.length,
    imageCount: allImages.length,
    totalUncompressedSize,
    defaultRootPath,
  };
}
