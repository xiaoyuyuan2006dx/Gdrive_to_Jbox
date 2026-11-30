# Vendored Open-Source Libraries

All third-party libraries in `jbox_extension/vendor/` are official prebuilt distribution bundles committed directly so end users can load the unpacked extension into Chrome/Edge with **zero build step and zero `npm install`**.

| Library | Version | License | Source | Files Included |
| :--- | :--- | :--- | :--- | :--- |
| [PhotoSwipe](https://photoswipe.com/) | `5.4.4` | MIT | `npm: photoswipe@5.4.4` | `photoswipe.esm.js`, `photoswipe-lightbox.esm.js`, `photoswipe.css`, `LICENSE` |
| [@zip.js/zip.js](https://gildas-lormeau.github.io/zip.js/) | `2.25.1` | BSD-3-Clause | `npm: @zip.js/zip.js@2.25.1` | `zip-core-external.min.js`, `zip-web-worker.js`, `LICENSE` |
| [libarchive.js](https://github.com/nika-begiashvili/libarchivejs) | `2.0.2` | MIT | `npm: libarchive.js@2.0.2` | `libarchive.js`, `worker-bundle.js`, `libarchive.wasm`, `LICENSE` |

## CSP & Manifest V3 Notes
- `@zip.js/zip.js` uses the `-external` ESM bundle configured with `useWebWorkers: false, useCompressionStream: true` (native browser `DecompressionStream`, zero `blob:` workers).
- `libarchive.js` runs in a real local file Web Worker (`worker-bundle.js`) using WebAssembly (`libarchive.wasm`) with zero `eval` / `new Function` / `blob:` URLs, enabled via MV3's standard `'wasm-unsafe-eval'` CSP directive.
- `PhotoSwipe v5` runs as native ES modules inside `viewer.html`.
