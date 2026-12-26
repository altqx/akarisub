import { describe, expect, test } from 'bun:test'
import {
  IDENTITY_COLOR_MATRIX,
  colorMatrix3ColumnMajor,
  colorMatrixConversionMap,
  getColorMatrix3,
  getColorSpaceFilterUrl,
  imageDataCompatiblePixels,
  libassYCbCrMap,
  mapVideoMatrix,
  mapVideoPrimaries,
  mapVideoTransfer,
  profileFromVideoFrameColorSpace,
  selectCanvasColorSpace,
  webYCbCrMap
} from '../src/ts/color-space'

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

  test('builds an HDR Rec.2020 profile from a VideoFrame color space', () => {
    const profile = profileFromVideoFrameColorSpace({
      matrix: 'bt2020-ncl',
      primaries: 'bt2020',
      transfer: 'pq'
    })
    expect(profile.matrix).toBe('BT2020')
    expect(profile.primaries).toBe('bt2020')
    expect(profile.transfer).toBe('pq')
    expect(profile.hdr).toBe(true)
    expect(['srgb', 'display-p3', 'rec2020']).toContain(profile.canvasColorSpace)
  })

  test('keeps SDR BT.709 on sRGB when no WCG canvas is required', () => {
    expect(selectCanvasColorSpace('bt709', false)).toBe('srgb')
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
})
