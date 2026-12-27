import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { WebGPURenderer } from '../src/ts/webgpu-renderer'
import { FakeImageData, MockIBRC, MockImageBitmap, withGlobals } from './helpers/media-mocks'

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

interface StageHarnessOptions {
  bitmapRenderer?: boolean
  onTransfer?: (id: number, bitmap: unknown) => void
  renderer?: Record<string, unknown>
}

function withStageHarness(
  options: StageHarnessOptions,
  fn: (ctx: {
    renderer: any
    created: any[]
    transfers: Array<{ id: number; bitmap: unknown }>
    ops: Array<{ id: number; op: string }>
  }) => void
): void {
  const created: any[] = []
  const transfers: Array<{ id: number; bitmap: unknown }> = []
  const ops: Array<{ id: number; op: string }> = []
  const onTransfer = options.onTransfer ?? ((id, bitmap) => transfers.push({ id, bitmap }))

  withGlobals(
    {
      ImageBitmapRenderingContext: options.bitmapRenderer === false ? undefined : MockIBRC,
      document: {
        createElement: () => {
          const canvas = mockCanvas(created.length + 1, onTransfer, (id, op) => ops.push({ id, op }))
          created.push(canvas)
          return canvas
        }
      }
    },
    () => {
      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(
        renderer,
        {
          _canvas: { style: {}, getAnimations: () => [] },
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
        },
        options.renderer
      )
      fn({ renderer, created, transfers, ops })
    }
  )
}

function createRenderHarness(overrides: Record<string, unknown> = {}, detachOnRecycle = false) {
  const recycled: ArrayBuffer[] = []
  const renderer = Object.create(AkariSub.prototype) as any
  Object.assign(
    renderer,
    {
      _destroyed: false,
      _workerReady: true,
      _worker: {
        postMessage: (msg: any, transfer?: Transferable[]) => {
          if (msg.target === 'recycleBuffer' && msg.buffer) {
            recycled.push(msg.buffer)
            if (detachOnRecycle && transfer?.length) {
              structuredClone(msg.buffer, { transfer: [msg.buffer] })
            }
          }
        }
      },
      _gpuRenderer: null,
      _gpuSnapshotPool: [],
      _canvasctrl: { width: 64, height: 64 },
      _frameTimeline: null,
      _renderEpoch: 1,
      _latestPresentationId: 1,
      _demandTimings: new Map(),
      _pendingDemandTimes: [],
      _activateBaseCanvas: () => {},
      _finishWorkerSlot: () => {}
    },
    overrides
  )
  return { renderer, recycled }
}

describe('bitmaprenderer zero-copy staging and pooling', () => {
  test('uses bitmaprenderer without closing consumed bitmaps, reuses pooled stages, and clears on destroy', () => {
    withStageHarness({}, ({ renderer, created, transfers }) => {
      let closedCount = 0
      const makeFrame = (index: number) => ({
        width: 1920,
        height: 1080,
        bitmap: Object.assign(new MockImageBitmap(1920, 1080, () => closedCount++), { id: index })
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
        { id: 1, bitmap: expect.objectContaining({ id: 1 }) },
        { id: 2, bitmap: expect.objectContaining({ id: 2 }) }
      ])

      const f3 = makeFrame(3)
      renderer._stagePreparedFrame(3, f3)
      expect(created).toHaveLength(2) // Reused canvas #1!
      expect(f3.stage).toBe(created[0])
      expect(closedCount).toBe(0)

      // Clearing pools on destroy/color-space change shrinks to 0x0 and transfers null
      renderer._presentation.destroy()
      renderer._clearStagePools()
      expect(renderer._bitmapStagePool.length).toBe(0)
      expect(created[0].width).toBe(0)
      expect(created[0].height).toBe(0)
      expect(transfers.some((t) => t.bitmap === null)).toBe(true)
    })
  })

  test('uses pooled WebGPU stage when a non-identity YCbCr color matrix is active', () => {
    const released: unknown[] = []
    const rendered: unknown[] = []
    const gpu = new WebGPURenderer() as any
    gpu.renderBitmapToCanvas = (canvas: unknown) => {
      rendered.push(canvas)
      return true
    }
    gpu.releaseCanvas = (canvas: unknown) => released.push(canvas)

    withStageHarness(
      {
        onTransfer: () => {
          throw new Error('bitmaprenderer should not be used when YCbCr matrix is active')
        },
        renderer: {
          _gpuRenderer: gpu,
          _lastSubtitleColorSpace: 'BT601',
          _videoColorSpace: 'BT709',
          _videoColorProfile: { matrix: 'BT709', primaries: 'bt709', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false }
        }
      },
      ({ renderer, created }) => {
        const f1: any = { width: 1920, height: 1080, bitmap: new MockImageBitmap(1920, 1080) }
        renderer._stagePreparedFrame(1, f1)
        const firstStage = f1.stage
        renderer._presentation.store(1, f1)
        renderer._presentation.present(f1, 100)

        const f2: any = { width: 1920, height: 1080, bitmap: new MockImageBitmap(1920, 1080) }
        renderer._stagePreparedFrame(2, f2)
        renderer._presentation.store(2, f2)
        renderer._presentation.present(f2, 200)

        // Stage 1 was pooled instead of unconfigured, and retired frame detached its stage ref
        expect(f1.stage).toBeUndefined()
        expect(released).toHaveLength(0)
        expect(renderer._webgpuStagePool).toHaveLength(1)

        const f3: any = { width: 1920, height: 1080, bitmap: new MockImageBitmap(1920, 1080) }
        renderer._stagePreparedFrame(3, f3)
        expect(created).toHaveLength(2) // Reused pooled WebGPU stage!
        expect(f3.stage).toBe(firstStage)
        expect(rendered).toHaveLength(3)

        // Clearing pools releases all pooled WebGPU swap chains
        renderer._presentation.destroy()
        renderer._clearStagePools()
        expect(released).toHaveLength(2)
      }
    )
  })

  test('falls back to pooled Canvas2D stages with clearRect, enforces framePrefetch + 2 cap, and zeroes on destroy', () => {
    withStageHarness(
      {
        bitmapRenderer: false,
        renderer: {
          _rendererType: 'canvas2d',
          _gpuRenderer: null,
          framePrefetch: 1
        }
      },
      ({ renderer, created, ops }) => {
        const f1: any = { width: 1280, height: 720, bitmap: new MockImageBitmap(1280, 720) }
        renderer._stagePreparedFrame(1, f1)
        const firstStage = f1.stage
        renderer._presentation.store(1, f1)
        renderer._presentation.present(f1, 100)

        const f2: any = { width: 1280, height: 720, bitmap: new MockImageBitmap(1280, 720) }
        renderer._stagePreparedFrame(2, f2)
        renderer._presentation.store(2, f2)
        renderer._presentation.present(f2, 200)

        expect(f1.stage).toBeUndefined()

        const f3: any = { width: 1280, height: 720, bitmap: new MockImageBitmap(1280, 720) }
        renderer._stagePreparedFrame(3, f3)

        expect(created).toHaveLength(2) // Reused 2D canvas #1
        expect(f3.stage).toBe(firstStage)
        expect(ops.filter((o) => o.op === 'clearRect')).toHaveLength(3)
        expect(ops.filter((o) => o.op === 'drawImage')).toHaveLength(3)

        // Stage 3 more concurrent frames (so 4 stages exist alongside active f2 -> 5 total),
        // then clear them: pool is capped at framePrefetch + 2 = 3 and excess stages are zeroed.
        const concurrent = [4, 5, 6].map((index) => {
          const frame: any = { width: 1280, height: 720, bitmap: new MockImageBitmap(1280, 720) }
          renderer._stagePreparedFrame(index, frame)
          renderer._presentation.store(index, frame)
          return frame
        })
        renderer._presentation.store(3, f3)
        renderer._presentation.clear(true)
        expect(renderer._2dStagePool).toHaveLength(3)
        expect(created.filter((s) => s.width === 0 && s.height === 0)).toHaveLength(1)
        expect(concurrent.every((f) => f.stage === undefined)).toBe(true)

        // Destroy zeroes both the active stage (via _releaseStage destroyed branch) and pooled 2D stages.
        renderer._destroyed = true
        renderer._presentation.destroy()
        renderer._clearStagePools()
        expect(renderer._2dStagePool).toHaveLength(0)
        for (const stage of created) {
          expect(stage.width).toBe(0)
          expect(stage.height).toBe(0)
        }
      }
    )
  })
})

describe('zero per-frame GPU->2D readback and buffer recycle lifetime', () => {
  test('skips snapshot readbacks in Canvas2D mode and defers stage snapshots until GPU recovery begins', () => {
    let snapshotCalls = 0
    const renderer = Object.create(AkariSub.prototype) as any
    const makeStage = () => ({ width: 1920, height: 1080, style: {}, isConnected: true, getAnimations: () => [], remove: () => {} })
    const stage = makeStage()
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

    // 2. GPU mode (non-GPU stage): committing records a lazy GPUStageFrameSnapshot with colorManaged: false (ZERO readback!).
    const gpu = new WebGPURenderer()
    renderer._gpuRenderer = gpu
    renderer._rendererType = 'webgpu'
    const stage2 = makeStage()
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

    // 3. GPU mode (gpuStage: true): records colorManaged: true without eager readback.
    const stage3 = makeStage()
    renderer._presentation.register(stage3, 3)
    renderer._presentation.commit({ width: 1920, height: 1080, stage: stage3, index: 3, gpuStage: true, ready: true })
    expect(snapshotCalls).toBe(0)
    expect(renderer._gpuRecovery.snapshot).toEqual({
      stage: stage3,
      width: 1920,
      height: 1080,
      sequence: 2,
      colorManaged: true
    })

    // 4. When GPU recovery actually begins, the stage is materialized BEFORE stages are cleared!
    expect(renderer._gpuRecovery.begin(gpu, 'device-lost')).toBe(true)
    expect(snapshotCalls).toBe(1)
    expect(renderer._gpuRecovery.snapshot).toEqual({
      canvas: materializedCanvas,
      sequence: 2,
      colorManaged: true
    })
  })

  test('recycles transferable ArrayBuffers only after _gpuRecovery supersedes a retained GPU frame', () => {
    const { renderer, recycled } = createRenderHarness(
      {
        _gpuRenderer: {
          render: () => true,
          clear: () => true,
          updateSize: () => {}
        },
        _rendererType: 'webgl2'
      },
      true
    )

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
    withGlobals({ ImageData: FakeImageData }, () => {
      const { renderer, recycled } = createRenderHarness({
        _ctx: {
          filter: 'none',
          clearRect: () => {},
          putImageData: () => {},
          drawImage: () => {}
        },
        _bufferCanvas: { width: 4, height: 4 },
        _bufferCtx: { putImageData: () => {} },
        _canvasctrl: { width: 4, height: 4 },
        _renderEpoch: 2,
        _latestPresentationId: 5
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
    })
  })

  test('retains ImageBitmaps directly in GPU recovery without per-frame rasterization and closes when superseded', () => {
    withGlobals({ ImageBitmap: MockImageBitmap }, () => {
      let rasterizeCalls = 0
      const { renderer } = createRenderHarness({
        _gpuRenderer: {
          renderBitmaps: () => true,
          clear: () => true,
          updateSize: () => {}
        },
        _rendererType: 'webgl2',
        _gpuBitmapImages: [],
        _rasterizeGPUFrame: () => {
          rasterizeCalls++
          return null
        }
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
    })
  })
})
