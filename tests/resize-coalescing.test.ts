import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { withGlobals } from './helpers/media-mocks'

interface MockStyle {
  width: string
  height: string
  top: string
  left: string
}

const createTrackedStyle = () => {
  const values: MockStyle = { width: '', height: '', top: '', left: '' }
  let writes = 0
  const style = new Proxy(values, {
    set(target, prop, value) {
      writes++
      ;(target as any)[prop] = value
      return true
    }
  })
  return {
    style,
    values,
    get writes() {
      return writes
    },
    resetWrites() {
      writes = 0
    }
  }
}

const createResizeHarness = (options: { paused?: boolean; maxRenderHeight?: number; videoWidth?: number; videoHeight?: number } = {}) => {
  const renderer = Object.create(AkariSub.prototype) as any
  const trackedStyle = createTrackedStyle()
  let canvasWidth = 0
  let canvasHeight = 0
  let epochs = 0
  const messages: Array<{ target: string; data: any }> = []
  const gpuSizes: Array<[number, number]> = []

  const video = {
    paused: options.paused ?? false,
    ended: false,
    videoWidth: options.videoWidth ?? 1920,
    videoHeight: options.videoHeight ?? 1080,
    offsetWidth: 640,
    offsetHeight: 360,
    removeEventListener: () => {},
    parentNode: { removeChild: () => {} } as { removeChild: (node: unknown) => void } | null,
    getBoundingClientRect: () => ({ top: 100, left: 0, width: video.offsetWidth, height: video.offsetHeight })
  }

  const canvasParent = {
    getBoundingClientRect: () => ({ top: 100, left: 0, width: video.offsetWidth, height: video.offsetHeight })
  }

  const canvas = {
    style: trackedStyle.style,
    get width() {
      return canvasWidth
    },
    set width(v: number) {
      canvasWidth = Math.trunc(v)
    },
    get height() {
      return canvasHeight
    },
    set height(v: number) {
      canvasHeight = Math.trunc(v)
    }
  }

  Object.assign(renderer, {
    _destroyed: false,
    _workerReady: true,
    _video: video,
    _videoWidth: options.videoWidth ?? 1920,
    _videoHeight: options.videoHeight ?? 1080,
    _canvas: canvas,
    _canvasParent: canvasParent,
    _canvasctrl: canvas,
    _gpuRenderer: { updateSize: (w: number, h: number) => gpuSizes.push([w, h]) },
    _pendingDemandTimes: [],
    _demandTimings: new Map(),
    _prepareQueue: [],
    _prepareRequests: new Map(),
    _frameTimeline: null,
    prescaleFactor: 1,
    prescaleHeightLimit: 1080,
    maxRenderHeight: options.maxRenderHeight ?? 0,
    busy: false,
    _renderEpoch: 0,
    _lastObservedResizeCommitAt: -Infinity,
    _lastWorkerCanvas: null,
    _resizeDebounceTimer: null,
    _pendingObservedResize: false,
    _pendingResizeReady: false,
    _resizeBurstStartedAt: null,
    _bumpRenderEpoch: () => {
      epochs++
      renderer._renderEpoch++
    },
    _primePreparedFrames: () => {},
    _dispatchNextPreparation: () => {},
    _dispatchReadyWhenFrameBufferFilled: () => {},
    sendMessage: (target: string, data: any) => {
      messages.push({ target, data })
    }
  })

  const setVideoLayout = (w: number, h: number = Math.round((w * 9) / 16)) => {
    video.offsetWidth = w
    video.offsetHeight = h
  }

  return {
    renderer,
    video,
    canvas,
    trackedStyle,
    messages,
    gpuSizes,
    get epochs() {
      return epochs
    },
    setVideoLayout
  }
}

interface FakeClock {
  now: number
  advance(ms: number): void
}

const withFakeResizeClock = <T>(fn: (clock: FakeClock) => T, startMs = 1000): T => {
  let now = startMs
  let nextTimerId = 1
  const timers = new Map<ReturnType<typeof setTimeout>, { fireAt: number; cb: () => void }>()
  const origPerfNow = performance.now

  const fakeSetTimeout = ((cb: () => void, delay = 0) => {
    const id = nextTimerId++ as unknown as ReturnType<typeof setTimeout>
    timers.set(id, { fireAt: now + Math.max(0, delay), cb })
    return id
  }) as typeof setTimeout

  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id)
  }) as typeof clearTimeout

  const clock: FakeClock = {
    get now() {
      return now
    },
    set now(value: number) {
      now = value
    },
    advance(ms: number) {
      const target = now + ms
      while (true) {
        let nextId: ReturnType<typeof setTimeout> | null = null
        let nextEntry: { fireAt: number; cb: () => void } | null = null
        for (const [id, entry] of timers) {
          if (entry.fireAt <= target && (!nextEntry || entry.fireAt < nextEntry.fireAt)) {
            nextId = id
            nextEntry = entry
          }
        }
        if (!nextId || !nextEntry) break
        timers.delete(nextId)
        now = nextEntry.fireAt
        nextEntry.cb()
      }
      now = target
    }
  }

  performance.now = () => now
  try {
    return withGlobals({ setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout }, () => fn(clock))
  } finally {
    performance.now = origPerfNow
  }
}

describe('resize no-op guard and ResizeObserver coalescing', () => {
  test('explicit renderer.resize remains immediate and synchronous', () => {
    const h = createResizeHarness({ paused: false })

    h.renderer.resize(1280, 720, 12, 24, false)

    expect(h.canvas.width).toBe(1280)
    expect(h.canvas.height).toBe(720)
    expect(h.trackedStyle.values.top).toBe('12px')
    expect(h.trackedStyle.values.left).toBe('24px')
    expect(h.gpuSizes).toEqual([[1280, 720]])
    expect(h.messages).toEqual([
      { target: 'canvas', data: { width: 1280, height: 720, videoWidth: 1920, videoHeight: 1080, force: false } }
    ])
    expect(h.epochs).toBe(1)

    // Subsequent explicit resize with new dimensions also commits synchronously.
    h.renderer.resize(1600, 900, 0, 0, false)
    expect(h.canvas.width).toBe(1600)
    expect(h.canvas.height).toBe(900)
    expect(h.messages).toHaveLength(2)
    expect(h.epochs).toBe(2)
  })

  test('no-op resize skips redundant DOM style writes and worker canvas messages', () => {
    const h = createResizeHarness({ paused: true })
    h.setVideoLayout(800, 450)

    h.renderer.resize()
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0].data).toEqual({
      width: 800,
      height: 450,
      videoWidth: 1920,
      videoHeight: 1080,
      force: true
    })
    expect(h.trackedStyle.writes).toBe(4)

    // Simulate worker finishing the paused forced render.
    h.renderer.busy = false
    h.trackedStyle.resetWrites()

    // Repeating resize() with identical layout while paused must be a complete no-op.
    h.renderer.resize()
    expect(h.trackedStyle.writes).toBe(0)
    expect(h.gpuSizes).toHaveLength(1)
    expect(h.messages).toHaveLength(1)
    expect(h.epochs).toBe(1)

    // Explicit force=true bypasses the no-op guard for worker repaint without touching unchanged CSS.
    h.renderer.resize(0, 0, 0, 0, true)
    expect(h.trackedStyle.writes).toBe(0)
    expect(h.messages).toHaveLength(2)
    expect(h.messages[1].data.force).toBe(true)
    expect(h.epochs).toBe(1)
  })

  test('CSS-only layout changes update styles immediately without posting worker canvas IPC', () => {
    const h = createResizeHarness({ paused: true, maxRenderHeight: 450 })
    h.setVideoLayout(800, 450)

    h.renderer.resize()
    expect(h.canvas.width).toBe(800)
    expect(h.canvas.height).toBe(450)
    expect(h.messages).toHaveLength(1)

    h.renderer.busy = false
    // Grow video beyond maxRenderHeight cap: CSS grows, backing store stays 800x450.
    h.setVideoLayout(1600, 900)
    h.renderer._handleResizeObserver()

    expect(h.trackedStyle.values.width).toBe('1600px')
    expect(h.trackedStyle.values.height).toBe('900px')
    expect(h.canvas.width).toBe(800)
    expect(h.canvas.height).toBe(450)
    expect(h.messages).toHaveLength(1)
    expect(h.epochs).toBe(1)
  })

  test('ResizeObserver single one-shot resize fires immediately with 0ms delay when idle', () => {
    const h = createResizeHarness({ paused: false })
    h.setVideoLayout(640, 360)
    h.renderer.resize()
    expect(h.messages).toHaveLength(1)

    // Single one-shot layout change (e.g. fullscreen / sidebar toggle) while idle.
    h.setVideoLayout(1280, 720)
    h.renderer._handleResizeObserver()

    // Committed synchronously on the leading edge — zero timer delay!
    expect(h.trackedStyle.values.width).toBe('1280px')
    expect(h.trackedStyle.values.height).toBe('720px')
    expect(h.canvas.width).toBe(1280)
    expect(h.canvas.height).toBe(720)
    expect(h.messages).toHaveLength(2)
    expect(h.messages[1].data).toEqual({
      width: 1280,
      height: 720,
      videoWidth: 1920,
      videoHeight: 1080,
      force: false
    })
    expect(h.renderer._resizeDebounceTimer).toBeNull()
  })

  test('ResizeObserver 40-step burst updates CSS immediately while coalescing backing-store and worker IPC', () => {
    withFakeResizeClock((clock) => {
      const h = createResizeHarness({ paused: true })
      h.setVideoLayout(640, 360)
      h.renderer.resize()
      h.renderer.busy = false
      h.messages.length = 0
      h.gpuSizes.length = 0

      // Simulate a 40-step continuous drag burst (exact 16:9 steps).
      for (let i = 1; i <= 40; i++) {
        const nextW = 640 + i * 16
        const nextH = 360 + i * 9
        h.setVideoLayout(nextW, nextH)
        h.renderer._handleResizeObserver()

        // CSS must reflect every single drag step immediately (zero visual lag).
        expect(h.trackedStyle.values.width).toBe(`${nextW}px`)
        expect(h.trackedStyle.values.height).toBe(`${nextH}px`)

        // Simulate worker finishing the leading forced render immediately.
        if (h.renderer.busy) h.renderer.busy = false
      }

      // Only the leading edge committed during the burst (1 instead of 40!).
      expect(h.messages).toHaveLength(1)
      expect(h.messages[0].data.width).toBe(656)

      // Before the 64ms debounce elapses, trailing commit has not fired yet.
      clock.advance(63)
      expect(h.messages).toHaveLength(1)

      // After the trailing debounce settles, final backing-store + worker update commits once.
      clock.advance(1)
      expect(h.messages).toHaveLength(2)
      expect(h.messages[1].data.width).toBe(1280)
      expect(h.messages[1].data.height).toBe(720)
      expect(h.messages[1].data.force).toBe(true)
      expect(h.canvas.width).toBe(1280)
      expect(h.canvas.height).toBe(720)
      expect(h.renderer._resizeDebounceTimer).toBeNull()
    })
  })

  test('ResizeObserver defers backing-store commit while worker is busy and flushes on worker slot completion', () => {
    const h = createResizeHarness({ paused: false })
    const demands: any[] = []
    h.renderer._demandRender = (meta: any) => demands.push(meta)

    h.setVideoLayout(640, 360)
    h.renderer.resize()
    h.messages.length = 0
    const epochBefore = h.renderer._renderEpoch

    // Worker is busy rendering an in-flight frame.
    h.renderer.busy = true
    h.setVideoLayout(1280, 720)
    h.renderer._handleResizeObserver()

    // CSS updates immediately, but backing store and renderEpoch are NOT touched mid-render!
    expect(h.trackedStyle.values.width).toBe('1280px')
    expect(h.trackedStyle.values.height).toBe('720px')
    expect(h.canvas.width).toBe(640)
    expect(h.renderer._renderEpoch).toBe(epochBefore)
    expect(h.messages).toHaveLength(0)

    // Queue a pending RVFC demand, then complete the in-flight worker render.
    h.renderer._pendingDemandTimes.push({ mediaTime: 1.5, width: 1920, height: 1080, presentationId: 2 })
    h.renderer._finishWorkerSlot()

    // Now backing store committed cleanly BEFORE dispatching the next demand, with zero discarded renders!
    expect(h.canvas.width).toBe(1280)
    expect(h.canvas.height).toBe(720)
    expect(h.renderer._renderEpoch).toBe(epochBefore + 1)
    expect(h.messages).toHaveLength(1)
    expect(h.messages[0].data.width).toBe(1280)
    expect(demands).toHaveLength(1)
    expect(demands[0].force).toBe(true)
    expect(h.renderer.busy).toBe(true)
    expect(h.renderer._resizeDebounceTimer).toBeNull()
  })

  test('explicit resize and destroy cleanly cancel pending ResizeObserver debounce timers', () => {
    withFakeResizeClock((clock) => {
      // 1. Explicit resize cancels pending timer
      const h1 = createResizeHarness({ paused: false })
      h1.setVideoLayout(640, 360)
      h1.renderer.resize()
      h1.messages.length = 0

      h1.setVideoLayout(700, 394)
      h1.renderer._handleResizeObserver() // leading commit
      h1.setVideoLayout(750, 422)
      h1.renderer._handleResizeObserver() // schedules trailing timer
      expect(h1.renderer._resizeDebounceTimer).not.toBeNull()

      // Explicit resize overrides immediately and cancels the timer.
      h1.renderer.resize(960, 540, 0, 0, false)
      expect(h1.renderer._resizeDebounceTimer).toBeNull()
      expect(h1.messages).toHaveLength(2)
      expect(h1.messages[1].data.width).toBe(960)

      // Advancing past debounce window must NOT fire any stale callback.
      clock.advance(200)
      expect(h1.messages).toHaveLength(2)
      expect(h1.canvas.width).toBe(960)

      // 2. destroy() cancels pending timer and prevents any late commit
      const h2 = createResizeHarness({ paused: false })
      let disconnected = 0
      h2.renderer._ro = { unobserve: () => {}, disconnect: () => disconnected++ }
      h2.renderer._cancelRVFC = () => {}
      h2.renderer._clearPreparedFrames = () => {}
      h2.renderer._gpuRecoveryOwner = { destroy: () => {} }
      h2.renderer._presentationOwner = { destroy: () => {}, layout: () => {} }
      h2.renderer._gpuRenderer = { updateSize: () => {}, destroy: () => {} }
      h2.renderer._gpuSnapshotPool = []
      h2.renderer._pendingWorkerRejectors = new Set()
      h2.renderer._worker = { terminate: () => {} }
      h2.renderer._postWorkerMessage = () => {}

      h2.setVideoLayout(640, 360)
      h2.renderer.resize()
      h2.messages.length = 0

      h2.setVideoLayout(700, 394)
      h2.renderer._handleResizeObserver() // leading
      h2.setVideoLayout(800, 450)
      h2.renderer._handleResizeObserver() // pending timer
      expect(h2.renderer._resizeDebounceTimer).not.toBeNull()

      h2.renderer.destroy()
      expect(h2.renderer._resizeDebounceTimer).toBeNull()
      expect(disconnected).toBe(1)

      clock.advance(200)
      expect(h2.messages).toHaveLength(1)
      expect(h2.canvas.width).toBe(700)
    })
  })

  test('long continuous ResizeObserver burst progressively sharpens on maxWait without burning renders', () => {
    withFakeResizeClock((clock) => {
      const h = createResizeHarness({ paused: false })
      h.setVideoLayout(640, 360)
      h.renderer.resize()
      h.messages.length = 0

      // Leading edge commits immediately at t=1000.
      h.setVideoLayout(720, 405)
      h.renderer._handleResizeObserver()
      expect(h.messages).toHaveLength(1)
      expect(h.messages[0].data.width).toBe(720)

      // Simulate 10 continuous burst updates spaced 25ms apart (never letting 64ms debounce expire):
      // step 0 starts burst at t=1025; step 8 at t=1225 hits maxWait (200ms); step 9 at t=1250 schedules trailing debounce.
      let width = 720
      let height = 405
      for (let step = 0; step < 10; step++) {
        clock.advance(25)
        width += 32
        height += 18
        h.setVideoLayout(width, height)
        h.renderer._handleResizeObserver()
      }

      // Exactly 2 commits so far (leading edge + single maxWait sharpen), with trailing debounce still pending.
      expect(h.messages).toHaveLength(2)
      expect(h.messages[1].data.width).toBe(720 + 9 * 32)
      expect(h.renderer._resizeDebounceTimer).not.toBeNull()

      // Before debounce expires, final width has not committed yet.
      clock.advance(63)
      expect(h.messages).toHaveLength(2)

      // After drag ends and 64ms debounce elapses, trailing debounce commits the exact final width.
      clock.advance(1)
      expect(h.messages).toHaveLength(3)
      expect(h.canvas.width).toBe(width)
      expect(h.messages[2].data.width).toBe(width)
      expect(h.renderer._resizeDebounceTimer).toBeNull()
    })
  })
})
