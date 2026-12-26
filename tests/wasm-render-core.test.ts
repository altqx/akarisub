import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import AkariSub from '../src/ts/akarisub'

const repoRoot = resolve(import.meta.dir, '..')
const wasmPath = resolve(repoRoot, 'pkg/akarisub.wasm')
const gluePath = resolve(repoRoot, 'pkg/akarisub.js')
const fontPath = resolve(repoRoot, 'assets/default.woff2')
const hasWasm = existsSync(wasmPath) && existsSync(gluePath) && existsSync(fontPath)

interface WasmHarness {
  mod: any
  mem: WebAssembly.Memory
  u8: () => Uint8Array
  i32: () => Int32Array
  u32: () => Uint32Array
  allocStr: (s: string) => number
  readStr: (ptr: number) => string
  createInstance: (w: number, h: number) => number
  loadTrack: (h: number, ass: string) => void
  renderBlend: (h: number, tm: number, force?: number) => {
    changed: number
    count: number
    planes: Array<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }>
  }
  renderImage: (h: number, tm: number, force?: number) => {
    changed: number
    count: number
    images: Array<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }>
  }
  renderRaw: (h: number, tm: number, force?: number) => {
    changed: number
    count: number
    images: Array<{
      x: number
      y: number
      w: number
      h: number
      bitmap: Uint8Array
      color: number
      stride: number
      type: number
    }>
  }
  renderAtlas: (
    h: number,
    tm: number,
    force?: number,
    maxSize?: number,
    maxPages?: number
  ) => {
    changed: number
    count: number
    status: number
    nInstances: number
    pageWidth: number
    pageHeight: number
    nPages: number
    pixelsChanged: number
    instancesChanged: number
  }
  getEmptyWindow: (h: number, tm: number) => { empty: boolean; nextStartMs: number }
  getEventTimeRange: (h: number) => { hasEvents: boolean; minStartMs: number; maxEndMs: number }
}

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

let cachedHarness: Promise<WasmHarness> | null = null

async function getHarness(): Promise<WasmHarness> {
  if (cachedHarness) return cachedHarness
  cachedHarness = (async () => {
    const wasmBytes = readFileSync(wasmPath)
    const fontBytes = readFileSync(fontPath)
    ;(globalThis as any).self = globalThis
    const origFetch = globalThis.fetch
    ;(globalThis as any).fetch = async () =>
      new Response(wasmBytes, { headers: { 'Content-Type': 'application/wasm' } })
    let mod: any
    try {
      const glue = await import(gluePath)
      mod = await glue.default({
        wasm: wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength)
      })
    } finally {
      ;(globalThis as any).fetch = origFetch
    }
    const mem: WebAssembly.Memory = (globalThis as any).wasmMemory
    const u8 = () => new Uint8Array(mem.buffer)
    const i32 = () => new Int32Array(mem.buffer)
    const u32 = () => new Uint32Array(mem.buffer)

    const allocStr = (s: string): number => {
      const bytes = TEXT_ENCODER.encode(s)
      const ptr = mod._malloc(bytes.length + 1)
      const heap = u8()
      heap.set(bytes, ptr)
      heap[ptr + bytes.length] = 0
      return ptr
    }

    const readStr = (ptr: number): string => {
      if (!ptr) return ''
      const heap = u8()
      let end = ptr
      while (heap[end] !== 0) end++
      return TEXT_DECODER.decode(heap.subarray(ptr, end))
    }

    const createInstance = (w: number, h: number): number => {
      const defFontPtr = allocStr('Liberation Sans')
      const handle = mod._akarisub_create(w, h, defFontPtr, 0)
      mod._free(defFontPtr)

      // Attach default font so glyphs render identically without fontconfig
      const namePtr = allocStr('default.woff2')
      const dataPtr = mod._malloc(fontBytes.length)
      u8().set(fontBytes, dataPtr)
      const accepted = mod._akarisub_add_font(handle, namePtr, dataPtr, fontBytes.length)
      mod._free(namePtr)
      expect(accepted).toBe(1)
      mod._akarisub_reload_fonts(handle)
      return handle
    }

    const loadTrack = (h: number, ass: string): void => {
      const ptr = allocStr(ass)
      mod._akarisub_create_track_mem(h, ptr)
      mod._free(ptr)
    }

    const MAX_ITEMS = 3 + 4096 * 8
    const outPtr = mod._malloc(MAX_ITEMS * 4)
    const atlasOutPtr = mod._malloc(9 * 4)
    const rangeOutPtr = mod._malloc(2 * 4)

    const renderBlend = (h: number, tm: number, force = 0) => {
      const written = mod._akarisub_render_blend_collect(h, tm, force, outPtr, MAX_ITEMS)
      const view = i32()
      const base = outPtr >> 2
      const changed = view[base]
      const count = view[base + 1]
      const planes: Array<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }> = []
      const heap = u8()
      for (let i = 0; i < written; i++) {
        const off = base + 3 + i * 5
        const x = view[off]
        const y = view[off + 1]
        const w = view[off + 2]
        const hh = view[off + 3]
        const ptr = view[off + 4] >>> 0
        planes.push({ x, y, w, h: hh, rgba: heap.slice(ptr, ptr + w * hh * 4) })
      }
      return { changed, count, planes }
    }

    const renderImage = (h: number, tm: number, force = 0) => {
      const written = mod._akarisub_render_image_collect(h, tm, force, outPtr, MAX_ITEMS)
      const view = i32()
      const base = outPtr >> 2
      const changed = view[base]
      const count = view[base + 1]
      const images: Array<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }> = []
      const heap = u8()
      for (let i = 0; i < written; i++) {
        const off = base + 3 + i * 5
        const x = view[off]
        const y = view[off + 1]
        const w = view[off + 2]
        const hh = view[off + 3]
        const ptr = view[off + 4] >>> 0
        images.push({ x, y, w, h: hh, rgba: heap.slice(ptr, ptr + w * hh * 4) })
      }
      return { changed, count, images }
    }

    const renderRaw = (h: number, tm: number, force = 0) => {
      const written = mod._akarisub_render_raw_collect(h, tm, force, outPtr, MAX_ITEMS)
      const view = i32()
      const base = outPtr >> 2
      const changed = view[base]
      const count = view[base + 1]
      const images: Array<{
        x: number
        y: number
        w: number
        h: number
        bitmap: Uint8Array
        color: number
        stride: number
        type: number
      }> = []
      const heap = u8()
      for (let i = 0; i < written; i++) {
        const off = base + 3 + i * 8
        const x = view[off]
        const y = view[off + 1]
        const w = view[off + 2]
        const hh = view[off + 3]
        const ptr = view[off + 4] >>> 0
        const color = view[off + 5] >>> 0
        const stride = view[off + 6]
        const type = view[off + 7]
        const len = hh > 0 ? stride * (hh - 1) + w : 0
        images.push({ x, y, w, h: hh, bitmap: heap.slice(ptr, ptr + len), color, stride, type })
      }
      return { changed, count, images }
    }

    const renderAtlas = (h: number, tm: number, force = 0, maxSize = 2048, maxPages = 16) => {
      const written = mod._akarisub_render_atlas_collect(
        h,
        tm,
        force,
        outPtr,
        MAX_ITEMS,
        atlasOutPtr,
        maxSize,
        maxPages
      )
      const view = i32()
      const base = outPtr >> 2
      const ab = atlasOutPtr >> 2
      return {
        changed: view[base],
        count: written,
        status: view[ab],
        nInstances: view[ab + 1],
        pageWidth: view[ab + 4],
        pageHeight: view[ab + 5],
        nPages: view[ab + 6],
        pixelsChanged: view[ab + 7],
        instancesChanged: view[ab + 8]
      }
    }

    const getEmptyWindow = (h: number, tm: number) => {
      const empty = mod._akarisub_get_empty_window(h, tm, rangeOutPtr)
      const nextStartMs = i32()[rangeOutPtr >> 2]
      return { empty: empty === 1, nextStartMs }
    }

    const getEventTimeRange = (h: number) => {
      const hasEvents = mod._akarisub_get_event_time_range(h, rangeOutPtr)
      const view = i32()
      const base = rangeOutPtr >> 2
      return { hasEvents: hasEvents === 1, minStartMs: view[base], maxEndMs: view[base + 1] }
    }

    return {
      mod,
      mem,
      u8,
      i32,
      u32,
      allocStr,
      readStr,
      createInstance,
      loadTrack,
      renderBlend,
      renderImage,
      renderRaw,
      renderAtlas,
      getEmptyWindow,
      getEventTimeRange
    }
  })()
  return cachedHarness
}

function compositePlanes(
  width: number,
  height: number,
  planes: Array<{ x: number; y: number; w: number; h: number; rgba: Uint8Array }>
): Uint8Array {
  const canvas = new Uint8Array(width * height * 4)
  for (const p of planes) {
    for (let y = 0; y < p.h; y++) {
      const dstY = p.y + y
      if (dstY < 0 || dstY >= height) continue
      const srcRow = y * p.w * 4
      const dstRow = (dstY * width + p.x) * 4
      canvas.set(p.rgba.subarray(srcRow, srcRow + p.w * 4), dstRow)
    }
  }
  return canvas
}

function countDiffBytes(a: Uint8Array, b: Uint8Array): number {
  expect(a.length).toBe(b.length)
  let diffs = 0
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diffs++
  }
  return diffs
}

function assHeader(w = 1280, h = 720): string {
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,2,2,20,20,20,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`
}

describe('adaptiveBlendLayouts default option', () => {
  test('defaults to true and preserves explicit false override', async () => {
    const posted: any[] = []
    const origWorker = globalThis.Worker
    const origDoc = globalThis.document
    const origHtmlCanvas = globalThis.HTMLCanvasElement
    const origImageData = globalThis.ImageData
    const origCreateImageBitmap = (globalThis as any).createImageBitmap

    class MockWorker {
      onmessage: any = null
      onerror: any = null
      postMessage(msg: any) {
        posted.push(msg)
      }
      terminate() {}
    }

    const fakeCtx = {
      clearRect() {},
      putImageData() {},
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(4) })
    }
    const fakeCanvas = () => ({
      width: 640,
      height: 360,
      style: {},
      getContext: () => fakeCtx,
      remove() {}
    })

    ;(globalThis as any).Worker = MockWorker
    ;(globalThis as any).document = {
      createElement: () => fakeCanvas()
    }
    ;(globalThis as any).HTMLCanvasElement = function () {}
    ;(globalThis as any).ImageData = class {
      data: Uint8ClampedArray
      constructor(d: Uint8ClampedArray) {
        this.data = d
      }
    }
    ;(globalThis as any).createImageBitmap = undefined

    try {
      const a = new AkariSub({ canvas: fakeCanvas() as any, offscreenRender: false })
      const b = new AkariSub({ canvas: fakeCanvas() as any, offscreenRender: false, adaptiveBlendLayouts: false })
      await new Promise((r) => setTimeout(r, 10))
      const inits = posted.filter((m) => m?.target === 'init')
      expect(inits.length).toBe(2)
      expect(inits[0].adaptiveBlendLayouts).toBe(true)
      expect(inits[1].adaptiveBlendLayouts).toBe(false)
      a.destroy()
      b.destroy()
    } finally {
      ;(globalThis as any).Worker = origWorker
      ;(globalThis as any).document = origDoc
      ;(globalThis as any).HTMLCanvasElement = origHtmlCanvas
      ;(globalThis as any).ImageData = origImageData
      ;(globalThis as any).createImageBitmap = origCreateImageBitmap
    }
  })
})

describe.skipIf(!hasWasm)('WASM render core optimizations & parity', () => {
  test('adaptiveBlendLayouts=true (default) is bit-exact with adaptiveBlendLayouts=false', async () => {
    const H = await getHarness()
    const w = 1280
    const h = 720
    const handle = H.createInstance(w, h)
    try {
      const ass =
        assHeader(w, h) +
        [
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\an7\\blur2\\c&H4488FF&\\3c&H102030&}Top Left Corner',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\an9\\alpha&H40&\\c&HFFAA22&}Top Right Sign',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\an1\\blur1.5\\c&H22FF66&}Bottom Left',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\an3\\c&HFF44AA&}Bottom Right',
          'Dialogue: 1,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(640,360)\\alpha&H60&\\bord4}Overlapping Center A',
          'Dialogue: 2,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(660,375)\\c&H00FFFF&\\alpha&H50&}Overlapping Center B'
        ].join('\n')
      H.loadTrack(handle, ass)

      // Default should already be adaptive_blend_layouts = true (more than 2 planes for 4 corners + center)
      const adaptive = H.renderBlend(handle, 1.0, 1)
      expect(adaptive.planes.length).toBeGreaterThanOrEqual(4)
      const adaptiveCanvas = compositePlanes(w, h, adaptive.planes)

      // Disable adaptive layouts explicitly and re-render
      H.mod._akarisub_set_adaptive_blend_layouts(handle, 0)
      const legacy = H.renderBlend(handle, 1.0, 1)
      expect(legacy.planes.length).toBeLessThanOrEqual(2)
      const legacyCanvas = compositePlanes(w, h, legacy.planes)

      expect(countDiffBytes(adaptiveCanvas, legacyCanvas)).toBe(0)
      // Sanity check that pixels are actually non-empty
      let nonZero = 0
      for (let i = 3; i < adaptiveCanvas.length; i += 4) if (adaptiveCanvas[i] > 0) nonZero++
      expect(nonZero).toBeGreaterThan(5000)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('SIMD128 decodeBitmap is bit-exact against scalar reference across all widths and opacities', async () => {
    const H = await getHarness()
    const w = 1280
    const h = 720
    const handle = H.createInstance(w, h)
    try {
      const ass =
        assHeader(w, h) +
        [
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(100,120)\\alpha&H00&\\c&H123456&\\3c&HABCDEF&}A',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(400,240)\\alpha&H7F&\\c&HFE5511&\\blur2}Semi-transparent blur 1234567890!',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(640,480)\\alpha&HFE&\\c&H336699&}Near-zero opacity edge case',
          'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(50,600)\\p1\\c&H88CC22&\\alpha&H33&}m 0 0 l 317 0 l 317 37 l 0 37{\\p0}'
        ].join('\n')
      H.loadTrack(handle, ass)

      const raw = H.renderRaw(handle, 1.0, 1)
      const decoded = H.renderImage(handle, 1.0, 1)
      expect(decoded.images.length).toBeGreaterThan(0)
      expect(decoded.images.length).toBe(raw.images.length)

      let totalPixels = 0
      for (let idx = 0; idx < raw.images.length; idx++) {
        const r = raw.images[idx]
        const d = decoded.images[idx]
        expect(d.x).toBe(r.x)
        expect(d.y).toBe(r.y)
        expect(d.w).toBe(r.w)
        expect(d.h).toBe(r.h)

        const opacity = 255 - (r.color & 0xff)
        const red = (r.color >>> 24) & 0xff
        const green = (r.color >>> 16) & 0xff
        const blue = (r.color >>> 8) & 0xff

        for (let y = 0; y < r.h; y++) {
          for (let x = 0; x < r.w; x++) {
            const m = r.bitmap[y * r.stride + x]
            const off = (y * r.w + x) * 4
            if (m === 0) {
              expect(d.rgba[off]).toBe(0)
              expect(d.rgba[off + 1]).toBe(0)
              expect(d.rgba[off + 2]).toBe(0)
              expect(d.rgba[off + 3]).toBe(0)
            } else {
              const expectedAlpha = Math.floor((opacity * m + 127) / 255)
              expect(d.rgba[off]).toBe(red)
              expect(d.rgba[off + 1]).toBe(green)
              expect(d.rgba[off + 2]).toBe(blue)
              expect(d.rgba[off + 3]).toBe(expectedAlpha)
            }
            totalPixels++
          }
        }
      }
      expect(totalPixels).toBeGreaterThan(10000)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('static-frame validity window caches static scenes and updates on cue boundaries and mutations', async () => {
    const H = await getHarness()
    const w = 1280
    const h = 720
    const handle = H.createInstance(w, h)
    try {
      const ass =
        assHeader(w, h) +
        [
          'Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Static Cue One',
          'Dialogue: 0,0:00:05.00,0:00:08.00,Default,,0,0,0,,Static Cue Two'
        ].join('\n')
      H.loadTrack(handle, ass)

      // Before first cue (empty)
      const f0 = H.renderBlend(handle, 0.2, 0)
      expect(f0.planes.length).toBe(0)
      const f0b = H.renderBlend(handle, 0.5, 0)
      expect(f0b.changed).toBe(0)

      // Enter cue 1 at 1.0s
      const f1 = H.renderBlend(handle, 1.0, 0)
      expect(f1.changed).not.toBe(0)
      expect(f1.planes.length).toBeGreaterThan(0)
      const c1 = compositePlanes(w, h, f1.planes)

      // Inside static window [1.0, 4.0) -> changed=0
      const f1Mid = H.renderBlend(handle, 2.5, 0)
      expect(f1Mid.changed).toBe(0)
      expect(f1Mid.planes.length).toBe(0)

      // Backward seek inside same static window [1.0, 4.0) -> changed=0
      const f1Back = H.renderBlend(handle, 1.5, 0)
      expect(f1Back.changed).toBe(0)

      // Forced render inside static window produces identical pixels
      const f1Force = H.renderBlend(handle, 2.5, 1)
      expect(countDiffBytes(compositePlanes(w, h, f1Force.planes), c1)).toBe(0)

      // Leave cue 1 at exact End=4.0s -> empty and changed != 0
      const fGap = H.renderBlend(handle, 4.0, 0)
      expect(fGap.changed).not.toBe(0)
      expect(fGap.planes.length).toBe(0)

      // Enter cue 2 at 5.0s -> visible and different from cue 1
      const f2 = H.renderBlend(handle, 5.0, 0)
      expect(f2.changed).not.toBe(0)
      expect(countDiffBytes(compositePlanes(w, h, f2.planes), c1)).toBeGreaterThan(0)

      // Mutation 1: eventSetStr (EVENT_TEXT = 2) invalidates static window immediately
      const newTextPtr = H.allocStr('Mutated Static Cue Two!')
      H.mod._akarisub_event_set_str(handle, 1, 2, newTextPtr)
      H.mod._free(newTextPtr)
      const f2MutText = H.renderBlend(handle, 5.5, 0)
      expect(f2MutText.changed).not.toBe(0)
      expect(countDiffBytes(compositePlanes(w, h, f2MutText.planes), compositePlanes(w, h, f2.planes))).toBeGreaterThan(0)

      // Populate static window again, then test Mutation 2: styleSetNum (STYLE_PRIMARY_COLOUR = 1)
      expect(H.renderBlend(handle, 5.6, 0).changed).toBe(0)
      H.mod._akarisub_style_set_num(handle, 1, 1, 0x0000ff00) // red/green color change
      const f2MutStyle = H.renderBlend(handle, 5.7, 0)
      expect(f2MutStyle.changed).not.toBe(0)

      // Mutation 3: resizeCanvas invalidates static window
      expect(H.renderBlend(handle, 5.8, 0).changed).toBe(0)
      H.mod._akarisub_resize_canvas(handle, 640, 360, 640, 360)
      const f2Resize = H.renderBlend(handle, 5.9, 0)
      expect(f2Resize.changed).not.toBe(0)
      H.mod._akarisub_resize_canvas(handle, w, h, w, h)
      H.renderBlend(handle, 6.0, 1)

      // Mutation 4: styleOverride + disableStyleOverride
      expect(H.renderBlend(handle, 6.1, 0).changed).toBe(0)
      H.mod._akarisub_style_override_index(handle, 1)
      const f2Override = H.renderBlend(handle, 6.2, 0)
      expect(f2Override.changed).not.toBe(0)
      H.mod._akarisub_disable_style_override(handle)
      const f2NoOverride = H.renderBlend(handle, 6.3, 0)
      expect(f2NoOverride.changed).not.toBe(0)

      // Mutation 5: eventSetInt (EVENT_DURATION = 1) shrinks cue 2 so it ends before 6.5s
      expect(H.renderBlend(handle, 6.4, 0).changed).toBe(0)
      H.mod._akarisub_event_set_int(handle, 1, 1, 1000) // Start=5000, Duration=1000 -> ends at 6000
      const f2Shortened = H.renderBlend(handle, 6.5, 0)
      expect(f2Shortened.changed).not.toBe(0)
      expect(f2Shortened.planes.length).toBe(0)

      // Mutation 6: pruneEvents invalidates static window when deleting active cue
      H.mod._akarisub_event_set_int(handle, 1, 1, 3000)
      expect(H.renderBlend(handle, 6.5, 0).planes.length).toBeGreaterThan(0)
      expect(H.renderBlend(handle, 6.6, 0).changed).toBe(0)
      H.mod._akarisub_prune_events(handle, 9000)
      const fAfterPrune = H.renderBlend(handle, 6.7, 0)
      expect(fAfterPrune.changed).not.toBe(0)
      expect(fAfterPrune.planes.length).toBe(0)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('static-frame validity window never caches animated tags or effects', async () => {
    const H = await getHarness()
    const w = 1280
    const h = 720
    const cases: Array<{ name: string; line: string; t1: number; t2: number }> = [
      {
        name: '\\t transform',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\t(0,2000,\\fs96)}Transform',
        t1: 0.2,
        t2: 1.5
      },
      {
        name: 'spaced \\ t transform',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\ t(0,2000,\\fs96)}Spaced Transform',
        t1: 0.2,
        t2: 1.5
      },
      {
        name: '\\move',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\move(100,100,900,500,0,2000)}Moving',
        t1: 0.2,
        t2: 1.5
      },
      {
        name: '\\fad',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\fad(1000,1000)}Fading',
        t1: 0.2,
        t2: 0.9
      },
      {
        name: '\\fade',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\fade(255,0,255,0,1000,1200,2000)}Fade7',
        t1: 0.2,
        t2: 0.9
      },
      {
        name: '\\k karaoke',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\k50}Kara{\\k50}oke',
        t1: 0.1,
        t2: 0.8
      },
      {
        name: '\\K karaoke',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\K100}Sweep',
        t1: 0.2,
        t2: 0.8
      },
      {
        name: '\\kf karaoke',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\kf100}SweepF',
        t1: 0.2,
        t2: 0.8
      },
      {
        name: '\\ko karaoke',
        line: 'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\ko50}Out{\\ko50}line',
        t1: 0.1,
        t2: 0.8
      },
      {
        name: 'Banner effect',
        line: 'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,Banner;10,Scrolling Banner Text',
        t1: 0.5,
        t2: 1.5
      },
      {
        name: 'Scroll up effect',
        line: 'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,Scroll up;0;720;10,Scrolling Up Text',
        t1: 0.5,
        t2: 1.5
      },
      {
        name: 'Scroll down effect',
        line: 'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,Scroll down;0;720;10,Scrolling Down Text',
        t1: 0.5,
        t2: 1.5
      }
    ]

    for (const tc of cases) {
      const handle = H.createInstance(w, h)
      try {
        H.loadTrack(handle, assHeader(w, h) + tc.line + '\n')
        const f1 = H.renderBlend(handle, tc.t1, 0)
        const f2 = H.renderBlend(handle, tc.t2, 0)
        expect(f2.changed, `${tc.name} must change between t1 and t2`).not.toBe(0)
        const diffs = countDiffBytes(compositePlanes(w, h, f1.planes), compositePlanes(w, h, f2.planes))
        expect(diffs, `${tc.name} pixels must differ between t1 and t2`).toBeGreaterThan(0)
      } finally {
        H.mod._akarisub_destroy(handle)
      }
    }
  })

  test('configurePrune auto-pruning still fires during static-window cache hits', async () => {
    const H = await getHarness()
    const handle = H.createInstance(1280, 720)
    try {
      const ass =
        assHeader(1280, 720) +
        [
          'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Old Cue',
          'Dialogue: 0,0:00:01.00,0:00:10.00,Default,,0,0,0,,Long Static Cue'
        ].join('\n')
      H.loadTrack(handle, ass)
      H.mod._akarisub_configure_prune(handle, 500) // prune events ended before now - 500ms

      // At 1.2s: Old Cue ended at 1000ms >= 700ms -> still 2 events; populates static window [1000, 10000)
      H.renderRaw(handle, 1.2, 0)
      expect(H.mod._akarisub_get_event_count(handle)).toBe(2)

      // At 2.0s: inside static window [1000, 10000), deadline = 1500ms > 1000ms -> Old Cue MUST be auto-pruned!
      const f2 = H.renderRaw(handle, 2.0, 0)
      expect(f2.changed).toBe(0)
      expect(H.mod._akarisub_get_event_count(handle)).toBe(1)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('atlas collect reuses cached atlas on static hit and repacks after resetAtlas', async () => {
    const H = await getHarness()
    const handle = H.createInstance(1280, 720)
    try {
      const ass = assHeader(1280, 720) + 'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,Atlas Static Test\n'
      H.loadTrack(handle, ass)

      const a1 = H.renderAtlas(handle, 1.5, 0)
      expect(a1.status).toBe(1)
      expect(a1.nInstances).toBeGreaterThan(0)
      expect(a1.pixelsChanged).toBe(1)
      expect(a1.instancesChanged).toBe(1)

      // Static window hit -> pixelsChanged=0, instancesChanged=0, identical geometry
      const a2 = H.renderAtlas(handle, 2.5, 0)
      expect(a2.status).toBe(1)
      expect(a2.changed).toBe(0)
      expect(a2.nInstances).toBe(a1.nInstances)
      expect(a2.pageWidth).toBe(a1.pageWidth)
      expect(a2.pageHeight).toBe(a1.pageHeight)
      expect(a2.nPages).toBe(a1.nPages)
      expect(a2.pixelsChanged).toBe(0)
      expect(a2.instancesChanged).toBe(0)

      // After atlas reset, next call within static window must report full upload again
      H.mod._akarisub_atlas_reset(handle)
      const a3 = H.renderAtlas(handle, 3.0, 0)
      expect(a3.status).toBe(1)
      expect(a3.nInstances).toBe(a1.nInstances)
      expect(a3.pixelsChanged).toBe(1)
      expect(a3.instancesChanged).toBe(1)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('pruneEvents with dropAnimations=1 preserves stripped survivors and strips subsequent appends', async () => {
    const H = await getHarness()
    const handle = H.createInstance(1280, 720)
    try {
      H.mod._akarisub_set_drop_animations(handle, 1)
      const lines = [assHeader(1280, 720)]
      for (let i = 0; i < 200; i++) {
        const s = i
        const e = i + 2
        const fmt = (sec: number) => {
          const mm = Math.floor(sec / 60)
          const ss = sec % 60
          return `0:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.00`
        }
        lines.push(`Dialogue: 0,${fmt(s)},${fmt(e)},Default,,0,0,0,,{\\fad(200,200)\\t(0,500,\\fs60)}Line ${i}`)
      }
      H.loadTrack(handle, lines.join('\n'))
      expect(H.mod._akarisub_get_event_count(handle)).toBe(200)

      // Prune first 100 events
      H.mod._akarisub_prune_events(handle, 100_000)
      const remaining = H.mod._akarisub_get_event_count(handle)
      expect(remaining).toBeLessThan(200)
      expect(remaining).toBeGreaterThan(0)

      // Every survivor must still have animation tags stripped
      for (let i = 0; i < remaining; i++) {
        const text = H.readStr(H.mod._akarisub_event_get_str(handle, i, 2))
        expect(text).not.toContain('\\fad')
        expect(text).not.toContain('\\t(')
      }

      // Appending a new animated event via processChunk after pruning must strip it too
      const chunk = '999,0,Default,,0,0,0,,{\\move(0,0,100,100)}Appended'
      const chunkPtr = H.allocStr(chunk)
      H.mod._akarisub_process_chunk(handle, chunkPtr, chunk.length, 300_000, 5000)
      H.mod._free(chunkPtr)
      const lastIdx = H.mod._akarisub_get_event_count(handle) - 1
      const appendedText = H.readStr(H.mod._akarisub_event_get_str(handle, lastIdx, 2))
      expect(appendedText).not.toContain('\\move')
      expect(appendedText).toContain('Appended')
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('64-event block cache getEmptyWindow & getEventTimeRange match brute-force oracle across mutations', async () => {
    const H = await getHarness()
    const handle = H.createInstance(1280, 720)
    try {
      // Build 320 unsorted events spanning 5 blocks, including gaps and zero-duration events
      const events: Array<{ start: number; dur: number }> = []
      const lines = [assHeader(1280, 720)]
      const fmtMs = (ms: number) => {
        const cs = Math.floor(ms / 10)
        const cc = cs % 100
        const totS = Math.floor(cs / 100)
        const ss = totS % 60
        const mm = Math.floor(totS / 60) % 60
        const hh = Math.floor(totS / 3600)
        return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cc).padStart(2, '0')}`
      }
      for (let i = 0; i < 320; i++) {
        // Permuted order so blocks have mixed ranges
        const slot = ((i * 73) % 320) * 1000
        const dur = i % 17 === 0 ? 0 : 400 // gap of 600ms between every slot
        events.push({ start: slot, dur })
        lines.push(`Dialogue: 0,${fmtMs(slot)},${fmtMs(slot + dur)},Default,,0,0,0,,E${i}`)
      }
      H.loadTrack(handle, lines.join('\n'))

      const oracleEmpty = (nowMs: number) => {
        let nextStart = -1
        for (const e of events) {
          const d = e.dur > 0 ? e.dur : 0
          if (e.start <= nowMs && nowMs < e.start + d) return { empty: false, nextStartMs: -1 }
          if (e.start > nowMs && (nextStart < 0 || e.start < nextStart)) nextStart = e.start
        }
        return { empty: true, nextStartMs: nextStart }
      }

      const verifyAll = () => {
        const range = H.getEventTimeRange(handle)
        let expMin = events[0].start
        let expMax = 0
        for (const e of events) {
          if (e.start < expMin) expMin = e.start
          const end = e.start + (e.dur > 0 ? e.dur : 0)
          if (end > expMax) expMax = end
        }
        expect(range.hasEvents).toBe(true)
        expect(range.minStartMs).toBe(expMin)
        expect(range.maxEndMs).toBe(expMax)

        const probes = [0, 100, 399, 400, 500, 999, 1000, 64_500, 128_200, 200_700, 319_200, 319_500, 400_000]
        for (const ms of probes) {
          const got = H.getEmptyWindow(handle, ms / 1000)
          const exp = oracleEmpty(ms)
          expect(got.empty, `at ${ms}ms`).toBe(exp.empty)
          if (exp.empty) {
            expect(got.nextStartMs, `nextStart at ${ms}ms`).toBe(exp.nextStartMs)
          }
        }
      }

      verifyAll()

      // Mutate timing in-place (eventSetInt)
      H.mod._akarisub_event_set_int(handle, 100, 0, 500_000)
      H.mod._akarisub_event_set_int(handle, 100, 1, 2000)
      events[100] = { start: 500_000, dur: 2000 }
      verifyAll()

      // Remove an event in the middle
      H.mod._akarisub_remove_event(handle, 70)
      events.splice(70, 1)
      verifyAll()

      // Append an event via processChunk
      const chunk = '9999,0,Default,,0,0,0,,Appended'
      const ptr = H.allocStr(chunk)
      H.mod._akarisub_process_chunk(handle, ptr, chunk.length, 600_000, 1500)
      H.mod._free(ptr)
      events.push({ start: 600_000, dur: 1500 })
      verifyAll()
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('adversarial differential fuzz: static-window (force=0) matches uncached oracle (force=1) with 0 byte diffs across 250+ timestamps and mutations', async () => {
    const H = await getHarness()
    let curW = 320
    let curH = 180
    const instCached = H.createInstance(curW, curH)
    const instOracle = H.createInstance(curW, curH)

    // Deterministic xorshift32 PRNG for reproducible adversarial fuzzing
    let seed = 0x10f7a9c3
    const nextU32 = () => {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      return seed >>> 0
    }
    const randInt = (lo: number, hi: number) => lo + (nextU32() % (hi - lo + 1))

    const fmtMs = (ms: number) => {
      const clamped = Math.max(0, ms)
      const cs = Math.floor(clamped / 10)
      const cc = cs % 100
      const totS = Math.floor(cs / 100)
      const ss = totS % 60
      const mm = Math.floor(totS / 60) % 60
      const hh = Math.floor(totS / 3600)
      return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(cc).padStart(2, '0')}`
    }

    // Build an adversarial track combining static cues, staggered collisions,
    // all animated tags, effects, malformed/nested braces, and zero-duration cues.
    const adversarialLines: string[] = [
      assHeader(curW, curH).replace(',48,', ',20,'),
      // Long static cue + staggered colliding cues on same layer
      'Dialogue: 0,0:00:01.00,0:00:12.00,Default,,0,0,0,,Base Static Cue A',
      'Dialogue: 0,0:00:03.00,0:00:07.00,Default,,0,0,0,,Colliding Static B',
      'Dialogue: 0,0:00:05.00,0:00:09.00,Default,,0,0,0,,Colliding Static C',
      // Zero-duration event right inside static window
      'Dialogue: 0,0:00:02.00,0:00:02.00,Default,,0,0,0,,Zero Duration',
      // Unclosed brace (literal text, static)
      'Dialogue: 0,0:00:01.50,0:00:03.50,Default,,0,0,0,,{\\t(0,2000,\\fs36)UnclosedBrace',
      // Nested brace hiding \t
      'Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,{comment {\\t(0,2000,\\fs34)}NestedT',
      // \r reset followed by \t
      'Dialogue: 0,0:00:06.50,0:00:08.50,Default,,0,0,0,,{\\rDefault\\t(0,2000,\\fs32)}ResetThenT',
      // Double backslash before brace
      'Dialogue: 0,0:00:07.50,0:00:09.50,Default,,0,0,0,,\\\\{\\t(0,2000,\\fs32)}DoubleSlashT',
      // Spaced \ t
      'Dialogue: 0,0:00:09.00,0:00:11.00,Default,,0,0,0,,{\\ t(0,2000,\\fs30)}SpacedT',
      // \move, \fad, \fade
      'Dialogue: 0,0:00:10.00,0:00:13.00,Default,,0,0,0,,{\\move(40,40,260,140,0,3000)}MoveCue',
      'Dialogue: 0,0:00:12.00,0:00:15.00,Default,,0,0,0,,{\\fad(1200,1200)}FadCue',
      'Dialogue: 0,0:00:13.00,0:00:16.00,Default,,0,0,0,,{\\fade(255,0,255,0,1000,2000,3000)}Fade7Cue',
      // Karaoke variants including \kt and bare \k
      'Dialogue: 0,0:00:14.00,0:00:17.00,Default,,0,0,0,,{\\kt10\\k80}Ka{\\kf80}ra{\\ko80}o{\\K50}ke{\\k}End',
      // Transition effects: Banner, Scroll up, Scroll down, mixed-case/unknown effect
      'Dialogue: 0,0:00:16.00,0:00:19.00,Default,,0,0,0,Banner;15,BannerEffectText',
      'Dialogue: 0,0:00:17.00,0:00:20.00,Default,,0,0,0,Scroll up;0;180;15,ScrollUpText',
      'Dialogue: 0,0:00:18.00,0:00:21.00,Default,,0,0,0,Scroll down;0;180;15,ScrollDownText',
      'Dialogue: 0,0:00:19.00,0:00:22.00,Default,,0,0,0,CustomMixedCase,CustomEffectText'
    ]

    // Add 40 pseudo-random cues (mix of static and animated) across [0, 30s]
    const templates = [
      (i: number) => `{\\an7\\pos(${randInt(10, 200)},${randInt(10, 120)})}RandStatic ${i}`,
      (i: number) => `{\\c&H${(nextU32() & 0xffffff).toString(16).padStart(6, '0')}&}ColorStatic ${i}`,
      (i: number) => `{\\t(0,1500,\\fscx140)}RandT ${i}`,
      (i: number) => `{\\move(20,20,240,140)}RandMove ${i}`,
      (i: number) => `{\\fad(500,500)}RandFad ${i}`,
      (i: number) => `{\\k40}K1{\\kf40}K2 ${i}`
    ]
    for (let i = 0; i < 40; i++) {
      const startMs = randInt(0, 26_000)
      const durMs = i % 9 === 0 ? 0 : randInt(400, 4000)
      const text = templates[i % templates.length](i)
      adversarialLines.push(`Dialogue: ${i % 3},${fmtMs(startMs)},${fmtMs(startMs + durMs)},Default,,0,0,0,,${text}`)
    }

    const ass = adversarialLines.join('\n')
    try {
      H.loadTrack(instCached, ass)
      H.loadTrack(instOracle, ass)

      let cachedFb = new Uint8Array(curW * curH * 4)
      let checkedSteps = 0

      const checkTime = (tm: number, label: string) => {
        const resCached = H.renderBlend(instCached, tm, 0)
        const resOracle = H.renderBlend(instOracle, tm, 1)
        const oracleFb = compositePlanes(curW, curH, resOracle.planes)
        if (resCached.changed !== 0) {
          cachedFb = compositePlanes(curW, curH, resCached.planes)
        }
        const diffs = countDiffBytes(cachedFb, oracleFb)
        expect(diffs, `${label} @ t=${tm.toFixed(4)}s (changed=${resCached.changed})`).toBe(0)
        checkedSteps++
      }

      const applyBoth = (fn: (h: number) => void) => {
        fn(instCached)
        fn(instOracle)
      }

      // Phase 1: Negative timestamps + exact cue boundaries + dense sweep across [0, 24s]
      const deterministicProbes = [
        -1.0, -0.25, -0.001, 0.0, 0.5, 0.999, 1.0, 1.25, 1.5, 1.999, 2.0, 2.001, 2.5,
        2.999, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0, 9.5,
        10.0, 10.5, 11.0, 11.5, 12.0, 12.5, 13.0, 13.5, 14.0, 14.5, 15.0, 15.5, 16.0,
        16.5, 17.0, 17.5, 18.0, 18.5, 19.0, 19.5, 20.0, 21.0, 22.0, 25.0, 35.0
      ]
      for (const tm of deterministicProbes) {
        checkTime(tm, 'sweep')
      }

      // Phase 2: 200+ random seeks (forward, backward, micro-steps within same window, boundary jumps)
      // interleaved with every mutator!
      let curT = 1.2
      for (let step = 0; step < 210; step++) {
        // Interleave mutations at deterministic steps
        if (step === 20) {
          applyBoth((h) => {
            const p = H.allocStr('Mutated Base Cue!')
            H.mod._akarisub_event_set_str(h, 0, 2, p)
            H.mod._free(p)
          })
        } else if (step === 40) {
          applyBoth((h) => {
            const p = H.allocStr('Banner;20')
            H.mod._akarisub_event_set_str(h, 0, 1, p)
            H.mod._free(p)
          })
        } else if (step === 55) {
          applyBoth((h) => {
            const p = H.allocStr('')
            H.mod._akarisub_event_set_str(h, 0, 1, p)
            H.mod._free(p)
          })
        } else if (step === 70) {
          applyBoth((h) => {
            H.mod._akarisub_event_set_int(h, 0, 0, 500)
            H.mod._akarisub_event_set_int(h, 0, 1, 20_000)
          })
        } else if (step === 85) {
          applyBoth((h) => {
            H.mod._akarisub_style_set_num(h, 1, 1, 0x0044ff88)
            H.mod._akarisub_style_set_num(h, 1, 0, 24)
          })
        } else if (step === 100) {
          applyBoth((h) => H.mod._akarisub_style_override_index(h, 1))
        } else if (step === 115) {
          applyBoth((h) => H.mod._akarisub_disable_style_override(h))
        } else if (step === 130) {
          curW = 240
          curH = 136
          cachedFb = new Uint8Array(curW * curH * 4)
          applyBoth((h) => H.mod._akarisub_resize_canvas(h, curW, curH, curW, curH))
        } else if (step === 145) {
          applyBoth((h) => {
            const n = H.mod._akarisub_get_event_count(h)
            if (n > 5) H.mod._akarisub_remove_event(h, 2)
          })
        } else if (step === 160) {
          applyBoth((h) => {
            const chunk = '7777,0,Default,,0,0,0,,Streamed Static Chunk'
            const p = H.allocStr(chunk)
            H.mod._akarisub_process_chunk(h, p, chunk.length, 4000, 12_000)
            H.mod._free(p)
          })
        } else if (step === 170) {
          applyBoth((h) => H.mod._akarisub_set_adaptive_blend_layouts(h, 0))
        } else if (step === 175) {
          applyBoth((h) => H.mod._akarisub_set_adaptive_blend_layouts(h, 1))
        } else if (step === 180) {
          applyBoth((h) => H.mod._akarisub_set_memory_limits(h, 64, 16))
        } else if (step === 185) {
          applyBoth((h) => H.mod._akarisub_configure_prune(h, 2000))
        } else if (step === 195) {
          applyBoth((h) => H.mod._akarisub_prune_events(h, 8000))
        } else if (step === 200) {
          applyBoth((h) => H.mod._akarisub_set_drop_animations(h, 1))
        }

        // Mix micro-steps (stay inside static window) and random seeks
        if (step % 3 !== 0) {
          curT += (randInt(1, 80) / 1000)
        } else {
          curT = randInt(-200, 28_000) / 1000
        }
        checkTime(curT, `fuzz-step-${step}`)
      }

      expect(checkedSteps).toBeGreaterThan(250)
    } finally {
      H.mod._akarisub_destroy(instCached)
      H.mod._akarisub_destroy(instOracle)
    }
  })

  test('handles zero-duration events, negative timestamps, huge durations, and empty-window transitions safely', async () => {
    const H = await getHarness()
    const w = 640
    const h = 360
    const handle = H.createInstance(w, h)
    try {
      const ass =
        assHeader(w, h) +
        [
          'Dialogue: 0,0:00:02.00,0:00:02.00,Default,,0,0,0,,ZeroDurAt2s',
          'Dialogue: 0,0:00:05.00,0:00:08.00,Default,,0,0,0,,RealCueAt5s'
        ].join('\n')
      H.loadTrack(handle, ass)

      // Negative timestamp: empty frame, should cache [LLONG_MIN, 2000)
      const fNeg1 = H.renderBlend(handle, -2.5, 0)
      expect(fNeg1.planes.length).toBe(0)
      const fNeg2 = H.renderBlend(handle, -0.1, 0)
      expect(fNeg2.changed).toBe(0)
      expect(fNeg2.planes.length).toBe(0)

      // Empty frame at 1.0s clamps static_until_ms to future event start (2.0s / 5.0s)
      const f1 = H.renderBlend(handle, 1.0, 0)
      expect(f1.planes.length).toBe(0)
      expect(H.renderBlend(handle, 3.0, 0).planes.length).toBe(0)

      // At 5.0s, RealCueAt5s MUST appear (empty static window must not skip over it!)
      const f5 = H.renderBlend(handle, 5.0, 0)
      expect(f5.changed).not.toBe(0)
      expect(f5.planes.length).toBeGreaterThan(0)

      // At 8.0s, transitions back to empty (0 active events) and must not return stale non-empty last_images
      const f8 = H.renderBlend(handle, 8.0, 0)
      expect(f8.changed).not.toBe(0)
      expect(f8.planes.length).toBe(0)
      const f9 = H.renderBlend(handle, 9.0, 0)
      expect(f9.changed).toBe(0)
      expect(f9.planes.length).toBe(0)

      // Huge duration near INT32_MAX must not overflow or break static window / empty window
      H.mod._akarisub_event_set_int(handle, 1, 0, 10_000)
      H.mod._akarisub_event_set_int(handle, 1, 1, 0x7fffffff)
      const fHuge1 = H.renderBlend(handle, 10.5, 0)
      expect(fHuge1.changed).not.toBe(0)
      expect(fHuge1.planes.length).toBeGreaterThan(0)
      const fHuge2 = H.renderBlend(handle, 100_000.0, 0)
      expect(fHuge2.changed).toBe(0)
      expect(H.getEmptyWindow(handle, 100_000.0).empty).toBe(false)
      expect(H.getEmptyWindow(handle, 1.0)).toEqual({ empty: true, nextStartMs: 2000 })
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })

  test('4K full-screen scratch idle hysteresis and lifecycle release preserve bit-exact output', async () => {
    const H = await getHarness()
    const w = 3840
    const h = 2160
    const handle = H.createInstance(w, h)
    try {
      const fullScreenAss =
        assHeader(w, h).replace(',48,', ',120,') +
        [
          'Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\an7\\pos(20,20)\\bord0\\shad0\\alpha&HB0&\\c&H201010&\\p1}m 0 0 l 3800 0 l 3800 2120 l 0 2120{\\p0}',
          'Dialogue: 1,0:00:00.00,0:00:02.00,Default,,0,0,0,,{\\an5\\pos(1920,1080)\\blur2}4K Overlay',
          'Dialogue: 0,0:00:02.00,0:00:10.00,Default,,0,0,0,,{\\an2}Small Subtitle Only',
          'Dialogue: 0,0:00:10.00,0:00:12.00,Default,,0,0,0,,{\\an7\\pos(20,20)\\bord0\\shad0\\alpha&HB0&\\c&H201010&\\p1}m 0 0 l 3800 0 l 3800 2120 l 0 2120{\\p0}',
          'Dialogue: 1,0:00:10.00,0:00:12.00,Default,,0,0,0,,{\\an5\\pos(1920,1080)\\blur2}4K Overlay'
        ].join('\n')
      H.loadTrack(handle, fullScreenAss)

      // Initial 4K full-screen render (allocates ~128.9 MiB scratch)
      const first4k = H.renderBlend(handle, 1.0, 1)
      expect(first4k.planes.length).toBeGreaterThan(0)
      const firstCanvas = compositePlanes(w, h, first4k.planes)

      // 65 consecutive smaller/static frames trigger OVERSIZED_SCRATCH_IDLE_FRAMES (60) release
      for (let i = 0; i < 65; i++) {
        H.renderBlend(handle, 2.5 + i * 0.05, i === 0 ? 1 : 0)
      }

      // Re-rendering the identical 4K overlay after scratch release must be bit-exact
      const second4k = H.renderBlend(handle, 11.0, 1)
      expect(countDiffBytes(compositePlanes(w, h, second4k.planes), firstCanvas)).toBe(0)

      // Lifecycle cleanup (flushEvents + resizeCanvas downscale + removeTrack) must not crash or corrupt
      H.mod._akarisub_flush_events(handle)
      H.mod._akarisub_resize_canvas(handle, 1280, 720, 1280, 720)
      H.mod._akarisub_remove_track(handle)
    } finally {
      H.mod._akarisub_destroy(handle)
    }
  })
})
