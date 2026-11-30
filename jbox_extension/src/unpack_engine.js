/**
 * Browser-Local Streaming Unpack & Replace Engine for SJTU Jbox (≤ 5 GiB).
 *
 * Zero external server required:
 * 1. Enforces the 5 GiB local safety limit (both archive size and total uncompressed size).
 * 2. Checks Jbox personal space quota before uploading.
 * 3. Computes a safe, anti-nesting target layout (avoids foo/foo/... nesting; wraps loose root
 *    files into <archiveStem>/ to keep the parent folder clean).
 * 4. Pre-creates target directories and skips already-uploaded same-size files (resume-friendly).
 * 5. Streams files with bounded concurrency directly from archive extraction -> COS PUT -> SMH confirm.
 * 6. Re-lists all destination directories to verify exact file count and byte size of EVERY file.
 * 7. ONLY after 100% verification passes (and if enabled), moves original archive to Jbox recycle bin
 *    (DELETE ?permanent=0). Any error or cancellation NEVER touches the original archive.
 */

import {
  baseName,
  formatBytes,
  joinRemotePath,
  normalizeRemotePath,
  parentRemotePath,
} from "./jbox_api.js";

export const LOCAL_UNPACK_MAX_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
export const UNPACK_SETTINGS_KEY = "jbox_local_unpack_settings_v1";

const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MiB per COS multipart chunk
const MAX_PARTS_PER_WAVE = 50;

// Browser Fetch API forbids setting these headers explicitly on PUT requests
const FORBIDDEN_FETCH_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "user-agent",
  "origin",
  "referer",
  "accept-encoding",
  "keep-alive",
  "transfer-encoding",
]);

export const DEFAULT_UNPACK_SETTINGS = Object.freeze({
  conflict: "overwrite",
  deleteSourceArchive: true,
  avoidNestedRoot: true,
  concurrency: 6,
});

export function normalizeUnpackSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const conflict = ["overwrite", "rename", "ask"].includes(src.conflict)
    ? src.conflict
    : "overwrite";
  const concurrency = Math.max(1, Math.min(12, Math.round(Number(src.concurrency) || 6)));
  return {
    conflict,
    deleteSourceArchive:
      src.deleteSourceArchive === undefined ? true : Boolean(src.deleteSourceArchive),
    avoidNestedRoot: src.avoidNestedRoot === undefined ? true : Boolean(src.avoidNestedRoot),
    concurrency,
  };
}

/**
 * Strip compound archive suffixes (.tar.gz, .zip, .7z, etc.) to get a clean folder stem.
 */
export function stripArchiveExtension(filename) {
  const name = String(filename || "").trim();
  const lower = name.toLowerCase();
  for (const suffix of [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.lzma", ".tar.zst"]) {
    if (lower.endsWith(suffix) && name.length > suffix.length) {
      return name.slice(0, -suffix.length);
    }
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : `${name}_unpacked`;
}

/**
 * Check whether an archive is within the 5 GiB local unpack-and-replace limit.
 */
export function checkLocalUnpackEligibility(archiveSize, totalUncompressedSize = 0) {
  const arcBytes = Math.max(0, Number(archiveSize) || 0);
  const uncompBytes = Math.max(0, Number(totalUncompressedSize) || 0);
  const maxBytes = Math.max(arcBytes, uncompBytes);
  if (maxBytes > LOCAL_UNPACK_MAX_BYTES) {
    return {
      allowed: false,
      reason:
        `文件体积为 ${formatBytes(maxBytes)}，超过本地解包替换 5 GiB 上限，暂不支持在线解包替换。` +
        `（您仍可继续免下载在线看图或按需提取单个文件）`,
    };
  }
  return { allowed: true, reason: null };
}

/**
 * Compute destination paths and target directories for all files in the archive.
 *
 * Anti-nesting logic:
 * - If avoidNestedRoot=true AND archive has a single top-level directory (tree.defaultRootPath,
 *   e.g. "gakumas_assets/..."): extract directly into "<parentDir>/gakumas_assets/..." (no double
 *   nesting like "<parentDir>/gakumas_assets/gakumas_assets/...").
 * - Otherwise (archive has loose files or multiple top-level folders): wrap into
 *   "<parentDir>/<archiveStem>/..." so parent directory isn't polluted.
 */
export function computeUnpackPlan(remoteArchivePath, tree, { avoidNestedRoot = true } = {}) {
  const normArchive = normalizeRemotePath(remoteArchivePath);
  const parentDir = parentRemotePath(normArchive);
  const archName = baseName(normArchive);
  const stem = stripArchiveExtension(archName);

  const hasSingleRoot = Boolean(avoidNestedRoot && tree?.defaultRootPath);
  const baseTargetDir = hasSingleRoot ? parentDir : joinRemotePath(parentDir, stem);
  const displayDestRoot = hasSingleRoot
    ? joinRemotePath(parentDir, tree.defaultRootPath)
    : baseTargetDir;

  const dirSet = new Set();
  const plannedFiles = [];
  let totalBytes = 0;

  if (displayDestRoot !== "/") {
    dirSet.add(displayDestRoot);
  }

  for (const fileItem of tree?.allFiles || []) {
    const destPath = joinRemotePath(baseTargetDir, fileItem.path);
    const destDir = parentRemotePath(destPath);
    if (destDir !== "/") {
      dirSet.add(destDir);
    }
    plannedFiles.push({
      fileItem,
      destPath,
      destDir,
      size: Number(fileItem.size || 0),
    });
    totalBytes += Number(fileItem.size || 0);
  }

  // Also preserve empty directories present in the archive
  if (tree?.folderMap) {
    for (const dirRel of tree.folderMap.keys()) {
      if (!dirRel) continue;
      const fullDir = joinRemotePath(baseTargetDir, dirRel);
      if (fullDir !== "/") dirSet.add(fullDir);
    }
  }

  // Sort directories shallow-to-deep so parents are always created first
  const targetDirs = Array.from(dirSet).sort((a, b) => {
    const da = a.split("/").length;
    const db = b.split("/").length;
    return da !== db ? da - db : a.localeCompare(b);
  });

  return {
    sourceArchivePath: normArchive,
    parentDir,
    displayDestRoot,
    targetDirs,
    plannedFiles,
    totalFiles: plannedFiles.length,
    totalBytes,
  };
}

export function sanitizeCosHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== "object") return out;
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!k) continue;
    if (FORBIDDEN_FETCH_HEADERS.has(k.toLowerCase())) continue;
    out[k] = String(v);
  }
  return out;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("已取消解包替换", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(new DOMException("已取消解包替换", "AbortError"));
        },
        { once: true }
      );
    }
  });
}

async function uploadBlobToJbox({
  blob,
  destPath,
  conflict,
  api,
  fetchImpl = globalThis.fetch,
  signal,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  cosScheme = "https",
  maxRetries = 4,
}) {
  const doFetch = fetchImpl.bind(globalThis);
  const fileSize = blob.size;
  const partSize = Math.max(1, Number(chunkBytes) || DEFAULT_CHUNK_BYTES);
  const partCount = fileSize === 0 ? 1 : Math.ceil(fileSize / partSize);

  const firstBatch = [];
  for (let p = 1; p <= Math.min(partCount, MAX_PARTS_PER_WAVE); p++) {
    firstBatch.push(p);
  }

  let ctx = await api.startMultipart(destPath, firstBatch);
  const confirmKey = String(ctx.confirmKey);

  let nextWaveStart = firstBatch.length + 1;

  for (let partNum = 1; partNum <= partCount; partNum++) {
    if (signal?.aborted) {
      throw new DOMException("已取消解包替换", "AbortError");
    }

    if (!ctx.parts?.[String(partNum)]) {
      const wave = [];
      const startP = Math.max(partNum, nextWaveStart);
      for (let p = startP; p <= Math.min(partCount, startP + MAX_PARTS_PER_WAVE - 1); p++) {
        wave.push(p);
      }
      ctx = await api.renewMultipart(confirmKey, wave);
      nextWaveStart = wave[wave.length - 1] + 1;
    }

    const startByte = (partNum - 1) * partSize;
    const endByte = Math.min(fileSize, startByte + partSize);
    const partData = fileSize === 0 ? new Uint8Array(0) : await blob.slice(startByte, endByte).arrayBuffer();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        throw new DOMException("已取消解包替换", "AbortError");
      }

      const partEntry = ctx.parts?.[String(partNum)];
      if (!partEntry) {
        ctx = await api.renewMultipart(confirmKey, [partNum]);
      }
      const activeEntry = ctx.parts?.[String(partNum)];
      if (!activeEntry) {
        throw new Error(`分片 ${partNum} 缺少上传签名`);
      }

      const rawPath = String(ctx.path || "");
      const cosPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
      const uploadId = encodeURIComponent(String(ctx.uploadId || ""));
      const scheme = ctx.scheme || cosScheme;
      const putUrl = `${scheme}://${ctx.domain}${cosPath}?uploadId=${uploadId}&partNumber=${partNum}`;
      const headers = sanitizeCosHeaders(activeEntry.headers);

      let res;
      try {
        res = await doFetch(putUrl, {
          method: "PUT",
          headers,
          body: partData,
          credentials: "omit",
          signal,
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt >= maxRetries) {
          throw new Error(`分片 ${partNum} 上传网络异常 (${destPath}): ${err?.message || err}`);
        }
        await sleep(Math.min(1000 * 2 ** attempt, 10000), signal);
        continue;
      }

      if (res.status === 403 && attempt < maxRetries) {
        ctx = await api.renewMultipart(confirmKey, [partNum]);
        continue;
      }

      if ((res.status === 429 || res.status === 503 || res.status >= 500) && attempt < maxRetries) {
        const ra = Number(res.headers.get("retry-after") || 0);
        const delayMs = ra > 0 ? Math.min(ra * 1000, 15000) : Math.min(1000 * 2 ** attempt, 10000);
        await sleep(delayMs, signal);
        continue;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`分片 ${partNum} 上传 COS 失败 (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
      break;
    }
  }

  const confirmRes = await api.confirmUpload(confirmKey, conflict);
  if (confirmRes?.size !== undefined && confirmRes?.size !== null) {
    if (Number(confirmRes.size) !== fileSize) {
      throw new Error(`合并大小不一致 (${destPath}): 期望 ${fileSize}，实际 ${confirmRes.size}`);
    }
  }
}

/**
 * Execute full browser-local streaming unpack, upload, full verification, and safe recycle.
 */
export async function runLocalUnpackAndReplace({
  remoteArchivePath,
  archiveSize,
  tree,
  settings = DEFAULT_UNPACK_SETTINGS,
  api,
  fetchImpl = globalThis.fetch,
  signal = null,
  onProgress = null,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  cosScheme = "https",
}) {
  const cfg = normalizeUnpackSettings(settings);

  // 1. Enforce 5 GiB hard cap
  const eligibility = checkLocalUnpackEligibility(archiveSize, tree?.totalUncompressedSize);
  if (!eligibility.allowed) {
    throw new Error(eligibility.reason);
  }

  const plan = computeUnpackPlan(remoteArchivePath, tree, {
    avoidNestedRoot: cfg.avoidNestedRoot,
  });

  if (plan.totalFiles === 0) {
    throw new Error("压缩包内没有可解压的文件");
  }

  const report = (stage, extra = {}) => {
    if (typeof onProgress === "function") {
      onProgress({
        stage,
        totalFiles: plan.totalFiles,
        totalBytes: plan.totalBytes,
        displayDestRoot: plan.displayDestRoot,
        ...extra,
      });
    }
  };

  // 2. Check Jbox quota
  report("checking_quota", { doneFiles: 0, doneBytes: 0, message: "正在检查交大云盘剩余空间..." });
  if (typeof api.getQuota === "function") {
    try {
      const quota = await api.getQuota();
      if (
        quota?.availableSpace !== null &&
        quota?.availableSpace !== undefined &&
        quota.availableSpace < plan.totalBytes
      ) {
        throw new Error(
          `交大云盘剩余空间不足：可用 ${formatBytes(quota.availableSpace)} < 解压需要 ${formatBytes(
            plan.totalBytes
          )}`
        );
      }
    } catch (err) {
      if (String(err?.message || "").includes("剩余空间不足")) throw err;
      // Non-fatal if quota endpoint hiccups
    }
  }

  // 3. Pre-create all target directories
  report("creating_dirs", {
    doneFiles: 0,
    doneBytes: 0,
    message: `正在创建目标目录 (${plan.targetDirs.length} 个)...`,
  });
  for (const dir of plan.targetDirs) {
    if (signal?.aborted) throw new DOMException("已取消解包替换", "AbortError");
    await api.ensureDir(dir);
  }

  // 4. Inspect existing files in destination dirs to skip identical already-uploaded files
  report("scanning_existing", {
    doneFiles: 0,
    doneBytes: 0,
    message: "正在检查目标目录已有文件（支持断点跳过）...",
  });
  const existingSizeByPath = new Map();
  const uniqueFileDirs = Array.from(new Set(plan.plannedFiles.map((f) => f.destDir)));
  for (const dir of uniqueFileDirs) {
    if (signal?.aborted) throw new DOMException("已取消解包替换", "AbortError");
    try {
      const listing = await api.listDirectory(dir, { forceRefresh: true });
      for (const item of listing?.items || []) {
        if (!item.isDir) {
          existingSizeByPath.set(item.path, Number(item.size || 0));
        }
      }
    } catch {
      // Directory may be freshly created / empty
    }
  }

  // 5. Concurrent extract & upload queue
  let doneFiles = 0;
  let doneBytes = 0;
  let uploadedFiles = 0;
  let skippedFiles = 0;
  let cursor = 0;
  let firstError = null;

  const workerCount = Math.min(cfg.concurrency, plan.plannedFiles.length);

  const workerLoop = async () => {
    while (!firstError) {
      if (signal?.aborted) {
        throw new DOMException("已取消解包替换", "AbortError");
      }
      const idx = cursor++;
      if (idx >= plan.plannedFiles.length) return;

      const task = plan.plannedFiles[idx];
      const existingSize = existingSizeByPath.get(task.destPath);

      if (cfg.conflict === "overwrite" && existingSize !== undefined && existingSize === task.size) {
        skippedFiles += 1;
        doneFiles += 1;
        doneBytes += task.size;
        report("uploading", {
          doneFiles,
          doneBytes,
          uploadedFiles,
          skippedFiles,
          currentFile: task.fileItem.name,
          message: `跳过已存在文件: ${task.fileItem.name}`,
        });
        continue;
      }

      report("uploading", {
        doneFiles,
        doneBytes,
        uploadedFiles,
        skippedFiles,
        currentFile: task.fileItem.name,
        message: `正在流式解包回传 (${doneFiles + 1}/${plan.totalFiles}): ${task.fileItem.name}`,
      });

      const blob = await task.fileItem.extractBlob();
      await uploadBlobToJbox({
        blob,
        destPath: task.destPath,
        conflict: cfg.conflict,
        api,
        fetchImpl,
        signal,
        chunkBytes,
        cosScheme,
      });

      uploadedFiles += 1;
      doneFiles += 1;
      doneBytes += task.size;
      report("uploading", {
        doneFiles,
        doneBytes,
        uploadedFiles,
        skippedFiles,
        currentFile: task.fileItem.name,
        message: `已回传 ${doneFiles}/${plan.totalFiles} 个文件 (${formatBytes(doneBytes)} / ${formatBytes(
          plan.totalBytes
        )})`,
      });
    }
  };

  await Promise.all(
    Array.from({ length: workerCount }, () =>
      workerLoop().catch((err) => {
        if (!firstError) firstError = err;
      })
    )
  );

  if (firstError) {
    throw firstError;
  }

  // 6. Full post-upload verification (count + exact byte size of EVERY file!)
  report("verifying", {
    doneFiles,
    doneBytes,
    uploadedFiles,
    skippedFiles,
    message: `正在逐一校验远端 ${plan.totalFiles} 个文件与字节大小...`,
  });

  const verifiedMap = new Map();
  for (const dir of uniqueFileDirs) {
    if (signal?.aborted) throw new DOMException("已取消解包替换", "AbortError");
    const listing = await api.listDirectory(dir, { forceRefresh: true });
    for (const item of listing?.items || []) {
      if (!item.isDir) {
        verifiedMap.set(item.path, Number(item.size || 0));
      }
    }
  }

  const missingOrMismatch = [];
  for (const task of plan.plannedFiles) {
    const actualSize = verifiedMap.get(task.destPath);
    if (actualSize === undefined || actualSize !== task.size) {
      missingOrMismatch.push(
        `${task.destPath} (期望 ${task.size}B, 实际 ${actualSize === undefined ? "缺失" : `${actualSize}B`})`
      );
    }
  }

  if (missingOrMismatch.length > 0) {
    throw new Error(
      `远端全量校验未通过（共 ${missingOrMismatch.length} 项不一致，原压缩包已安全保留）：` +
        missingOrMismatch.slice(0, 3).join("; ")
    );
  }

  // 7. Safely move original archive to Jbox recycle bin (permanent=0) ONLY after 100% verification
  let sourceDeleted = false;
  if (cfg.deleteSourceArchive) {
    report("deleting_source", {
      doneFiles,
      doneBytes,
      uploadedFiles,
      skippedFiles,
      message: "全量校验通过！正在将原压缩包移入交大云盘回收站...",
    });
    await api.deleteFile(plan.sourceArchivePath);
    sourceDeleted = true;
  }

  report("done", {
    doneFiles,
    doneBytes,
    uploadedFiles,
    skippedFiles,
    sourceDeleted,
    message: sourceDeleted
      ? `✅ 解包替换完成！新传 ${uploadedFiles} 个、跳过 ${skippedFiles} 个，原压缩包已移入回收站`
      : `✅ 解包完成！新传 ${uploadedFiles} 个、跳过 ${skippedFiles} 个（已保留原压缩包）`,
  });

  return {
    displayDestRoot: plan.displayDestRoot,
    totalFiles: plan.totalFiles,
    totalBytes: plan.totalBytes,
    uploadedFiles,
    skippedFiles,
    sourceDeleted,
  };
}
