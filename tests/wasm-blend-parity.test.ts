import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT_DIR = resolve(import.meta.dir, '..')
const PKG_DIR = join(ROOT_DIR, 'pkg')
const ST_JS = join(PKG_DIR, 'akarisub.js')
const ST_WASM = join(PKG_DIR, 'akarisub.wasm')
const MT_JS = join(PKG_DIR, 'akarisub-mt.js')
const MT_WASM = join(PKG_DIR, 'akarisub-mt.wasm')
const FONT_PATH = join(ROOT_DIR, 'assets/default.woff2')
const CHROMIUM_BIN = '/usr/bin/chromium'

const hasStWasm = existsSync(ST_JS) && existsSync(ST_WASM) && existsSync(FONT_PATH)
const hasMtChromium = hasStWasm && existsSync(MT_JS) && existsSync(MT_WASM) && existsSync(CHROMIUM_BIN)

interface LoadedWasm {
  Module: Record<string, (...args: number[]) => number>
  getHeapU8: () => Uint8Array
  getHeap32: () => Int32Array
}

async function loadStWasm(): Promise<LoadedWasm> {
  const g = globalThis as Record<string, unknown>
  g.self = globalThis
  if (!g.location) {
    g.location = { href: 'http://localhost/worker.js' }
  }
  const wasmBytes = readFileSync(ST_WASM)
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(wasmBytes, { headers: { 'content-type': 'application/wasm' } })) as unknown as typeof fetch
  try {
    const factory = (await import(ST_JS)).default as (
      opts?: Record<string, unknown>
    ) => Promise<Record<string, (...args: number[]) => number>>
    const Module = await factory({})
    const mem = g.wasmMemory as WebAssembly.Memory
    return {
      Module,
      getHeapU8: () => new Uint8Array(mem.buffer),
      getHeap32: () => new Int32Array(mem.buffer)
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

function allocCString(loaded: LoadedWasm, str: string): number {
  const encoded = new TextEncoder().encode(str)
  const ptr = loaded.Module._malloc(encoded.length + 1)
  const heap = loaded.getHeapU8()
  heap.set(encoded, ptr)
  heap[ptr + encoded.length] = 0
  return ptr
}

function createInstance(loaded: LoadedWasm, width: number, height: number): number {
  const fontBytes = new Uint8Array(readFileSync(FONT_PATH))
  const fontFamilyPtr = allocCString(loaded, 'Liberation Sans')
  const handle = loaded.Module._akarisub_create(width, height, fontFamilyPtr, 0)
  loaded.Module._free(fontFamilyPtr)

  const fontDataPtr = loaded.Module._malloc(fontBytes.length)
  loaded.getHeapU8().set(fontBytes, fontDataPtr)
  const fontNamePtr = allocCString(loaded, 'default.woff2')
  const accepted = loaded.Module._akarisub_add_font(handle, fontNamePtr, fontDataPtr, fontBytes.length)
  loaded.Module._free(fontNamePtr)
  expect(accepted).toBe(1)
  loaded.Module._akarisub_reload_fonts(handle)
  return handle
}

function loadTrack(loaded: LoadedWasm, handle: number, ass: string): void {
  const ptr = allocCString(loaded, ass)
  loaded.Module._akarisub_create_track_mem(handle, ptr)
  loaded.Module._free(ptr)
}

function renderBlendCanvas(
  loaded: LoadedWasm,
  handle: number,
  tm: number,
  width: number,
  height: number
): Uint8Array {
  const maxItems = 3 + 16 * 5
  const outPtr = loaded.Module._malloc(maxItems * 4)
  try {
    const written = loaded.Module._akarisub_render_blend_collect(handle, tm, 1, outPtr, maxItems)
    const heap32 = loaded.getHeap32()
    const heapU8 = loaded.getHeapU8()
    const base = outPtr >> 2
    const canvas = new Uint8Array(width * height * 4)
    for (let i = 0; i < written; i++) {
      const p = base + 3 + i * 5
      const x = heap32[p]
      const y = heap32[p + 1]
      const w = heap32[p + 2]
      const h = heap32[p + 3]
      const imgPtr = heap32[p + 4] >>> 0
      for (let row = 0; row < h; row++) {
        const srcOff = imgPtr + row * w * 4
        const dstOff = ((y + row) * width + x) * 4
        canvas.set(heapU8.subarray(srcOff, srcOff + w * 4), dstOff)
      }
    }
    return canvas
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
): { canvas: Uint8Array; smallCount: number; largeCount: number } {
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
      }
    }

    return { canvas, smallCount, largeCount }
  } finally {
    loaded.Module._free(outPtr)
  }
}

function countByteDiffs(a: Uint8Array, b: Uint8Array): number {
  let diffs = 0
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diffs++
  }
  return diffs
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
Dialogue: 0,0:00:03.00,0:00:04.00,Tiny,,0,0,0,,{\\an7\\pos(120,100)}AFTER FAINT`

describe('WASM renderBlendPart parity and MT dispatch safety', () => {
  test.skipIf(!hasStWasm)(
    'matches float32 reference bit-exactly on small (<512 px), large (>=512 px), diagonal, and reused frames',
    async () => {
      const loaded = await loadStWasm()
      const width = 640
      const height = 360
      const handle = createInstance(loaded, width, height)
      try {
        loadTrack(loaded, handle, MIXED_AND_REUSE_ASS)

        // ST build clamps blend threads safely to 1 regardless of requested value.
        for (const requested of [4, 1, 8, 0, -2]) {
          loaded.Module._akarisub_set_blend_threads(handle, requested)
          expect(loaded.Module._akarisub_get_blend_threads(handle)).toBe(1)
        }

        // Frame 0.5s: exercises both <512 px on-the-fly SIMD and >=512 px LUT + last_color cache
        const refMixed = renderReferenceFromRaw(loaded, handle, 0.5, width, height)
        expect(refMixed.smallCount).toBeGreaterThan(0)
        expect(refMixed.largeCount).toBeGreaterThan(0)
        const blendMixed = renderBlendCanvas(loaded, handle, 0.5, width, height)
        expect(countByteDiffs(blendMixed, refMixed.canvas)).toBe(0)

        // Frame 1.5s: sparse diagonal frame after full-width blur (verifies dirty-row zero-on-read)
        for (const adaptive of [0, 1]) {
          loaded.Module._akarisub_set_adaptive_blend_layouts(handle, adaptive)
          const refDiag = renderReferenceFromRaw(loaded, handle, 1.5, width, height)
          const blendDiag = renderBlendCanvas(loaded, handle, 1.5, width, height)
          expect(countByteDiffs(blendDiag, refDiag.canvas)).toBe(0)
        }
        loaded.Module._akarisub_set_adaptive_blend_layouts(handle, 0)

        // Frame 2.5s (sub-threshold low alpha) followed by 3.5s (ensures low-alpha scratch is zeroed)
        const refFaint = renderReferenceFromRaw(loaded, handle, 2.5, width, height)
        const blendFaint = renderBlendCanvas(loaded, handle, 2.5, width, height)
        expect(countByteDiffs(blendFaint, refFaint.canvas)).toBe(0)

        const refAfter = renderReferenceFromRaw(loaded, handle, 3.5, width, height)
        const blendAfter = renderBlendCanvas(loaded, handle, 3.5, width, height)
        expect(countByteDiffs(blendAfter, refAfter.canvas)).toBe(0)
      } finally {
        loaded.Module._akarisub_destroy(handle)
      }
    }
  )

  test.skipIf(!hasMtChromium)(
    'safely toggles MT pool threads across raw, atlas, and blend renders with bit-exact parity',
    async () => {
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
          for (let i = 0; i < full.length; i++) {
            hash ^= full[i];
            hash = Math.imul(hash, 16777619) >>> 0;
          }
          return hash >>> 0;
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
            Module._akarisub_add_font(h, fName, fp, fontBytes.length);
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

            const seq = [4, 1, 2, 3, 4, 1, 4];
            const observed = [];
            const hashes05 = [];
            const hashes15 = [];
            for (const tc of seq) {
              Module._akarisub_set_blend_threads(h, tc);
              observed.push(Module._akarisub_get_blend_threads(h));
              Module._akarisub_render_raw_collect(h, 0.5, 1, rawOut, rawMax);
              Module._akarisub_render_atlas_collect(h, 0.5, 1, rawOut, rawMax, atlasOut, 1024, 8);
              hashes05.push(hashBlend(Module, h, 0.5, 640, 360, blendOut, blendMax));
              hashes15.push(hashBlend(Module, h, 1.5, 640, 360, blendOut, blendMax));
            }
            Module._akarisub_destroy(h);
            Module._free(rawOut);
            Module._free(atlasOut);
            Module._free(blendOut);
            self.postMessage({
              ok: true,
              isolated: self.crossOriginIsolated,
              defaultThreads,
              seq,
              observed,
              hashes05,
              hashes15
            });
          } catch (err) {
            self.postMessage({ ok: false, error: String(err && err.stack ? err.stack : err) });
          }
        };
      `

      const html = `<!doctype html><meta charset="utf-8"><script type="module">
        const fontBuf = await (await fetch('/font')).arrayBuffer();
        const w = new Worker('/worker.js', { type: 'module' });
        const result = await new Promise((resolve, reject) => {
          w.onmessage = (e) => { w.terminate(); resolve(e.data); };
          w.onerror = (e) => { w.terminate(); reject(e); };
          w.postMessage({
            jsUrl: location.origin + '/akarisub-mt.js',
            wasmUrl: location.origin + '/akarisub-mt.wasm',
            fontBuf
          });
        });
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
            return new Response(readFileSync(FONT_PATH), { headers: { ...COOP_HEADERS, 'content-type': 'font/woff2' } })
          }
          if (url.pathname === '/akarisub-mt.js') {
            return new Response(readFileSync(MT_JS), {
              headers: { ...COOP_HEADERS, 'content-type': 'application/javascript' }
            })
          }
          if (url.pathname === '/akarisub-mt.wasm') {
            return new Response(readFileSync(MT_WASM), {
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
      try {
        const result = await Promise.race([
          done,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Chromium MT test timed out')), 30_000))
        ])
        expect(result.ok).toBe(true)
        expect(result.isolated).toBe(true)
        expect(result.defaultThreads).toBe(4)
        expect(result.observed).toEqual(result.seq)
        const h05 = result.hashes05 as number[]
        const h15 = result.hashes15 as number[]
        expect(h05.every((v) => v === h05[0])).toBe(true)
        expect(h15.every((v) => v === h15[0])).toBe(true)
      } finally {
        proc.kill()
        server.stop(true)
      }
    },
    35_000
  )
})
