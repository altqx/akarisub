import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  admitAndPersistFontBytes,
  runPrewarmRender,
  type FontAdmissionRuntime,
  type PrewarmRenderApi
} from '../src/ts/font-admission'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const wasmGluePath = `${repoRoot}/pkg/akarisub.js`
const wasmBinaryPath = `${repoRoot}/pkg/akarisub.wasm`
const hasBuiltWasm = existsSync(wasmGluePath) && existsSync(wasmBinaryPath)
const defaultWoff2 = new Uint8Array(readFileSync(`${repoRoot}/assets/default.woff2`))

const FONTS_CONF = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
        <dir>/fonts/attached</dir>
        <dir>/fonts</dir>
        <dir>/fonts/fallback</dir>
        <match target="pattern">
                <test qual="any" name="family"><string>sans</string></test>
                <edit name="family" mode="assign" binding="same"><string>sans-serif</string></edit>
        </match>
        <cachedir>/fontconfig</cachedir>
        <config><rescan><int>0</int></rescan></config>
</fontconfig>
`

describe('font admission & prewarm JS helpers (backwards-compatibility & budgets)', () => {
  const makeMockRuntime = (overrides: {
    hasAddFontFile?: boolean
    addFontResult?: number
    addFontFileResult?: (size: number, maxRetainedBytes: number) => number
    mallocFails?: boolean
    cStringFails?: boolean
  }) => {
    const freed: number[] = []
    const createdPaths: Array<{ parent: string; path: string }> = []
    const createdFiles: Array<{ parent: string; name: string; bytes: number }> = []
    const addFontCalls: number[] = []
    const addFontFileCalls: Array<{ size: number; maxRetainedBytes: number }> = []
    let nextPtr = 1024

    const runtime: FontAdmissionRuntime = {
      api: {
        addFont: (_handle, _namePtr, _dataPtr, dataSize) => {
          addFontCalls.push(dataSize)
          return overrides.addFontResult ?? 1
        },
        ...(overrides.hasAddFontFile !== false
          ? {
              addFontFile: (_handle, _namePtr, _dirPtr, _dataPtr, dataSize, maxRetainedBytes) => {
                addFontFileCalls.push({ size: dataSize, maxRetainedBytes })
                return overrides.addFontFileResult
                  ? overrides.addFontFileResult(dataSize, maxRetainedBytes)
                  : dataSize
              }
            }
          : {})
      },
      handle: 1,
      malloc: () => (overrides.mallocFails ? 0 : nextPtr++),
      free: (ptr) => {
        freed.push(ptr)
      },
      writeBytes: () => {},
      withCString: (_input, cb) => cb(overrides.cStringFails ? 0 : nextPtr++),
      createPath: (parent, path) => {
        createdPaths.push({ parent, path })
      },
      createDataFile: (parent, name, data) => {
        createdFiles.push({ parent, name, bytes: data.byteLength })
      }
    }

    return { runtime, freed, createdPaths, createdFiles, addFontCalls, addFontFileCalls }
  }

  test('uses addFontFile and accounts exact retained SFNT bytes against remaining budget', () => {
    const mock = makeMockRuntime({
      hasAddFontFile: true,
      addFontFileResult: (size, maxRetained) => {
        const expanded = size * 3
        return expanded <= maxRetained ? expanded : size
      }
    })

    const maxRuntimeBudget = 1000
    let runtimeFontBytes = 0
    const font = new Uint8Array(200)

    // First font expands 3x (600 <= 1000) -> charges 600 bytes.
    const r1 = admitAndPersistFontBytes(
      mock.runtime,
      font,
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      maxRuntimeBudget - runtimeFontBytes
    )
    expect(r1).toEqual({ accepted: true, retainedBytes: 600, persisted: true })
    runtimeFontBytes += r1.retainedBytes
    expect(runtimeFontBytes).toBe(600)

    // Second font: expanded 600 > remaining 400, so native falls back to compressed 200.
    const r2 = admitAndPersistFontBytes(
      mock.runtime,
      font,
      '/fonts/fallback',
      'f-1',
      'fallback-1',
      32 * 1024 * 1024,
      maxRuntimeBudget - runtimeFontBytes
    )
    expect(r2).toEqual({ accepted: true, retainedBytes: 200, persisted: true })
    runtimeFontBytes += r2.retainedBytes
    expect(runtimeFontBytes).toBe(800)

    // Third font (250 bytes) exceeds remaining 200 -> rejected before malloc or native call.
    const r3 = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(250),
      '/fonts/fallback',
      'f-2',
      'fallback-2',
      32 * 1024 * 1024,
      maxRuntimeBudget - runtimeFontBytes
    )
    expect(r3).toEqual({ accepted: false, retainedBytes: 0, persisted: false })
    expect(mock.addFontFileCalls).toHaveLength(2)
    expect(mock.createdPaths).toHaveLength(0)
    expect(mock.createdFiles).toHaveLength(0)
    expect(runtimeFontBytes).toBeLessThanOrEqual(maxRuntimeBudget)
  })

  test('falls back to addFont + FS_createPath/FS_createDataFile when addFontFile is absent (older WASM)', () => {
    const mock = makeMockRuntime({ hasAddFontFile: false, addFontResult: 1 })
    const bytes = new Uint8Array(128)

    const result = admitAndPersistFontBytes(
      mock.runtime,
      bytes,
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      1024
    )

    expect(result).toEqual({ accepted: true, retainedBytes: 128, persisted: true })
    expect(mock.addFontCalls).toEqual([128])
    expect(mock.createdPaths).toEqual([{ parent: '/fonts/fallback', path: 'f-0' }])
    expect(mock.createdFiles).toEqual([{ parent: '/fonts/fallback/f-0', name: 'font', bytes: 128 }])
  })

  test('older WASM fallback does not create MEMFS subdir/file when addFont rejects bytes', () => {
    const mock = makeMockRuntime({ hasAddFontFile: false, addFontResult: 0 })
    const result = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(64),
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      1024
    )

    expect(result).toEqual({ accepted: false, retainedBytes: 0, persisted: false })
    expect(mock.createdPaths).toHaveLength(0)
    expect(mock.createdFiles).toHaveLength(0)
  })

  test('frees allocated WASM buffer if C-string allocation fails before native handoff', () => {
    const mock = makeMockRuntime({ hasAddFontFile: true, cStringFails: true })
    const result = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(64),
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      1024
    )

    expect(result).toEqual({ accepted: false, retainedBytes: 0, persisted: false })
    expect(mock.addFontFileCalls).toHaveLength(0)
    expect(mock.freed).toHaveLength(1)
  })

  test('runPrewarmRender uses renderRawCollect when available and falls back cleanly on older WASM', () => {
    const calls: string[] = []
    const modernApi: PrewarmRenderApi = {
      renderRawCollect: (_h, _t, _f, _ptr, maxItems) => {
        calls.push(`raw:${maxItems}`)
        return 0
      },
      renderBlendCollect: () => {
        calls.push('blend')
        return 0
      },
      renderImageCollect: () => {
        calls.push('image')
        return 0
      }
    }

    runPrewarmRender(modernApi, 1, 0.5, 'wasm', 100, 1283, 3)
    runPrewarmRender(modernApi, 1, 0.5, 'js', 100, 1283, 3)

    const legacyApi: PrewarmRenderApi = {
      renderBlendCollect: (_h, _t, _f, _ptr, cap) => {
        calls.push(`blend:${cap}`)
        return 0
      },
      renderImageCollect: (_h, _t, _f, _ptr, cap) => {
        calls.push(`image:${cap}`)
        return 0
      }
    }

    runPrewarmRender(legacyApi, 1, 0.5, 'wasm', 100, 1283, 3)
    runPrewarmRender(legacyApi, 1, 0.5, 'js', 100, 1283, 3)

    expect(calls).toEqual(['raw:3', 'raw:3', 'blend:1283', 'image:1283'])
  })
})

describe.skipIf(!hasBuiltWasm)('real WASM font admission, budget safety & Fontconfig subdirs', () => {
  const enc = new TextEncoder()

  async function createWasmHarness() {
    ;(globalThis as unknown as { self: unknown }).self = globalThis
    const glueMod = await import(pathToFileURL(wasmGluePath).href)
    const wasmBytes = readFileSync(wasmBinaryPath)
    const memory = new WebAssembly.Memory({ initial: 256, maximum: 32768 })
    const Module = await glueMod.default({
      wasm: wasmBytes,
      wasmMemory: memory,
      instantiateWasm(imports: WebAssembly.Imports, cb: (inst: WebAssembly.Instance, mod: WebAssembly.Module) => void) {
        WebAssembly.instantiate(wasmBytes, imports).then((res) => cb(res.instance, res.module))
        return {}
      }
    })

    const heapU8 = () => new Uint8Array((globalThis as unknown as { wasmMemory: WebAssembly.Memory }).wasmMemory.buffer)
    const withCStr = <T>(input: string, fn: (ptr: number) => T): T => {
      const bytes = enc.encode(input)
      const ptr = Module._malloc(bytes.length + 1)
      if (!ptr) return fn(0)
      try {
        const heap = heapU8()
        heap.set(bytes, ptr)
        heap[ptr + bytes.length] = 0
        return fn(ptr)
      } finally {
        Module._free(ptr)
      }
    }

    Module.FS_createPath('/', 'fonts', true, true)
    Module.FS_createPath('/fonts', 'attached', true, true)
    Module.FS_createPath('/fonts', 'fallback', true, true)
    Module.FS_createPath('/', 'fontconfig', true, true)
    Module.FS_createPath('/', 'assets', true, true)
    Module.FS_createPath('/', 'etc', true, true)
    Module.FS_createPath('/etc', 'fonts', true, true)
    const confBytes = enc.encode(FONTS_CONF)
    Module.FS_createDataFile('/assets', 'fonts.conf', confBytes, true, false, false)
    Module.FS_createDataFile('/etc/fonts', 'fonts.conf', confBytes, true, false, false)

    const handle: number = withCStr('liberation sans', (p) => Module._akarisub_create(1920, 1080, p, 0))

    const runtime: FontAdmissionRuntime = {
      api: {
        addFont: Module._akarisub_add_font,
        addFontFile: Module._akarisub_add_font_file
      },
      handle,
      malloc: Module._malloc,
      free: Module._free,
      writeBytes: (bytes, ptr) => heapU8().set(bytes, ptr),
      withCString: withCStr,
      createPath: Module.FS_createPath,
      createDataFile: Module.FS_createDataFile
    }

    const dirExists = (dirPath: string): boolean => {
      try {
        Module.FS_createDataFile(dirPath, '.probe', new Uint8Array(0), true, true, true)
        return true
      } catch {
        return false
      }
    }

    return {
      Module,
      handle,
      runtime,
      heapU8,
      withCStr,
      dirExists,
      destroy: () => Module._akarisub_destroy(handle)
    }
  }

  test('rejects corrupt bytes, fake wOF2 header, truncated WOFF2, empty buffer, and unsafe paths with zero orphan MEMFS dirs', async () => {
    const h = await createWasmHarness()
    try {
      const invalidFonts: Array<[string, Uint8Array]> = [
        ['garbage', new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x41, 0x42])],
        ['fake-woff2', new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0xde, 0xad])],
        ['truncated-woff2', defaultWoff2.subarray(0, 64)]
      ]

      for (const [label, bytes] of invalidFonts) {
        const sub = `f-bad-${label}`
        const res = admitAndPersistFontBytes(h.runtime, bytes, '/fonts/fallback', sub, label, 32 * 1024 * 1024, 0)
        expect(res).toEqual({ accepted: false, retainedBytes: 0, persisted: false })
        expect(h.dirExists(`/fonts/fallback/${sub}`)).toBe(false)
      }

      // Direct empty buffer call to C++ add_font_file
      const emptyRet = h.withCStr('empty', (np) =>
        h.withCStr('/fonts/fallback/f-empty', (dp) => h.Module._akarisub_add_font_file(h.handle, np, dp, 0, 0, 0))
      )
      expect(emptyRet).toBe(0)
      expect(h.dirExists('/fonts/fallback/f-empty')).toBe(false)

      // Path safety: empty, relative, root, traversal, double-slash, trailing slash, backslash, nonexistent parent
      const unsafePaths = [
        '',
        '/',
        'fonts/fallback/f-rel',
        '/fonts/fallback/..',
        '/fonts/../etc/evil',
        '/fonts/./f-dot',
        '/fonts//f-double',
        '/fonts/fallback/f-trailing/',
        '/fonts\\fallback',
        '/nonexistent-parent/f-missing'
      ]

      for (const badPath of unsafePaths) {
        const ptr = h.Module._malloc(defaultWoff2.length)
        h.heapU8().set(defaultWoff2, ptr)
        const ret = h.withCStr('unsafe', (np) =>
          h.withCStr(badPath, (dp) =>
            h.Module._akarisub_add_font_file(h.handle, np, dp, ptr, defaultWoff2.length, 0)
          )
        )
        expect(ret).toBe(0)
      }
      expect(h.dirExists('/fonts/fallback/f-rel')).toBe(false)
      expect(h.dirExists('/nonexistent-parent/f-missing')).toBe(false)
    } finally {
      h.destroy()
    }
  })

  test('enforces WOFF2 decompressed SFNT memory budget and falls back to compressed storage when tight', async () => {
    const h = await createWasmHarness()
    try {
      // Generous budget: single-face WOFF2 is retained as decompressed SFNT (> compressed size).
      const expanded = admitAndPersistFontBytes(
        h.runtime,
        defaultWoff2,
        '/fonts/fallback',
        'f-expanded',
        'fallback-expanded',
        32 * 1024 * 1024,
        8 * 1024 * 1024
      )
      expect(expanded.accepted).toBe(true)
      expect(expanded.persisted).toBe(true)
      expect(expanded.retainedBytes).toBeGreaterThan(defaultWoff2.byteLength)
      expect(expanded.retainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
      expect(h.dirExists('/fonts/fallback/f-expanded')).toBe(true)

      // Tight budget (fits compressed WOFF2, smaller than decompressed SFNT):
      // must fall back to retaining compressed WOFF2 and never exceed tightBudget.
      const tightBudget = defaultWoff2.byteLength + 1024
      expect(tightBudget).toBeLessThan(expanded.retainedBytes)
      const compressedFallback = admitAndPersistFontBytes(
        h.runtime,
        defaultWoff2,
        '/fonts/fallback',
        'f-tight',
        'fallback-tight',
        32 * 1024 * 1024,
        tightBudget
      )
      expect(compressedFallback).toEqual({
        accepted: true,
        retainedBytes: defaultWoff2.byteLength,
        persisted: true
      })

      // Budget smaller than compressed WOFF2: rejected with zero orphan dir.
      const tooTight = admitAndPersistFontBytes(
        h.runtime,
        defaultWoff2,
        '/fonts/fallback',
        'f-over',
        'fallback-over',
        32 * 1024 * 1024,
        defaultWoff2.byteLength - 1
      )
      expect(tooTight).toEqual({ accepted: false, retainedBytes: 0, persisted: false })
      expect(h.dirExists('/fonts/fallback/f-over')).toBe(false)

      // Aggregate budget loop: repeated WOFF2 admissions can never exceed maxBudget.
      const maxBudget = expanded.retainedBytes + defaultWoff2.byteLength + 512
      let used = 0
      let admitted = 0
      for (let i = 0; i < 10; i++) {
        const remaining = maxBudget - used
        if (remaining <= 0) break
        const res = admitAndPersistFontBytes(
          h.runtime,
          defaultWoff2,
          '/fonts/fallback',
          `f-loop-${i}`,
          `fallback-loop-${i}`,
          32 * 1024 * 1024,
          remaining
        )
        if (!res.accepted) break
        used += res.retainedBytes
        admitted++
      }
      expect(admitted).toBe(2) // 1 expanded SFNT + 1 compressed fallback, then stopped cleanly
      expect(used).toBeLessThanOrEqual(maxBudget)
    } finally {
      h.destroy()
    }
  })

  test('discovers fonts in immutable /fonts/fallback/f-*/font subdirs and resolves Fontconfig glyph fallback', async () => {
    const h = await createWasmHarness()
    try {
      const okDefault = admitAndPersistFontBytes(
        h.runtime,
        defaultWoff2,
        '/fonts/fallback',
        'f-0',
        'fallback-0',
        32 * 1024 * 1024,
        0
      )
      expect(okDefault.accepted).toBe(true)
      h.Module._akarisub_set_use_fontconfig_provider(h.handle, 1)

      const assLatin = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,72,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,Hello World
`
      h.withCStr(assLatin, (p) => h.Module._akarisub_create_track_mem(h.handle, p))
      const bufInts = 3 + 8 * 128
      const bufPtr = h.Module._malloc(bufInts * 4)
      try {
        const latinImages = h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)
        expect(latinImages).toBeGreaterThan(0)

        // When a host Arabic font is present, also verify Fontconfig glyph-level
        // fallback across immutable subdirectories on incremental reloadFonts().
        const arabicFontPath = '/usr/share/fonts/noto/NotoNaskhArabic-Regular.ttf'
        if (existsSync(arabicFontPath)) {
          const arabicBytes = new Uint8Array(readFileSync(arabicFontPath))
          const assArabic = assLatin.replace('Hello World', 'مرحبا بالعالم')
          h.withCStr(assArabic, (p) => h.Module._akarisub_create_track_mem(h.handle, p))

          const withoutCount = h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)
          const v1 = new Int32Array(
            (globalThis as unknown as { wasmMemory: WebAssembly.Memory }).wasmMemory.buffer,
            bufPtr,
            bufInts
          )
          let areaWithout = 0
          for (let i = 0; i < withoutCount; i++) areaWithout += v1[3 + i * 8 + 2] * v1[3 + i * 8 + 3]

          await new Promise((r) => setTimeout(r, 5))
          const okArabic = admitAndPersistFontBytes(
            h.runtime,
            arabicBytes,
            '/fonts/fallback',
            'f-1',
            'fallback-1',
            32 * 1024 * 1024,
            0
          )
          expect(okArabic.accepted).toBe(true)
          h.Module._akarisub_reload_fonts(h.handle)

          const withCount = h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)
          const v2 = new Int32Array(
            (globalThis as unknown as { wasmMemory: WebAssembly.Memory }).wasmMemory.buffer,
            bufPtr,
            bufInts
          )
          let areaWith = 0
          for (let i = 0; i < withCount; i++) areaWith += v2[3 + i * 8 + 2] * v2[3 + i * 8 + 3]

          expect(withCount).toBeGreaterThan(0)
          expect(areaWith).not.toBe(areaWithout)
        }
      } finally {
        h.Module._free(bufPtr)
      }
    } finally {
      h.destroy()
    }
  })
})
