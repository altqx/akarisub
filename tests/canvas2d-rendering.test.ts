import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { Canvas2DDirtyRectTracker } from '../src/ts/canvas2d-dirty-rects'
import { FakeImageData, withGlobals } from './helpers/media-mocks'

/** Software 2D pixel grid verifying zero ghosting across frames. */
class PixelCanvas2D {
  readonly pixels: Uint8Array
  readonly clearCalls: Array<[number, number, number, number]> = []

  constructor(
    public width: number,
    public height: number
  ) {
    this.pixels = new Uint8Array(width * height)
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.clearCalls.push([x, y, w, h])
    const x0 = Math.max(0, Math.floor(x))
    const y0 = Math.max(0, Math.floor(y))
    const x1 = Math.min(this.width, Math.ceil(x + w))
    const y1 = Math.min(this.height, Math.ceil(y + h))
    for (let row = y0; row < y1; row++) {
      this.pixels.fill(0, row * this.width + x0, row * this.width + x1)
    }
  }

  paintRect(x: number, y: number, w: number, h: number, value: number): void {
    const x0 = Math.max(0, Math.floor(x))
    const y0 = Math.max(0, Math.floor(y))
    const x1 = Math.min(this.width, Math.ceil(x + w))
    const y1 = Math.min(this.height, Math.ceil(y + h))
    for (let row = y0; row < y1; row++) {
      this.pixels.fill(value, row * this.width + x0, row * this.width + x1)
    }
  }

  nonZeroCount(): number {
    let n = 0
    for (let i = 0; i < this.pixels.length; i++) if (this.pixels[i] !== 0) n++
    return n
  }
}

describe('Canvas2DDirtyRectTracker', () => {
  test('clears only previous rects with zero ghosting across moving, shrinking, empty, and resized frames', () => {
    const tracker = new Canvas2DDirtyRectTracker()
    const grid = new PixelCanvas2D(100, 100)

    // Frame 1 (initial): full clear + paint two rects.
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([[0, 0, 100, 100]])
    grid.paintRect(10, 10, 20, 10, 1)
    tracker.record(10, 10, 20, 10)
    grid.paintRect(60, 70, 15, 10, 2)
    tracker.record(60, 70, 15, 10)
    expect(grid.nonZeroCount()).toBe(200 + 150)

    // Frame 2 (shrinking & moving): clears ONLY previous two rects, zero ghosting.
    grid.clearCalls.length = 0
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([
      [10, 10, 20, 10],
      [60, 70, 15, 10]
    ])
    expect(grid.nonZeroCount()).toBe(0)
    grid.paintRect(12, 12, 5, 5, 3)
    tracker.record(12, 12, 5, 5)
    expect(grid.nonZeroCount()).toBe(25)

    // Frame 3 (empty frame): clears ONLY the 5x5 rect, canvas is completely blank.
    grid.clearCalls.length = 0
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([[12, 12, 5, 5]])
    expect(grid.nonZeroCount()).toBe(0)

    // Frame 4 (consecutive empty frame): 0 clearRect calls needed.
    grid.clearCalls.length = 0
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([])

    // Frame 5 (paint after empty): 0 clearRect calls needed before painting.
    grid.clearCalls.length = 0
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([])
    grid.paintRect(5, 5, 10, 10, 4)
    tracker.record(5, 5, 10, 10)

    // Frame 6 (resize): resets to full clear for the new dimensions.
    const resized = new PixelCanvas2D(200, 100)
    tracker.clear(resized, 200, 100, true)
    expect(resized.clearCalls).toEqual([[0, 0, 200, 100]])

    // Frame 7 (mode switch to non-putImageData e.g. ImageBitmap): full clear + invalidates tracking.
    resized.clearCalls.length = 0
    tracker.clear(resized, 200, 100, false)
    expect(resized.clearCalls).toEqual([[0, 0, 200, 100]])

    // Frame 8 (switch back to putImageData): performs a full clear before resuming dirty tracking.
    resized.clearCalls.length = 0
    tracker.clear(resized, 200, 100, true)
    expect(resized.clearCalls).toEqual([[0, 0, 200, 100]])
  })

  test('falls back to a single full clear when dirty area exceeds half the canvas', () => {
    const tracker = new Canvas2DDirtyRectTracker()
    const grid = new PixelCanvas2D(100, 100)
    tracker.clear(grid, 100, 100, true)
    tracker.record(0, 0, 80, 70) // 5600 >= 5000

    grid.clearCalls.length = 0
    tracker.clear(grid, 100, 100, true)
    expect(grid.clearCalls).toEqual([[0, 0, 100, 100]])
  })
})

describe('AkariSub Canvas2D bufferCanvas and dirty-rect rendering', () => {
  test('uses exact-sized CPU-backed bufferCanvas without Skia copy-on-write bloat and dirty-rect clearRect only on direct putImageData', () => {
    withGlobals({ ImageData: FakeImageData }, () => {
      const clearCalls: Array<[number, number, number, number]> = []
      const drawCalls: Array<[number, number, number, number]> = []
      const putCalls: Array<[number, number]> = []

      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        debug: false,
        _destroyed: false,
        _gpuRenderer: null,
        _ctx: {
          filter: 'none',
          clearRect: (x: number, y: number, w: number, h: number) => clearCalls.push([x, y, w, h]),
          drawImage: (src: { width: number; height: number }, x: number, y: number) =>
            drawCalls.push([src.width, src.height, x, y]),
          putImageData: (_img: unknown, x: number, y: number) => putCalls.push([x, y])
        },
        _canvasctrl: { width: 1920, height: 1080 },
        _bufferCanvas: { width: 1, height: 1 },
        _bufferCtx: { putImageData: () => undefined },
        _ensureMainThreadCanvas2d: () => undefined,
        _activateBaseCanvas: () => undefined,
        _unbusy: () => undefined
      })

      // blendMode: 'js' (preblended: false): full clearRect + exact plane-sized staging canvas.
      renderer._render({
        images: [
          { x: 10, y: 20, w: 300, h: 80, image: new Uint8ClampedArray(300 * 80 * 4) },
          { x: 50, y: 120, w: 120, h: 40, image: new Uint8ClampedArray(120 * 40 * 4) },
          { x: 90, y: 200, w: 200, h: 60, image: new Uint8ClampedArray(200 * 60 * 4) }
        ],
        asyncRender: false,
        preblended: false,
        times: {},
        width: 1920,
        height: 1080,
        colorSpace: null
      })

      expect(clearCalls).toEqual([[0, 0, 1920, 1080]])
      expect(drawCalls).toEqual([
        [300, 80, 10, 20],
        [120, 40, 50, 120],
        [200, 60, 90, 200]
      ])

      // Switch to preblended: true (blendMode: 'wasm'): first frame does full clear, second uses dirty rects!
      clearCalls.length = 0
      renderer._render({
        images: [{ x: 100, y: 900, w: 400, h: 60, image: new Uint8ClampedArray(400 * 60 * 4) }],
        asyncRender: false,
        preblended: true,
        times: {},
        width: 1920,
        height: 1080,
        colorSpace: null
      })
      expect(clearCalls).toEqual([[0, 0, 1920, 1080]])

      clearCalls.length = 0
      renderer._render({
        images: [{ x: 150, y: 910, w: 300, h: 50, image: new Uint8ClampedArray(300 * 50 * 4) }],
        asyncRender: false,
        preblended: true,
        times: {},
        width: 1920,
        height: 1080,
        colorSpace: null
      })
      expect(clearCalls).toEqual([[100, 900, 400, 60]])
      expect(putCalls).toEqual([
        [100, 900],
        [150, 910]
      ])
    })
  })

  test('creates staging bufferCanvas with willReadFrequently: true and OffscreenCanvas when available', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    renderer._videoColorProfile = { canvasColorSpace: 'srgb', hdr: false }
    renderer._hdrOverride = false
    const bufferSettings = renderer._canvas2dSettings(false, true)
    const displaySettings = renderer._canvas2dSettings(false, false)
    expect(bufferSettings.willReadFrequently).toBe(true)
    expect(displaySettings.willReadFrequently).toBeUndefined()

    const seenSettings: unknown[] = []
    class FakeOffscreen {
      constructor(
        public width: number,
        public height: number
      ) {}
      getContext(_type: string, settings: unknown) {
        seenSettings.push(settings)
        return { putImageData: () => undefined }
      }
    }
    withGlobals({ OffscreenCanvas: FakeOffscreen }, () => {
      const created = renderer._createBufferCanvas()
      expect(created.canvas).toBeInstanceOf(FakeOffscreen)
      expect(created.canvas.width).toBe(1)
      expect(created.canvas.height).toBe(1)
      expect((seenSettings[0] as any).willReadFrequently).toBe(true)
    })
  })
})
