/**
 * PhotoSwipe v5 programmatic gallery controller with:
 * - Zero-clobber custom image loading (prevents PhotoSwipe's default contentLoadImage
 *   from overwriting img.src with empty string during ←/→ navigation)
 * - Instant display for images already previewed in the grid (reuses existing URLs safely)
 * - Full native zoom support (type="image" + isContentZoomable + wheelToZoom + +/-/0 keys & buttons)
 * - Monotonic clockwise rotation (90 -> 180 -> 270 -> 360...) with center-center transformOrigin
 *   and automatic 90°/270° viewport fit scaling
 * - Lazy async slide resolution + adjacent preloading + neighbor-safe LRU ObjectURL cache
 */

import PhotoSwipe from "../vendor/photoswipe/photoswipe.esm.js";
import { formatBytes } from "./jbox_api.js";

export class StreamGalleryController {
  constructor({ maxCachedUrls = 36, preloadOffsets = [1, -1, 2] } = {}) {
    this._maxCachedUrls = Math.max(8, maxCachedUrls);
    this._preloadOffsets = preloadOffsets;
    this._pswp = null;
    this._items = [];
    this._dataSource = [];
    this._cache = new Map(); // index -> { url, isObjectUrl, width, height, blob? }
    this._inflight = new Map(); // index -> Promise<entry>
    this._rotation = 0; // monotonic degrees (0, 90, 180, 270, 360...)
  }

  get isOpen() {
    return Boolean(this._pswp);
  }

  close() {
    if (this._pswp) {
      this._pswp.close();
    }
  }

  _clearCache() {
    for (const entry of this._cache.values()) {
      if (entry?.isObjectUrl && entry.url) {
        try {
          URL.revokeObjectURL(entry.url);
        } catch {
          // ignore
        }
      }
    }
    this._cache.clear();
    this._inflight.clear();
  }

  _putCache(index, entry) {
    if (this._cache.has(index)) {
      this._cache.delete(index);
    }
    this._cache.set(index, entry);

    const curr = this._pswp ? this._pswp.currIndex : -999;
    let guard = this._cache.size;
    while (this._cache.size > this._maxCachedUrls && guard-- > 0) {
      const oldestKey = this._cache.keys().next().value;
      // Never evict the current slide or its immediate neighbors held by PhotoSwipe
      if (Math.abs(oldestKey - curr) <= 3 && this._cache.size > 7) {
        const keepVal = this._cache.get(oldestKey);
        this._cache.delete(oldestKey);
        this._cache.set(oldestKey, keepVal);
        continue;
      }
      const evicted = this._cache.get(oldestKey);
      this._cache.delete(oldestKey);
      if (evicted?.isObjectUrl && evicted.url) {
        try {
          URL.revokeObjectURL(evicted.url);
        } catch {
          // ignore
        }
      }
    }
  }

  async _resolveItem(index) {
    if (index < 0 || index >= this._items.length) return null;

    if (this._cache.has(index)) {
      const cached = this._cache.get(index);
      this._cache.delete(index);
      this._cache.set(index, cached);
      return cached;
    }

    if (this._inflight.has(index)) {
      return this._inflight.get(index);
    }

    const item = this._items[index];
    const promise = (async () => {
      let url = item.initialUrl || null;
      let isObjectUrl = false;
      let blob = item.initialBlob || null;

      if (!url) {
        const loaded = await item.load();
        url = loaded.url;
        isObjectUrl = Boolean(loaded.isObjectUrl);
        blob = loaded.blob || null;
        if (!url && blob) {
          url = URL.createObjectURL(blob);
          isObjectUrl = true;
        }
      }

      if (!url) {
        throw new Error("未能获取图片预览地址");
      }

      const dims =
        Number(item.width) > 0 && Number(item.height) > 0 && item.initialUrl
          ? { width: Number(item.width), height: Number(item.height) }
          : await this._probeImageDimensions(url);

      const entry = {
        url,
        isObjectUrl,
        width: dims.width,
        height: dims.height,
        blob,
      };
      this._putCache(index, entry);

      const dsItem = this._dataSource[index];
      if (dsItem) {
        dsItem.src = url;
        dsItem.w = dims.width;
        dsItem.h = dims.height;
        dsItem.width = dims.width;
        dsItem.height = dims.height;
        dsItem._dimsResolved = true;
      }
      return entry;
    })().finally(() => {
      this._inflight.delete(index);
    });

    this._inflight.set(index, promise);
    return promise;
  }

  _probeImageDimensions(url) {
    return new Promise((resolve, reject) => {
      const probe = new Image();
      probe.decoding = "async";
      probe.onload = () => {
        resolve({
          width: probe.naturalWidth || 1200,
          height: probe.naturalHeight || 900,
        });
      };
      probe.onerror = () => {
        reject(new Error("图片解码失败或链接已失效"));
      };
      probe.src = url;
    });
  }

  _preloadAround(currIndex) {
    for (const offset of this._preloadOffsets) {
      const targetIdx = currIndex + offset;
      if (targetIdx >= 0 && targetIdx < this._items.length) {
        this._resolveItem(targetIdx).catch(() => {});
      }
    }
  }

  _resetSlideFitZoom(slide) {
    if (!slide || !slide.zoomLevels) return;
    try {
      slide.calculateSize();
      slide.updateContentSize(true);
      const targetZoom = slide.zoomLevels.initial || slide.zoomLevels.fit || 1;
      slide.currZoomLevel = targetZoom;
      slide.bounds?.update(targetZoom);
      slide.pan.x = slide.bounds?.center?.x ?? 0;
      slide.pan.y = slide.bounds?.center?.y ?? 0;
      slide.applyCurrentZoomPan();
    } catch {
      // ignore if slide is already destroyed
    }
  }

  _zoomByStep(factor) {
    const slide = this._pswp?.currSlide;
    if (!slide || !slide.zoomLevels) return;
    const minZ = Math.min(slide.zoomLevels.initial || 0.2, slide.zoomLevels.fit || 0.2, 0.25);
    const maxZ = slide.zoomLevels.max || 5;
    const nextZ = Math.max(minZ, Math.min(maxZ, slide.currZoomLevel * factor));
    const center = {
      x: (this._pswp.viewportSize?.x || window.innerWidth) / 2,
      y: (this._pswp.viewportSize?.y || window.innerHeight) / 2,
    };
    slide.zoomTo(nextZ, center, 180);
  }

  _resetZoomToFit() {
    const slide = this._pswp?.currSlide;
    if (!slide || !slide.zoomLevels) return;
    const targetZ = slide.zoomLevels.initial || slide.zoomLevels.fit || 1;
    const center = {
      x: (this._pswp.viewportSize?.x || window.innerWidth) / 2,
      y: (this._pswp.viewportSize?.y || window.innerHeight) / 2,
    };
    slide.zoomTo(targetZ, center, 180);
  }

  _applyRotation({ animate = true } = {}) {
    if (!this._pswp) return;
    const slide = this._pswp.currSlide;
    const img = slide?.content?.element;
    if (!img || img.tagName !== "IMG") return;

    img.style.transformOrigin = "center center";
    img.style.transition = animate ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";

    // When rotated 90° or 270°, compute fit scale so rotated image stays inside panArea without clipping
    let fitScale = 1;
    const isQuarterTurn = Math.abs(this._rotation % 180) === 90;
    if (isQuarterTurn && slide?.width && slide?.height && slide?.panAreaSize) {
      const dispW = slide.width * (slide.currZoomLevel || 1);
      const dispH = slide.height * (slide.currZoomLevel || 1);
      const availW = slide.panAreaSize.x || window.innerWidth - 40;
      const availH = slide.panAreaSize.y || window.innerHeight - 112;
      const baseZoom = slide.zoomLevels?.initial || slide.zoomLevels?.fit || 1;
      if ((slide.currZoomLevel || 1) <= baseZoom * 1.08 && dispW > 0 && dispH > 0) {
        fitScale = Math.min(1, availH / dispW, availW / dispH);
      }
    }

    if (this._rotation === 0) {
      img.style.transform = "";
    } else if (fitScale < 0.999) {
      img.style.transform = `rotate(${this._rotation}deg) scale(${fitScale.toFixed(4)})`;
    } else {
      img.style.transform = `rotate(${this._rotation}deg)`;
    }
  }

  async _downloadCurrent() {
    if (!this._pswp) return;
    const idx = this._pswp.currIndex;
    const item = this._items[idx];
    if (!item) return;

    if (typeof item.download === "function") {
      await item.download();
      return;
    }

    const entry = await this._resolveItem(idx);
    if (!entry?.url) return;

    const a = document.createElement("a");
    a.href = entry.url;
    a.download = item.name || `image_${idx + 1}`;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  open(items, startIndex = 0, { onClose = null } = {}) {
    if (!Array.isArray(items) || items.length === 0) return;

    if (this._pswp) {
      this._pswp.destroy();
      this._pswp = null;
    }
    this._clearCache();
    this._items = items;
    this._rotation = 0;

    const safeStart = Math.max(0, Math.min(startIndex, items.length - 1));
    this._dataSource = items.map((item, idx) => {
      const hasKnown = Number(item.width) > 0 && Number(item.height) > 0;
      const w = hasKnown ? Number(item.width) : 1200;
      const h = hasKnown ? Number(item.height) : 900;

      // Pre-seed cache immediately for images already previewed in the grid (0ms display on ←/→!)
      if (item.initialUrl && hasKnown) {
        this._cache.set(idx, {
          url: item.initialUrl,
          isObjectUrl: false, // owned by viewer's sessionThumbs, never revoked on gallery close
          width: w,
          height: h,
          blob: item.initialBlob || null,
        });
      }

      return {
        type: "image",
        src: item.initialUrl || "",
        w,
        h,
        width: w,
        height: h,
        alt: item.name || "",
        _idx: idx,
        _dimsResolved: hasKnown,
      };
    });

    const pswp = new PhotoSwipe({
      dataSource: this._dataSource,
      index: safeStart,
      bgOpacity: 0.95,
      wheelToZoom: true,
      loop: false,
      pinchToClose: false,
      closeOnVerticalDrag: false,
      preload: [1, 2],
      initialZoomLevel: "fit",
      secondaryZoomLevel: (zl) => Math.max((zl.fit || 1) * 2, 1.5),
      maxZoomLevel: (zl) => Math.max((zl.fit || 1) * 5, 5),
      paddingFn: () => ({ top: 58, bottom: 58, left: 20, right: 20 }),
    });

    // Guarantee zoom is always enabled for all non-error image slides
    pswp.addFilter("isContentZoomable", (_isZoomable, content) => content.state !== "error");

    // CRITICAL: Prevent PhotoSwipe's internal setDisplayedSize -> loadImage() from overwriting
    // img.src with "" (empty string) and firing false onError during ←/→ navigation!
    pswp.on("contentLoadImage", (e) => {
      e.preventDefault();
    });

    this._pswp = pswp;

    let refreshCaption = () => {};

    pswp.on("uiRegister", () => {
      pswp.ui.registerElement({
        name: "jbox-zoom-out-btn",
        ariaLabel: "缩小",
        title: "缩小 (-)",
        order: 5,
        isButton: true,
        html: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
        onClick: (ev, el) => {
          ev?.preventDefault?.();
          el?.blur?.();
          this._zoomByStep(1 / 1.35);
        },
      });

      pswp.ui.registerElement({
        name: "jbox-zoom-in-btn",
        ariaLabel: "放大",
        title: "放大 (+)",
        order: 6,
        isButton: true,
        html: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>`,
        onClick: (ev, el) => {
          ev?.preventDefault?.();
          el?.blur?.();
          this._zoomByStep(1.35);
        },
      });

      pswp.ui.registerElement({
        name: "jbox-rotate-btn",
        ariaLabel: "顺时针旋转 90°",
        title: "顺时针旋转 90° (R)",
        order: 7,
        isButton: true,
        html: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>`,
        onClick: (ev, el) => {
          ev?.preventDefault?.();
          el?.blur?.();
          this._rotation += 90;
          this._applyRotation({ animate: true });
        },
      });

      pswp.ui.registerElement({
        name: "jbox-download-btn",
        ariaLabel: "下载原图",
        title: "下载原图",
        order: 8,
        isButton: true,
        html: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
        onClick: (ev, el) => {
          ev?.preventDefault?.();
          el?.blur?.();
          this._downloadCurrent().catch((err) => {
            console.error("[JboxGallery] download failed:", err);
          });
        },
      });

      pswp.ui.registerElement({
        name: "jbox-caption",
        order: 9,
        isButton: false,
        appendTo: "root",
        html: "",
        onInit: (el, pswpInst) => {
          el.className = "pswp__jbox-caption";
          refreshCaption = () => {
            const idx = pswpInst.currIndex;
            const item = this._items[idx];
            if (!item) {
              el.innerHTML = "";
              return;
            }
            const metaParts = [];
            const cached = this._cache.get(idx);
            if (cached?.width && cached?.height) {
              metaParts.push(`${cached.width}×${cached.height}`);
            }
            const slide = pswpInst.currSlide;
            if (slide?.currZoomLevel) {
              metaParts.push(`${Math.round(slide.currZoomLevel * 100)}%`);
            }
            if (item.size) metaParts.push(formatBytes(item.size));

            el.innerHTML = "";
            const nameSpan = document.createElement("span");
            nameSpan.className = "pswp__jbox-cap-name";
            nameSpan.textContent = item.name;
            el.appendChild(nameSpan);

            if (metaParts.length) {
              const metaSpan = document.createElement("span");
              metaSpan.className = "pswp__jbox-cap-meta";
              metaSpan.textContent = `· ${metaParts.join(" · ")}`;
              el.appendChild(metaSpan);
            }

            const hintSpan = document.createElement("span");
            hintSpan.className = "pswp__jbox-cap-hint";
            hintSpan.textContent = "滚轮/+/- 缩放 · 0 还原 · R 旋转 · ←/→ 切换";
            el.appendChild(hintSpan);
          };
          pswpInst.on("change", refreshCaption);
          pswpInst.on("contentActivate", refreshCaption);
          pswpInst.on("zoomPanUpdate", () => {
            refreshCaption();
            if (this._rotation !== 0) {
              this._applyRotation({ animate: false });
            }
          });
          refreshCaption();
        },
      });
    });

    pswp.on("contentLoad", (e) => {
      const { content } = e;
      const idx = content.index;
      e.preventDefault();

      content.type = "image";

      const img = document.createElement("img");
      img.className = "pswp__img";
      img.alt = this._items[idx]?.name || "";
      img.decoding = "async";
      img.style.transformOrigin = "center center";

      const applyEntryToContent = (entry) => {
        content.data.src = entry.url;
        content.data.w = entry.width;
        content.data.h = entry.height;
        content.data.width = entry.width;
        content.data.height = entry.height;
        content.width = entry.width;
        content.height = entry.height;
        img.style.visibility = "";
        img.src = entry.url;
        content.onLoaded();
        if (content.slide) {
          content.slide.width = entry.width;
          content.slide.height = entry.height;
          this._resetSlideFitZoom(content.slide);
          if (this._pswp && this._pswp.currIndex === idx) {
            refreshCaption();
          }
        }
      };

      const cached = this._cache.get(idx);
      if (cached) {
        content.element = img;
        applyEntryToContent(cached);
        return;
      }

      img.style.visibility = "hidden";
      content.element = img;
      content.state = "loading";

      this._resolveItem(idx)
        .then((entry) => {
          if (!this._pswp || content.element !== img) return;
          applyEntryToContent(entry);
        })
        .catch((err) => {
          if (!this._pswp || content.element !== img) return;
          console.warn(`[JboxGallery] slide #${idx} failed:`, err);
          content.onError();
        });
    });

    pswp.on("contentAppend", (e) => {
      const { content } = e;
      if (content.element && !content.element.parentNode && content.slide?.container) {
        e.preventDefault();
        content.slide.container.appendChild(content.element);
        if (content.state === "loaded") {
          content.removePlaceholder?.();
        }
      }
    });

    pswp.on("change", () => {
      this._rotation = 0;
      this._applyRotation({ animate: false });
      this._preloadAround(pswp.currIndex);
    });

    const onKeyDown = (ev) => {
      if (ev.key === "r" || ev.key === "R") {
        ev.preventDefault();
        this._rotation += 90;
        this._applyRotation({ animate: true });
      } else if (ev.key === "+" || ev.key === "=") {
        ev.preventDefault();
        this._zoomByStep(1.35);
      } else if (ev.key === "-" || ev.key === "_") {
        ev.preventDefault();
        this._zoomByStep(1 / 1.35);
      } else if (ev.key === "0") {
        ev.preventDefault();
        this._resetZoomToFit();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    pswp.on("destroy", () => {
      window.removeEventListener("keydown", onKeyDown);
      this._pswp = null;
      this._dataSource = [];
      this._clearCache();
      if (typeof onClose === "function") {
        onClose();
      }
    });

    pswp.init();
    this._preloadAround(safeStart);
  }
}
