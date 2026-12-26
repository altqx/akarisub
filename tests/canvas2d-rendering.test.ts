import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { Canvas2DDirtyRectTracker } from '../src/ts/canvas2d-dirty-rects'
import { type PreparedFrame } from '../src/ts/prepared-presentation'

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
    const previousImageData = globalThis.ImageData
    class FakeImageData {
      constructor(
        public readonly data: Uint8ClampedArray,
        public readonly width: number,
        public readonly height: number
      ) {}
    }
    ;(globalThis as any).ImageData = FakeImageData

    try {
      const clearCalls: Array<[number, number, number, number]> = []
      const drawCalls: Array<[number, number, number, number]> = []
      const putCalls: Array<[number, number]> = []
      let bw = 1
      let bh = 1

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
        _bufferCanvas: {
          get width() {
            return bw
          },
          set width(v: number) {
            bw = v
          },
          get height() {
            return bh
          },
          set height(v: number) {
            bh = v
          }
        },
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
    } finally {
      ;(globalThis as any).ImageData = previousImageData
    }
  })

  test('creates staging bufferCanvas with willReadFrequently: true and OffscreenCanvas when available', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    renderer._videoColorProfile = { canvasColorSpace: 'srgb', hdr: false }
    renderer._hdrOverride = false
    const bufferSettings = renderer._canvas2dSettings(false, true)
    const displaySettings = renderer._canvas2dSettings(false, false)
    expect(bufferSettings.willReadFrequently).toBe(true)
    expect(displaySettings.willReadFrequently).toBeUndefined()

    const originalOffscreen = globalThis.OffscreenCanvas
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
    try {
      Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: FakeOffscreen })
      const created = renderer._createBufferCanvas()
      expect(created.canvas).toBeInstanceOf(FakeOffscreen)
      expect(created.canvas.width).toBe(1)
      expect(created.canvas.height).toBe(1)
      expect((seenSettings[0] as any).willReadFrequently).toBe(true)
    } finally {
      if (originalOffscreen === undefined) Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
      else Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: originalOffscreen })
    }
  })
})

describe('PreparedPresentation 2D stage canvas pooling and snapshot gating', () => {
  test('pools 2D stage canvases up to framePrefetch + 2, skips _snapshotRenderedCanvas in 2D mode, and zeroes on destroy', () => {
    const originalDocument = globalThis.document
    let createdCanvases = 0
    const allStages: any[] = []

    const makeStage = () => {
      createdCanvases++
      const clears: number[][] = []
      const draws: number[][] = []
      const ctx = {
        clearRect: (...args: number[]) => clears.push(args),
        drawImage: (_bm: unknown, x: number, y: number) => draws.push([x, y])
      }
      const stage = {
        width: 0,
        height: 0,
        style: { opacity: '0' },
        isConnected: false,
        clears,
        draws,
        getAnimations: () => [],
        remove() {
          this.isConnected = false
        },
        getContext: (type: string) => (type === '2d' ? ctx : null)
      }
      allStages.push(stage)
      return stage
    }

    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: { createElement: () => makeStage() }
      })

      let snapshots = 0
      const renderer = Object.create(AkariSub.prototype) as any
      const baseCanvas = {
        style: { top: '0px', left: '0px', width: '1920px', height: '1080px', opacity: '1' },
        getAnimations: () => []
      }
      Object.assign(renderer, {
        framePrefetch: 2,
        _destroyed: false,
        _rendererType: 'canvas2d',
        _gpuRenderer: null,
        _canvas: baseCanvas,
        _canvasParent: {
          appendChild: (el: any) => {
            el.isConnected = true
          }
        },
        _videoColorProfile: { canvasColorSpace: 'srgb', hdr: false },
        _hdrOverride: false,
        _predictedDisplayTimes: new Map(),
        _refreshSamples: [16.6],
        _snapshotRenderedCanvas: () => {
          snapshots++
          return null
        }
      })

      // Stage, present, and retire 10 frames sequentially -> should reuse pooled canvases (<= 2 created)!
      for (let i = 1; i <= 10; i++) {
        const frame: PreparedFrame = {
          width: 1920,
          height: 1080,
          bitmap: { close: () => undefined } as ImageBitmap
        }
        renderer._stagePreparedFrame(i, frame)
        renderer._presentation.store(i, frame)
        renderer._presentation.present(frame)
      }

      // Only 2 canvases ever created (active + recycled previous stage), instead of 10!
      expect(createdCanvases).toBeLessThanOrEqual(2)
      // Reused stage cleared previous pixels before drawImage.
      expect(allStages.some((s) => s.clears.length > 0)).toBe(true)
      // Canvas2D mode never invokes _snapshotRenderedCanvas on commit.
      expect(snapshots).toBe(0)

      // Destroy zeroes pooled and retired stage canvas backing stores.
      renderer._destroyed = true
      renderer._presentation.destroy()
      renderer._clearStagePools()
      for (const stage of allStages) {
        expect(stage.width).toBe(0)
        expect(stage.height).toBe(0)
      }
    } finally {
      if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
    }
  })

  test('commits a lazy GPUStageFrameSnapshot on commit without eager GPU->2D readback when a GPU renderer is active', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    let snapshots = 0
    const committedSnapshots: unknown[] = []
    const baseCanvas = { style: { opacity: '1' }, getAnimations: () => [] }
    const stage = { style: { opacity: '0' }, getAnimations: () => [], remove: () => undefined } as any
    Object.assign(renderer, {
      _destroyed: false,
      _gpuRenderer: { label: 'fake-gpu' },
      _canvas: baseCanvas,
      _refreshSamples: [16.6],
      _snapshotRenderedCanvas: (_s: unknown, colorManaged: boolean) => {
        snapshots++
        return { canvas: stage, sequence: 1, colorManaged }
      },
      _gpuRecoveryOwner: {
        sequence: () => 1,
        commit: (snap: unknown) => committedSnapshots.push(snap)
      }
    })

    const frame: PreparedFrame = { width: 1920, height: 1080, stage, index: 1, gpuStage: true, ready: true }
    renderer._presentation.register(stage, 1)
    renderer._presentation.commit(frame)

    expect(snapshots).toBe(0)
    expect(committedSnapshots).toEqual([
      { stage, width: 1920, height: 1080, sequence: 1, colorManaged: true }
    ])
  })
})
