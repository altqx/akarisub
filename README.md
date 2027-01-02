<h1 align="center">
  AkariSub
</h1>
<p align="center">
  JavaScript SSA/ASS Subtitle Renderer.
</p>

> **Note:** This is a fork of [ThaUnknown's JASSUB](https://github.com/ThaUnknown/jassub) legacy version with hyper optimizations, intelligent caching, and many quality-of-life improvements.

AkariSub is a JS wrapper for <a href="https://github.com/libass/libass">libass</a>, which renders <a href="https://en.wikipedia.org/wiki/SubStation_Alpha">SSA/ASS subtitles</a> directly in your browser. It uses Emscripten to compile libass' C++ code to WASM.

## Features

- Supports most SSA/ASS features (everything libass supports)
- Supports all OpenType, TrueType and WOFF fonts, as well as embedded fonts
- Supports anamorphic videos [(on browsers which support it)](https://caniuse.com/mdn-api_htmlvideoelement_requestvideoframecallback)
- Supports different video color spaces, including HDR / wide-gamut overlay [(on browsers which support it)](https://caniuse.com/mdn-api_videocolorspace)
- Capable of using local fonts [(on browsers which support it)](https://caniuse.com/mdn-api_window_querylocalfonts)
- Works fast (all the heavy lifting is done by WebAssembly)
- Is fully threaded (worker plus optional WASM pthreads on isolated pages)
- Is asynchronous (renders when available, not in order of execution)
- Benefits from hardware acceleration (uses hardware accelerated canvas API's)
- Doesn't manipulate the DOM to render subtitles
- Easy to use - just connect it to video element
- Optional WebCodecs `VideoFrame` clock for custom players and editors
- Streaming / live tracks: append ASS fragments, Matroska packets, or events without reloading the file
- Font subset lazy loading: fetch only the unicode-range slices the current script needs (CJK fonts in particular)

### Fork Enhancements

- **GPU Rendering** - Hardware-accelerated rendering with an automatic fallback chain: WebGPU [(on browsers which support it)](https://caniuse.com/webgpu) → WebGL2 → Canvas2D (rejecting software/fallback WebGPU adapters so browsers fall through to hardware WebGL2)
- **Hyper Optimizations** - End-to-end performance overhaul across TypeScript, Worker IPC, WebGPU/WebGL2/Canvas2D compositors, WASM SIMD128 kernels, and our [`altqx/libass`](https://github.com/altqx/libass) fork
- **Proper Fontconfig Implementation** - Immutable per-font MEMFS subdirectories, batch-coalesced reloads, and multiple fallback fonts supported
- **Encrypted Subtitles** - optionally load AES-GCM encrypted subtitle payloads that are decrypted inside the worker, so plaintext never touches the main thread
- **Statistics Reporting** - Built-in statistics and performance metrics for debugging and monitoring
- **Atomic Track Switching** - `preloadTrack()` / `activatePreloadedTrack()` load a second language track and its fonts before swapping, so the last frame stays visible
- **Streaming / live tracks** - `initStreamingTrack()` plus `appendSubtitleData()` / `appendSubtitleChunk()` accept HLS fragments and Matroska packets without a full file, backed by O(1) cue indexing and O(1) prefix pruning
- **Font subset lazy loading** - `availableFonts` can list unicode-range slices so CJK (and other) glyph files load only when the track needs them, matched via a single-pass `CodepointIndex`
- **Cue Callbacks** - `onCueEnter`, `onCueExit`, `onRender`, `onRendererChange`, and `onPerformanceWarning` for overlays and analytics without polling `getEvents()`
- **TypeScript Support** - Full TypeScript definitions and type safety
- **HDR / Wide Color Gamut** - Matches Display P3 / Rec.2020 canvases and PQ/HLG video, with GPU shader and worker dirty-rect YCbCr conversion
- **WASM SIMD + persistent pthreads** - ~2.0 MB `akarisub.wasm` with SIMD128 kernels; optional ~2.2 MB `akarisub-mt.wasm` renders whole libass events in parallel, and blends in row bands, on up to 8 threads (one less than the CPU has) on `crossOriginIsolated` pages
- **Updated Dependencies** - All dependencies updated, including our [`altqx/libass`](https://github.com/altqx/libass) fork rebased onto upstream `92538c3`

## Compared with JASSUB

AkariSub v2.1.0 and JASSUB 2.5.43, both with default settings on a `crossOriginIsolated` page. Chrome on a 20-thread Xeon E5-2695 v4 with an RTX 2070 SUPER, 60 fps video, median of 3 to 5 runs. WebGPU was off, as headless Chrome does not present it, so AkariSub used its WebGL2 fallback.

**Delay** is the time from the callback of a video frame until its subtitles are drawn. AkariSub renders ahead and draws in the same callback.

| Playback at 1080p | Delay: JASSUB | Delay: AkariSub | CPU: JASSUB | CPU: AkariSub | Memory: JASSUB | Memory: AkariSub |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Dialogue | `0.3 ms` | **`0 ms`** | `48%` | `48%` | `342 MB` | **`320 MB`** |
| Karaoke | `0.8 ms` | **`0 ms`** | **`52%`** | `62%` | `344 MB` | **`318 MB`** |
| New line every 10 ms | `1.6 ms` | **`0 ms`** | **`67%`** | `94%` | **`375 MB`** | `391 MB` |
| Large animated blur | `3.2 ms` | **`0 ms`** | **`68%`** | `111%` | `489 MB` | `494 MB` |
| Animated signs | `6.1 ms` | **`0 ms`** | **`166%`** | `188%` | **`469 MB`** | `528 MB` |
| Tracked signs with blur and clips | `7.4 ms` | **`0 ms`** | **`181%`** | `278%` | **`502 MB`** | `593 MB` |
| Karaoke typesetting, 670 masks per frame | `11.0 ms` | **`0 ms`** | **`355%`** | `404%` | **`467 MB`** | `517 MB` |

CPU is that of the page with its workers, where 100% is one thread. Both libraries showed 99 to 100% of the frames in time for the next one.

| Other | JASSUB | AkariSub |
| --- | ---: | ---: |
| `getEvents()`, 50,000 events | `425 ms` | **`18 ms`** |
| `getEvents()`, 400 events | `3.5 ms` | **`0.5 ms`** |
| `setTrack()`, 50,000 events | `133 ms` | **`41 ms`** |
| `setTrack()`, 5.9 MB of typesetting | `85 ms` | **`30 ms`** |
| `createEvent()` × 200 | `9.4 ms` | **`3.8 ms`** |
| Redraw an unchanged frame of 400 signs in the engine | `2.4 ms` | **`0 ms`** |
| Raw engine on animated signs, mean per frame | `2.3 ms` | **`2.0 ms`** |
| Raw engine on tracked signs, mean per frame | **`2.3 ms`** | `2.6 ms` |
| First subtitle on screen after loading | **`350 ms`** | `404 ms` |
| Scripts, WASM and default font, uncompressed | **`1.7 MB`** | `2.6 MB` |

**Where JASSUB is better:** it uses less CPU on animated scripts, as it blends on the GPU, and is smaller and starts sooner. With 4K typesetting that fills the screen and changes every frame, it showed 88% of the frames and AkariSub 36%: uploading such frames keeps the page busy. `maxRenderHeight: 1080` avoids that.

## Performance Highlights (v2.1.0)

Same machine and setup:

| | v2.0.3 | v2.1.0 |
| --- | ---: | ---: |
| Delay, tracked signs / karaoke typesetting | `11.0 ms` / `11.9 ms` | **`0 ms`** / **`0 ms`** |
| Memory, tracked signs at 1080p / 4K | `845 MB` / `1,077 MB` | **`593 MB`** / **`780 MB`** |
| First frame of 400 signs, rendered and blended (`-mt`) | `107 ms` | **`34 ms`** |
| First frame of 500 events in 6 fonts (`-mt`) | `52 ms` | **`28 ms`** |
| Animated signs, rendered and blended (`-mt`) | `4.5 ms` | **`3.2 ms`** |
| `setTrack()`, 5.9 MB of typesetting | `101 ms` | **`30 ms`** |
| WASM binary size (`akarisub.wasm` / `akarisub-mt.wasm`) | `2.84 MB` / `2.99 MB` | **`2.02 MB`** / **`2.15 MB`** |

## Performance Highlights (v2.0.0)

Measured in real Chromium 159 (WebGPU/WebGL2 HW + `--disable-gpu` SW) and Emscripten WASM SIMD128 (`-O3 -flto -msimd128`), comparing v2.0.0 against v1.1.7 with verified pixel parity:

| Area & Workload | Before (v1.1.7) | After (v2.0.0) | Improvement |
| --- | ---: | ---: | ---: |
| **WASM binary size (`akarisub.wasm` / `akarisub-mt.wasm`)** | `3.47 MB` / `3.52 MB` | **`2.65 MB` / `2.69 MB`** | **-23.7% / -23.4% (-821 KiB)**, 1.54× faster cold compile |
| **Main-thread DOM:** `_activateBaseCanvas()` × 240 (15k-node DOM) | `7,306 ms` (`240` RecalcStyles) | **`0.30 ms` (`0` RecalcStyles)** | **24,354× faster** (eliminated per-frame `getAnimations()`) |
| **Prepared frames (4K WebGPU):** `frameTimeline` + `framePrefetch: 2` | `477.1 ms` | **`0.041 ms`** (`bitmaprenderer`) | **11,781× faster** (10.7×–11.5× in SW Canvas2D) |
| **Worker→Main IPC:** 1080p / 4K `ArrayBuffer` transfer (ping-pong pool) | `3.91 ms` / `16.31 ms` | **`0.30 ms` / `1.62 ms`** | **10.1×–14.0× faster** (5.3×–7.9× on `-mt` SAB) |
| **Worker raw-ASS GPU on `<video>`:** 4K simple / fade / dense | `32.7` / `58.8` / `54.0 ms/f` | **`0.20` / `0.80` / `4.24 ms/f`** | **12.8×–161.7× faster** (`0.00 ms` main thread) |
| **GPU startup & VRAM:** `createTextureArray(4K)` / `WebGL2 setCanvas` | `137.0 ms` / `213.1 ms` | **`0.105 ms` / `3.5 ms`** | **1,305× / 60.9× faster**, up to **58× less VRAM** |
| **Canvas2D YCbCr mismatch (BT.601→BT.709):** 4K / 1080p offscreen | `84.1 ms` / `23.4 ms` (`hybrid`) | **`4.1 ms` / `1.5 ms`** (worker dirty-rect) | **15.6×–20.5× faster** (12.7×–12.8× SW) |
| **Canvas2D direct `putImageData` (4K SW):** dirty-rect clear | `1.69 ms` | **`0.145 ms`** | **11.7× faster** (18.5× on `blendMode: 'js'`) |
| **WASM render core:** 4K sparse signs (`adaptiveBlendLayouts` default) | `7.57–12.99 ms` (`16–28 MB`) | **`0.63–0.87 ms` (`0.63–0.75 MB`)** | **11×–15× faster**, **26×–38× less memory** |
| **WASM static-frame skip:** 2,000 static events (`renderRaw`/`Atlas`) | `1.69 ms/f` | **`0.00008–0.00009 ms/f`** | **12,500×–25,000× faster** (bit-exact) |
| **WASM MT 4-thread (`akarisub-mt.wasm`):** heavy blur+clip / 4K blend | `8.91 ms` / `4.67 ms` | **`3.54 ms` / `0.55 ms`** | **2.52× / 8.53× faster**, -16.7% peak WASM heap |
| **Network & startup:** 20 MiB sub @ 200ms RTT / 5-asset cold waterfall | `8,460 ms` (80 req) / `4,011 ms` | **`251 ms` (1 req) / `503 ms`** | **33.8× / 8.0× faster** (+ RFC 9110 mid-stream resume) |
| **Font loading:** 50–100 WOFF2 slices (immutable subdirs + coalescing) | `5,421–5,555 ms` | **`199.5–328.5 ms`** | **16.9×–27.2× total** (**78×–158×** reload) |
| **Font-subset scan:** 10 MB CJK + 120 `unicodeRange` subsets / 4.5k `\fn` | `45,787 ms` / `1,703 ms` | **`17.7–26.5 ms` / `0.98 ms`** | **1,730×–2,587× faster** |
| **Cue index & streaming:** 10k `createEvent` / 250k empty-gap frames | `755 ms` / `261 ms` | **`42.3 ms` / `22.0 ms`** | **17.8× / 11.9× E2E** (`717×–1,610×` index lookup) |
| **Bulk `getEvents()` & `[Fonts]`:** 50k–200k events / 20 MiB `[Fonts]` | `179–439 ms` / `471 ms` | **`12–36 ms` / `42.9 ms`** | **12.2×–14.9× / 11.0× faster** (`181×` `fixPlayRes`) |
| **Scheduling & resize:** 100 paused seeks / 60 Hz resize storm | `1,141 ms` / `96.8%` discarded | **`31 ms` / `0%` discarded** | **36.8× faster seeks / 9.8× fewer resize renders** |
| **Bundled `altqx/libass` (merged `e575286`):** caches, atlas, fonts, culling | pre-v2.0 fork | **13×–487× across workloads** | See [altqx/libass README](https://github.com/altqx/libass#about-this-fork) |

## Installation

```bash
npm install akarisub
# or
bun add akarisub
```

For JSR:

```bash
deno add jsr:@altq/akarisub
```

## Usage

In most bundler-based projects, no manual worker setup is required. AkariSub resolves the WASM glue and binary relative to the package module URL, so bundlers such as Vite, webpack, and Rollup can emit the assets automatically.

```js
import AkariSub from 'akarisub'

const renderer = new AkariSub({
  video: document.querySelector('video'),
  subUrl: './tracks/sub.ass'
})
```

If your app serves package files in a way that does not expose those emitted assets to the browser, you can still provide the public fallback by copying the WASM file and its JS glue to `/akarisub/`:

```bash
mkdir -p public/akarisub
cp node_modules/akarisub/pkg/akarisub.wasm node_modules/akarisub/pkg/akarisub.js public/akarisub/
```

The worker is created from the package module URL. `workerUrl`, `wasmUrl`, and `glueUrl` remain in the option type for overrides and do not need to be set in bundler-based apps.

## Using only with canvas

You're also able to use it without any video. However, that requires you to set the time the subtitles should render at yourself. Disable `onDemandRender` (it relies on video frame callbacks) and drive the clock manually:

```js
import AkariSub from 'akarisub'

const renderer = new AkariSub({
  canvas: document.querySelector('canvas'),
  subUrl: './tracks/sub.ass',
  onDemandRender: false
})

// setCurrentTime(isPaused?, currentTime?, rate?)
renderer.setCurrentTime(true, 15)
```

Custom canvases stay on the main thread by default. Set both `offscreenRender: true` and `rawAssImageGpu: true` (or just `rawAssImageGpu: true` on `<video>` when `frameTimeline` is not active) to opt into worker WebGL2 raw-mask composition with zero main-thread frame work and vertex-shader YCbCr color conversion. Add `rawAssImageWebGPU: true` to compose with worker WebGPU instead; it falls back to WebGL2 when the worker has no hardware WebGPU adapter. A lost worker WebGPU device is replaced automatically. If that keeps failing, an overlay canvas that AkariSub created is swapped for a new one drawn with WebGL2, but a caller-owned canvas cannot take another context and stays blank: listen for the `renderer-recovery` performance warning, or check `getStats().workerRendererLost`.

### Timing semantics

AkariSub sends libass an integer millisecond timestamp. Fractional media times are floored to the current millisecond, matching libass's `Start <= now < Start + Duration` event boundaries. `timeOffset` and `renderAhead` are measured in seconds.

By default, `adaptiveTiming` predicts the media time at which a completed canvas paint will become visible, compensating bounded rendering and delivery latency. Pause and seek frames always use the exact media timestamp. Set `adaptiveTiming: false` when deterministic frame sampling is more important than compensating live presentation latency.

For frame-locked VOD playback, provide the encoded video's presentation timestamps in seconds. AkariSub prepares a small window of full subtitle bitmaps and commits the matching bitmap inside `requestVideoFrameCallback`, which keeps fast `\t` and `\move` animation sampling aligned with libass:

```js
const frameTimeline = new Float64Array([0, 0.041708, 0.083417])
const renderer = new AkariSub({
  video,
  subContent,
  frameTimeline,
  framePrefetch: 2
})

// Timelines can also arrive after renderer construction.
renderer.setFrameTimeline(frameTimeline)
renderer.setFrameTimeline(null) // return to adaptive continuous-time rendering
```

Use timestamps from the encoded rendition the browser plays, normalized to the browser media clock. Passing a timeline remains optional; cache misses and unsupported paths automatically use normal adaptive rendering.

If the browser timeline is normalized from decode time rather than the first display PTS, preserve that initial B-frame reorder gap in the array and set `frameTimeline.subtitleTimeOffset` to the first frame timestamp. AkariSub uses the unmodified array to locate the visible video frame, then removes the offset only when sampling libass.

`subtitleTimeOffset` is signed. When the source video starts after the container subtitle clock, subtract that source lead from the reorder offset. For example, an encoded reorder gap of `0.083422` seconds and a source video start of `0.007` seconds use `subtitleTimeOffset = 0.076422`, so the first displayed frame is sampled by libass at `0.007` just like mpv.

## Using with WebCodecs

Apps that decode with `VideoDecoder` instead of `HTMLVideoElement` can drive the same on-demand and frame-timeline path with each output `VideoFrame`. Pass a canvas, keep `onDemandRender` enabled, and present frames as they leave the decoder. AkariSub reads `timestamp` (microseconds), `displayWidth` / `displayHeight`, and `colorSpace` (`matrix`, `primaries`, `transfer`). HDR frames pick a Display P3 or Rec.2020 canvas when the browser can create one. It does not take ownership of the frame.

```js
import AkariSub, { frameTimelineFromTimestamps } from 'akarisub'

const renderer = new AkariSub({
  canvas: document.querySelector('canvas'),
  subUrl: './tracks/sub.ass',
  frameTimeline: frameTimelineFromTimestamps(packetTimestampsUs),
  onDemandRender: true
})

const decoder = new VideoDecoder({
  output(frame) {
    renderer.presentVideoFrame(frame, {
      expectedDisplayTime: performance.now(),
      isPaused: false,
      rate: 1
    })
    frame.close()
  },
  error(err) {
    console.error(err)
  }
})
```

Paused editor and offline-preview frames pass `isPaused: true` so libass samples that exact timestamp. `setVideoColorSpace()` can apply a matrix without presenting a frame. `frameTimelineFromVideoFrames()` builds a timeline from already-decoded frames.

In browsers without `requestVideoFrameCallback`, set `onDemandRender: true` explicitly so `presentVideoFrame` uses the demand path instead of the worker RAF loop.

## Changing subtitles

You're not limited to only display the subtitle file you referenced in your options. You're able to dynamically change subtitles on the fly. There's four methods that you can use for this specifically:

- `setTrackByUrl(url):` works the same as the `subUrl` option. It will set the subtitle to display by its URL.
- `setTrack(content):` works the same as the `subContent` option. It will set the subtitle to display by its content (string, `Uint8Array` or `ArrayBuffer`).
- `setEncryptedTrack(content):` works the same as the `encryptedSubContent` option. The payload is decrypted inside the worker, so plaintext subtitles are never materialized on the main thread.
- `freeTrack():` this simply removes the subtitles. You can use the methods above to set a new subtitle file to be displayed.

```js
renderer.setTrackByUrl('/newsub.ass')
```

For streaming players with multiple language tracks, preload the next file so the swap does not drop a frame or hitch on font load. The last painted frame stays on screen until the new track's first frame is ready:

```js
const ja = await renderer.preloadTrack({ kind: 'url', url: '/subs/ja.ass' })
await renderer.activatePreloadedTrack(ja.id)
```

`preloadTrack()` also accepts ASS text or bytes, or `{ kind: 'content', content }`. `activatePreloadedTrack()` without an id uses the most recently preloaded track.

## Streaming and live tracks

Live streams and HLS fragments rarely have a complete ASS file up front. Initialize a header-only track, then append events as packets arrive. libass keeps styles and script info; you decide how long past cues stay in memory.

```js
const renderer = new AkariSub({
  video,
  // Header only: Script Info + Styles, no Dialogue lines required
})

renderer.initStreamingTrack({
  header: `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`,
  pruneDelay: 30
})

// HLS WebVTT/ASS fragment converted to Dialogue lines:
renderer.appendSubtitleData('Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hello live\n')

// Or structured events (Start/Duration are libass milliseconds, same as createEvent):
renderer.appendEvents([{ Start: 4000, Duration: 2000, Style: 'Default', Text: 'Next cue' }])

// Matroska/WebM live packets:
renderer.initStreamingTrack({ header: codecPrivate, format: 'matroska', pruneDelay: 15 })
renderer.appendSubtitleChunk(packet, startSeconds, durationSeconds)
```

`pruneDelay` defaults to 600 seconds (pass `null` to retain everything; the track is still capped at 250,000 events, packets at 4 MiB, batches at 10,000 events, and unacknowledged appends are limited, so `append*` throws when the worker is backed up). It deletes events that ended more than that many seconds before the last rendered timestamp. Call `pruneEvents(video.currentTime - 30)` yourself when you want an explicit live window. `flushEvents()` drops every event and keeps the header.

Do not mix `appendSubtitleChunk` with `appendSubtitleData` / `createEvent` on the same track. libass uses ReadOrder to drop duplicate Matroska packets, and that check breaks if the event list is edited some other way.

## Font subsetting / lazy loading

A full CJK font is often 10-20MB. Split it into unicode-range files (the same files you would ship for CSS `@font-face`) and list them under `availableFonts`. AkariSub reads the current track, keeps Latin loaded, and fetches Hiragana/Katakana/Han/Hangul (or other scripts) only when those glyphs appear, including as live events arrive.

```js
const renderer = new AkariSub({
  video,
  subUrl: './tracks/sub.ass',
  availableFonts: {
    'liberation sans': '/fonts/liberation-sans.woff2',
    'noto sans cjk jp': [
      { src: '/fonts/noto-cjk-latin.woff2', unicodeRange: 'U+0000-00FF' },
      { src: '/fonts/noto-cjk-hira.woff2', scripts: ['hira'] },
      { src: '/fonts/noto-cjk-kana.woff2', scripts: ['kana'] },
      { src: '/fonts/noto-cjk-han.woff2', scripts: ['hani'] }
    ]
  },
  fallbackFonts: ['liberation sans']
})
```

`scripts` accepts OpenType tags (`latn`, `hani`, `hira`, `kana`, `hang`) and aliases (`cjk`, `jp`, `kr`, `latin`). `fonts` still force-loads complete files. Set `lazyFonts: false` to fetch every listed slice when the family is first referenced.

## Cleaning up the object

After you're finished with rendering the subtitles. You need to call the `destroy()` method to correctly destroy the object.

```js
const renderer = new AkariSub(options)
// After you've finished using it...
renderer.destroy()
```

## Performance Statistics

Get real-time performance metrics for debugging and monitoring:

```typescript
// Get performance statistics (Promise-based)
const stats = await renderer.getStats()
console.log(stats)
// Output:
// {
//   framesRendered: 120,
//   framesDropped: 2,
//   avgRenderTime: 1.45,
//   maxRenderTime: 8.32,
//   minRenderTime: 0.12,
//   lastRenderTime: 1.23,
//   timingCompensationMs: 4.8,
//   renderFps: 60,
//   usingWorker: true,
//   offscreenRender: true,
//   onDemandRender: true,
//   pendingRenders: 0,
//   totalEvents: 847,
//   cacheHits: 500,
//   cacheMisses: 120
// }

// Reset statistics counters
await renderer.resetStats()
console.log('Stats reset!')

// Get lightweight counts (doesn't fetch full event/style data)
const eventCount = await renderer.getEventCount()
const styleCount = await renderer.getStyleCount()
console.log(`Events: ${eventCount}, Styles: ${styleCount}`)
```

**Stats Reference:**

| Property               | Type    | Description                                                             |
| ---------------------- | ------- | ----------------------------------------------------------------------- |
| `framesRendered`       | number  | Total frames rendered since reset                                       |
| `framesDropped`        | number  | Frames dropped due to slow rendering                                    |
| `avgRenderTime`        | number  | Average render time in milliseconds                                     |
| `maxRenderTime`        | number  | Maximum render time in milliseconds                                     |
| `minRenderTime`        | number  | Minimum render time in milliseconds                                     |
| `lastRenderTime`       | number  | Most recent render time in milliseconds                                 |
| `timingCompensationMs` | number  | Automatically learned presentation-latency compensation in milliseconds |
| `renderFps`            | number  | Estimated render FPS based on timing                                    |
| `usingWorker`          | boolean | Whether using Web Worker                                                |
| `offscreenRender`      | boolean | Whether offscreen rendering is enabled                                  |
| `onDemandRender`       | boolean | Whether on-demand rendering is enabled                                  |
| `pendingRenders`       | number  | Number of pending render operations                                     |
| `totalEvents`          | number  | Total subtitle events in current track                                  |
| `cacheHits`            | number  | Number of cache hits (unchanged frames)                                 |
| `cacheMisses`          | number  | Number of cache misses (rendered frames)                                |

## GPU Rendering

AkariSub automatically picks the fastest available hardware renderer: WebGPU → WebGL2 → Canvas2D. Software/fallback WebGPU adapters (such as SwiftShader, llvmpipe, or Microsoft Basic Render) are rejected so browsers without hardware WebGPU fall through cleanly to WebGL2 or Canvas2D. Prepared frames use zero-copy `ImageBitmapRenderingContext` (`bitmaprenderer`) staging with pooled canvases and lazy recovery snapshots (avoiding per-frame GPU→2D readbacks).

GPU failures are recovered automatically. AkariSub retains the last completed subtitle frame while rebuilding after WebGPU `device.lost` or WebGL2 `webglcontextlost`; it resumes the same backend after recovery, or switches to Canvas2D if rebuilding/restoration fails. Recovery notifications include `reason: 'device-lost' | 'context-lost'`.

```typescript
import AkariSub from 'akarisub'

const renderer = new AkariSub({
  video: document.querySelector('video'),
  subUrl: './tracks/sub.ass',
  onCanvasFallback: () => {
    console.log('No GPU renderer available, using Canvas2D fallback')
  }
})

console.log(renderer.rendererType) // 'webgpu' | 'webgl2' | 'canvas2d'

if (renderer.isUsingGPURenderer) {
  console.log('GPU-accelerated rendering enabled!')
}
```

## Options

The default options are best, and automatically fallback to the next fastest options in line, when the API's they use are unsupported. You can however forcefully change this behavior by specifying options.

| Option                 | Type                                                  | Default                             | Description                                                                                                                                                |
| ---------------------- | ----------------------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `video`                | HTMLVideoElement                                      | -                                   | Video to use as target for rendering and event listeners. WebCodecs players pass `canvas` and call `presentVideoFrame` instead                             |
| `canvas`               | HTMLCanvasElement                                     | -                                   | Canvas to use for manual handling (optional if video is provided)                                                                                          |
| `blendMode`            | `'js'` \| `'wasm'`                                    | `'wasm'`                            | Image blending mode. WASM is better for low-end devices, JS for hardware acceleration                                                                      |
| `adaptiveBlendLayouts` | boolean                                               | `true`                              | Choose sparse per-rect WASM preblend layouts instead of oversized full-frame planes; set `false` to disable                                                |
| `asyncRender`          | boolean                                               | auto                                | Render via ImageBitmap. Defaults to `true` on Canvas2D paths and `false` when a GPU renderer is active (raw buffers upload with fewer copies) or on WebKit |
| `offscreenRender`      | boolean                                               | automatic                           | Render fully on the worker; enabled for video-managed canvases and disabled for custom canvases                                                            |
| `rawAssImageGpu`       | boolean                                               | `false`                             | Compose raw libass masks with worker WebGL2/WebGPU on `<video>` (without `frameTimeline`) or custom canvases with `offscreenRender: true`                  |
| `rawAssImageAtlas`     | boolean                                               | `true`                              | With `rawAssImageGpu`, upload each frame as one libass texture atlas and draw it with one call; `false` uploads every mask separately                      |
| `rawAssImageWebGPU`    | boolean                                               | `false`                             | With `rawAssImageGpu`, compose the raw masks with worker WebGPU instead of WebGL2; falls back to WebGL2 when the worker has no WebGPU adapter              |
| `onDemandRender`       | boolean                                               | `true`                              | Render subtitles as the video player or `presentVideoFrame` presents frames                                                                                |
| `adaptiveTiming`       | boolean                                               | `true`                              | Compensate measured queue, worker, bitmap, IPC, and paint latency while video is playing; pause and seek renders remain frame-exact                        |
| `frameTimeline`        | FrameTimeline                                         | -                                   | Encoded browser-frame timestamps plus optional media/subtitle clock offsets; enables frame-locked libass sampling                                          |
| `framePrefetch`        | number                                                | `2`                                 | Number of exact subtitle-frame bitmaps to prepare ahead (`0` disables preparation, maximum `24`)                                                           |
| `targetFps`            | number                                                | `24`                                | Target FPS when not using onDemandRender                                                                                                                   |
| `timeOffset`           | number                                                | `0`                                 | Subtitle time offset in seconds                                                                                                                            |
| `debug`                | boolean                                               | `false`                             | Enable debug logging (`false` sets libass log level to `MSGL_ERR`; `true` sets `MSGL_INFO`, toggleable live via `renderer.debug`)                          |
| `prescaleFactor`       | number                                                | `1.0`                               | Scale factor for subtitles canvas                                                                                                                          |
| `prescaleHeightLimit`  | number                                                | `1080`                              | Height limit for prescaling in pixels                                                                                                                      |
| `maxRenderHeight`      | number                                                | `0`                                 | Maximum render height (0 = no limit)                                                                                                                       |
| `dropAllAnimations`    | boolean                                               | `false`                             | Discard all animated tags for performance                                                                                                                  |
| `dropAllBlur`          | boolean                                               | `false`                             | Drop all blur effects (~10x performance gain)                                                                                                              |
| `clampPos`             | boolean                                               | `false`                             | Clamp `\pos` values to script resolution                                                                                                                   |
| `renderAhead`          | number                                                | `0`                                 | Optional extra seconds to render ahead, in addition to adaptive timing; also applies when `onDemandRender` is disabled                                     |
| `frameLookahead`       | boolean                                               | `true`                              | During playback, render the next video frames while the worker is idle, and paint each together with its video frame. Uses memory for up to two frames     |
| `workerUrl`            | string                                                | package worker URL                  | Optional worker script URL. Defaults to the package worker module URL                                                                                      |
| `wasmUrl`              | string                                                | package WASM URL                    | Optional WASM binary URL. Defaults to the URL resolved from `import.meta.url`                                                                              |
| `glueUrl`              | string                                                | package glue URL                    | Optional WASM glue script URL. Defaults to the URL resolved from `import.meta.url`                                                                         |
| `modernWasmUrl`        | string                                                | -                                   | Optional SIMD WASM URL used when the engine validates `v128`                                                                                               |
| `mtWasmUrl`            | string                                                | package `akarisub-mt.wasm`          | Optional pthread SIMD WASM URL. Requires COOP/COEP (`crossOriginIsolated`)                                                                                 |
| `canvasColorSpace`     | `'srgb'` \| `'display-p3'` \| `'rec2020'` \| `'auto'` | `'auto'`                            | Overlay canvas color space. `auto` follows the video primaries                                                                                             |
| `hdr`                  | boolean \| `'auto'`                                   | `'auto'`                            | Request an HDR canvas when the video transfer is PQ or HLG                                                                                                 |
| `subUrl`               | string                                                | -                                   | URL of the subtitle file to play                                                                                                                           |
| `subContent`           | string \| Uint8Array \| ArrayBuffer                   | -                                   | Content of the subtitle file to play                                                                                                                       |
| `fonts`                | (string \| Uint8Array)[]                              | -                                   | Font URLs or bytes to force-load in full                                                                                                                   |
| `availableFonts`       | Record<string, FontFamilySource>                      | liberation sans from package assets | Family name (lowercase) → URL, bytes, or unicode-range / script slices. Slices load lazily from the current track                                          |
| `lazyFonts`            | boolean                                               | `true`                              | When `availableFonts` entries declare slices, fetch only the ones the current scripts need                                                                 |
| `fallbackFonts`        | string[]                                              | `['liberation sans']`               | Fallback font families in order, used for the fontconfig cascade                                                                                           |
| `useLocalFonts`        | boolean                                               | `true`                              | Use Local Font Access API if available                                                                                                                     |
| `maxSubtitleBytes`     | number                                                | `33554432`                          | Largest subtitle accepted from any source, in bytes. Raising it increases worker/WASM memory use                                                           |
| `libassMemoryLimit`    | number                                                | `64`                                | libass bitmap cache memory limit in MiB                                                                                                                    |
| `libassGlyphLimit`     | number                                                | `2048`                              | libass glyph cache limit                                                                                                                                   |
| `fullTrackWarmup`      | boolean                                               | `false`                             | Pre-render early track windows after load to warm libass caches                                                                                            |
| `cueTracking`          | boolean                                               | `true`                              | Maintain `CueIntervalIndex` for O(1) active-cue callbacks (`onCueEnter`/`onCueExit`) and O(log N) empty-window skipping                                    |
| `onCanvasFallback`     | function                                              | -                                   | Callback when no GPU renderer is available (Canvas2D fallback)                                                                                             |
| `onCueEnter`           | `(cue) => void`                                       | -                                   | Dialogue event became active at the sampled media time                                                                                                     |
| `onCueExit`            | `(cue) => void`                                       | -                                   | Dialogue event is no longer active                                                                                                                         |
| `onRender`             | `(event) => void`                                     | -                                   | Demand-frame render finished                                                                                                                               |
| `onRendererChange`     | `(event) => void`                                     | -                                   | Compositor backend changed or recovered; GPU recovery includes `event.reason`                                                                              |
| `onPerformanceWarning` | `(warning) => void`                                   | -                                   | Slow frame, dropped frames, a full demand queue, or GPU recovery                                                                                           |

## Methods

### Track Management

| Method                                       | Parameters                                     | Description                                                                  |
| -------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `setTrackByUrl(url)`                         | `url: string`                                  | Load subtitle from URL                                                       |
| `setTrack(content)`                          | `content: string \| Uint8Array \| ArrayBuffer` | Set subtitle from content                                                    |
| `freeTrack()`                                | -                                              | Remove current subtitles                                                     |
| `initStreamingTrack(options?)`               | `StreamingTrackOptions \| string \| bytes`     | Create a header-only track that can accept later fragments                   |
| `appendSubtitleData(content)`                | `content: string \| Uint8Array \| ArrayBuffer` | Parse ASS text (Dialogue lines, extra styles) into the current track         |
| `appendSubtitleChunk(data, start, duration)` | `data`, `start: number`, `duration: number`    | Append one Matroska packet; `start`/`duration` are seconds                   |
| `appendEvents(events)`                       | `events: Partial<ASSEvent>[]`                  | Append several Dialogue events in one message                                |
| `pruneEvents(before)`                        | `before: number`                               | Drop events that ended before `before` seconds                               |
| `flushEvents()`                              | -                                              | Drop every event and keep styles / script info                               |
| `configurePrune(delay)`                      | `delay: number`                                | Auto-drop events that ended more than `delay` seconds before the last render |
| `preloadTrack(source)`                       | `PreloadTrackSource \| string \| bytes`        | Parse a track and load its fonts without replacing the visible one           |
| `activatePreloadedTrack(id?)`                | `id?: number`                                  | Atomically swap to a preloaded track and await its matching readiness cycle  |

### Playback Control

| Method                                           | Parameters                                                              | Description                                                    |
| ------------------------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| `setIsPaused(isPaused)`                          | `isPaused: boolean`                                                     | Set playback pause state                                       |
| `setRate(rate)`                                  | `rate: number`                                                          | Set playback rate (speed multiplier)                           |
| `setCurrentTime(isPaused?, currentTime?, rate?)` | `isPaused?: boolean, currentTime?: number, rate?: number`               | Set current time, playback state and rate                      |
| `setFrameTimeline(frameTimes)`                   | `ArrayLike<number> \| null`                                             | Replace or disable the encoded-frame timeline                  |
| `presentVideoFrame(frame, options?)`             | `frame: VideoFrame, options?: PresentVideoFrameOptions`                 | Present a WebCodecs frame as the video clock                   |
| `setVideoColorSpace(colorSpace)`                 | `BT709` \| `BT601` \| `BT2020` \| matrix name \| `colorSpace` \| `null` | Set the video YCbCr matrix and optional HDR primaries/transfer |

### Video & Canvas

| Method                                         | Parameters                                                                      | Description                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `setVideo(video)`                              | `video: HTMLVideoElement`                                                       | Change target video element. Clears a WebCodecs frame clock |
| `resize(width?, height?, top?, left?, force?)` | `width?: number, height?: number, top?: number, left?: number, force?: boolean` | Resize the canvas                                           |

### Cue and render callbacks

Option callbacks and matching `EventTarget` events (`cueEnter`, `cueExit`, `render`, `rendererChange`, `performanceWarning`) report subtitle-clock activity and compositor lifecycle changes. Use them for chapter markers, character overlays, or analytics instead of polling `getEvents()`:

```ts
const renderer = new AkariSub({
  video,
  subUrl: '/subs/en.ass',
  onCueEnter: (cue) => showCharacter(cue.name, cue.text),
  onCueExit: (cue) => hideCharacter(cue.index),
  onRender: (event) => recordSubtitleFrame(event.time, event.renderTimeMs),
  onPerformanceWarning: (warning) => {
    if (warning.kind === 'slow-frame') console.warn('slow subtitle frame', warning.renderTimeMs)
    if (warning.kind === 'renderer-recovery') console.warn('GPU recovery', warning.reason)
  }
})

renderer.addEventListener('rendererChange', (event) => {
  console.log('compositor', event.detail.rendererType, event.detail.reason)
})
```

`CueEvent.start` and `CueEvent.duration` are seconds on the subtitle clock, matching `video.currentTime` plus `timeOffset`.

### Event Management

| Method                   | Parameters                                | Returns               | Description                   |
| ------------------------ | ----------------------------------------- | --------------------- | ----------------------------- |
| `createEvent(event)`     | `event: Partial<ASSEvent>`                | `void`                | Create a new ASS event        |
| `setEvent(event, index)` | `event: Partial<ASSEvent>, index: number` | `void`                | Overwrite event at index      |
| `removeEvent(index)`     | `index: number`                           | `void`                | Remove event at index         |
| `getEvents()`            | -                                         | `Promise<ASSEvent[]>` | Get all ASS events            |
| `getEventCount()`        | -                                         | `Promise<number>`     | Get event count (lightweight) |

### Style Management

| Method                   | Parameters                                | Returns               | Description                   |
| ------------------------ | ----------------------------------------- | --------------------- | ----------------------------- |
| `createStyle(style)`     | `style: Partial<ASSStyle>`                | `void`                | Create a new ASS style        |
| `setStyle(style, index)` | `style: Partial<ASSStyle>, index: number` | `void`                | Overwrite style at index      |
| `removeStyle(index)`     | `index: number`                           | `void`                | Remove style at index         |
| `getStyles()`            | -                                         | `Promise<ASSStyle[]>` | Get all ASS styles            |
| `getStyleCount()`        | -                                         | `Promise<number>`     | Get style count (lightweight) |
| `styleOverride(style)`   | `style: Partial<ASSStyle>`                | `void`                | Set a style override          |
| `disableStyleOverride()` | -                                         | `void`                | Disable style override        |

### Font Management

| Method                 | Parameters                   | Description                    |
| ---------------------- | ---------------------------- | ------------------------------ |
| `addFont(font)`        | `font: string \| Uint8Array` | Add a font to the renderer     |
| `setDefaultFont(font)` | `font: string`               | Change the default font family |

### Statistics & Debugging

| Method            | Parameters | Returns                     | Description                   |
| ----------------- | ---------- | --------------------------- | ----------------------------- |
| `getStats()`      | -          | `Promise<PerformanceStats>` | Get performance statistics    |
| `resetStats()`    | -          | `Promise<void>`             | Reset statistics counters     |
| `getEventCount()` | -          | `Promise<number>`           | Get event count (lightweight) |
| `getStyleCount()` | -          | `Promise<number>`           | Get style count (lightweight) |

### Lifecycle

| Method                                      | Parameters                                                                  | Description                      |
| ------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------- |
| `destroy(err?)`                             | `err?: Error \| string`                                                     | Destroy the renderer and cleanup |
| `sendMessage(target, data?, transferable?)` | `target: string, data?: Record<string, any>, transferable?: Transferable[]` | Send data to worker              |

## Properties

| Property              | Type                                     | Description                                                                                                        |
| --------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `debug`               | boolean                                  | Enable/disable debug logging                                                                                       |
| `prescaleFactor`      | number                                   | Scale factor for subtitles                                                                                         |
| `prescaleHeightLimit` | number                                   | Height limit for prescaling                                                                                        |
| `maxRenderHeight`     | number                                   | Maximum render height                                                                                              |
| `timeOffset`          | number                                   | Subtitle time offset in seconds; assigning it at runtime discards prepared frames and re-renders at the new offset |
| `renderAhead`         | number                                   | Optional extra seconds to render ahead of the video clock                                                          |
| `framePrefetch`       | number                                   | Number of exact subtitle frames prepared ahead                                                                     |
| `busy`                | boolean                                  | Whether the renderer is currently busy                                                                             |
| `rendererType`        | `'webgpu'` \| `'webgl2'` \| `'canvas2d'` | Active renderer backend (read-only)                                                                                |
| `isUsingGPURenderer`  | boolean                                  | Whether a hardware-accelerated renderer is active (read-only)                                                      |
| `isUsingWebGPU`       | boolean                                  | _Deprecated_ - use `rendererType === 'webgpu'`                                                                     |

## Type Definitions

### ASSEvent

| Property    | Type   | Description                      |
| ----------- | ------ | -------------------------------- |
| `Start`     | number | Start time in milliseconds       |
| `Duration`  | number | Duration in milliseconds         |
| `Style`     | string | Style name                       |
| `Name`      | string | Character name (informational)   |
| `MarginL`   | number | Left margin override in pixels   |
| `MarginR`   | number | Right margin override in pixels  |
| `MarginV`   | number | Bottom margin override in pixels |
| `Effect`    | string | Transition effect                |
| `Text`      | string | Subtitle text content            |
| `ReadOrder` | number | Read order number                |
| `Layer`     | number | Z-index layer                    |
| `_index`    | number | Internal index (optional)        |

### ASSStyle

| Property                    | Type   | Description                                         |
| --------------------------- | ------ | --------------------------------------------------- |
| `Name`                      | string | Style name (case sensitive)                         |
| `FontName`                  | string | Font family name                                    |
| `FontSize`                  | number | Font size                                           |
| `PrimaryColour`             | number | Primary color (RGBA as uint32)                      |
| `SecondaryColour`           | number | Secondary color (RGBA as uint32)                    |
| `OutlineColour`             | number | Outline color (RGBA as uint32)                      |
| `BackColour`                | number | Background/shadow color (RGBA as uint32)            |
| `Bold`                      | number | Bold (-1 = true, 0 = false)                         |
| `Italic`                    | number | Italic (-1 = true, 0 = false)                       |
| `Underline`                 | number | Underline (-1 = true, 0 = false)                    |
| `StrikeOut`                 | number | StrikeOut (-1 = true, 0 = false)                    |
| `ScaleX`                    | number | Width scale (percent)                               |
| `ScaleY`                    | number | Height scale (percent)                              |
| `Spacing`                   | number | Extra spacing between characters (pixels)           |
| `Angle`                     | number | Rotation angle (degrees)                            |
| `BorderStyle`               | number | Border style (1 = outline + shadow, 3 = opaque box) |
| `Outline`                   | number | Outline width (0-4 pixels)                          |
| `Shadow`                    | number | Shadow depth (0-4 pixels)                           |
| `Alignment`                 | number | Alignment (1-9, numpad style)                       |
| `MarginL`                   | number | Left margin (pixels)                                |
| `MarginR`                   | number | Right margin (pixels)                               |
| `MarginV`                   | number | Vertical margin (pixels)                            |
| `Encoding`                  | number | Font encoding                                       |
| `treat_fontname_as_pattern` | number | Treat font name as pattern                          |
| `Blur`                      | number | Blur amount                                         |
| `Justify`                   | number | Text justification                                  |

# How to build?

## Dependencies

[mise](https://mise.jdx.dev) manages the toolchain (emsdk, bun, cmake — see `mise.toml`). You additionally need the usual autotools build dependencies:

- git
- make
- python3
- pkgconfig
- patch
- libtool
- autotools (autoconf, automake, autopoint)
- meson 1.11 or newer and ninja - Required by Fontconfig
- gettext
- ragel - Required by Harfbuzz
- itstool - Required by Fontconfig
- gperf - Required by Fontconfig

## Get the Source

```bash
git clone --recursive https://github.com/altqx/akarisub.git
```

## Build

```bash
mise install      # installs emsdk, bun, cmake
bun install       # JS dependencies
make              # builds the static libs (fribidi, freetype, harfbuzz, fontconfig, libass, ...) and the WASM glue
bun run build     # builds the WASM glue and TypeScript
```

- If on macOS with libtool from brew, `LIBTOOLIZE=glibtoolize make`
- Incremental rebuilds of the WASM glue only: `bun run build:wasm` (or `make workers`)
- Artifacts are in `pkg/` (WASM glue and binary) and `dist/` (TypeScript)
