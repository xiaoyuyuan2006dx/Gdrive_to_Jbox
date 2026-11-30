/**
 * Bounded persistent local media cache backed by the browser Cache Storage API.
 *
 * Keyed by stable (remotePath, size, modificationTime) rather than expiring COS
 * presigned URLs, so cache hits survive COS signature rotation, overlay closes,
 * and full page refreshes.
 */

export const MEDIA_CACHE_NAME = "jbox-sp-media-cache-v1";
const META_INDEX_URL = "https://jbox-cache.local/__meta_index__";

export const DEFAULT_MAX_CACHE_BYTES = 250 * 1024 * 1024; // 250 MiB
export const DEFAULT_MAX_CACHE_ITEMS = 400;
export const DEFAULT_MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024; // skip >25 MiB single file

export function buildMediaCacheKey({ path, size = 0, mtime = "" }) {
  const params = new URLSearchParams({
    p: String(path || ""),
    s: String(Number(size) || 0),
    m: String(mtime || ""),
  });
  return `https://jbox-cache.local/media?${params.toString()}`;
}

export class PersistentMediaCache {
  constructor({
    cacheName = MEDIA_CACHE_NAME,
    maxBytes = DEFAULT_MAX_CACHE_BYTES,
    maxItems = DEFAULT_MAX_CACHE_ITEMS,
    maxSingleBytes = DEFAULT_MAX_SINGLE_FILE_BYTES,
    cachesImpl = typeof globalThis.caches !== "undefined" ? globalThis.caches : null,
  } = {}) {
    this._cacheName = cacheName;
    this._maxBytes = maxBytes;
    this._maxItems = maxItems;
    this._maxSingleBytes = maxSingleBytes;
    this._caches = cachesImpl;
    this._cachePromise = null;
    this._index = null; // Map<key, { size: number, ts: number }>
    this._indexLoaded = false;
    this._writeChain = Promise.resolve();
  }

  get isAvailable() {
    return Boolean(this._caches && typeof this._caches.open === "function");
  }

  async _open() {
    if (!this.isAvailable) return null;
    if (!this._cachePromise) {
      this._cachePromise = this._caches.open(this._cacheName);
    }
    return this._cachePromise;
  }

  async _ensureIndex() {
    if (this._indexLoaded && this._index) return this._index;
    this._index = new Map();
    const cache = await this._open();
    if (!cache) {
      this._indexLoaded = true;
      return this._index;
    }
    try {
      const res = await cache.match(META_INDEX_URL);
      if (res) {
        const arr = await res.json();
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item?.key && Number.isFinite(item.size)) {
              this._index.set(item.key, { size: item.size, ts: item.ts || 0 });
            }
          }
        }
      }
    } catch {
      // ignore corrupted index; will rebuild naturally
    }
    this._indexLoaded = true;
    return this._index;
  }

  async _saveIndex(cache) {
    if (!cache || !this._index) return;
    const arr = Array.from(this._index.entries()).map(([key, meta]) => ({
      key,
      size: meta.size,
      ts: meta.ts,
    }));
    try {
      await cache.put(
        META_INDEX_URL,
        new Response(JSON.stringify(arr), {
          headers: { "Content-Type": "application/json" },
        })
      );
    } catch {
      // ignore quota write failures on metadata
    }
  }

  async getBlob(descriptor) {
    if (!this.isAvailable) return null;
    const cache = await this._open();
    if (!cache) return null;
    const key = buildMediaCacheKey(descriptor);
    try {
      const res = await cache.match(key);
      if (!res) return null;
      const blob = await res.blob();
      // Touch LRU timestamp in memory
      const idx = await this._ensureIndex();
      if (idx.has(key)) {
        const entry = idx.get(key);
        idx.delete(key);
        idx.set(key, { size: entry.size || blob.size, ts: Date.now() });
      }
      return blob;
    } catch {
      return null;
    }
  }

  async putBlob(descriptor, blob) {
    if (!this.isAvailable || !blob || blob.size <= 0 || blob.size > this._maxSingleBytes) {
      return false;
    }
    const key = buildMediaCacheKey(descriptor);
    const task = this._writeChain.then(async () => {
      const cache = await this._open();
      if (!cache) return false;
      const idx = await this._ensureIndex();

      // Evict oldest entries until within both byte and item caps
      let totalBytes = 0;
      for (const meta of idx.values()) totalBytes += meta.size;
      if (idx.has(key)) {
        totalBytes -= idx.get(key).size;
        idx.delete(key);
      }

      while (
        idx.size > 0 &&
        (idx.size >= this._maxItems || totalBytes + blob.size > this._maxBytes)
      ) {
        const oldestKey = idx.keys().next().value;
        const oldestMeta = idx.get(oldestKey);
        idx.delete(oldestKey);
        totalBytes -= oldestMeta?.size || 0;
        try {
          await cache.delete(oldestKey);
        } catch {
          // ignore
        }
      }

      try {
        await cache.put(
          key,
          new Response(blob, {
            headers: {
              "Content-Type": blob.type || "application/octet-stream",
              "X-Jbox-Cached-At": String(Date.now()),
            },
          })
        );
        idx.set(key, { size: blob.size, ts: Date.now() });
        await this._saveIndex(cache);
        return true;
      } catch {
        return false;
      }
    });
    this._writeChain = task.catch(() => false);
    return task;
  }

  async getStats() {
    if (!this.isAvailable) return { count: 0, totalBytes: 0 };
    const idx = await this._ensureIndex();
    let totalBytes = 0;
    for (const meta of idx.values()) totalBytes += meta.size;
    return { count: idx.size, totalBytes };
  }

  async clear() {
    if (!this.isAvailable) return;
    this._index = new Map();
    this._indexLoaded = true;
    this._cachePromise = null;
    try {
      await this._caches.delete(this._cacheName);
    } catch {
      // ignore
    }
  }
}
