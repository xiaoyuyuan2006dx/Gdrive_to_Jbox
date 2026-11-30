/**
 * Automated unit & integration tests for jbox_extension (Node.js v20+ ESM, zero extra deps).
 *
 * Run:
 *   node jbox_extension/tests/run_unit_tests.mjs
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as zip from "../vendor/zipjs/zip-core-external.min.js";
import { openRemoteArchive, openRemoteTar } from "../src/archive_reader.js";
import {
  buildJboxNativeDirUrl,
  buildJboxNativePreviewUrl,
  decodeTextBuffer,
  detectDocLanguage,
  formatIpynbToMarkdown,
  getJboxNativeActionLabel,
  highlightCodeToHtml,
  isJboxNativePreviewFilename,
  isReadableDocFilename,
  renderMarkdownToHtml,
} from "../src/doc_viewer.js";
import { PersistentMediaCache, buildMediaCacheKey } from "../src/media_cache.js";
import { getNextMode, getNextTheme, normalizeCardBg, normalizeMode, normalizeTheme } from "../src/theme.js";
import {
  JboxApiClient,
  compareNatural,
  encodeRemotePath,
  getArchiveKind,
  isArchiveFilename,
  isRangeArchiveFilename,
  joinRemotePath,
  normalizeRemotePath,
  parseJboxPageUrl,
} from "../src/jbox_api.js";
import {
  LOCAL_UNPACK_MAX_BYTES,
  checkLocalUnpackEligibility,
  computeUnpackPlan,
  runLocalUnpackAndReplace,
  sanitizeCosHeaders,
} from "../src/unpack_engine.js";
import { JboxCosRangeReader, openRemoteZip } from "../src/zip_range_reader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function createSampleZipBuffer() {
  zip.configure({ useWebWorkers: false, useCompressionStream: true });
  const writer = new zip.Uint8ArrayWriter();
  const zw = new zip.ZipWriter(writer, { useWebWorkers: false });

  // Create realistic entries: stored (level 0) large binary + deflated text + Chinese filenames
  const img1 = randomBytes(320 * 1024); // 320 KiB stored (mimics Colab ZIP_STORED image)
  const img2 = randomBytes(180 * 1024); // 180 KiB stored
  const textPayload = new TextEncoder().encode("交大云盘 ZIP 流式预览测试文本\n".repeat(400));
  const filler = randomBytes(400 * 1024); // another 400 KiB file we should NOT download when only reading img2

  await zw.add("gakumas_assets/角色立绘/img_2.png", new zip.Uint8ArrayReader(img1), { level: 0 });
  await zw.add("gakumas_assets/角色立绘/img_10.png", new zip.Uint8ArrayReader(img2), { level: 0 });
  await zw.add("gakumas_assets/说明文档.txt", new zip.Uint8ArrayReader(textPayload), { level: 6 });
  await zw.add("gakumas_assets/unused_blob.bin", new zip.Uint8ArrayReader(filler), { level: 0 });

  const zipBytes = await zw.close();
  return { zipBytes, img1, img2, textPayload };
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("parseJboxPageUrl parses real pan.sjtu.edu.cn directory and preview URLs", () => {
  const dirUrl =
    "https://pan.sjtu.edu.cn/web/desktop/personalSpace?path=colab_transfergakumas_assets%2Fimages%2F02_cidol_landscape_large%2F02_cidol_landscape_large";
  const parsedDir = parseJboxPageUrl(dirUrl);
  assert.equal(parsedDir.route, "personalSpace");
  assert.equal(
    parsedDir.dirPath,
    "/colab_transfergakumas_assets/images/02_cidol_landscape_large/02_cidol_landscape_large"
  );
  assert.equal(parsedDir.fileName, null);

  const previewUrl =
    "https://pan.sjtu.edu.cn/web/preview/media?name=img_general_cidol-ttmr-3-022_1-thumb-landscape-large.png&path=colab_transfergakumas_assets%2Fimages%2F02_cidol_landscape_large%2F02_cidol_landscape_large&previewPage=1&spaceId=&from=personalSpace&spaceOrgId=1&spaceTag=personal&descending=1&sortType=union&showList=1&teamId=-1&seq=0.11595128652799336";
  const parsedPreview = parseJboxPageUrl(previewUrl);
  assert.equal(parsedPreview.route, "preview");
  assert.equal(
    parsedPreview.dirPath,
    "/colab_transfergakumas_assets/images/02_cidol_landscape_large/02_cidol_landscape_large"
  );
  assert.equal(
    parsedPreview.fileName,
    "img_general_cidol-ttmr-3-022_1-thumb-landscape-large.png"
  );

  const rootUrl = "https://pan.sjtu.edu.cn/web/desktop/personalSpace";
  assert.equal(parseJboxPageUrl(rootUrl).dirPath, "/");
});

test("path utilities and natural sort behave safely", () => {
  assert.equal(normalizeRemotePath("foo/bar/"), "/foo/bar");
  assert.equal(normalizeRemotePath(""), "/");
  assert.equal(joinRemotePath("/a/b", "中文 文件.png"), "/a/b/中文 文件.png");
  assert.equal(
    encodeRemotePath("/目录/a b.zip"),
    `${encodeURIComponent("目录")}/${encodeURIComponent("a b.zip")}`
  );
  assert.throws(() => normalizeRemotePath("/a/../secret"), /非法远端路径/);

  const sorted = ["img_10.png", "img_2.png", "img_1.png"].sort(compareNatural);
  assert.deepEqual(sorted, ["img_1.png", "img_2.png", "img_10.png"]);
});

test("JboxApiClient handles credential refresh, paginated listing, and cosUrl resolution", async () => {
  let credCalls = 0;
  let expiredOnce = false;

  const { server, baseUrl } = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");

    if (req.method === "POST" && u.pathname === "/user/v1/space/1/personal") {
      credCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 0,
          libraryId: "lib1",
          spaceId: "sp1",
          accessToken: `tok_${credCalls}`,
          expiresIn: 7200,
        })
      );
      return;
    }

    if (req.method === "GET" && u.pathname.startsWith("/api/v1/directory/lib1/sp1")) {
      const token = u.searchParams.get("access_token");
      if (token === "tok_1" && !expiredOnce) {
        expiredOnce = true;
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "AccessTokenExpired", message: "expired" }));
        return;
      }

      const page = Number(u.searchParams.get("page") || 1);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (page === 1) {
        res.end(
          JSON.stringify({
            status: 0,
            totalNum: 3,
            contents: [
              { name: "img_10.png", type: "file", size: 2048 },
              { name: "pack.zip", type: "file", size: 1024 * 1024 },
            ],
          })
        );
      } else {
        res.end(
          JSON.stringify({
            status: 0,
            totalNum: 3,
            contents: [{ name: "img_2.png", type: "file", size: 1024 }],
          })
        );
      }
      return;
    }

    if (req.method === "GET" && u.pathname.startsWith("/api/v1/file/lib1/sp1/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 0,
          name: "pack.zip",
          size: 1048576,
          cosUrl: "https://example.cos.ap-shanghai.myqcloud.com/pack.zip?sign=abc",
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const client = new JboxApiClient("dummy_user_token", { baseUrl });
    const listing = await client.listDirectory("/colab_transfer", { pageSize: 2 });
    assert.equal(credCalls, 2, "Should auto-refresh space credential on 401");
    assert.equal(listing.images.length, 2);
    assert.deepEqual(
      listing.images.map((x) => x.name),
      ["img_2.png", "img_10.png"],
      "Images should be naturally sorted"
    );
    assert.equal(listing.zips.length, 1);

    const fileInfo = await client.getFileDownloadInfo("/colab_transfer/pack.zip");
    assert.equal(fileInfo.cosUrl, "https://example.cos.ap-shanghai.myqcloud.com/pack.zip?sign=abc");
    assert.equal(fileInfo.size, 1048576);
  } finally {
    await closeServer(server);
  }
});

test("JboxCosRangeReader opens ZIP via Range without HEAD, handles 403 refresh, and extracts exact bytes", async () => {
  const { zipBytes, img2, textPayload } = await createSampleZipBuffer();
  let headCount = 0;
  let rangeCount = 0;
  let force403Next = false;
  let urlVersion = 1;

  const { server, baseUrl } = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "HEAD") {
      headCount += 1;
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("SignatureDoesNotMatch: HEAD not allowed");
      return;
    }

    if (force403Next && u.searchParams.get("v") === "1") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Presigned URL expired");
      return;
    }

    const range = req.headers.range;
    assert.ok(range && range.startsWith("bytes="), `Expected Range header, got: ${range}`);
    rangeCount += 1;
    const [sStr, eStr] = range.slice(6).split("-");
    const start = Number(sStr);
    const end = Math.min(zipBytes.byteLength - 1, Number(eStr));
    const slice = zipBytes.subarray(start, end + 1);
    res.writeHead(206, {
      "Content-Type": "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${zipBytes.byteLength}`,
      "Content-Length": String(slice.byteLength),
    });
    res.end(slice);
  });

  try {
    const getUrl = async (forceRefresh) => {
      if (forceRefresh) urlVersion += 1;
      return `${baseUrl}/archive.zip?v=${urlVersion}`;
    };

    const opened = await openRemoteZip({
      size: zipBytes.byteLength,
      getUrl,
    });

    assert.equal(headCount, 0, "Must NEVER send HEAD request to COS");
    assert.equal(opened.tree.fileCount, 4);
    assert.equal(opened.tree.imageCount, 2);
    assert.equal(opened.tree.defaultRootPath, "gakumas_assets");
    assert.deepEqual(
      opened.tree.allImages.map((i) => i.name),
      ["img_2.png", "img_10.png"]
    );
    // Opening directory tree should download far less than the full archive (~900 KiB)
    assert.ok(
      opened.rangeReader.stats.bytesFetched < zipBytes.byteLength * 0.5,
      `Expected small partial fetch for directory tree, got ${opened.rangeReader.stats.bytesFetched}/${zipBytes.byteLength}`
    );

    // Simulate COS presigned URL expiration before extracting img_10.png
    force403Next = true;
    const img2Item = opened.tree.allImages.find((i) => i.name === "img_10.png");
    const extractedImg2 = await img2Item.entry.getData(new opened.Uint8ArrayWriter(), {
      useWebWorkers: false,
    });
    assert.equal(sha256(extractedImg2), sha256(img2), "Extracted stored image bytes must match SHA-256");
    assert.equal(urlVersion, 2, "Should auto-refresh COS URL on 403");
    assert.equal(opened.rangeReader.stats.refreshes, 1);

    // Extract deflated Chinese filename text entry
    const txtItem = opened.tree.allFiles.find((f) => f.name === "说明文档.txt");
    assert.ok(txtItem, "Chinese filename should decode cleanly");
    const extractedTxt = await txtItem.entry.getData(new opened.Uint8ArrayWriter(), {
      useWebWorkers: false,
    });
    assert.equal(sha256(extractedTxt), sha256(textPayload), "Extracted deflated text bytes must match");

    assert.ok(rangeCount >= 2);
    await opened.zipReader.close();
  } finally {
    await closeServer(server);
  }
});

test("JboxCosRangeReader aborts cleanly if upstream ignores Range and returns 200 OK on huge file", async () => {
  const { server, baseUrl } = await startServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(500 * 1024 * 1024), // 500 MiB full response ignoring Range
    });
    res.write(Buffer.alloc(1024));
    // keep open briefly so abort triggers
    setTimeout(() => {
      if (!res.writableEnded) res.end();
    }, 300);
  });

  try {
    const reader = new JboxCosRangeReader({
      size: 500 * 1024 * 1024,
      getUrl: async () => `${baseUrl}/huge.zip`,
    });
    await reader.init();
    await assert.rejects(
      () => reader.readUint8Array(500 * 1024 * 1024 - 65536, 65536),
      /未按 Range 分片返回/
    );
  } finally {
    await closeServer(server);
  }
});

test("local unpack engine enforces 5 GiB limit, anti-nesting, header sanitization, full verification, and safe recycle", async () => {
  // 1. 5 GiB eligibility guard
  assert.equal(checkLocalUnpackEligibility(LOCAL_UNPACK_MAX_BYTES, 1024).allowed, true);
  assert.equal(checkLocalUnpackEligibility(LOCAL_UNPACK_MAX_BYTES + 1, 1024).allowed, false);
  assert.match(
    checkLocalUnpackEligibility(6 * 1024 ** 3, 1024).reason,
    /超过本地解包替换 5 GiB 上限/
  );
  assert.equal(checkLocalUnpackEligibility(1024, LOCAL_UNPACK_MAX_BYTES + 100).allowed, false);

  // 2. Forbidden fetch header sanitization
  const cleanedHeaders = sanitizeCosHeaders({
    Host: "cos.example.com",
    "Content-Length": "1234",
    Authorization: "q-sign-algorithm=sha1...",
    "x-cos-security-token": "sec_tok",
  });
  assert.deepEqual(cleanedHeaders, {
    Authorization: "q-sign-algorithm=sha1...",
    "x-cos-security-token": "sec_tok",
  });

  // 3. Anti-nesting plan: single top-level root vs loose root files
  const fakeSingleRootTree = {
    defaultRootPath: "gakumas",
    allFiles: [{ name: "a.png", path: "gakumas/a.png", size: 10 }],
    folderMap: new Map([["", {}], ["gakumas", {}]]),
  };
  const plan1 = computeUnpackPlan("/colab_transfer/gakumas.zip", fakeSingleRootTree, {
    avoidNestedRoot: true,
  });
  assert.equal(plan1.displayDestRoot, "/colab_transfer/gakumas");
  assert.equal(plan1.plannedFiles[0].destPath, "/colab_transfer/gakumas/a.png");

  const fakeLooseTree = {
    defaultRootPath: "",
    allFiles: [{ name: "a.png", path: "a.png", size: 10 }],
    folderMap: new Map([["", {}]]),
  };
  const plan2 = computeUnpackPlan("/colab_transfer/my_pack.tar.gz", fakeLooseTree, {
    avoidNestedRoot: true,
  });
  assert.equal(plan2.displayDestRoot, "/colab_transfer/my_pack");
  assert.equal(plan2.plannedFiles[0].destPath, "/colab_transfer/my_pack/a.png");

  // 4. End-to-end streaming unpack from Mock COS Range ZIP -> Mock Jbox Multipart Upload -> Verify -> Recycle
  const { zipBytes } = await createSampleZipBuffer();
  const remoteFiles = new Map(); // remotePath -> Buffer
  const uploadedParts = new Map(); // uploadId -> Map<partNum, Buffer>
  const confirmMap = new Map(); // confirmKey -> { remotePath, uploadId }
  let deletedSourcePath = null;
  let seq = 0;

  const { server, baseUrl } = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/source.zip") {
      const [s, e] = req.headers.range.slice(6).split("-").map(Number);
      const end = Math.min(zipBytes.length - 1, e);
      const slice = zipBytes.subarray(s, end + 1);
      res.writeHead(206, {
        "Content-Range": `bytes ${s}-${end}/${zipBytes.length}`,
        "Content-Length": String(slice.length),
      });
      res.end(slice);
      return;
    }
    if (req.method === "PUT" && u.pathname.startsWith("/cos_upload/")) {
      const uploadId = u.searchParams.get("uploadId");
      const partNum = Number(u.searchParams.get("partNumber"));
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        if (!uploadedParts.has(uploadId)) uploadedParts.set(uploadId, new Map());
        uploadedParts.get(uploadId).set(partNum, Buffer.concat(chunks));
        res.writeHead(200, { ETag: '"deadbeef"' });
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const addr = server.address();
  const mockApi = {
    async getQuota() {
      return { availableSpace: 100 * 1024 * 1024 };
    },
    async ensureDir() {},
    async listDirectory(dir) {
      const items = [];
      for (const [p, buf] of remoteFiles.entries()) {
        const parent = p.slice(0, p.lastIndexOf("/")) || "/";
        if (parent === dir) {
          items.push({ name: p.slice(p.lastIndexOf("/") + 1), path: p, isDir: false, size: buf.length });
        }
      }
      return { path: dir, items };
    },
    async startMultipart(remotePath, partNumbers) {
      seq += 1;
      const confirmKey = `ck_${seq}`;
      const uploadId = `up_${seq}`;
      confirmMap.set(confirmKey, { remotePath, uploadId });
      const parts = {};
      for (const p of partNumbers) {
        parts[String(p)] = { headers: { Host: "should-be-stripped", Authorization: "mock-sig" } };
      }
      return {
        confirmKey,
        uploadId,
        scheme: "http",
        domain: `127.0.0.1:${addr.port}`,
        path: `/cos_upload/${seq}`,
        parts,
      };
    },
    async renewMultipart(confirmKey, partNumbers) {
      const { uploadId } = confirmMap.get(confirmKey);
      const parts = {};
      for (const p of partNumbers) {
        parts[String(p)] = { headers: { Authorization: "mock-sig-renewed" } };
      }
      return {
        confirmKey,
        uploadId,
        scheme: "http",
        domain: `127.0.0.1:${addr.port}`,
        path: `/cos_upload/renewed`,
        parts,
      };
    },
    async confirmUpload(confirmKey) {
      const { remotePath, uploadId } = confirmMap.get(confirmKey);
      const partMap = uploadedParts.get(uploadId) || new Map();
      const ordered = Array.from(partMap.entries())
        .sort((a, b) => a[0] - b[0])
        .map((x) => x[1]);
      const full = Buffer.concat(ordered);
      remoteFiles.set(remotePath, full);
      return { size: full.length };
    },
    async deleteFile(remotePath) {
      deletedSourcePath = remotePath;
    },
  };

  try {
    const opened = await openRemoteArchive({
      remotePath: "/colab_transfer/gakumas_assets.zip",
      size: zipBytes.length,
      getUrl: async () => `${baseUrl}/source.zip`,
    });

    // Pre-populate 1 file to verify resume skip!
    const txtItem = opened.tree.allFiles.find((f) => f.name === "说明文档.txt");
    remoteFiles.set(
      "/colab_transfer/gakumas_assets/说明文档.txt",
      Buffer.alloc(txtItem.size, 0x41)
    );

    const res = await runLocalUnpackAndReplace({
      remoteArchivePath: "/colab_transfer/gakumas_assets.zip",
      archiveSize: zipBytes.length,
      tree: opened.tree,
      settings: { conflict: "overwrite", deleteSourceArchive: true, avoidNestedRoot: true, concurrency: 3 },
      api: mockApi,
      chunkBytes: 128 * 1024, // force multi-part upload on 320 KiB / 400 KiB entries!
      cosScheme: "http",
    });

    assert.equal(res.totalFiles, 4);
    assert.equal(res.skippedFiles, 1, "Pre-existing same-size file should be skipped");
    assert.equal(res.uploadedFiles, 3);
    assert.equal(res.sourceDeleted, true);
    assert.equal(deletedSourcePath, "/colab_transfer/gakumas_assets.zip");

    // 5. Failure safety: if verification detects a mismatched size, source archive MUST NOT be deleted
    deletedSourcePath = null;
    const corruptedApi = {
      ...mockApi,
      async listDirectory(dir) {
        const listing = await mockApi.listDirectory(dir);
        return {
          ...listing,
          items: listing.items.map((it) => ({ ...it, size: it.size + 1 })), // corrupt reported size
        };
      },
    };
    await assert.rejects(
      () =>
        runLocalUnpackAndReplace({
          remoteArchivePath: "/colab_transfer/gakumas_assets.zip",
          archiveSize: zipBytes.length,
          tree: opened.tree,
          settings: { conflict: "overwrite", deleteSourceArchive: true, avoidNestedRoot: true, concurrency: 2 },
          api: corruptedApi,
          chunkBytes: 256 * 1024,
          cosScheme: "http",
        }),
      /远端全量校验未通过/
    );
    assert.equal(deletedSourcePath, null, "Source archive must NEVER be deleted if verification fails");

    await opened.close();
  } finally {
    await closeServer(server);
  }
});

test("manifest.json and all extension local assets pass static integrity checks", () => {
  const manifestPath = path.join(EXT_ROOT, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);

  const requiredFiles = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
    "src/viewer.html",
    "src/viewer.js",
    "src/viewer.css",
    "src/gallery_controller.js",
    "src/doc_viewer.js",
    "src/jbox_api.js",
    "src/zip_range_reader.js",
    "src/archive_reader.js",
    "src/media_cache.js",
    "src/unpack_engine.js",
    "src/theme.js",
    "src/theme_boot.js",
    "src/popup.js",
    "assets/kotomisu_bg.jpg",
    "vendor/photoswipe/photoswipe.esm.js",
    "vendor/photoswipe/photoswipe.css",
    "vendor/zipjs/zip-core-external.min.js",
    "vendor/zipjs/zip-web-worker.js",
    "vendor/libarchive/libarchive.js",
    "vendor/libarchive/worker-bundle.js",
    "vendor/libarchive/libarchive.wasm",
  ];

  assert.match(
    manifest.content_security_policy?.extension_pages || "",
    /'wasm-unsafe-eval'/,
    "MV3 CSP must permit wasm-unsafe-eval for libarchive.wasm"
  );

  for (const rel of requiredFiles) {
    const full = path.join(EXT_ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing extension asset: ${rel}`);
  }

  // Ensure HTML files do not reference any external CDN scripts/styles (MV3 CSP)
  for (const htmlRel of ["src/viewer.html", "src/popup.html"]) {
    const html = fs.readFileSync(path.join(EXT_ROOT, htmlRel), "utf8");
    assert.ok(!/<script[^>]+src=["']https?:\/\//i.test(html), `${htmlRel} must not load remote scripts`);
    assert.ok(!/<link[^>]+href=["']https?:\/\//i.test(html), `${htmlRel} must not load remote stylesheets`);
  }

  // UI regression checks: concise Help modal, GitHub link, 2x2 skin/mode controls, PhotoSwipe icon fix
  const viewerHtml = fs.readFileSync(path.join(EXT_ROOT, "src/viewer.html"), "utf8");
  assert.ok(viewerHtml.includes('id="btn-help"'), "viewer.html must include Help button");
  assert.ok(viewerHtml.includes('id="help-modal"'), "viewer.html must include Help modal");
  assert.ok(viewerHtml.includes('id="btn-mode-toggle"'), "viewer.html must include Dark/Light toggle");
  assert.ok(viewerHtml.includes('data-mode-choice="light"'), "Settings must include Light mode choice");
  assert.ok(viewerHtml.includes('id="cfg-card-bg"'), "Settings must include card-art background toggle");
  assert.ok(
    viewerHtml.includes("https://github.com/xiaoyuyuan2006dx/Gdrive_to_Jbox"),
    "viewer.html must link to GitHub repository"
  );

  const popupHtml = fs.readFileSync(path.join(EXT_ROOT, "src/popup.html"), "utf8");
  assert.ok(popupHtml.includes('id="btn-open-help"'), "popup.html must include Help shortcut");
  assert.ok(popupHtml.includes('id="btn-popup-mode"'), "popup.html must include Dark/Light toggle");
  assert.ok(popupHtml.includes('id="quota-bar-fill"'), "popup.html must include quota bar");
  assert.ok(
    popupHtml.includes("https://github.com/xiaoyuyuan2006dx/Gdrive_to_Jbox"),
    "popup.html must link to GitHub repository"
  );

  const viewerCss = fs.readFileSync(path.join(EXT_ROOT, "src/viewer.css"), "utf8");
  assert.ok(
    viewerCss.includes(".pswp__top-bar .pswp__button .pswp__icn"),
    "viewer.css must center PhotoSwipe .pswp__icn inside compact topbar buttons"
  );
  assert.ok(
    viewerCss.includes(".pswp__button--jbox-zoom-in-btn"),
    "viewer.css must style PhotoSwipe zoom in/out toolbar buttons"
  );
  assert.ok(viewerHtml.includes('id="doc-modal"'), "viewer.html must include VS Code document reader modal");
  assert.ok(viewerHtml.includes('id="btn-return-jbox"'), "viewer.html must include 返回云盘 button before 全部文件");
  assert.ok(viewerHtml.includes('id="link-topbar-github"'), "viewer.html topbar must include GitHub icon link");
  assert.ok(!viewerHtml.includes("影院"), "viewer.html default theme should be named 默认 without 影院");

  const galleryJs = fs.readFileSync(path.join(EXT_ROOT, "src/gallery_controller.js"), "utf8");
  assert.ok(galleryJs.includes('type: "image"'), "gallery_controller.js must declare type: 'image' for PhotoSwipe zoom");
  assert.ok(galleryJs.includes("isContentZoomable"), "gallery_controller.js must register isContentZoomable filter");
  assert.ok(galleryJs.includes('pswp.on("contentLoadImage"'), "gallery_controller.js must prevent default contentLoadImage src clobber");
  assert.ok(galleryJs.includes("this._rotation += 90"), "gallery_controller.js must increment rotation monotonically");

  const contentJs = fs.readFileSync(path.join(EXT_ROOT, "src/content.js"), "utf8");
  assert.ok(contentJs.includes("jbox-sp-intro-popover"), "content.js must render on-page intro popover for '?' button");
  assert.ok(contentJs.includes("jbox-sp-btn-enter"), "content.js must render single yellow '开始使用' dock button");
  assert.ok(contentJs.includes("requestAnimationFrame"), "content.js must use rAF incremental scan for instant badges");
  assert.equal(manifest.content_scripts[0].run_at, "document_end", "content_scripts should run at document_end");

  const viewerJs = fs.readFileSync(path.join(EXT_ROOT, "src/viewer.js"), "utf8");
  assert.ok(
    viewerJs.includes("if (!autoOpenGallery || !focusFileName"),
    "viewer.js must require explicit focusFileName before auto-opening PhotoSwipe"
  );

  // Dual-skin × Dark/Light & co-creator copyright checks
  assert.equal(normalizeTheme("kotomisu"), "kotomisu");
  assert.equal(normalizeTheme("unknown"), "obsidian");
  assert.equal(getNextTheme("obsidian"), "kotomisu");
  assert.equal(getNextTheme("kotomisu"), "obsidian");
  assert.equal(normalizeMode("light"), "light");
  assert.equal(normalizeMode("other"), "dark");
  assert.equal(getNextMode("dark"), "light");
  assert.equal(getNextMode("light"), "dark");
  assert.equal(normalizeCardBg("off"), "off");
  assert.equal(normalizeCardBg("on"), "on");
  assert.ok(viewerHtml.includes('id="btn-theme-toggle"'), "viewer.html must include theme toggle button");
  assert.ok(viewerHtml.includes('data-theme-choice="kotomisu"'), "Settings must include kotomisu skin card");
  assert.ok(viewerHtml.includes("xiaoyuyuan2006dx") && viewerHtml.includes("Antigravity"), "viewer.html must include co-creator copyright");
  assert.ok(popupHtml.includes('id="btn-popup-theme"'), "popup.html must include popup theme toggle");
  assert.ok(popupHtml.includes("xiaoyuyuan2006dx") && popupHtml.includes("Antigravity"), "popup.html must include co-creator copyright");
});

function buildTarHeader(name, size, typeFlag = "0") {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(name, "utf8");
  nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));
  Buffer.from("0000644\0").copy(header, 100);
  Buffer.from("0000000\0").copy(header, 108);
  Buffer.from("0000000\0").copy(header, 116);
  Buffer.from(size.toString(8).padStart(11, "0") + "\0").copy(header, 124);
  Buffer.from(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0").copy(header, 136);
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from("ustar\0").copy(header, 257);
  Buffer.from("00").copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  Buffer.from(sum.toString(8).padStart(6, "0") + "\0 ").copy(header, 148);
  return header;
}

function makePaxTarEntry(fullUtf8Path, payloadBuf) {
  const recBody = `path=${fullUtf8Path}\n`;
  let len = Buffer.byteLength(recBody, "utf8") + 2;
  while (Buffer.byteLength(`${len} ${recBody}`, "utf8") !== len) {
    len = Buffer.byteLength(`${len} ${recBody}`, "utf8");
  }
  const paxData = Buffer.from(`${len} ${recBody}`, "utf8");
  const paxPad = Buffer.alloc((512 - (paxData.length % 512)) % 512, 0);
  const paxHeader = buildTarHeader("PaxHeader/entry", paxData.length, "x");

  const fileHeader = buildTarHeader("fallback.bin", payloadBuf.length, "0");
  const filePad = Buffer.alloc((512 - (payloadBuf.length % 512)) % 512, 0);
  return Buffer.concat([paxHeader, paxData, paxPad, fileHeader, payloadBuf, filePad]);
}

test("archive format detection covers all mainstream archive extensions", () => {
  assert.equal(getArchiveKind("pack.zip"), "zip");
  assert.equal(getArchiveKind("comic.cbz"), "zip");
  assert.equal(getArchiveKind("pack.tar"), "tar");
  assert.equal(getArchiveKind("bundle.tar.gz"), "libarchive");
  assert.equal(getArchiveKind("bundle.tgz"), "libarchive");
  assert.equal(getArchiveKind("bundle.tar.bz2"), "libarchive");
  assert.equal(getArchiveKind("bundle.tar.xz"), "libarchive");
  assert.equal(getArchiveKind("bundle.tar.zst"), "libarchive");
  assert.equal(getArchiveKind("archive.7z"), "libarchive");
  assert.equal(getArchiveKind("archive.rar"), "libarchive");
  assert.equal(getArchiveKind("manga.cbr"), "libarchive");
  assert.equal(getArchiveKind("disc.iso"), "libarchive");
  assert.equal(getArchiveKind("photo.png"), null);

  assert.equal(isRangeArchiveFilename("pack.zip"), true);
  assert.equal(isRangeArchiveFilename("pack.tar"), true);
  assert.equal(isRangeArchiveFilename("archive.7z"), false);
  assert.equal(isArchiveFilename("archive.rar"), true);
});

test("openRemoteTar walks PAX UTF-8 headers over HTTP Range without downloading skipped payloads", async () => {
  const skippedBig = randomBytes(900 * 1024); // 900 KiB entry we won't extract
  const targetImg = randomBytes(120 * 1024); // 120 KiB Chinese-named image
  const tarBuf = Buffer.concat([
    makePaxTarEntry("galgame/big_unused.bin", skippedBig),
    makePaxTarEntry("galgame/角色立绘/立绘_01.png", targetImg),
    Buffer.alloc(1024, 0), // TAR EOF trailer
  ]);

  let headCalls = 0;
  const { server, baseUrl } = await startServer((req, res) => {
    if (req.method === "HEAD") {
      headCalls += 1;
      res.writeHead(403);
      res.end();
      return;
    }
    const range = req.headers.range;
    assert.ok(range && range.startsWith("bytes="));
    const [s, e] = range.slice(6).split("-").map(Number);
    const end = Math.min(tarBuf.length - 1, e);
    const slice = tarBuf.subarray(s, end + 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${s}-${end}/${tarBuf.length}`,
      "Content-Length": String(slice.length),
    });
    res.end(slice);
  });

  try {
    const opened = await openRemoteTar({
      size: tarBuf.length,
      getUrl: async () => `${baseUrl}/pack.tar`,
    });

    assert.equal(headCalls, 0);
    assert.equal(opened.tree.fileCount, 2);
    assert.equal(opened.tree.imageCount, 1);
    assert.equal(opened.tree.defaultRootPath, "galgame");
    assert.equal(opened.tree.allImages[0].name, "立绘_01.png");
    assert.ok(
      opened.rangeReader.stats.bytesFetched < tarBuf.length * 0.65,
      `Expected Range tar scan to skip big payload, fetched ${opened.rangeReader.stats.bytesFetched}/${tarBuf.length}`
    );

    const blob = await opened.tree.allImages[0].extractBlob();
    const extracted = new Uint8Array(await blob.arrayBuffer());
    assert.equal(sha256(extracted), sha256(targetImg));
    await opened.close();
  } finally {
    await closeServer(server);
  }
});

test("openRemoteArchive dispatches .zip via Range with unified extractBlob()", async () => {
  const { zipBytes, img1 } = await createSampleZipBuffer();
  const { server, baseUrl } = await startServer((req, res) => {
    const range = req.headers.range;
    const [s, e] = range.slice(6).split("-").map(Number);
    const end = Math.min(zipBytes.length - 1, e);
    const slice = zipBytes.subarray(s, end + 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${s}-${end}/${zipBytes.length}`,
      "Content-Length": String(slice.length),
    });
    res.end(slice);
  });

  try {
    const opened = await openRemoteArchive({
      remotePath: "/test/sample.zip",
      size: zipBytes.length,
      getUrl: async () => `${baseUrl}/sample.zip`,
    });
    assert.equal(opened.kind, "zip");
    assert.equal(opened.mode, "range");
    const firstImg = opened.tree.allImages.find((i) => i.name === "img_2.png");
    const blob = await firstImg.extractBlob();
    assert.equal(sha256(new Uint8Array(await blob.arrayBuffer())), sha256(img1));
    await opened.close();
  } finally {
    await closeServer(server);
  }
});

test("JboxApiClient caches directory listings and honors forceRefresh", async () => {
  let dirRequests = 0;
  const { server, baseUrl } = await startServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/user/v1/space/1/personal") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 0,
          libraryId: "lib1",
          spaceId: "sp1",
          accessToken: "tok_cache",
          expiresIn: 7200,
        })
      );
      return;
    }
    if (req.method === "GET" && u.pathname.startsWith("/api/v1/directory/lib1/sp1")) {
      dirRequests += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: 0,
          totalNum: 1,
          contents: [{ name: `pic_${dirRequests}.png`, type: "file", size: 512 }],
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new JboxApiClient("dummy_token", { baseUrl });
    const first = await client.listDirectory("/photos");
    assert.equal(first.fromCache, false);
    assert.equal(dirRequests, 1);

    const second = await client.listDirectory("/photos");
    assert.equal(second.fromCache, true);
    assert.equal(dirRequests, 1, "Second call should hit in-memory TTL cache");

    const refreshed = await client.listDirectory("/photos", { forceRefresh: true });
    assert.equal(refreshed.fromCache, false);
    assert.equal(dirRequests, 2, "forceRefresh must bypass cache");
  } finally {
    await closeServer(server);
  }
});

test("PersistentMediaCache stores, retrieves, and evicts oldest entries by byte cap", async () => {
  // Lightweight in-memory CacheStorage mock for Node.js
  const store = new Map();
  const mockCache = {
    async match(k) {
      const val = store.get(k);
      return val ? val.clone() : undefined;
    },
    async put(k, res) {
      store.set(k, res.clone());
    },
    async delete(k) {
      return store.delete(k);
    },
  };
  const mockCaches = {
    async open() {
      return mockCache;
    },
    async delete() {
      store.clear();
      return true;
    },
  };

  assert.equal(
    buildMediaCacheKey({ path: "/a/1.png", size: 100, mtime: "2026" }),
    buildMediaCacheKey({ path: "/a/1.png", size: 100, mtime: "2026" })
  );

  const cache = new PersistentMediaCache({
    maxBytes: 250,
    maxItems: 10,
    maxSingleBytes: 200,
    cachesImpl: mockCaches,
  });

  const d1 = { path: "/a/1.png", size: 100, mtime: "t1" };
  const d2 = { path: "/a/2.png", size: 100, mtime: "t2" };
  const d3 = { path: "/a/3.png", size: 100, mtime: "t3" };

  await cache.putBlob(d1, new Blob([new Uint8Array(100).fill(1)], { type: "image/png" }));
  await cache.putBlob(d2, new Blob([new Uint8Array(100).fill(2)], { type: "image/png" }));
  assert.ok(await cache.getBlob(d1), "d1 should be cached");
  assert.ok(await cache.getBlob(d2), "d2 should be cached");

  // Adding d3 (100B) pushes total to 300B > 250B cap -> evicts oldest (d1)
  await cache.putBlob(d3, new Blob([new Uint8Array(100).fill(3)], { type: "image/png" }));
  assert.equal(await cache.getBlob(d1), null, "Oldest entry d1 should be evicted");
  assert.ok(await cache.getBlob(d2), "d2 should remain cached");
  assert.ok(await cache.getBlob(d3), "d3 should be cached");

  const stats = await cache.getStats();
  assert.equal(stats.count, 2);
  assert.equal(stats.totalBytes, 200);

  await cache.clear();
  const afterClear = await cache.getStats();
  assert.equal(afterClear.count, 0);
});


test("doc_viewer detects readable code/docs, native Jbox media, and builds pan.sjtu.edu.cn jump URLs", () => {
  assert.equal(isReadableDocFilename("README.md"), true);
  assert.equal(isReadableDocFilename("train.py"), true);
  assert.equal(isReadableDocFilename("main.c"), true);
  assert.equal(isReadableDocFilename("Makefile"), true);
  assert.equal(isReadableDocFilename("colab_transfer.ipynb"), true);
  assert.equal(isReadableDocFilename("archive.bin"), false);

  assert.equal(detectDocLanguage("notes.md").isMarkdown, true);
  assert.equal(detectDocLanguage("demo.ipynb").isNotebook, true);
  assert.equal(detectDocLanguage("kernel.cpp").id, "cpp");
  assert.equal(detectDocLanguage("config.yaml").id, "yaml");

  assert.equal(isJboxNativePreviewFilename("report.docx"), true);
  assert.equal(isJboxNativePreviewFilename("paper.pdf"), true);
  assert.equal(isJboxNativePreviewFilename("demo.mp4"), true);
  assert.equal(isJboxNativePreviewFilename("script.py"), false);
  assert.match(getJboxNativeActionLabel("slides.pptx"), /预览|编辑/);
  assert.match(getJboxNativeActionLabel("paper.pdf"), /阅读/);
  assert.match(getJboxNativeActionLabel("clip.mp4"), /播放/);

  const previewUrl = buildJboxNativePreviewUrl("/作业/实验报告.docx");
  const u = new URL(previewUrl);
  assert.equal(u.origin, "https://pan.sjtu.edu.cn");
  assert.equal(u.pathname, "/web/preview/media");
  assert.equal(u.searchParams.get("name"), "实验报告.docx");
  assert.equal(u.searchParams.get("path"), "作业");
  assert.equal(u.searchParams.get("from"), "personalSpace");

  assert.equal(buildJboxNativeDirUrl("/"), "https://pan.sjtu.edu.cn/web/desktop/personalSpace");
  const dirUrl = new URL(buildJboxNativeDirUrl("/课程/电子电路"));
  assert.equal(dirUrl.searchParams.get("path"), "课程/电子电路");
});

test("doc_viewer decodes UTF-8/GB18030, highlights code safely, and renders XSS-safe Markdown & ipynb", () => {
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好 Kotone", "utf8")]);
  const decUtf8 = decodeTextBuffer(utf8Bom);
  assert.equal(decUtf8.text, "你好 Kotone");
  assert.equal(decUtf8.encoding, "UTF-8 BOM");

  // GB18030 bytes for "中文" (0xD6 0xD0 0xCE 0xC4)
  const decGb = decodeTextBuffer(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]));
  assert.equal(decGb.text, "中文");
  assert.equal(decGb.encoding, "GB18030");

  // Syntax highlighter escapes raw HTML tags and marks keywords/comments/strings
  const pyHtml = highlightCodeToHtml('def hello():\n    # <script>alert(1)</script>\n    return "ok"\n', "python");
  assert.ok(!pyHtml.includes("<script>"), "Must escape HTML tags");
  assert.ok(pyHtml.includes('<span class="tok-kw">def</span>'));
  assert.ok(pyHtml.includes('<span class="tok-com"># &lt;script&gt;alert(1)&lt;/script&gt;</span>'));
  assert.ok(pyHtml.includes('<span class="tok-str">&quot;ok&quot;</span>'));

  const cHtml = highlightCodeToHtml('#include <stdio.h>\nint main() { return 0; }', "c");
  assert.ok(cHtml.includes('<span class="tok-macro">#include &lt;stdio.h&gt;</span>'));
  assert.ok(cHtml.includes('<span class="tok-kw">int</span>'));

  // Markdown renderer: headings, table, fenced code, task list, and javascript: XSS stripping
  const mdHtml = renderMarkdownToHtml(
    [
      "# 标题",
      "",
      "- [x] 完成",
      "",
      "| 列A | 列B |",
      "| --- | ---: |",
      "| 1 | 2 |",
      "",
      "[bad](javascript:alert(1)) [ok](https://example.com)",
      "",
      "```py",
      "x = 42",
      "```",
    ].join("\n")
  );
  assert.ok(mdHtml.includes("<h1>标题</h1>"));
  assert.ok(
    mdHtml.includes("<table>") &&
      mdHtml.includes('<th style="text-align:left">列A</th>') &&
      mdHtml.includes('<th style="text-align:right">列B</th>')
  );
  assert.ok(mdHtml.includes('type="checkbox" disabled checked'));
  assert.ok(!mdHtml.includes("javascript:alert"), "Must block javascript: URLs");
  assert.ok(mdHtml.includes('href="https://example.com/"'));
  assert.ok(mdHtml.includes('<span class="tok-num">42</span>'));

  // Jupyter .ipynb conversion
  const nbMd = formatIpynbToMarkdown(
    JSON.stringify({
      metadata: { kernelspec: { language: "python" } },
      cells: [
        { cell_type: "markdown", source: ["# Notebook Demo"] },
        {
          cell_type: "code",
          execution_count: 1,
          source: ["print(123)\n"],
          outputs: [{ text: ["123\n"] }],
        },
      ],
    })
  );
  assert.ok(nbMd.includes("# Notebook Demo"));
  assert.ok(nbMd.includes("```python\nprint(123)\n```"));
  assert.ok(nbMd.includes("123"));
});
