import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import {
  IDENTITY_COLOR_MATRIX,
  applyColorMatrixToRgba,
  colorMatrix3ColumnMajor,
  colorMatrixConversionMap,
  DEFAULT_VIDEO_COLOR_PROFILE,
  getColorMatrix3,
  getColorSpaceFilterUrl,
  imageDataCompatiblePixels,
  isIdentityColorMatrix,
  libassYCbCrMap,
  mapVideoMatrix,
  mapVideoPrimaries,
  mapVideoTransfer,
  normalizeVideoColorSpace,
  profileFromVideoFrameColorSpace,
  webYCbCrMap,
  type ColorMatrix3
} from '../src/ts/color-space'
import type { SubtitleColorSpace, WebYCbCrColorSpace } from '../src/ts/types'
import { FakeImageData, withGlobals } from './helpers/media-mocks'

type ColorSpaceModule = typeof import('../src/ts/color-space')

let freshImportCounter = 0
const importFreshColorSpace = (): Promise<ColorSpaceModule> =>
  import(`../src/ts/color-space.ts?probe=${++freshImportCounter}`)

function makeProbeOffscreenCanvas(supportedSpaces: ReadonlySet<string>) {
  return class ProbeOffscreenCanvas {
    constructor(
      public width: number,
      public height: number
    ) {}
    getContext(_type: string, options?: { colorSpace?: string }) {
      const requested = options?.colorSpace ?? 'srgb'
      const resolved = supportedSpaces.has(requested) ? requested : 'srgb'
      return {
        getContextAttributes: () => ({ colorSpace: resolved })
      }
    }
  }
}

function createColorProfileRenderer(overrides: Record<string, unknown> = {}) {
  const calls: string[] = []
  const messages: Array<[string, Record<string, unknown>]> = []
  const renderer = Object.create(AkariSub.prototype) as any
  Object.assign(
    renderer,
    {
      _gpuRenderer: null,
      _gpuInitPending: false,
      _lastSubtitleColorSpace: null,
      _videoColorSpace: null,
      _videoColorProfile: { ...DEFAULT_VIDEO_COLOR_PROFILE },
      _appliedCanvasColorSpace: 'srgb',
      _appliedHdr: false,
      _canvasColorSpaceOverride: 'auto',
      _hdrOverride: 'auto',
      _workerReady: true,
      _applyGpuColorManagement: () => calls.push('gpu-color'),
      _replaceCanvas2dContexts: () => calls.push('replace-2d'),
      sendMessage: (target: string, data: Record<string, unknown> = {}) => {
        messages.push([target, data])
      }
    },
    overrides
  )
  return { renderer, calls, messages }
}

describe('video color-space mapping', () => {
  test('copies shared WASM pixels into ImageData-compatible owned storage', () => {
    const shared = new SharedArrayBuffer(4)
    const pixels = new Uint8ClampedArray(shared)
    pixels.set([1, 2, 3, 4])

    const compatible = imageDataCompatiblePixels(pixels)

    expect(compatible.buffer).toBeInstanceOf(ArrayBuffer)
    expect([...compatible]).toEqual([1, 2, 3, 4])
  })

  test('retains already owned ImageData pixel storage', () => {
    const pixels = new Uint8ClampedArray([1, 2, 3, 4])
    expect(imageDataCompatiblePixels(pixels)).toBe(pixels)
  })

  test('copies shared WASM pixels into a reusable scratch buffer without allocating', () => {
    const shared = new SharedArrayBuffer(8)
    const pixels = new Uint8ClampedArray(shared)
    pixels.set([10, 20, 30, 40, 50, 60, 70, 80])

    const scratch = new Uint8ClampedArray(16)
    const compatible = imageDataCompatiblePixels(pixels, scratch)

    expect(compatible.buffer).toBe(scratch.buffer)
    expect(compatible.byteLength).toBe(8)
    expect([...compatible]).toEqual([10, 20, 30, 40, 50, 60, 70, 80])

    // Falls back to allocating a fresh copy when scratch is too small.
    const tinyScratch = new Uint8ClampedArray(4)
    const fallback = imageDataCompatiblePixels(pixels, tinyScratch)
    expect(fallback.buffer).not.toBe(tinyScratch.buffer)
    expect(fallback.buffer).toBeInstanceOf(ArrayBuffer)
    expect([...fallback]).toEqual([10, 20, 30, 40, 50, 60, 70, 80])
  })

  test('maps BT.601 / BT.709 / BT.2020 matrices', () => {
    expect(mapVideoMatrix('bt709')).toBe('BT709')
    expect(mapVideoMatrix('bt470bg')).toBe('BT601')
    expect(mapVideoMatrix('smpte170m')).toBe('BT601')
    expect(mapVideoMatrix('bt2020-ncl')).toBe('BT2020')
    expect(mapVideoMatrix('bt2020-cl')).toBe('BT2020')
    expect(mapVideoMatrix('unknown')).toBeNull()
  })

  test('maps primaries and HDR transfers', () => {
    expect(mapVideoPrimaries('bt2020')).toBe('bt2020')
    expect(mapVideoPrimaries('smpte432')).toBe('smpte432')
    expect(mapVideoPrimaries('bt709')).toBe('bt709')
    expect(mapVideoTransfer('pq')).toBe('pq')
    expect(mapVideoTransfer('hlg')).toBe('hlg')
    expect(mapVideoTransfer('smpte2084')).toBe('pq')
    expect(mapVideoTransfer('bt709')).toBe('sdr')
  })

  test('builds an HDR Rec.2020 profile and selects canvas color spaces based on probed WCG support', async () => {
    await withGlobals({ OffscreenCanvas: makeProbeOffscreenCanvas(new Set(['srgb', 'display-p3', 'rec2020'])) }, async () => {
      const fresh = await importFreshColorSpace()
      const profile = fresh.profileFromVideoFrameColorSpace({
        matrix: 'bt2020-ncl',
        primaries: 'bt2020',
        transfer: 'pq'
      })
      expect(profile).toEqual({
        matrix: 'BT2020',
        primaries: 'bt2020',
        transfer: 'pq',
        canvasColorSpace: 'rec2020',
        hdr: true
      })

      // Keeps SDR BT.709 on sRGB even when WCG canvases are supported
      expect(fresh.selectCanvasColorSpace('bt709', false)).toBe('srgb')
      expect(fresh.selectCanvasColorSpace('smpte432', false)).toBe('display-p3')
      expect(fresh.selectCanvasColorSpace('bt709', true)).toBe('display-p3')
      expect(fresh.selectCanvasColorSpace('bt709', false, 'display-p3')).toBe('display-p3')
    })

    // Falls back from rec2020 to display-p3 when only P3 is supported
    await withGlobals({ OffscreenCanvas: makeProbeOffscreenCanvas(new Set(['srgb', 'display-p3'])) }, async () => {
      const fresh = await importFreshColorSpace()
      expect(fresh.selectCanvasColorSpace('bt2020', true)).toBe('display-p3')
      expect(fresh.selectCanvasColorSpace('bt709', false)).toBe('srgb')
    })
  })

  test('probes subtitleImageDataSettings with and without colorSpace support in isolated module instances', async () => {
    await withGlobals({ ImageData: FakeImageData }, async () => {
      const fresh = await importFreshColorSpace()
      expect(fresh.subtitleImageDataSettings()).toEqual({ colorSpace: 'srgb' })
      const img = fresh.createSubtitleImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1) as unknown as FakeImageData
      expect(img.colorSpace).toBe('srgb')
    })

    class LegacyImageData {
      constructor(
        public readonly data: Uint8ClampedArray,
        public readonly width: number,
        public readonly height: number,
        settings?: unknown
      ) {
        if (settings !== undefined) throw new TypeError('options unsupported')
      }
    }
    await withGlobals({ ImageData: LegacyImageData }, async () => {
      const fresh = await importFreshColorSpace()
      expect(fresh.subtitleImageDataSettings()).toBeUndefined()
      const img = fresh.createSubtitleImageData(new Uint8ClampedArray([1, 2, 3, 4]), 1, 1) as unknown as LegacyImageData
      expect(img).toBeInstanceOf(LegacyImageData)
    })
  })
})

describe('YCbCr conversion matrices', () => {
  test('keeps the existing BT.601 / BT.709 filter strings', () => {
    expect(colorMatrixConversionMap.BT601.BT709).toContain('1.0863')
    expect(colorMatrixConversionMap.BT709.BT601).toContain('0.9137')
  })

  test('converts between BT.2020 and BT.709', () => {
    const to2020 = getColorMatrix3('BT709', 'BT2020')
    const to709 = getColorMatrix3('BT2020', 'BT709')
    expect(to2020).not.toEqual(IDENTITY_COLOR_MATRIX)
    expect(to709).not.toEqual(IDENTITY_COLOR_MATRIX)
    expect(getColorMatrix3('BT709', 'BT709')).toEqual(IDENTITY_COLOR_MATRIX)
    expect(getColorSpaceFilterUrl('BT709', 'BT2020')).toContain('feColorMatrix')
    expect(getColorSpaceFilterUrl('BT709', 'BT709')).toBeNull()
  })

  test('uploads row-major matrices as column-major WebGL data', () => {
    const column = colorMatrix3ColumnMajor([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect([...column]).toEqual([1, 4, 7, 2, 5, 8, 3, 6, 9])
    expect([...colorMatrix3ColumnMajor(IDENTITY_COLOR_MATRIX)]).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1])
  })

  test('indexes libass YCbCr header values', () => {
    expect(libassYCbCrMap[5]).toBe('BT709')
    expect(libassYCbCrMap[3]).toBe('BT601')
    expect(webYCbCrMap.bt2020).toBe('BT2020')
  })

  test('detects identity matrices and normalizes video matrix names', () => {
    expect(isIdentityColorMatrix(null)).toBe(true)
    expect(isIdentityColorMatrix(undefined)).toBe(true)
    expect(isIdentityColorMatrix(IDENTITY_COLOR_MATRIX)).toBe(true)
    expect(isIdentityColorMatrix([1, 0, 0, 0, 1, 0, 0, 0, 1])).toBe(true)
    expect(isIdentityColorMatrix(getColorMatrix3('BT601', 'BT709'))).toBe(false)

    expect(normalizeVideoColorSpace('BT709')).toBe('BT709')
    expect(normalizeVideoColorSpace('BT601')).toBe('BT601')
    expect(normalizeVideoColorSpace('BT2020')).toBe('BT2020')
    expect(normalizeVideoColorSpace('bt709')).toBe('BT709')
    expect(normalizeVideoColorSpace('smpte170m')).toBe('BT601')
    expect(normalizeVideoColorSpace('bt2020-ncl')).toBe('BT2020')
    expect(normalizeVideoColorSpace(null)).toBeNull()
    expect(normalizeVideoColorSpace('unknown')).toBeNull()
  })
})

describe('applyColorMatrixToRgba', () => {
  const referenceApply = (r: number, g: number, b: number, matrix: ColorMatrix3): [number, number, number] => {
    const clampRound = (v: number) => Math.min(255, Math.max(0, Math.round(v)))
    return [
      clampRound(matrix[0] * r + matrix[1] * g + matrix[2] * b),
      clampRound(matrix[3] * r + matrix[4] * g + matrix[5] * b),
      clampRound(matrix[6] * r + matrix[7] * g + matrix[8] * b)
    ]
  }

  test('matches exact floating-point matrix math across BT.601, BT.709, and BT.2020 pairs', () => {
    const pairs: Array<[SubtitleColorSpace, WebYCbCrColorSpace]> = [
      ['BT601', 'BT709'],
      ['BT709', 'BT601'],
      ['BT709', 'BT2020'],
      ['BT2020', 'BT709'],
      ['BT601', 'BT2020'],
      ['BT2020', 'BT601']
    ]

    const samples: Array<[number, number, number, number]> = [
      [255, 0, 0, 255],
      [0, 255, 0, 255],
      [0, 0, 255, 255],
      [255, 255, 255, 255],
      [0, 0, 0, 255],
      [200, 120, 45, 128],
      [32, 240, 180, 1],
      [180, 60, 220, 254]
    ]

    for (const [sub, video] of pairs) {
      const matrix = getColorMatrix3(sub, video)
      const pixels = new Uint8ClampedArray(samples.length * 4)
      for (let i = 0; i < samples.length; i++) {
        pixels.set(samples[i], i * 4)
      }

      applyColorMatrixToRgba(pixels, matrix)

      for (let i = 0; i < samples.length; i++) {
        const [r, g, b, a] = samples[i]
        const [er, eg, eb] = referenceApply(r, g, b, matrix)
        expect(pixels[i * 4]).toBe(er)
        expect(pixels[i * 4 + 1]).toBe(eg)
        expect(pixels[i * 4 + 2]).toBe(eb)
        expect(pixels[i * 4 + 3]).toBe(a)
      }
    }
  })

  test('leaves fully transparent pixels (a === 0) untouched', () => {
    const matrix = getColorMatrix3('BT601', 'BT709')
    const pixels = new Uint8ClampedArray([
      255, 128, 64, 0,
      10, 200, 30, 255,
      99, 88, 77, 0
    ])

    applyColorMatrixToRgba(pixels, matrix)

    expect([...pixels.subarray(0, 4)]).toEqual([255, 128, 64, 0])
    expect([...pixels.subarray(8, 12)]).toEqual([99, 88, 77, 0])
    expect(pixels[7]).toBe(255)
    expect([...pixels.subarray(4, 7)]).toEqual(referenceApply(10, 200, 30, matrix))
  })

  test('clamps out-of-range channel outputs to [0, 255] and preserves alpha', () => {
    const matrix: ColorMatrix3 = [
      2.0, 0, 0,
      0, -1.5, 0,
      0.5, 0.5, 0.5
    ]
    const pixels = new Uint8ClampedArray([
      200, 100, 100, 200,
      10, 255, 255, 42
    ])

    applyColorMatrixToRgba(pixels, matrix)

    // Row 0: r=400->255, g=-150->0, b=200
    expect([...pixels.subarray(0, 4)]).toEqual([255, 0, 200, 200])
    // Row 1: r=20, g=-382.5->0, b=260->255
    expect([...pixels.subarray(4, 8)]).toEqual([20, 0, 255, 42])
  })

  test('is a no-op for identity matrices', () => {
    const original = new Uint8ClampedArray([12, 34, 56, 78, 250, 10, 127, 255])
    const copy = original.slice()

    applyColorMatrixToRgba(copy, IDENTITY_COLOR_MATRIX)
    expect([...copy]).toEqual([...original])

    applyColorMatrixToRgba(copy, [1, 0, 0, 0, 1, 0, 0, 0, 1])
    expect([...copy]).toEqual([...original])
  })
})

describe('Canvas2D dirty-rect color-space conversion integration', () => {
  test('keeps offscreen Canvas2D attached without hybrid detachment on color-space mismatch', () => {
    const { renderer, calls, messages } = createColorProfileRenderer({
      _offscreenRender: true,
      _ctx: false
    })

    // Dynamically set video color space to BT.709 while subtitles are BT.601
    renderer.setVideoColorSpace('BT709')
    expect(messages).toEqual([
      ['getColorSpace', { videoColorSpace: 'BT709', applyColorMatrixInWorker: true }]
    ])

    // Worker reports BT.601 track color space: must NOT detach offscreen!
    renderer._verifyColorSpace({ subtitleColorSpace: 'BT601' })
    expect(calls).toEqual(['gpu-color', 'gpu-color'])
    expect(renderer._lastSubtitleColorSpace).toBe('BT601')

    // Changing video color space dynamically again forwards the updated space to the worker
    renderer.setVideoColorSpace('BT2020')
    expect(messages[1]).toEqual([
      'getColorSpace',
      { videoColorSpace: 'BT2020', applyColorMatrixInWorker: true }
    ])
  })

  test('does not enable worker CPU matrix conversion when a GPU renderer is active or initializing', () => {
    const { renderer, messages } = createColorProfileRenderer({ _gpuInitPending: true })

    renderer.setVideoColorSpace('BT709')
    expect(messages[0]).toEqual([
      'getColorSpace',
      { videoColorSpace: 'BT709', applyColorMatrixInWorker: false }
    ])

    renderer._gpuInitPending = false
    renderer._gpuRenderer = {}
    renderer.setVideoColorSpace('BT601')
    expect(messages[1]).toEqual([
      'getColorSpace',
      { videoColorSpace: 'BT601', applyColorMatrixInWorker: false }
    ])
  })

  test('a later HDR VideoFrame recreates 2D compositor settings', () => {
    const { renderer, calls, messages } = createColorProfileRenderer()

    renderer._setVideoColorSpace('BT709')
    expect(calls.filter((c) => c === 'replace-2d')).toHaveLength(0)
    expect(messages.every(([target]) => target === 'getColorSpace')).toBe(true)

    renderer._setVideoColorProfile(
      profileFromVideoFrameColorSpace({
        matrix: 'bt2020-ncl',
        primaries: 'bt2020',
        transfer: 'pq'
      })
    )

    expect(calls.filter((c) => c === 'replace-2d')).toHaveLength(1)
    expect(messages.some(([target, data]) => target === 'video' && data.hdr === true)).toBe(true)
  })

  test('main-thread Canvas2D converts dirty rects directly without ctx.filter and avoids double conversion', () => {
    withGlobals({ ImageData: FakeImageData }, () => {
      const renderDirect = (colorConverted: boolean) => {
        const written: Uint8ClampedArray[] = []
        const calls: string[] = []
        const context = {
          filter: 'none',
          clearRect: () => calls.push('clear'),
          drawImage: () => calls.push('draw'),
          putImageData: (image: FakeImageData, x: number, y: number) => {
            calls.push(`put:${x},${y}`)
            written.push(image.data.slice())
          }
        }
        const renderer = Object.create(AkariSub.prototype) as any
        Object.assign(renderer, {
          debug: false,
          _destroyed: false,
          _gpuRenderer: null,
          _ctx: context,
          _videoColorSpace: 'BT709',
          _videoColorProfile: { ...DEFAULT_VIDEO_COLOR_PROFILE, matrix: 'BT709' },
          _lastSubtitleColorSpace: 'BT601',
          _canvasctrl: { width: 16, height: 16 },
          _bufferCanvas: { width: 1, height: 1 },
          _bufferCtx: { putImageData: () => calls.push('buffer-put') },
          _ensureMainThreadCanvas2d: () => {},
          _activateBaseCanvas: () => calls.push('activate'),
          _unbusy: () => calls.push('unbusy')
        })

        const rect = new Uint8ClampedArray([200, 120, 45, 255, 50, 60, 70, 0])
        renderer._render({
          images: [{ x: 2, y: 3, w: 2, h: 1, image: rect }],
          asyncRender: false,
          preblended: true,
          colorConverted,
          times: {},
          width: 16,
          height: 16,
          colorSpace: 'BT601'
        })
        return { calls, written, filter: context.filter }
      }

      // When worker did not pre-convert, main-thread Canvas2D converts dirty rect directly and keeps ctx.filter='none'
      const fallback = renderDirect(false)
      expect(fallback.filter).toBe('none')
      expect(fallback.calls).toEqual(['clear', 'put:2,3', 'activate', 'unbusy'])
      const expected = new Uint8ClampedArray([200, 120, 45, 255, 50, 60, 70, 0])
      applyColorMatrixToRgba(expected, getColorMatrix3('BT601', 'BT709'))
      expect([...fallback.written[0]]).toEqual([...expected])

      // When worker already converted, main-thread Canvas2D leaves pixels untouched (no double conversion)
      const preconverted = renderDirect(true)
      expect(preconverted.filter).toBe('none')
      expect(preconverted.calls).toEqual(['clear', 'put:2,3', 'activate', 'unbusy'])
      expect([...preconverted.written[0]]).toEqual([200, 120, 45, 255, 50, 60, 70, 0])
    })
  })
})
