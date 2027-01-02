import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { withGlobals } from './helpers/media-mocks'
import {
  WASM_PATHS,
  createWasmInstance,
  hasBuiltWasm,
  loadStWasm,
  loadTrackMem,
  type LoadedWasm
} from './helpers/wasm-harness'

const CHROMIUM_BIN =
  ['/usr/bin/chromium', '/usr/bin/google-chrome'].find((path) => existsSync(path)) ?? '/usr/bin/chromium'

const hasStWasm = hasBuiltWasm('st')
const hasMtChromium = hasBuiltWasm('mt') && existsSync(CHROMIUM_BIN)

const loadStWasmIsolated = (): Promise<LoadedWasm> =>
  withGlobals({ self: globalThis, location: { href: 'http://localhost/worker.js' } }, () => loadStWasm())

/** Largest difference of a channel as it is seen, which is multiplied with alpha. */
function maxVisibleDiff(a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray): number {
  expect(a.length).toBe(b.length)
  let max = 0
  for (let i = 0; i < a.length; i += 4) {
    max = Math.max(max, Math.abs(a[i + 3] - b[i + 3]))
    for (let c = i; c < i + 3; c++) max = Math.max(max, Math.abs(a[c] * a[i + 3] - b[c] * b[i + 3]) / 255)
  }
  return max
}

function fnv1aHash(bytes: Uint8Array): number {
  let hash = 2166136261 >>> 0
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

function renderBlendCanvas(
  loaded: LoadedWasm,
  handle: number,
  tm: number,
  width: number,
  height: number
): { canvas: Uint8Array; maxPartArea: number } {
  const maxItems = 3 + 16 * 5
  const outPtr = loaded.Module._malloc(maxItems * 4)
  try {
    const written = loaded.Module._akarisub_render_blend_collect(handle, tm, 1, outPtr, maxItems)
    const heap32 = loaded.getHeap32()
    const heapU8 = loaded.getHeapU8()
    const base = outPtr >> 2
    const canvas = new Uint8Array(width * height * 4)
    let maxPartArea = 0
    for (let i = 0; i < written; i++) {
      const p = base + 3 + i * 5
      const x = heap32[p]
      const y = heap32[p + 1]
      const w = heap32[p + 2]
      const h = heap32[p + 3]
      const imgPtr = heap32[p + 4] >>> 0
      if (w * h > maxPartArea) maxPartArea = w * h
      for (let row = 0; row < h; row++) {
        const srcOff = imgPtr + row * w * 4
        const dstOff = ((y + row) * width + x) * 4
        canvas.set(heapU8.subarray(srcOff, srcOff + w * 4), dstOff)
      }
    }
    return { canvas, maxPartArea }
  } finally {
    loaded.Module._free(outPtr)
  }
}

// Reference float32 software compositor matching AkariSub.cpp renderBlendPart math.
function renderReferenceFromRaw(
  loaded: LoadedWasm,
  handle: number,
  tm: number,
  width: number,
  height: number
): {
  canvas: Uint8Array
  smallCount: number
  largeCount: number
  subThresholdCount: number
  minSubThresholdPartIdx: number
} {
  const maxItems = 3 + 4096 * 8
  const outPtr = loaded.Module._malloc(maxItems * 4)
  try {
    const written = loaded.Module._akarisub_render_raw_collect(handle, tm, 1, outPtr, maxItems)
    const heap32 = loaded.getHeap32()
    const heapU8 = loaded.getHeapU8()
    const base = outPtr >> 2

    const scratch = new Float32Array(width * height * 4)
    const INV_255 = Math.fround(1 / 255)
    let smallCount = 0
    let largeCount = 0
    let minLeft = width
    let minTop = height
    let maxRight = -1
    let maxBottom = -1

    for (let i = 0; i < written; i++) {
      const p = base + 3 + i * 8
      const dstX = heap32[p]
      const dstY = heap32[p + 1]
      const w = heap32[p + 2]
      const h = heap32[p + 3]
      const bmpPtr = heap32[p + 4] >>> 0
      const color = heap32[p + 5] >>> 0
      const stride = heap32[p + 6]

      const a = 255 - (color & 0xff)
      if (a === 0 || w <= 0 || h <= 0) continue

      const left = Math.max(dstX, 0)
      const top = Math.max(dstY, 0)
      const right = Math.min(dstX + w - 1, width - 1)
      const bottom = Math.min(dstY + h - 1, height - 1)
      const rw = right - left + 1
      const rh = bottom - top + 1
      if (rw <= 0 || rh <= 0) continue

      if (left < minLeft) minLeft = left
      if (top < minTop) minTop = top
      if (right > maxRight) maxRight = right
      if (bottom > maxBottom) maxBottom = bottom

      if (rw * rh < 512) smallCount++
      else largeCount++

      const normalizedA = Math.fround(a * INV_255)
      const r = Math.fround(((color >>> 24) & 0xff) * INV_255)
      const g = Math.fround(((color >>> 16) & 0xff) * INV_255)
      const b = Math.fround(((color >>> 8) & 0xff) * INV_255)
      const aFactor = Math.fround(normalizedA * INV_255)

      const srcXOff = left - dstX
      const srcYOff = top - dstY
      for (let y = 0; y < rh; y++) {
        const bmpRow = bmpPtr + (srcYOff + y) * stride + srcXOff
        const dstRow = (top + y) * width + left
        for (let x = 0; x < rw; x++) {
          const mask = heapU8[bmpRow + x]
          if (mask === 0) continue
          const pixAlpha = Math.fround(mask * aFactor)
          const invAlpha = Math.fround(1.0 - pixAlpha)
          const idx = (dstRow + x) << 2
          scratch[idx + 0] = Math.fround(Math.fround(r * pixAlpha) + Math.fround(scratch[idx + 0] * invAlpha))
          scratch[idx + 1] = Math.fround(Math.fround(g * pixAlpha) + Math.fround(scratch[idx + 1] * invAlpha))
          scratch[idx + 2] = Math.fround(Math.fround(b * pixAlpha) + Math.fround(scratch[idx + 2] * invAlpha))
          scratch[idx + 3] = Math.fround(pixAlpha + Math.fround(scratch[idx + 3] * invAlpha))
        }
      }
    }

    const canvas = new Uint8Array(width * height * 4)
    const MIN_ALPHA_THRESHOLD = Math.fround(0.5 / 255)
    const clampU8 = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : v)
    const partW = maxRight >= minLeft ? maxRight - minLeft + 1 : 0
    let subThresholdCount = 0
    let minSubThresholdPartIdx = Number.POSITIVE_INFINITY
    const totalPixels = width * height
    for (let i = 0; i < totalPixels; i++) {
      const idx = i << 2
      const alpha = scratch[idx + 3]
      if (alpha >= MIN_ALPHA_THRESHOLD) {
        const invAlpha = Math.fround(1.0 / alpha)
        canvas[idx + 0] = clampU8(
          Math.trunc(Math.fround(Math.fround(Math.fround(scratch[idx + 0] * invAlpha) * 255) + 0.5))
        )
        canvas[idx + 1] = clampU8(
          Math.trunc(Math.fround(Math.fround(Math.fround(scratch[idx + 1] * invAlpha) * 255) + 0.5))
        )
        canvas[idx + 2] = clampU8(
          Math.trunc(Math.fround(Math.fround(Math.fround(scratch[idx + 2] * invAlpha) * 255) + 0.5))
        )
        canvas[idx + 3] = clampU8(Math.trunc(Math.fround(Math.fround(alpha * 255) + 0.5)))
      } else if (alpha > 0 && partW > 0) {
        subThresholdCount++
        const px = i % width
        const py = Math.floor(i / width)
        const partIdx = (py - minTop) * partW + (px - minLeft)
        if (partIdx < minSubThresholdPartIdx) minSubThresholdPartIdx = partIdx
      }
    }

    return { canvas, smallCount, largeCount, subThresholdCount, minSubThresholdPartIdx }
  } finally {
    loaded.Module._free(outPtr)
  }
}

const MIXED_AND_REUSE_ASS = `[Script Info]
ScriptType: v4.00+
PlayResX: 640
PlayResY: 360
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,72,&H00FFFFFF,&H000000FF,&H002080FF,&H80000000,1,0,0,0,100,100,0,0,1,6,2,5,10,10,10,1
Style: Tiny,Liberation Sans,12,&H0080FFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,1,0,7,0,0,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\an5\\pos(320,160)\\blur16}LARGE BLUR
Dialogue: 1,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\an5\\pos(320,250)\\blur12}SAME COLOR
Dialogue: 2,0:00:00.00,0:00:01.00,Tiny,,0,0,0,,{\\an7\\pos(16,16)\\clip(14,14,32,32)\\1c&H00FF80FF&}a
Dialogue: 3,0:00:00.00,0:00:01.00,Tiny,,0,0,0,,{\\an7\\pos(40,16)\\clip(38,14,56,32)\\1c&H0080FF80&}b
Dialogue: 4,0:00:00.00,0:00:01.00,Tiny,,0,0,0,,{\\an7\\pos(64,16)\\clip(62,14,80,32)\\1c&H00FFFF80&}c
Dialogue: 0,0:00:01.00,0:00:02.00,Tiny,,0,0,0,,{\\an7\\pos(20,20)}D0
Dialogue: 0,0:00:01.00,0:00:02.00,Tiny,,0,0,0,,{\\an7\\pos(300,170)}D1
Dialogue: 0,0:00:01.00,0:00:02.00,Tiny,,0,0,0,,{\\an7\\pos(590,330)}D2
Dialogue: 0,0:00:02.00,0:00:03.00,Default,,0,0,0,,{\\an5\\pos(320,180)\\blur10\\1a&HFE&}FAINT
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,{\\an5\\pos(320,180)\\blur10\\1a&HFE&}AFTER
${Array.from(
  { length: 60 },
  (_, i) =>
    `Dialogue: ${i % 3},0:00:04.00,0:00:05.00,Default,,0,0,0,,{\\an5\\pos(${40 + ((i * 97) % 560)},${30 + ((i * 53) % 300)})\\fs${20 + (i % 7) * 6}\\frz${i * 13}\\blur${i % 4}${i % 5 ? '' : '\\clip(m 0 0 l 640 0 320 360)'}}Event ${i}`
).join('\n')}`

// 24 full-screen layers are 50 MiPx of masks, as much as real 4K typesetting
const HEAVY_OVERLAP_ASS = `${MIXED_AND_REUSE_ASS.slice(0, MIXED_AND_REUSE_ASS.indexOf('Dialogue:'))}${Array.from(
  { length: 24 },
  (_, i) =>
    `Dialogue: ${i},0:00:00.00,0:00:01.00,Tiny,,0,0,0,,{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H0000FF&\\p1}m 0 0 l 640 0 640 360 0 360`
).join('\n')}`

describe('WASM renderBlendPart parity and MT dispatch safety', () => {
  test.skipIf(!hasStWasm)(
    'matches a float32 reference within one level on small (<512 px), large (>=512 px), diagonal, and reused frames',
    async () => {
      const loaded = await loadStWasmIsolated()
      const width = 640
      const height = 360
      const handle = createWasmInstance(loaded, width, height)
      try {
        loadTrackMem(loaded, handle, MIXED_AND_REUSE_ASS)

        // ST build clamps blend threads safely to 1 regardless of requested value.
        for (const requested of [4, 1, 8, 0, -2]) {
          loaded.Module._akarisub_set_blend_threads(handle, requested)
          expect(loaded.Module._akarisub_get_blend_threads(handle)).toBe(1)
        }

        // Frame 0.5s: mixes images of a few pixels with large ones
        const refMixed = renderReferenceFromRaw(loaded, handle, 0.5, width, height)
        expect(refMixed.smallCount).toBeGreaterThan(0)
        expect(refMixed.largeCount).toBeGreaterThan(0)
        const blendMixed = renderBlendCanvas(loaded, handle, 0.5, width, height)
        expect(maxVisibleDiff(blendMixed.canvas, refMixed.canvas)).toBeLessThanOrEqual(1)

        // Frame 1.5s: sparse diagonal frame after full-width blur (verifies dirty-row zero-on-read)
        for (const adaptive of [0, 1]) {
          loaded.Module._akarisub_set_adaptive_blend_layouts(handle, adaptive)
          const refDiag = renderReferenceFromRaw(loaded, handle, 1.5, width, height)
          const blendDiag = renderBlendCanvas(loaded, handle, 1.5, width, height)
          expect(maxVisibleDiff(blendDiag.canvas, refDiag.canvas)).toBeLessThanOrEqual(1)
        }
        loaded.Module._akarisub_set_adaptive_blend_layouts(handle, 0)

        // Frame 2.5s (sub-threshold low alpha) followed by 3.5s whose part overlaps Frame 2.5s's
        // sub-threshold flat scratch indices, catching any missing low-alpha scratch zeroing.
        const refFaint = renderReferenceFromRaw(loaded, handle, 2.5, width, height)
        expect(refFaint.subThresholdCount).toBeGreaterThan(0)
        const blendFaint = renderBlendCanvas(loaded, handle, 2.5, width, height)
        expect(maxVisibleDiff(blendFaint.canvas, refFaint.canvas)).toBeLessThanOrEqual(1)

        const refAfter = renderReferenceFromRaw(loaded, handle, 3.5, width, height)
        const blendAfter = renderBlendCanvas(loaded, handle, 3.5, width, height)
        expect(blendAfter.maxPartArea).toBeGreaterThan(refFaint.minSubThresholdPartIdx)
        expect(maxVisibleDiff(blendAfter.canvas, refAfter.canvas)).toBeLessThanOrEqual(1)
      } finally {
        loaded.Module._akarisub_destroy(handle)
      }
    }
  )

  test('the worker has room for every image that the native limit admits', () => {
    const native = readFileSync(join(WASM_PATHS.rootDir, 'src/AkariSub.cpp'), 'utf8').match(/MAX_RENDER_IMAGES = (\d+);/)
    const worker = readFileSync(join(WASM_PATHS.rootDir, 'src/ts/worker.ts'), 'utf8').match(
      /RENDER_COLLECT_MAX_IMAGES = (\d+)/
    )
    expect(Number(native?.[1])).toBeGreaterThan(0)
    expect(Number(worker?.[1])).toBeGreaterThanOrEqual(Number(native?.[1]))
  })

  test.skipIf(!hasStWasm)('draws frames whose overlapping masks exceed the canvas many times', async () => {
    const loaded = await loadStWasmIsolated()
    const handle = createWasmInstance(loaded, 1920, 1080)
    const maxItems = 3 + 256 * 8
    const outPtr = loaded.Module._malloc(maxItems * 4)
    try {
      loadTrackMem(loaded, handle, HEAVY_OVERLAP_ASS)
      expect(loaded.Module._akarisub_render_raw_collect(handle, 0.5, 1, outPtr, maxItems)).toBe(24)
      const { canvas } = renderBlendCanvas(loaded, handle, 0.5, 1920, 1080)
      const center = (540 * 1920 + 960) * 4
      expect(Array.from(canvas.subarray(center, center + 4))).toEqual([255, 0, 0, 255])
    } finally {
      loaded.Module._free(outPtr)
      loaded.Module._akarisub_destroy(handle)
    }
  })

  test.skipIf(!hasMtChromium)(
    'safely toggles MT pool threads across raw, atlas, and blend renders with bit-exact parity',
    async () => {
      // If ST WASM is also built, compute reference blend hashes for cross-build parity.
      let stExpectedHashes: { h05: number; h15: number; h45: number } | null = null
      if (hasStWasm) {
        const stLoaded = await loadStWasmIsolated()
        const stHandle = createWasmInstance(stLoaded, 640, 360)
        try {
          loadTrackMem(stLoaded, stHandle, MIXED_AND_REUSE_ASS)
          stLoaded.Module._akarisub_set_adaptive_blend_layouts(stHandle, 1)
          stExpectedHashes = {
            h05: fnv1aHash(renderBlendCanvas(stLoaded, stHandle, 0.5, 640, 360).canvas),
            h15: fnv1aHash(renderBlendCanvas(stLoaded, stHandle, 1.5, 640, 360).canvas),
            h45: fnv1aHash(renderBlendCanvas(stLoaded, stHandle, 4.5, 640, 360).canvas)
          }
        } finally {
          stLoaded.Module._akarisub_destroy(stHandle)
        }
      }

      const COOP_HEADERS = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store'
      }

      const workerCode = `
        const ASS = ${JSON.stringify(MIXED_AND_REUSE_ASS)};
        function allocCString(Module, str) {
          const enc = new TextEncoder().encode(str);
          const ptr = Module._malloc(enc.length + 1);
          const u8 = new Uint8Array(self.wasmMemory.buffer);
          u8.set(enc, ptr);
          u8[ptr + enc.length] = 0;
          return ptr;
        }
        function hashBlend(Module, h, tm, w, hh, outPtr, maxItems) {
          const n = Module._akarisub_render_blend_collect(h, tm, 1, outPtr, maxItems);
          const h32 = new Int32Array(self.wasmMemory.buffer);
          const hu8 = new Uint8Array(self.wasmMemory.buffer);
          const base = outPtr >> 2;
          const full = new Uint8Array(w * hh * 4);
          for (let i = 0; i < n; i++) {
            const p = base + 3 + i * 5;
            const x = h32[p], y = h32[p + 1], pw = h32[p + 2], ph = h32[p + 3], ptr = h32[p + 4] >>> 0;
            for (let r = 0; r < ph; r++) {
              full.set(hu8.subarray(ptr + r * pw * 4, ptr + (r + 1) * pw * 4), ((y + r) * w + x) * 4);
            }
          }
          let hash = 2166136261 >>> 0;
          let nonZeroAlpha = 0;
          for (let i = 0; i < full.length; i++) {
            hash ^= full[i];
            hash = Math.imul(hash, 16777619) >>> 0;
            if ((i & 3) === 3 && full[i] > 0) nonZeroAlpha++;
          }
          return { hash: hash >>> 0, planes: n, nonZeroAlpha };
        }
        self.onmessage = async (ev) => {
          try {
            const { jsUrl, wasmUrl, fontBuf } = ev.data;
            const glue = await import(jsUrl);
            const Module = await glue.default({
              mainScriptUrlOrBlob: jsUrl,
              locateFile: (p) => (p.endsWith('.wasm') ? wasmUrl : p)
            });
            const fn = allocCString(Module, 'Liberation Sans');
            const h = Module._akarisub_create(640, 360, fn, 0);
            Module._free(fn);
            const defaultThreads = Module._akarisub_get_blend_threads(h);
            const fontBytes = new Uint8Array(fontBuf);
            const fp = Module._malloc(fontBytes.length);
            new Uint8Array(self.wasmMemory.buffer).set(fontBytes, fp);
            const fName = allocCString(Module, 'default.woff2');
            const fontAccepted = Module._akarisub_add_font(h, fName, fp, fontBytes.length);
            Module._free(fName);
            Module._akarisub_reload_fonts(h);
            const tp = allocCString(Module, ASS);
            Module._akarisub_create_track_mem(h, tp);
            Module._free(tp);
            Module._akarisub_set_adaptive_blend_layouts(h, 1);

            const rawMax = 3 + 2048 * 8;
            const rawOut = Module._malloc(rawMax * 4);
            const atlasOut = Module._malloc(9 * 4);
            const blendMax = 3 + 16 * 5;
            const blendOut = Module._malloc(blendMax * 4);

            const seq = [4, 1, 2, 3, 8, 1, 4];
            const observed = [];
            const rawCounts = [];
            const atlasStatuses = [];
            const atlasInstances = [];
            const frames05 = [];
            const frames15 = [];
            const frames45 = [];
            for (const tc of seq) {
              Module._akarisub_set_blend_threads(h, tc);
              observed.push(Module._akarisub_get_blend_threads(h));
              rawCounts.push(Module._akarisub_render_raw_collect(h, 0.5, 1, rawOut, rawMax));
              Module._akarisub_render_atlas_collect(h, 0.5, 1, rawOut, rawMax, atlasOut, 1024, 8);
              const av = new Int32Array(self.wasmMemory.buffer, atlasOut, 9);
              atlasStatuses.push(av[0]);
              atlasInstances.push(av[1]);
              frames05.push(hashBlend(Module, h, 0.5, 640, 360, blendOut, blendMax));
              frames15.push(hashBlend(Module, h, 1.5, 640, 360, blendOut, blendMax));
              // enough events for libass to render them on all threads
              frames45.push(hashBlend(Module, h, 4.5, 640, 360, blendOut, blendMax));
            }
            Module._akarisub_destroy(h);
            Module._free(rawOut);
            Module._free(atlasOut);
            Module._free(blendOut);
            self.postMessage({
              ok: true,
              isolated: self.crossOriginIsolated,
              defaultThreads,
              fontAccepted,
              seq,
              observed,
              rawCounts,
              atlasStatuses,
              atlasInstances,
              frames05,
              frames15,
              frames45
            });
          } catch (err) {
            self.postMessage({ ok: false, error: String(err && err.stack ? err.stack : err) });
          }
        };
      `

      const html = `<!doctype html><meta charset="utf-8"><script type="module">
        let result;
        try {
          const fontBuf = await (await fetch('/font')).arrayBuffer();
          const w = new Worker('/worker.js', { type: 'module' });
          result = await new Promise((resolve) => {
            w.onmessage = (e) => { w.terminate(); resolve(e.data); };
            w.onerror = (e) => { w.terminate(); resolve({ ok: false, error: e.message || String(e) }); };
            w.onmessageerror = () => { w.terminate(); resolve({ ok: false, error: 'worker messageerror' }); };
            w.postMessage({
              jsUrl: location.origin + '/akarisub-mt.js',
              wasmUrl: location.origin + '/akarisub-mt.wasm',
              fontBuf
            });
          });
        } catch (err) {
          result = { ok: false, error: String(err && err.stack ? err.stack : err) };
        }
        await fetch('/done', { method: 'POST', body: JSON.stringify(result) });
      </script>`

      let resolveDone!: (value: Record<string, unknown>) => void
      const done = new Promise<Record<string, unknown>>((res) => {
        resolveDone = res
      })

      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === '/done' && req.method === 'POST') {
            resolveDone((await req.json()) as Record<string, unknown>)
            return new Response('ok', { headers: COOP_HEADERS })
          }
          if (url.pathname === '/') {
            return new Response(html, { headers: { ...COOP_HEADERS, 'content-type': 'text/html' } })
          }
          if (url.pathname === '/worker.js') {
            return new Response(workerCode, { headers: { ...COOP_HEADERS, 'content-type': 'application/javascript' } })
          }
          if (url.pathname === '/font') {
            return new Response(readFileSync(WASM_PATHS.defaultFont), {
              headers: { ...COOP_HEADERS, 'content-type': 'font/woff2' }
            })
          }
          if (url.pathname === '/akarisub-mt.js') {
            return new Response(readFileSync(WASM_PATHS.mtJs), {
              headers: { ...COOP_HEADERS, 'content-type': 'application/javascript' }
            })
          }
          if (url.pathname === '/akarisub-mt.wasm') {
            return new Response(readFileSync(WASM_PATHS.mtWasm), {
              headers: { ...COOP_HEADERS, 'content-type': 'application/wasm' }
            })
          }
          return new Response('not found', { status: 404, headers: COOP_HEADERS })
        }
      })

      const proc = Bun.spawn(
        [CHROMIUM_BIN, '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', `http://127.0.0.1:${server.port}/`],
        { stdout: 'ignore', stderr: 'ignore' }
      )
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      try {
        const result = await Promise.race([
          done,
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => reject(new Error('Chromium MT test timed out')), 30_000)
          })
        ])
        expect(result.ok).toBe(true)
        expect(result.isolated).toBe(true)
        expect(result.defaultThreads).toBe(4)
        expect(result.fontAccepted).toBe(1)
        expect(result.observed).toEqual(result.seq)

        const rawCounts = result.rawCounts as number[]
        const atlasStatuses = result.atlasStatuses as number[]
        const atlasInstances = result.atlasInstances as number[]
        expect(rawCounts[0]).toBeGreaterThan(0)
        expect(rawCounts.every((c) => c === rawCounts[0])).toBe(true)
        expect(atlasStatuses.every((s) => s === 1)).toBe(true)
        expect(atlasInstances[0]).toBeGreaterThan(0)
        expect(atlasInstances.every((c) => c === atlasInstances[0])).toBe(true)

        const f05 = result.frames05 as Array<{ hash: number; planes: number; nonZeroAlpha: number }>
        const f15 = result.frames15 as Array<{ hash: number; planes: number; nonZeroAlpha: number }>
        expect(f05[0].planes).toBeGreaterThan(0)
        expect(f05[0].nonZeroAlpha).toBeGreaterThan(0)
        expect(f15[0].planes).toBeGreaterThan(0)
        expect(f15[0].nonZeroAlpha).toBeGreaterThan(0)
        expect(f05[0].hash).not.toBe(f15[0].hash)
        expect(f05.every((f) => f.hash === f05[0].hash && f.planes === f05[0].planes)).toBe(true)
        expect(f15.every((f) => f.hash === f15[0].hash && f.planes === f15[0].planes)).toBe(true)
        const f45 = result.frames45 as Array<{ hash: number; planes: number; nonZeroAlpha: number }>
        expect(f45[0].nonZeroAlpha).toBeGreaterThan(0)
        expect(f45.every((f) => f.hash === f45[0].hash && f.planes === f45[0].planes)).toBe(true)

        if (stExpectedHashes) {
          expect(f05[0].hash).toBe(stExpectedHashes.h05)
          expect(f15[0].hash).toBe(stExpectedHashes.h15)
          expect(f45[0].hash).toBe(stExpectedHashes.h45)
        }
      } finally {
        clearTimeout(timeoutId)
        proc.kill()
        server.stop(true)
      }
    },
    35_000
  )
})
