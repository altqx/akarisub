import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { WebGPURenderer } from '../src/ts/webgpu-renderer'

function mockCanvas(id: number, onTransfer: (id: number, bitmap: unknown) => void, on2dDraw?: (id: number, op: string) => void) {
  let boundType: string | null = null
  const brCtx = {
    transferFromImageBitmap: (bitmap: ImageBitmap | null) => onTransfer(id, bitmap)
  }
  const ctx2d = {
    filter: 'none',
    clearRect: () => on2dDraw?.(id, 'clearRect'),
    drawImage: () => on2dDraw?.(id, 'drawImage'),
    getImageData: () => ({ data: new Uint8ClampedArray(16) })
  }
  const canvas: any = {
    id,
    width: 0,
    height: 0,
    isConnected: false,
    style: {},
    getAnimations: () => [],
    remove() {
      canvas.isConnected = false
    },
    getContext(type: string) {
      if (boundType && boundType !== type) return null
      if (type === 'bitmaprenderer') {
        boundType = type
        return brCtx
      }
      if (type === '2d') {
        boundType = type
        return ctx2d
      }
      return null
    }
  }
  return canvas
}

describe('bitmaprenderer zero-copy staging and pooling', () => {
  test('uses bitmaprenderer without closing consumed bitmaps, reuses pooled stages, and clears on destroy', () => {
    const transfers: Array<{ id: number; bitmap: unknown }> = []
    let createdCount = 0
    const created: any[] = []
    const originalDocument = globalThis.document
    const originalIBRC = (globalThis as any).ImageBitmapRenderingContext

    class MockIBRC {
      transferFromImageBitmap() {}
    }

    try {
      Object.defineProperty(globalThis, 'ImageBitmapRenderingContext', {
        configurable: true,
        value: MockIBRC
      })
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => {
            const c = mockCanvas(++createdCount, (id, bmp) => transfers.push({ id, bitmap: bmp }))
            created.push(c)
            return c
          }
        }
      })

      const renderer = Object.create(AkariSub.prototype) as any
      const base = { style: {}, getAnimations: () => [] }
      Object.assign(renderer, {
        _canvas: base,
        _canvasParent: {
          appendChild: (el: any) => {
            el.isConnected = true
          }
        },
        _destroyed: false,
        _rendererType: 'webgpu',
        _gpuRenderer: new WebGPURenderer(),
        _gpuSnapshotPool: [],
        _lastSubtitleColorSpace: null,
        _videoColorSpace: null,
        _videoColorProfile: { matrix: null, primaries: 'unknown', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false },
        _predictedDisplayTimes: new Map(),
        framePrefetch: 2
      })

      let closedCount = 0
      const makeFrame = (index: number) => ({
        width: 1920,
        height: 1080,
        bitmap: { id: index, close: () => closedCount++ }
      })

      // Stage & commit 3 frames sequentially: frame 1 allocates canvas #1,
      // frame 2 allocates canvas #2 and retires #1 to pool, frame 3 reuses #1!
      const f1 = makeFrame(1)
      renderer._stagePreparedFrame(1, f1)
      expect(f1.bitmap).toBeUndefined()
      expect(closedCount).toBe(0)
      renderer._presentation.store(1, f1)
      renderer._presentation.present(f1, 100)

      const f2 = makeFrame(2)
      renderer._stagePreparedFrame(2, f2)
      renderer._presentation.store(2, f2)
      renderer._presentation.present(f2, 200)

      // Frame 1's stage should be back in the pool WITHOUT calling transferFromImageBitmap(null)
      expect(renderer._bitmapStagePool.length).toBe(1)
      expect(transfers).toEqual([
        { id: 1, bitmap: { id: 1, close: expect.any(Function) } },
        { id: 2, bitmap: { id: 2, close: expect.any(Function) } }
      ])

      const f3 = makeFrame(3)
      renderer._stagePreparedFrame(3, f3)
      expect(createdCount).toBe(2) // Reused canvas #1!
      expect(f3.stage).toBe(created[0])
      expect(closedCount).toBe(0)

      // Clearing pools on destroy/color-space change shrinks to 0x0 and transfers null
      renderer._presentation.destroy()
      renderer._clearStagePools()
      expect(renderer._bitmapStagePool.length).toBe(0)
      expect(created[0].width).toBe(0)
      expect(created[0].height).toBe(0)
      expect(transfers.some((t) => t.bitmap === null)).toBe(true)
    } finally {
      if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
      if (originalIBRC === undefined) Reflect.deleteProperty(globalThis, 'ImageBitmapRenderingContext')
      else Object.defineProperty(globalThis, 'ImageBitmapRenderingContext', { configurable: true, value: originalIBRC })
    }
  })

  test('uses pooled WebGPU stage when a non-identity YCbCr color matrix is active', () => {
    let createdCount = 0
    const released: unknown[] = []
    const rendered: unknown[] = []
    const originalDocument = globalThis.document
    const originalIBRC = (globalThis as any).ImageBitmapRenderingContext

    class MockIBRC {
      transferFromImageBitmap() {}
    }

    try {
      Object.defineProperty(globalThis, 'ImageBitmapRenderingContext', {
        configurable: true,
        value: MockIBRC
      })
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => mockCanvas(++createdCount, () => {
            throw new Error('bitmaprenderer should not be used when YCbCr matrix is active')
          })
        }
      })

      const gpu = new WebGPURenderer() as any
      gpu.renderBitmapToCanvas = (canvas: unknown) => {
        rendered.push(canvas)
        return true
      }
      gpu.releaseCanvas = (canvas: unknown) => released.push(canvas)

      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        _canvas: { style: {}, getAnimations: () => [] },
        _canvasParent: { appendChild: (el: any) => { el.isConnected = true } },
        _destroyed: false,
        _rendererType: 'webgpu',
        _gpuRenderer: gpu,
        _gpuSnapshotPool: [],
        _lastSubtitleColorSpace: 'BT601',
        _videoColorSpace: 'BT709',
        _videoColorProfile: { matrix: 'BT709', primaries: 'bt709', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false },
        _predictedDisplayTimes: new Map(),
        framePrefetch: 2
      })

      const f1: any = { width: 1920, height: 1080, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(1, f1)
      const firstStage = f1.stage
      renderer._presentation.store(1, f1)
      renderer._presentation.present(f1, 100)

      const f2: any = { width: 1920, height: 1080, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(2, f2)
      renderer._presentation.store(2, f2)
      renderer._presentation.present(f2, 200)

      // Stage 1 was pooled instead of unconfigured, and retired frame detached its stage ref
      expect(f1.stage).toBeUndefined()
      expect(released).toHaveLength(0)
      expect(renderer._webgpuStagePool).toHaveLength(1)

      const f3: any = { width: 1920, height: 1080, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(3, f3)
      expect(createdCount).toBe(2) // Reused pooled WebGPU stage!
      expect(f3.stage).toBe(firstStage)
      expect(rendered).toHaveLength(3)

      // Clearing pools releases all pooled WebGPU swap chains
      renderer._presentation.destroy()
      renderer._clearStagePools()
      expect(released).toHaveLength(2)
    } finally {
      if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
      if (originalIBRC === undefined) Reflect.deleteProperty(globalThis, 'ImageBitmapRenderingContext')
      else Object.defineProperty(globalThis, 'ImageBitmapRenderingContext', { configurable: true, value: originalIBRC })
    }
  })

  test('falls back to pooled Canvas2D stages with clearRect when bitmaprenderer is unavailable', () => {
    const ops: Array<{ id: number; op: string }> = []
    let createdCount = 0
    const originalDocument = globalThis.document
    const originalIBRC = (globalThis as any).ImageBitmapRenderingContext

    try {
      Reflect.deleteProperty(globalThis, 'ImageBitmapRenderingContext')
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => mockCanvas(++createdCount, () => {}, (id, op) => ops.push({ id, op }))
        }
      })

      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        _canvas: { style: {}, getAnimations: () => [] },
        _canvasParent: { appendChild: (el: any) => { el.isConnected = true } },
        _destroyed: false,
        _rendererType: 'canvas2d',
        _gpuRenderer: null,
        _videoColorProfile: { matrix: null, primaries: 'unknown', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false },
        _predictedDisplayTimes: new Map(),
        framePrefetch: 2
      })

      const f1: any = { width: 1280, height: 720, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(1, f1)
      const firstStage = f1.stage
      renderer._presentation.store(1, f1)
      renderer._presentation.present(f1, 100)

      const f2: any = { width: 1280, height: 720, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(2, f2)
      renderer._presentation.store(2, f2)
      renderer._presentation.present(f2, 200)

      expect(f1.stage).toBeUndefined()

      const f3: any = { width: 1280, height: 720, bitmap: { close: () => {} } }
      renderer._stagePreparedFrame(3, f3)

      expect(createdCount).toBe(2) // Reused 2D canvas #1
      expect(f3.stage).toBe(firstStage)
      expect(ops.filter((o) => o.op === 'clearRect')).toHaveLength(3)
      expect(ops.filter((o) => o.op === 'drawImage')).toHaveLength(3)
    } finally {
      if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
      if (originalIBRC !== undefined) {
        Object.defineProperty(globalThis, 'ImageBitmapRenderingContext', { configurable: true, value: originalIBRC })
      }
    }
  })
})

describe('zero per-frame GPU->2D readback and buffer recycle lifetime', () => {
  test('skips snapshot readbacks in Canvas2D mode and defers stage snapshots until GPU recovery begins', () => {
    let snapshotCalls = 0
    const renderer = Object.create(AkariSub.prototype) as any
    const stage = { width: 1920, height: 1080, style: {}, isConnected: true, getAnimations: () => [], remove: () => {} }
    const materializedCanvas = { width: 1920, height: 1080 }

    Object.assign(renderer, {
      _canvas: { style: {}, getAnimations: () => [] },
      _destroyed: false,
      _gpuRenderer: null,
      _rendererType: 'canvas2d',
      _gpuSnapshotPool: [],
      _pendingDemandTimes: [],
      _demandTimings: new Map(),
      _predictedDisplayTimes: new Map(),
      _displayClockOffsets: [],
      _prepareQueue: [],
      _prepareRequests: new Map(),
      _renderEpoch: 0,
      _snapshotRenderedCanvas: (_src: unknown, colorManaged: boolean, sequence: number) => {
        snapshotCalls++
        return { canvas: materializedCanvas, sequence, colorManaged }
      },
      _showGPURecoveryFrame: () => {},
      dispatchEvent: () => true
    })

    // 1. Canvas2D mode: committing a prepared frame performs ZERO snapshots and stores nothing in _gpuRecovery.
    renderer._presentation.register(stage, 1)
    renderer._presentation.commit({ width: 1920, height: 1080, stage, index: 1, ready: true })
    expect(snapshotCalls).toBe(0)
    expect(renderer._gpuRecovery.snapshot).toBeNull()

    // 2. GPU mode: committing a prepared frame records a lazy GPUStageFrameSnapshot (ZERO readback!).
    const gpu = new WebGPURenderer()
    renderer._gpuRenderer = gpu
    renderer._rendererType = 'webgpu'
    const stage2 = { width: 1920, height: 1080, style: {}, isConnected: true, getAnimations: () => [], remove: () => {} }
    renderer._presentation.register(stage2, 2)
    renderer._presentation.commit({ width: 1920, height: 1080, stage: stage2, index: 2, ready: true })
    expect(snapshotCalls).toBe(0)
    expect(renderer._gpuRecovery.snapshot).toEqual({
      stage: stage2,
      width: 1920,
      height: 1080,
      sequence: 1,
      colorManaged: false
    })

    // 3. When GPU recovery actually begins, the stage is materialized BEFORE stages are cleared!
    expect(renderer._gpuRecovery.begin(gpu, 'device-lost')).toBe(true)
    expect(snapshotCalls).toBe(1)
    expect(renderer._gpuRecovery.snapshot).toEqual({
      canvas: materializedCanvas,
      sequence: 1,
      colorManaged: false
    })
  })

  test('recycles transferable ArrayBuffers only after _gpuRecovery supersedes a retained GPU frame', () => {
    const recycled: ArrayBuffer[] = []
    const gpu = {
      render: () => true,
      clear: () => true,
      updateSize: () => {}
    }
    const renderer = Object.create(AkariSub.prototype) as any
    Object.assign(renderer, {
      _destroyed: false,
      _workerReady: true,
      _worker: {
        postMessage: (msg: any, transfer?: Transferable[]) => {
          if (msg.target === 'recycleBuffer' && msg.buffer) {
            recycled.push(msg.buffer)
            // Simulate browser transfer detaching the ArrayBuffer
            if (transfer?.length) structuredClone(msg.buffer, { transfer: [msg.buffer] })
          }
        }
      },
      _gpuRenderer: gpu,
      _rendererType: 'webgl2',
      _gpuSnapshotPool: [],
      _canvasctrl: { width: 64, height: 64 },
      _frameTimeline: null,
      _renderEpoch: 1,
      _latestPresentationId: 1,
      _demandTimings: new Map(),
      _pendingDemandTimes: [],
      _activateBaseCanvas: () => {},
      _finishWorkerSlot: () => {}
    })

    const buf1 = new ArrayBuffer(64 * 64 * 4)
    const view1 = new Uint8ClampedArray(buf1)
    view1.fill(111)

    renderer._render({
      images: [{ image: view1, x: 0, y: 0, w: 64, h: 64 }],
      asyncRender: false,
      recyclableBuffer: true,
      times: {},
      width: 64,
      height: 64,
      colorSpace: null,
      renderEpoch: 1,
      presentationId: 1
    })

    // While retained as the current GPU recovery snapshot, buf1 MUST NOT be recycled or detached!
    expect(recycled).toHaveLength(0)
    expect(buf1.byteLength).toBe(64 * 64 * 4)
    expect(renderer._gpuRecovery.snapshot).not.toBeNull()

    // Frame 2 supersedes frame 1 -> buf1 is now safely recycled to the worker, while buf2 stays live!
    const buf2 = new ArrayBuffer(64 * 64 * 4)
    const view2 = new Uint8ClampedArray(buf2)
    view2.fill(222)

    renderer._render({
      images: [{ image: view2, x: 0, y: 0, w: 64, h: 64 }],
      asyncRender: false,
      recyclableBuffer: true,
      times: {},
      width: 64,
      height: 64,
      colorSpace: null,
      renderEpoch: 1,
      presentationId: 1
    })

    expect(recycled).toEqual([buf1])
    expect(buf1.byteLength).toBe(0) // Transferred back to worker
    expect(buf2.byteLength).toBe(64 * 64 * 4) // Still live for GPU recovery!
  })

  test('recycles transferable ArrayBuffers immediately in Canvas2D mode and on stale frames', () => {
    const previousImageData = (globalThis as any).ImageData
    class FakeImageData {
      constructor(
        public readonly data: Uint8ClampedArray,
        public readonly width: number,
        public readonly height: number
      ) {}
    }
    ;(globalThis as any).ImageData = FakeImageData

    try {
      const recycled: ArrayBuffer[] = []
      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        _destroyed: false,
        _workerReady: true,
        _worker: {
          postMessage: (msg: any) => {
            if (msg.target === 'recycleBuffer' && msg.buffer) recycled.push(msg.buffer)
          }
        },
        _gpuRenderer: null,
        _ctx: {
          filter: 'none',
          clearRect: () => {},
          putImageData: () => {},
          drawImage: () => {}
        },
        _bufferCanvas: { width: 4, height: 4 },
        _bufferCtx: { putImageData: () => {} },
        _canvasctrl: { width: 4, height: 4 },
        _frameTimeline: null,
        _renderEpoch: 2,
        _latestPresentationId: 5,
        _demandTimings: new Map(),
        _pendingDemandTimes: [],
        _activateBaseCanvas: () => {},
        _finishWorkerSlot: () => {}
      })

      const bufOk = new ArrayBuffer(16)
      renderer._render({
        images: [{ image: new Uint8ClampedArray(bufOk), x: 0, y: 0, w: 2, h: 2 }],
        asyncRender: false,
        preblended: true,
        recyclableBuffer: true,
        times: {},
        width: 4,
        height: 4,
        colorSpace: null,
        renderEpoch: 2,
        presentationId: 5
      })
      expect(recycled).toEqual([bufOk])

      // Stale epoch frame also returns its buffer to the worker pool immediately.
      const bufStale = new ArrayBuffer(16)
      renderer._render({
        images: [{ image: new Uint8ClampedArray(bufStale), x: 0, y: 0, w: 2, h: 2 }],
        asyncRender: false,
        recyclableBuffer: true,
        times: {},
        width: 4,
        height: 4,
        colorSpace: null,
        renderEpoch: 1,
        presentationId: 5
      })
      expect(recycled).toEqual([bufOk, bufStale])
    } finally {
      if (previousImageData === undefined) Reflect.deleteProperty(globalThis, 'ImageData')
      else (globalThis as any).ImageData = previousImageData
    }
  })

  test('retains ImageBitmaps directly in GPU recovery without per-frame rasterization and closes when superseded', () => {
    const originalImageBitmap = (globalThis as any).ImageBitmap
    class MockImageBitmap {
      closed = false
      constructor(
        public readonly width: number,
        public readonly height: number
      ) {}
      close() {
        this.closed = true
      }
    }
    ;(globalThis as any).ImageBitmap = MockImageBitmap

    try {
      let rasterizeCalls = 0
      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        _destroyed: false,
        _gpuRenderer: {
          renderBitmaps: () => true,
          clear: () => true,
          updateSize: () => {}
        },
        _rendererType: 'webgl2',
        _gpuSnapshotPool: [],
        _gpuBitmapImages: [],
        _canvasctrl: { width: 64, height: 64 },
        _frameTimeline: null,
        _renderEpoch: 1,
        _latestPresentationId: 1,
        _demandTimings: new Map(),
        _pendingDemandTimes: [],
        _rasterizeGPUFrame: () => {
          rasterizeCalls++
          return null
        },
        _activateBaseCanvas: () => {},
        _finishWorkerSlot: () => {}
      })

      const bmp1 = new MockImageBitmap(64, 64)
      renderer._render({
        images: [{ image: bmp1, x: 0, y: 0, w: 64, h: 64 }],
        asyncRender: true,
        times: {},
        width: 64,
        height: 64,
        colorSpace: null,
        renderEpoch: 1,
        presentationId: 1
      })

      expect(rasterizeCalls).toBe(0)
      expect(bmp1.closed).toBe(false)

      const bmp2 = new MockImageBitmap(64, 64)
      renderer._render({
        images: [{ image: bmp2, x: 0, y: 0, w: 64, h: 64 }],
        asyncRender: true,
        times: {},
        width: 64,
        height: 64,
        colorSpace: null,
        renderEpoch: 1,
        presentationId: 1
      })

      expect(rasterizeCalls).toBe(0)
      expect(bmp1.closed).toBe(true)
      expect(bmp2.closed).toBe(false)

      renderer._gpuRecovery.destroy()
      expect(bmp2.closed).toBe(true)
    } finally {
      if (originalImageBitmap === undefined) Reflect.deleteProperty(globalThis, 'ImageBitmap')
      else (globalThis as any).ImageBitmap = originalImageBitmap
    }
  })
})
