# dsh-paste-image

[![CI](https://github.com/pengtang1024/dsh-paste-image/actions/workflows/ci.yml/badge.svg)](https://github.com/pengtang1024/dsh-paste-image/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-paste-image.svg)](https://www.npmjs.com/package/dsh-paste-image)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![version](https://img.shields.io/badge/version-0.8.0-blue.svg)](CHANGELOG.md)

[简体中文](docs/DETAIL.zh.md) · [English](docs/DETAIL.en.md) · [Español](docs/DETAIL.es.md) · [Français](docs/DETAIL.fr.md) · [Deutsch](docs/DETAIL.de.md) · [Русский](docs/DETAIL.ru.md) · [Português](docs/DETAIL.pt.md)

Paste or drop almost any image into DeepSeek Harness — even when the clipboard says `image/xpm` or lies about the MIME type.

| Current version | Default output | Runtime dependencies | Node requirement |
| --------------- | -------------- | -------------------- | ---------------- |
| 0.8.0           | WebP           | None                 | ≥ 20             |

> 📌 **In one sentence:** bytes beat labels — sniff the real format, re-encode it in a whitelisted format (WebP by default) inside the renderer, then hand it back to the native attachment channel.

## Quick navigation

| What you want               | Where to go                                                                                                                             |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Understand the problem      | [Why this exists](#why-this-exists) · [How it works](#how-it-works) · [Supported formats](#supported-formats)                           |
| Install and use it          | [Install](#install) · [Verify it works](#verify-it-works) · [Configuration](#configuration)                                             |
| Dig into the details        | [Limitations](#limitations) · [Performance](#performance) · [Compatibility](#compatibility) · [Implementation](docs/en/how-it-works.md) |
| Troubleshoot and contribute | [Security and privacy](#security-and-privacy) · [Troubleshooting](docs/en/troubleshooting.md) · [Contributing](CONTRIBUTING.en.md)      |

## Why this exists

The DSH desktop client (Electron/Chromium) accepts exactly four attachment types: `image/png`, `image/jpeg`, `image/webp` and `image/gif`. Anything else is rejected with a red error:

> ⚠️ **Host message:** Only PNG, JPG, WebP and GIF are supported

That whitelist breaks two things that happen all the time on Linux:

- **Screenshots declared as XPM.** Some screenshot tools, notably on Ubuntu/Wayland, put the image on the clipboard with the type `image/xpm`. The pixels are fine; the label is not on the whitelist, so the paste is rejected.
- **BMP bytes wearing a PNG label.** Some applications hand over a BMP (or baseline TIFF) payload while declaring `image/png`. The declared type passes the whitelist check, the decoder later fails, and you get the same red error.

`dsh-paste-image` handles both cases inside the renderer: it looks at the actual bytes, decodes what the clipboard really contains (XPM, BMP/DIB, SVG and baseline TIFF), re-encodes it in the selected output format (WebP by default), and hands the result back to the normal attachment channel.

## How it works

```mermaid
flowchart LR
  A["paste / drop"] --> B["sniff the real bytes"]
  B --> C{"native format and declaration agrees?"}
  C -- yes --> D["pass through untouched"]
  C -- no --> E["decode -> canvas"]
  E --> F["re-encode (WebP by default)"]
  D --> G["synthetic drop rerouted into the composer"]
  F --> G
```

1. **Capture.** `install()` registers `paste` and `drop` listeners on `document` in the capture phase, so the plugin sees the event before the composer does.
2. **Sniff.** `handle()` reads the `File` objects from `clipboardData` or `dataTransfer`, and `sniff()` identifies the real format from magic bytes — not from the declared MIME type.
3. **Re-encode.** `normalize()` lets native files through untouched. Everything else is decoded (dedicated XPM, BMP/DIB and SVG paths, TIFF first through the browser with a `decodeTiff()` fallback, the browser's own codec for the rest), drawn onto a canvas capped at 4096 px on the longest side, and exported in the selected output format (WebP by default); the extension follows the actual encoded MIME (`.png`/`.jpg`/`.webp`).
4. **Reroute.** `handle()` dispatches a synthetic `drop` event carrying the new `File` on the appropriate composer card (the event target's card > the focused card > the first card that is neither `[inert]` nor `[hidden]`; it lets go when there is none), which is the same path a real drag-and-drop takes. A `__dshPasteImageRerouted` marker stops the plugin from intercepting its own event.

All of this is client-side. There is no host process, no clipboard polling and no network request.

## Supported formats

This table is the short version. The [format support reference](docs/en/formats.md) explains the decision pipeline, the full BMP variant grid, and what is intentionally out of scope.

| Format                       | Typical declared type | What happens                                                                                                                                                                         |
| ---------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PNG                          | `image/png`           | Passed through unchanged                                                                                                                                                             |
| JPEG / JFIF                  | `image/jpeg`          | Passed through unchanged                                                                                                                                                             |
| WebP                         | `image/webp`          | Passed through unchanged                                                                                                                                                             |
| GIF                          | `image/gif`           | Passed through unchanged                                                                                                                                                             |
| XPM (XPM3 text)              | `image/xpm`           | Decoded by `decodeXpm()`, re-encoded in the selected output format (WebP by default)                                                                                                 |
| BMP / DIB                    | `image/bmp`           | Browser decode first, `decodeBmp()` fallback: 1/4/8/16/24/32-bit, RLE4/RLE8, BITFIELDS, OS/2 headers and headerless DIBs                                                             |
| SVG                          | `image/svg+xml`       | Rasterised through an `<img>` element, re-encoded in the selected output format (WebP by default)                                                                                    |
| ICO / CUR                    | `image/x-icon`        | Browser decode first, then falls back to the largest PNG-compressed entry                                                                                                            |
| TIFF                         | `image/tiff`          | Browser decode first, `decodeTiff()` fallback: baseline TIFF (II/MM, first IFD, strips, uncompressed / PackBits / LZW, 8-bit grey / RGB / palette); other variants keep the original |
| AVIF                         | `image/avif`          | Decoded by Chromium, re-encoded in the selected output format (WebP by default)                                                                                                      |
| HEIC / HEIF, other `image/*` | `image/...`           | Detected by magic bytes; decoded only when the browser has the codec (Chromium does not decode HEIC), otherwise passed through                                                       |

Pass-through only happens when the magic bytes match one of the four native types **and** the declared type agrees. A file whose bytes are JPEG but which claims `image/png` is re-encoded in the selected output format (WebP by default), so the declared type can no longer lie. A native file with no declared type at all is re-wrapped with the sniffed type instead of being re-encoded, and common alias spellings (`image/jpg`, `image/x-png`, `image/x-bmp`, `image/x-xpixmap`, `image/svg+xml`, …) count as agreement.

A file is considered at all when its MIME type starts with `image/` or its name ends in `.png`, `.jpg`, `.jpeg`, `.jfif`, `.gif`, `.webp`, `.bmp`, `.dib`, `.tif`, `.tiff`, `.xpm`, `.avif`, `.ico`, `.cur`, `.svg`, `.heic` or `.heif`. Non-image files in the same paste are forwarded untouched.

## Install

```bash
dsh plugin --profile <profile> add dsh-paste-image
```

The package ships prebuilt — renderer bundle, host entry, loader patch, display metadata and multilingual documentation — so the install pulls it straight from the npm registry. You can also install straight from GitHub to bypass the registry:

```bash
dsh plugin --profile <profile> add github:pengtang1024/dsh-paste-image
```

For local development, point the profile at your checkout:

```bash
dsh plugin --profile <profile> add file:/absolute/path/to/dsh-paste-image
```

Replace `<profile>` with the profile your app actually runs.

> 🔄 **Reload the page after installing** (`Ctrl+R`, or `Cmd+R` on macOS): the client module is injected only when the renderer loads, so a freshly installed plugin intercepts nothing until you reload.

**Host requirements:** DSH must satisfy the `engines.dsh` range declared in the package (0.2.x from 0.2.0-rc.2 through 0.4.x; 0.4.0-rc.1 verified) and Node >= 20; per-release compatibility is declared in `dsh.compatibility.dshReleases`. On an unsupported DSH version the plugin is not loaded, and the plugin detail page says so.

## Verify it works

Run the repository checks first:

```bash
cd dsh-paste-image
npm test
npm run check
```

`npm test` runs the Node test suite: magic-byte sniffing, candidate detection, every BMP variant, baseline TIFF decoding, the conversion of BMP bytes declared as PNG, headerless DIBs, native pass-through, the settings page and its runtime settings, and the display metadata shipped for each language. `npm run check` syntax-checks `client.js` and `lib/index.js`.

Then check the real flow:

1. Reload the DSH window.
2. Take a screenshot with your usual tool and paste it into the composer, or drop an image file onto it.
3. The attachment appears. Open DevTools (`Ctrl+Shift+I`) → Console, switch the level to **Verbose**, and look for a line like:

```text
[dsh-paste-image] image/xpm -> image/webp 1440x900
```

If conversion fails, the plugin keeps the original file and logs `keep original (...)` instead.

## Configuration

The plugin's settings now live under **Settings → Paste any image**, which opens the full form directly. The original plugin-row entry still works too: **Settings → Plugins → dsh-paste-image → Configure**; the plugin row shows a one-line summary (enabled / disabled) that leads to the same form. Both entry points share the same settings, so changing one is enough. The defaults match the behaviour before this page existed:

| Field                | Default | Range / behaviour                                                                                                     |
| -------------------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| Enable plugin        | On      | When off, `handle()` returns immediately and paste/drop goes fully native (listeners stay, so re-enabling is instant) |
| Max files per paste  | 8       | 1–8; a larger batch is handed to the native path as a whole                                                           |
| Long-edge limit (px) | 4096    | 512–8192; applies only to converted images, native pass-through is not resized                                        |
| Output format        | WebP    | PNG / JPEG / WebP; the encoding used for converted output                                                             |
| Quality              | 0.92    | 0.1–1, applies to JPEG / WebP only; hidden while PNG is selected (lossless)                                           |
| Convert XPM          | On      | When off, `image/xpm` is not converted and goes to the native channel untouched                                       |
| Convert BMP / DIB    | On      | When off, BMP/DIB (including bytes that are BMP but declare PNG) pass through untouched                               |
| Convert SVG          | On      | When off, SVG is not rasterised and goes to the native channel untouched                                              |
| Convert ICO / CUR    | On      | When off, icons are not converted and go to the native channel untouched                                              |
| Log conversions      | On      | When off, the `[dsh-paste-image] ...` `console.debug` lines are not printed                                           |

> 💡 **How changes take effect:** every control saves and applies immediately — there is no Save button, and settings stay in this browser. **Restore defaults** asks for a second click, then writes the table’s defaults back at once. Number inputs are rounded and clamped to their range on blur or Enter (clearing a field does not overwrite the stored value with 0).

The form is grouped as “Output format & quality / Count & limits / Advanced”: format is a PNG / JPEG / WebP segmented control, quality is a 0.1–1 slider (replaced by a lossless note for PNG), number inputs show their ranges beside them, and “Advanced” is collapsed by default and opens automatically with a “Customized” badge whenever an advanced option differs from its default.

WebP is the default output: it keeps transparency while staying small. PNG is lossless; JPEG produces smaller files but composites transparent pixels onto white before encoding. When the browser cannot encode the selected format, the plugin falls back to the type it actually produced, and to PNG when that type is unrecognised — the format table above still describes the default WebP output unless you switch formats.

How much you actually save depends on the image content (q=0.92, sizes in KB, 1 KB = 1000 B):

| Content          | Dimensions | PNG    | JPEG                        | WebP  |
| ---------------- | ---------- | ------ | --------------------------- | ----- |
| UI screenshot    | 1440×900   | 69.7   | 103.6                       | 33.9  |
| Photo            | 1600×1200  | 3535.3 | 649.3                       | 628.0 |
| Transparent logo | 512×512    | 349.1  | 25.8 (white bg, alpha lost) | 56.6  |
| Pixel art        | 256×256    | 4.1    | 2.9                         | 2.9   |

JPEG/WebP shrink photos by about 82%, while UI screenshots and pixel art are often smaller as PNG; never pick JPEG when you need transparency. Environment, method, timings and the q=0.8 comparison are in the [full measurements](docs/en/output-formats.md).

Settings live only in this browser, under the `localStorage` key `dsh-paste-image.settings.v1`: nothing is uploaded, nothing is written to the host, and nothing syncs across browsers or profiles. In private mode or when `localStorage` is unavailable they fall back to memory and return to the defaults after a reload. Changes apply immediately — no reload needed, and the next paste uses them. When another tab of the same browser changes settings, this page syncs through the `storage` event and later pastes use the new values.

## Limitations

- **XPM:** XPM3 text format only. The parser reads the `c` colour key; other keys such as `m`, `g` and `s` are ignored. Colours are resolved by the browser's CSS parser, so palette names that are not valid CSS colours, such as the multi-word `light gray`, fall back to opaque black.
- **BMP:** 1/4/8/16/24/32-bit, `BI_RGB`, `BI_RLE8`, `BI_RLE4`, `BI_BITFIELDS` and `BI_ALPHABITFIELDS`, with core, extended, V4/V5 or OS/2 headers — plus headerless DIBs. 2-bit and 64-bit-per-pixel variants are not supported. For 32-bit files without a declared alpha mask, an all-zero alpha channel is treated as opaque instead of producing a fully transparent PNG.
- **TIFF:** the built-in `decodeTiff()` decodes baseline TIFF only: II/MM byte order, first IFD only, strips (no tiles), uncompressed / PackBits / LZW, 8-bit grey (WhiteIsZero / BlackIsZero) / RGB / palette, SamplesPerPixel 1 or 3, PlanarConfiguration=1 and Orientation=1/default. 16-bit, CMYK, tiles, alpha/4-sample and other compression, orientation or sample counts are rejected and the original is kept (the host rejects it as before).
- **Other codecs:** SVG is rasterised in-house; ICO/CUR fall back to PNG-compressed entries; AVIF relies on the browser decoder. HEIC is detected but Chromium ships no codec for it, so the original is passed through and the host rejects it as before. No third-party decoder is bundled.
- **Size:** converted images are scaled down to at most 4096 px on the longest side by default; adjust it under [Configuration](#configuration). Native files passed through untouched are not resized.
- **File count:** one paste or drop may contain at most 8 files by default; adjust it under [Configuration](#configuration). Larger batches are left entirely to the native path.
- **Flattening:** a converted image becomes a single still frame (WebP by default). Animation, EXIF metadata and embedded colour profiles are not preserved.
- **Scope:** only the `paste` and `drop` paths are covered. The file picker and other insertion paths keep their native behaviour.

## Performance

Version 0.3.1 optimises the hot paths; the numbers come from `bench/bench.mjs` on the same machine under Node 24:

| Case                             | 0.3.0                                            | 0.3.1                                          |
| -------------------------------- | ------------------------------------------------ | ---------------------------------------------- |
| Native PNG pass-through (20 MiB) | 3.803–3.929 ms/op; 20,971,520 bytes read in full | 0.0038–0.0063 ms/op; 0 bytes read in full      |
| XPM decode (512×512, 64 colours) | 4.712–4.837 ms/op                                | 3.35–3.95 ms/op (~-24%, observed -18% to -29%) |
| BMP→PNG conversion (1024×1024)   | ~3.9–4.0 ms/op                                   | ~3.9–4.0 ms/op, unchanged                      |
| `decodeBmp` (24/32-bit, RLE8)    | —                                                | unchanged within run-to-run noise              |

`normalize()` now reads at most a 1 KiB header through `file.slice()` to sniff the type; when the sniffed type is native (PNG/JPEG/WebP/GIF) and the declared MIME agrees, it returns without ever pulling the whole file into memory. It only falls back to a full `arrayBuffer()` read when the bytes need re-typing (empty declaration) or an actual conversion. `resolveColor()` reuses one 1×1 canvas, and XPM uses a character-code map instead of a per-pixel `row.slice()` when the code is a single character. The BMP decoder and the conversion path are untouched.

The optimisation stays inside the synchronous renderer code: no new worker, no network request, and no change to when the plugin runs. Reproduce the numbers with `npm run bench` (or `npm run bench -- --quick`); the recorded figures are reference values, not CI thresholds.

## Compatibility

The plugin targets the renderer APIs modern Chromium/Electron provides: `File`/`Blob`, `TextDecoder`, `createImageBitmap`, `canvas.toBlob`, `DataTransfer`/`DragEvent`, and `addEventListener` with a `signal`. On that baseline four cases degrade explicitly, so a missing API never disables the plugin outright or swallows a native event:

| Missing capability           | Fallback                                                                                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AbortController`            | `install()` registers listeners without a `signal`, and the disposer removes them with `removeEventListener`                                                                                       |
| `canvas.toBlob`              | `encodeCanvas()` falls back to `toDataURL()` plus base64→`Blob` decoding                                                                                                                           |
| `DataTransfer` / `DragEvent` | `handle()` returns before claiming the event or calling `preventDefault()`, so the browser's native paste/drop path is untouched                                                                   |
| `[data-composer-card]`       | `handle()` picks the event target's card > the focused card > the first available card; when there is none it returns without claiming or calling `preventDefault()`, so native paste stays intact |

File-like objects without `slice()`/`size` cannot read just a header and fall back to the original full-read path. CI runs the full suite on Node 20, 22 and 24 plus a `bench/bench.mjs --quick` smoke job. The tests cover headerless DIBs, 1/4/8/16/24/32-bit BMP, RLE4/RLE8, BITFIELDS, OS/2 core headers, baseline TIFF decoding, TIFF/HEIC/AVIF sniffing, MIME aliases, BMP bytes declared as PNG, the 8-file limit, non-image pass-through, the four fallbacks above, and the settings page's registration contract and behaviour. Per-format platform differences and browser codec dependencies are in [format support](docs/en/formats.md).

## Security and privacy

- Everything runs in the renderer. The plugin makes no network requests, uploads nothing and stores nothing.
- There is no background process, no clipboard polling and no change to DSH host code.
- Image bytes are read only from the paste or drop event, decoded locally, and handed back to the same window.
- The decoders are small, but they do process untrusted input. If you find a crash or a parsing bug, see [SECURITY.md](SECURITY.en.md).

## Languages

The plugin ships display metadata for every language the DSH interface supports — English, Simplified Chinese, Spanish, French, German, Russian and Portuguese. Each `locale/<language>.json` carries the localized title and description, and points its detail page at the matching README in this repository, so Plugin Manager and its detail page speak the same language as the app.

**Simplified Chinese is the source language.** `README.md`, the pages under `docs/`, and `CONTRIBUTING.md`, `CHANGELOG.md` and `SECURITY.md` are written in Chinese; this page and `docs/en/` mirror them. Translations are source files next to the code, not generated text. The test suite checks that every advertised language has a locale file, a detail document, and links to the other READMEs. To fix or add a translation, see [Contributing](CONTRIBUTING.en.md#translations).

## Documentation

- [Implementation details](docs/en/how-it-works.md) — event flow, decoder internals and a function-by-function code map.
- [Format support](docs/en/formats.md) — decision pipeline, format matrix, BMP variants and the checklist for adding a format.
- [Output format measurements](docs/en/output-formats.md) — PNG / JPEG / WebP sizes and encode times, broken down by content type.
- [Troubleshooting](docs/en/troubleshooting.md) — common failures and how to read the logs.
- [Releasing](docs/en/releasing.md) — version policy and the maintainer release checklist.

## Community

- [Contributing](CONTRIBUTING.en.md) — setup, tests, style, translations and what a format contribution needs.
- [Code of Conduct](CODE_OF_CONDUCT.md) — Contributor Covenant 2.1.
- [Security policy](SECURITY.en.md) — private reporting, scope and supported versions.
- [Changelog](CHANGELOG.en.md) and [releases](https://github.com/pengtang1024/dsh-paste-image/releases) — what changed and why.
- [Issues](https://github.com/pengtang1024/dsh-paste-image/issues) — bug reports and format requests.

## License

MIT © 2026 pengtang1024. See [LICENSE](LICENSE).

## Support this project

If this plugin has made your day-to-day work easier, consider giving [dsh-paste-image](https://github.com/pengtang1024/dsh-paste-image) a star ⭐. That little click goes a long way toward keeping me motivated to maintain it.
