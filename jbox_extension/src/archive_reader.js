/**
 * Unified Multi-Format Online Archive Preview Engine for Jbox Stream Previewer.
 *
 * Strategy by archive format:
 * 1. ZIP family (.zip / .cbz / .epub / .apk / .jar):
 *    -> @zip.js/zip.js + JboxCosRangeReader (true HTTP Range random access, supports 10+ GiB ZIP64).
 * 2. TAR (.tar — including gdrive_to_jbox.py --archive-format tar):
 *    -> Pure-JS TarRangeReader on top of JboxCosRangeReader (walks 512-byte POSIX/PAX/GNU headers
 *       via HTTP Range seeks, zero full-file download, extracts individual files via exact Range).
 * 3. Compressed & solid formats (.7z / .cb7 / .rar / .cbr / .tar.gz / .tgz / .tar.bz2 / .tbz2 /
 *    .tar.xz / .txz / .tar.zst / .iso / .cab / .cpio / .ar):
 *    -> libarchive.js (WASM inside real Web Worker, UTF-8 Chinese support, RAR4/RAR5/7z/LZMA/BZIP2/GZIP,
 *       streaming download progress bar, password prompt, and memory safety guard).
 */

import {
  baseName,
  compareNatural,
  formatBytes,
  getArchiveKind,
  guessMimeType,
  isImageFilename,
} from "./jbox_api.js";
import { JboxCosRangeReader, normalizeZipEntryPath, openRemoteZip } from "./zip_range_reader.js";

export const LIBARCHIVE_WARN_BYTES = 300 * 1024 * 1024; // 300 MiB warning prompt
export const LIBARCHIVE_MAX_BYTES = 600 * 1024 * 1024; // 600 MiB browser WASM safety cap

const utf8Decoder = new TextDecoder("utf-8");

/**
 * Build a uniform navigable folder tree from normalized archive entry descriptors.
 * Each descriptor must have: { path, isDir, size, compressedSize?, encrypted?, lastModDate?, extractBlob }
 */
export function buildUnifiedArchiveTree(descriptors) {
  const folders = new Map();
  const ensureFolder = (dirPath) => {
    if (!folders.has(dirPath)) {
      folders.set(dirPath, { dirNames: new Set(), files: [] });
    }
    return folders.get(dirPath);
  };
  ensureFolder("");

  const allFiles = [];
  let totalUncompressedSize = 0;

  for (const desc of descriptors) {
    const norm = normalizeZipEntryPath(desc.path);
    if (!norm) continue;
    if (norm === "__MACOSX" || norm.startsWith("__MACOSX/")) continue;

    const parts = norm.split("/");
    if (desc.isDir) {
      let cur = "";
      for (const seg of parts) {
        ensureFolder(cur).dirNames.add(seg);
        cur = cur ? `${cur}/${seg}` : seg;
        ensureFolder(cur);
      }
      continue;
    }

    let parentPath = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      ensureFolder(parentPath).dirNames.add(seg);
      parentPath = parentPath ? `${parentPath}/${seg}` : seg;
      ensureFolder(parentPath);
    }

    const name = parts[parts.length - 1];
    if (name.startsWith("._")) continue;

    const fileItem = {
      name,
      path: norm,
      parentPath,
      size: Number(desc.size || 0),
      compressedSize: Number(desc.compressedSize ?? desc.size ?? 0),
      isImage: isImageFilename(name),
      encrypted: Boolean(desc.encrypted),
      lastModDate: desc.lastModDate || "",
      extractBlob: desc.extractBlob,
    };

    ensureFolder(parentPath).files.push(fileItem);
    allFiles.push(fileItem);
    totalUncompressedSize += fileItem.size;
  }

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

// --- Pure-JS TAR HTTP Range Reader (ustar + PAX UTF-8 + GNU LongLink + >8 GiB base-256) ---

function isAllZeroBlock(block) {
  for (let i = 0; i < block.length; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readTarString(buf, start, length) {
  let end = start + length;
  for (let i = start; i < end; i++) {
    if (buf[i] === 0) {
      end = i;
      break;
    }
  }
  return utf8Decoder.decode(buf.subarray(start, end));
}

function parseTarNumber(buf, start, length) {
  // GNU/POSIX base-256 binary encoding (high bit 0x80 set, supports >8 GiB files)
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < start + length; i++) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const str = readTarString(buf, start, length).trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePaxRecords(bytes) {
  const out = {};
  let pos = 0;
  while (pos < bytes.length) {
    // Find ASCII space (0x20) separating decimal byte-length from "key=value\n"
    let sp = -1;
    for (let i = pos; i < bytes.length; i++) {
      if (bytes[i] === 0x20) {
        sp = i;
        break;
      }
    }
    if (sp < 0) break;
    const recLen = parseInt(utf8Decoder.decode(bytes.subarray(pos, sp)), 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > bytes.length) break;
    const record = utf8Decoder
      .decode(bytes.subarray(sp + 1, pos + recLen))
      .replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) {
      out[record.slice(0, eq)] = record.slice(eq + 1);
    }
    pos += recLen;
  }
  return out;
}

/**
 * Open an uncompressed .tar archive over HTTP Range without downloading file payloads.
 */
export async function openRemoteTar({
  size = null,
  getUrl,
  fetchImpl,
  onStats = null,
  onProgress = null,
}) {
  const rangeReader = new JboxCosRangeReader({ size, getUrl, fetchImpl, onStats });
  await rangeReader.init();
  const totalSize = rangeReader.size;

  const descriptors = [];
  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextGnuLongName = null;
  let zeroBlocks = 0;

  while (offset + 512 <= totalSize) {
    const header = await rangeReader.readUint8Array(offset, 512);
    offset += 512;

    if (header.length < 512 || isAllZeroBlock(header)) {
      zeroBlocks += 1;
      if (zeroBlocks >= 2) break;
      continue;
    }
    zeroBlocks = 0;

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const headerSize = parseTarNumber(header, 124, 12);
    const mtimeSec = parseTarNumber(header, 136, 12);

    const paxSize =
      nextPax?.size !== undefined
        ? Number(nextPax.size)
        : globalPax.size !== undefined
        ? Number(globalPax.size)
        : null;
    const entrySize =
      paxSize !== null && Number.isFinite(paxSize) ? paxSize : headerSize;

    const dataOffset = offset;
    const paddedSize = Math.ceil(entrySize / 512) * 512;

    // PAX extended header for next entry ('x') or global ('g')
    if (typeFlag === "x" || typeFlag === "g") {
      const paxBytes = await rangeReader.readUint8Array(dataOffset, entrySize);
      const parsed = parsePaxRecords(paxBytes);
      if (typeFlag === "x") {
        nextPax = { ...(nextPax || {}), ...parsed };
      } else {
        globalPax = { ...globalPax, ...parsed };
      }
      offset += paddedSize;
      continue;
    }

    // GNU LongLink filename ('L')
    if (typeFlag === "L") {
      const nameBytes = await rangeReader.readUint8Array(dataOffset, entrySize);
      nextGnuLongName = readTarString(nameBytes, 0, nameBytes.length);
      offset += paddedSize;
      continue;
    }

    // Skip GNU LongLink symlink ('K') or Solaris extended headers
    if (typeFlag === "K" || typeFlag === "X") {
      offset += paddedSize;
      continue;
    }

    let fullPath = nextPax?.path || nextGnuLongName || (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextPax = null;
    nextGnuLongName = null;

    const isDir = typeFlag === "5" || fullPath.endsWith("/");
    const isRegular = typeFlag === "0" || typeFlag === "\0" || typeFlag === "7";

    if (isDir || isRegular) {
      const capturedOffset = dataOffset;
      const capturedSize = entrySize;
      const capturedName = baseName("/" + fullPath);
      descriptors.push({
        path: fullPath,
        isDir,
        size: isDir ? 0 : capturedSize,
        compressedSize: isDir ? 0 : capturedSize,
        encrypted: false,
        lastModDate: mtimeSec ? new Date(mtimeSec * 1000).toISOString() : "",
        extractBlob: async (onEntryProgress) => {
          const bytes = await rangeReader.readUint8Array(capturedOffset, capturedSize);
          if (typeof onEntryProgress === "function") {
            onEntryProgress(capturedSize, capturedSize);
          }
          return new Blob([bytes], { type: guessMimeType(capturedName) });
        },
      });
    }

    // Skip payload bytes directly without downloading them!
    offset += paddedSize;
    if (typeof onProgress === "function" && descriptors.length % 50 === 0) {
      onProgress({
        phase: "scanning",
        loaded: offset,
        total: totalSize,
        entries: descriptors.length,
      });
    }
  }

  const tree = buildUnifiedArchiveTree(descriptors);
  return {
    kind: "tar",
    mode: "range",
    size: totalSize,
    rangeReader,
    tree,
    async close() {
      rangeReader.clearCache();
    },
  };
}

// --- libarchive.js WASM Web Worker Reader (.7z / .rar / .tar.gz / .tar.bz2 / .tar.xz / .iso / .cab) ---

let _libarchiveReady = false;
let _ArchiveClass = null;

async function getBrowserLibarchiveClass() {
  if (_ArchiveClass) return _ArchiveClass;
  const mod = await import("../vendor/libarchive/libarchive.js");
  _ArchiveClass = mod.Archive;
  if (!_libarchiveReady) {
    const workerUrl = new URL("../vendor/libarchive/worker-bundle.js", import.meta.url).href;
    _ArchiveClass.init({ workerUrl });
    _libarchiveReady = true;
  }
  return _ArchiveClass;
}

async function downloadBufferWithProgress({ getUrl, size, fetchImpl = globalThis.fetch, onProgress }) {
  const doFetch = fetchImpl.bind(globalThis);
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = await getUrl(attempt > 0);
    const res = await doFetch(url, { credentials: "omit", cache: "no-store" });
    if (res.status === 403 && attempt === 0) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      continue;
    }
    if (!res.ok) {
      throw new Error(`拉取压缩包失败 (HTTP ${res.status})`);
    }
    const headerTotal = Number(res.headers.get("content-length") || 0);
    const total = headerTotal > 0 ? headerTotal : Number(size || 0);
    if (total > LIBARCHIVE_MAX_BYTES) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      throw new Error(
        `该压缩包体积为 ${formatBytes(total)}，超过浏览器 WASM 内存安全上限 (${formatBytes(
          LIBARCHIVE_MAX_BYTES
        )})。此类固实/流式压缩格式无法通过 HTTP Range 随机读取，建议直接下载或使用 .zip / .tar 格式。`
      );
    }

    if (!res.body || typeof res.body.getReader !== "function") {
      const ab = await res.arrayBuffer();
      const bytes = new Uint8Array(ab);
      if (typeof onProgress === "function") {
        onProgress({ phase: "downloading", loaded: bytes.byteLength, total: bytes.byteLength });
      }
      return bytes;
    }

    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded > LIBARCHIVE_MAX_BYTES) {
          await reader.cancel();
          throw new Error(
            `压缩包下载超过浏览器 WASM 内存上限 (${formatBytes(LIBARCHIVE_MAX_BYTES)})，已自动中止`
          );
        }
        if (typeof onProgress === "function") {
          onProgress({ phase: "downloading", loaded, total: total || loaded });
        }
      }
    }

    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  throw new Error("拉取压缩包失败");
}

/**
 * Open .7z / .rar / .tar.gz / .tar.bz2 / .tar.xz / .iso / .cab via libarchive.js Web Worker.
 */
export async function openRemoteLibarchive({
  name,
  size = null,
  getUrl,
  fetchImpl = globalThis.fetch,
  onProgress = null,
  confirmLargeDownload = null,
  requestPassword = null,
  archiveClassOverride = null,
}) {
  const knownSize = Number(size || 0);
  if (knownSize > LIBARCHIVE_MAX_BYTES) {
    throw new Error(
      `压缩包 ${name} 体积为 ${formatBytes(knownSize)}，超过浏览器 WASM 在线解压上限 (${formatBytes(
        LIBARCHIVE_MAX_BYTES
      )})。(.7z/.rar/.tar.gz 等压缩格式需要载入内存解压，超大型包建议使用 .zip/.tar 或直接下载)`
    );
  }
  if (knownSize > LIBARCHIVE_WARN_BYTES && typeof confirmLargeDownload === "function") {
    const ok = await confirmLargeDownload(name, knownSize);
    if (!ok) {
      throw new Error("已取消加载大体积压缩包");
    }
  }

  const rawBytes = await downloadBufferWithProgress({
    getUrl,
    size: knownSize,
    fetchImpl,
    onProgress,
  });

  if (typeof onProgress === "function") {
    onProgress({ phase: "parsing", loaded: rawBytes.byteLength, total: rawBytes.byteLength });
  }

  const ArchiveCls = archiveClassOverride || (await getBrowserLibarchiveClass());
  const fileObj = new File([rawBytes], name || "archive.bin", {
    type: "application/octet-stream",
  });
  const archive = await ArchiveCls.open(fileObj);

  try {
    const encrypted = await archive.hasEncryptedData();
    if (encrypted && typeof requestPassword === "function") {
      const pwd = await requestPassword(name);
      if (pwd === null) {
        await archive.close();
        throw new Error("该压缩包已加密，未输入解压密码");
      }
      await archive.usePassword(pwd);
    }

    const filesArray = await archive.getFilesArray();

    // Serialize single-file extraction on the worker + cache extracted Blobs per session
    let extractChain = Promise.resolve();
    const extractedCache = new Map();

    const descriptors = filesArray.map((entry) => {
      const fullPath = `${entry.path || ""}${entry.file.name}`;
      const mime = guessMimeType(entry.file.name);
      return {
        path: fullPath,
        isDir: false,
        size: Number(entry.file.size || 0),
        compressedSize: Number(entry.file.size || 0),
        encrypted: Boolean(encrypted),
        lastModDate: entry.file.lastModified ? new Date(entry.file.lastModified).toISOString() : "",
        extractBlob: async (onEntryProgress) => {
          if (extractedCache.has(fullPath)) {
            const cached = extractedCache.get(fullPath);
            if (typeof onEntryProgress === "function") {
              onEntryProgress(cached.size, cached.size);
            }
            return cached;
          }
          const run = extractChain.then(async () => {
            if (extractedCache.has(fullPath)) {
              return extractedCache.get(fullPath);
            }
            const extractedFile = await entry.file.extract();
            const typedBlob = new Blob([extractedFile], { type: mime });
            extractedCache.set(fullPath, typedBlob);
            if (typeof onEntryProgress === "function") {
              onEntryProgress(typedBlob.size, typedBlob.size);
            }
            return typedBlob;
          });
          extractChain = run.catch(() => {});
          return run;
        },
      };
    });

    const tree = buildUnifiedArchiveTree(descriptors);
    return {
      kind: "libarchive",
      mode: "wasm",
      size: rawBytes.byteLength,
      bytesFetched: rawBytes.byteLength,
      tree,
      async close() {
        extractedCache.clear();
        try {
          await archive.close();
        } catch {
          // ignore
        }
      },
    };
  } catch (err) {
    try {
      await archive.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Unified entry point to open any supported archive format on SJTU Jbox.
 */
export async function openRemoteArchive({
  remotePath,
  name = null,
  size = null,
  getUrl,
  fetchImpl,
  onStats = null,
  onProgress = null,
  confirmLargeDownload = null,
  requestPassword = null,
}) {
  const archiveName = name || baseName(remotePath);
  const kind = getArchiveKind(archiveName);

  if (kind === "zip") {
    const opened = await openRemoteZip({ size, getUrl, fetchImpl, onStats });
    // Attach unified extractBlob() onto each zip file item
    for (const fileItem of opened.tree.allFiles) {
      fileItem.extractBlob = async (onEntryProgress) => {
        if (fileItem.encrypted) {
          throw new Error("暂不支持加密 ZIP 条目（加密包请先使用密码解压工具或换用 7z/RAR）");
        }
        const mime = guessMimeType(fileItem.name);
        const writer = new opened.BlobWriter(mime);
        return fileItem.entry.getData(writer, {
          useWebWorkers: false,
          onprogress: typeof onEntryProgress === "function" ? onEntryProgress : undefined,
        });
      };
    }
    return {
      kind: "zip",
      mode: "range",
      size: size || opened.rangeReader.size,
      rangeReader: opened.rangeReader,
      tree: opened.tree,
      async close() {
        try {
          await opened.zipReader.close();
        } catch {
          // ignore
        }
      },
    };
  }

  if (kind === "tar") {
    return openRemoteTar({ size, getUrl, fetchImpl, onStats, onProgress });
  }

  if (kind === "libarchive") {
    return openRemoteLibarchive({
      name: archiveName,
      size,
      getUrl,
      fetchImpl,
      onProgress,
      confirmLargeDownload,
      requestPassword,
    });
  }

  throw new Error(`暂不支持该压缩包格式: ${archiveName}`);
}
