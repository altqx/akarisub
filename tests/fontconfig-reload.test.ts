import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { admitAndPersistFontBytes, type FontAdmissionRuntime } from '../src/ts/font-admission'
import { withGlobals } from './helpers/media-mocks'
import { WASM_PATHS, hasBuiltWasm, loadStWasm, withCString } from './helpers/wasm-harness'

const hasStWasm = hasBuiltWasm('st')
const defaultWoff2 = new Uint8Array(readFileSync(WASM_PATHS.defaultFont))

const ARABIC_FONT_CANDIDATES = [
  '/usr/share/fonts/noto/NotoNaskhArabic-Regular.ttf',
  '/usr/share/fonts/truetype/noto/NotoNaskhArabic-Regular.ttf',
  '/usr/share/fonts/google-noto/NotoNaskhArabic-Regular.ttf'
]
const arabicFontPath = ARABIC_FONT_CANDIDATES.find((p) => existsSync(p))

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

const ASS_LATIN = `[Script Info]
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

describe('font admission JS helper (budgets & cleanup)', () => {
  const makeMockRuntime = (overrides: {
    addFontFileResult?: (size: number, maxRetainedBytes: number) => number
    mallocFails?: boolean
    cStringFails?: boolean
  }) => {
    const freed: number[] = []
    const ptrToStr = new Map<number, string>()
    const addFontFileCalls: Array<{ name: string; dir: string; size: number; maxRetainedBytes: number }> = []
    let nextPtr = 1024

    const runtime: FontAdmissionRuntime = {
      api: {
        addFontFile: (_handle, namePtr, dirPtr, _dataPtr, dataSize, maxRetainedBytes) => {
          addFontFileCalls.push({
            name: ptrToStr.get(namePtr) ?? '',
            dir: ptrToStr.get(dirPtr) ?? '',
            size: dataSize,
            maxRetainedBytes
          })
          return overrides.addFontFileResult ? overrides.addFontFileResult(dataSize, maxRetainedBytes) : dataSize
        }
      },
      handle: 1,
      malloc: () => (overrides.mallocFails ? 0 : nextPtr++),
      free: (ptr) => {
        freed.push(ptr)
      },
      writeBytes: () => {},
      withCString: (input, cb) => {
        if (overrides.cStringFails) return cb(0)
        const ptr = nextPtr++
        ptrToStr.set(ptr, input)
        return cb(ptr)
      }
    }

    return { runtime, freed, addFontFileCalls }
  }

  test('forwards args to addFontFile, returns exact retained SFNT bytes, and rejects over-budget inputs early', () => {
    const mock = makeMockRuntime({
      addFontFileResult: () => 600
    })

    const r1 = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(200),
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      1000
    )
    expect(r1).toEqual({ accepted: true, retainedBytes: 600 })
    expect(mock.addFontFileCalls).toEqual([
      { name: 'fallback-0', dir: '/fonts/fallback/f-0', size: 200, maxRetainedBytes: 1000 }
    ])
    expect(mock.freed).toEqual([])

    // Input exceeding maxRetainedBytes (250 > 200) is rejected before malloc or native call.
    const r2 = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(250),
      '/fonts/fallback',
      'f-1',
      'fallback-1',
      32 * 1024 * 1024,
      200
    )
    expect(r2).toEqual({ accepted: false, retainedBytes: 0 })
    expect(mock.addFontFileCalls).toHaveLength(1)
  })

  test('frees allocated WASM buffer if C-string allocation fails before native handoff', () => {
    const mock = makeMockRuntime({ cStringFails: true })
    const result = admitAndPersistFontBytes(
      mock.runtime,
      new Uint8Array(64),
      '/fonts/fallback',
      'f-0',
      'fallback-0',
      32 * 1024 * 1024,
      1024
    )

    expect(result).toEqual({ accepted: false, retainedBytes: 0 })
    expect(mock.addFontFileCalls).toHaveLength(0)
    expect(mock.freed).toHaveLength(1)
  })
})

describe.skipIf(!hasStWasm)('real WASM font admission, budget safety & Fontconfig subdirs', () => {
  const enc = new TextEncoder()

  async function createWasmHarness() {
    const loaded = await withGlobals(
      { self: globalThis, location: { href: 'http://localhost/worker.js' } },
      () => loadStWasm({ fresh: true })
    )
    const { Module, getHeapU8, getHeap32 } = loaded
    const withCStr = <T>(input: string, fn: (ptr: number) => T): T => withCString(loaded, input, fn)

    Module.FS_createPath!('/', 'fonts', true, true)
    Module.FS_createPath!('/fonts', 'attached', true, true)
    Module.FS_createPath!('/fonts', 'fallback', true, true)
    Module.FS_createPath!('/', 'fontconfig', true, true)
    Module.FS_createPath!('/', 'assets', true, true)
    Module.FS_createPath!('/', 'etc', true, true)
    Module.FS_createPath!('/etc', 'fonts', true, true)
    const confBytes = enc.encode(FONTS_CONF)
    Module.FS_createDataFile!('/assets', 'fonts.conf', confBytes, true, false, false)
    Module.FS_createDataFile!('/etc/fonts', 'fonts.conf', confBytes, true, false, false)

    const handle: number = withCStr('liberation sans', (p) => Module._akarisub_create(1920, 1080, p, 0))

    const runtime: FontAdmissionRuntime = {
      api: {
        addFontFile: Module._akarisub_add_font_file
      },
      handle,
      malloc: Module._malloc,
      free: Module._free,
      writeBytes: (bytes, ptr) => getHeapU8().set(bytes, ptr),
      withCString: withCStr
    }

    // Non-mutating, idempotent MEMFS directory probe:
    // Passing b='' bypasses Emscripten's lexical path normalization so lookupPath resolves the
    // target directory directly and FS.mknod throws EEXIST on '.' (proving existence without
    // creating files) and ENOENT on '__probe_nonexistent__/..' (proving it is a directory, not a file).
    const probeErrno = (path: string): number | undefined => {
      try {
        Module.FS_createDataFile!(path, '', new Uint8Array(0), true, true, true)
        return undefined
      } catch (err) {
        return err && typeof err === 'object'
          ? (Object.values(err).find((v) => typeof v === 'number') as number | undefined)
          : undefined
      }
    }
    const eexistErrno = probeErrno('/.')
    const enoentErrno = probeErrno('/__probe_nonexistent__/..')
    const dirExists = (dirPath: string): boolean => {
      const base = dirPath.replace(/\/+$/, '')
      return probeErrno(`${base}/.`) === eexistErrno && probeErrno(`${base}/__probe_nonexistent__/..`) === enoentErrno
    }

    return {
      Module,
      handle,
      runtime,
      heapU8: getHeapU8,
      heap32: getHeap32,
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
        expect(res).toEqual({ accepted: false, retainedBytes: 0 })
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
      expect(expanded.retainedBytes).toBeGreaterThan(defaultWoff2.byteLength)
      expect(expanded.retainedBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
      expect(h.dirExists('/fonts/fallback/f-expanded')).toBe(true)
      // Repeated dirExists checks must remain idempotent without mutating MEMFS
      expect(h.dirExists('/fonts/fallback/f-expanded')).toBe(true)
      expect(h.dirExists('/fonts/fallback/f-expanded/font')).toBe(false)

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
        retainedBytes: defaultWoff2.byteLength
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
      expect(tooTight).toEqual({ accepted: false, retainedBytes: 0 })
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

  test('admits fonts into immutable /fonts/fallback/f-*/font subdirs and renders after reloadFonts()', async () => {
    const h = await createWasmHarness()
    try {
      h.Module._akarisub_set_use_fontconfig_provider(h.handle, 1)
      h.withCStr(ASS_LATIN, (p) => h.Module._akarisub_create_track_mem(h.handle, p))
      const bufInts = 3 + 8 * 128
      const bufPtr = h.Module._malloc(bufInts * 4)
      try {
        expect(h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)).toBe(0)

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
        expect(h.dirExists('/fonts/fallback/f-0')).toBe(true)
        h.Module._akarisub_reload_fonts(h.handle)

        const latinImages = h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)
        expect(latinImages).toBeGreaterThan(0)
      } finally {
        h.Module._free(bufPtr)
      }
    } finally {
      h.destroy()
    }
  })

  test.skipIf(!arabicFontPath)(
    'discovers fonts in immutable /fonts/fallback/f-*/font subdirs and resolves Fontconfig glyph fallback on incremental reloadFonts()',
    async () => {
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

        const arabicBytes = new Uint8Array(readFileSync(arabicFontPath!))
        const assArabic = ASS_LATIN.replace('Hello World', 'مرحبا بالعالم')
        h.withCStr(assArabic, (p) => h.Module._akarisub_create_track_mem(h.handle, p))

        const bufInts = 3 + 8 * 128
        const bufPtr = h.Module._malloc(bufInts * 4)
        try {
          const sumArea = (count: number): number => {
            const view = h.heap32()
            const base = bufPtr >> 2
            let area = 0
            for (let i = 0; i < count; i++) area += view[base + 3 + i * 8 + 2] * view[base + 3 + i * 8 + 3]
            return area
          }

          const withoutCount = h.Module._akarisub_render_raw_collect(h.handle, 1.0, 1, bufPtr, bufInts)
          const areaWithout = sumArea(withoutCount)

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
          const areaWith = sumArea(withCount)

          expect(withCount).toBeGreaterThan(0)
          expect(areaWith).not.toBe(areaWithout)
        } finally {
          h.Module._free(bufPtr)
        }
      } finally {
        h.destroy()
      }
    }
  )
})
