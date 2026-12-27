import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { advanceRafSchedule } from '../src/ts/timing'
import { createRafFallback, createWorkerRenderScheduler } from '../src/ts/worker-scheduler'
import { withGlobals } from './helpers/media-mocks'

interface SchedulerHarnessOptions {
  usingNativeRaf?: boolean
  now?: number
  targetFps?: number
  paused?: boolean
  onDemand?: boolean
  forced?: boolean
  canRenderPaused?: boolean
  onRender?: (...args: unknown[]) => void
}

const createSchedulerHarness = (initial: SchedulerHarnessOptions = {}) => {
  const state = {
    now: initial.now ?? 0,
    targetFps: initial.targetFps ?? 24,
    paused: initial.paused ?? false,
    onDemand: initial.onDemand ?? false,
    forced: initial.forced ?? false,
    canRenderPaused: initial.canRenderPaused ?? true
  }
  let nextRafId = 1
  let nextTimerId = 1
  const pendingRafs = new Map<number, (ts?: number) => void>()
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>()
  const renders: Array<{ now: number; argCount: number }> = []

  const scheduler = createWorkerRenderScheduler({
    usingNativeRaf: initial.usingNativeRaf ?? true,
    requestAnimationFrame: (cb) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id) => {
      pendingRafs.delete(id)
    },
    nowMs: () => state.now,
    getTargetFps: () => state.targetFps,
    isPaused: () => state.paused,
    isOnDemand: () => state.onDemand,
    hasForcedRender: () => state.forced,
    canRenderPaused: () => state.canRenderPaused,
    onRender: (...args: unknown[]) => {
      renders.push({ now: state.now, argCount: args.length })
      initial.onRender?.(...args)
    },
    scheduleTimer: (cb) => {
      const id = nextTimerId++ as unknown as ReturnType<typeof setTimeout>
      timers.set(id, cb)
      return id
    },
    clearTimer: (id) => {
      timers.delete(id)
    }
  })

  const tickRaf = (timestamp = state.now) => {
    const entries = [...pendingRafs.entries()]
    pendingRafs.clear()
    for (const [, cb] of entries) cb(timestamp)
  }

  const flushTimers = () => {
    const callbacks = [...timers.values()]
    timers.clear()
    for (const cb of callbacks) cb()
  }

  return { scheduler, state, pendingRafs, timers, renders, tickRaf, flushTimers }
}

const createMockRenderer = (overrides: Record<string, unknown> = {}) => {
  const renderer = Object.create(AkariSub.prototype) as any
  Object.assign(
    renderer,
    {
      _destroyed: false,
      _workerReady: true,
      _playstate: false,
      _timeOffset: 0,
      _renderEpoch: 1,
      _nextPresentationId: 1,
      _latestPresentationId: 0,
      _nextDemandId: 1,
      _demandTimings: new Map(),
      _refreshSamples: [],
      _refreshRafHandle: null,
      _refreshRafGeneration: 0,
      _refreshListenersAttached: false
    },
    overrides
  )
  return renderer
}

interface FakeDomRafHandle {
  rafs: Map<number, (ts: number) => void>
  readonly totalRafRequests: number
  visibilityState: 'visible' | 'hidden'
  readonly docListeners: { added: number; removed: number }
  readonly winListeners: { added: number; removed: number }
  drainRaf: (stepMs: number, maxTicks?: number) => void
  tickOnce: (stepMs?: number) => void
}

const withFakeDomRaf = <T>(fn: (dom: FakeDomRafHandle) => T): T => {
  let nextId = 1
  let totalRafRequests = 0
  let visibilityState: 'visible' | 'hidden' = 'visible'
  let ts = 1000
  const rafs = new Map<number, (time: number) => void>()
  const docListeners = { added: 0, removed: 0 }
  const winListeners = { added: 0, removed: 0 }

  const tickOnce = (stepMs = 16.67) => {
    const entries = [...rafs.entries()]
    rafs.clear()
    ts += stepMs
    for (const [, cb] of entries) cb(ts)
  }

  const drainRaf = (stepMs: number, maxTicks = 100) => {
    for (let i = 0; i < maxTicks && rafs.size > 0; i++) {
      tickOnce(stepMs)
    }
  }

  const handle: FakeDomRafHandle = {
    rafs,
    get totalRafRequests() {
      return totalRafRequests
    },
    get visibilityState() {
      return visibilityState
    },
    set visibilityState(value: 'visible' | 'hidden') {
      visibilityState = value
    },
    docListeners,
    winListeners,
    drainRaf,
    tickOnce
  }

  return withGlobals(
    {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        totalRafRequests++
        const id = nextId++
        rafs.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id: number) => {
        rafs.delete(id)
      },
      document: {
        get visibilityState() {
          return visibilityState
        },
        addEventListener: () => {
          docListeners.added++
        },
        removeEventListener: () => {
          docListeners.removed++
        }
      },
      window: {
        addEventListener: () => {
          winListeners.added++
        },
        removeEventListener: () => {
          winListeners.removed++
        }
      }
    },
    () => fn(handle)
  )
}

describe('RAF schedule and targetFps throttling', () => {
  test('advanceRafSchedule jumps long sleeps in O(1) and matches exact boundary semantics', () => {
    const step24 = 1000 / 24
    // Initial call
    expect(advanceRafSchedule(0, 100, 24)).toBeCloseTo(100 + step24, 6)
    // Future timestamp unchanged when still > now + 2
    expect(advanceRafSchedule(150, 100, 24)).toBe(150)
    // Exact boundary now + 2 === nextRaf advances by exactly 1 step
    expect(advanceRafSchedule(102, 100, 24)).toBeCloseTo(102 + step24, 6)

    // 24-hour wake gap lands strictly after now + 2 within 1 step
    const dayNow = 1000 + 86_400_000
    const wokenDay = advanceRafSchedule(1000, dayNow, 24)
    expect(wokenDay).toBeGreaterThan(dayNow + 2)
    expect(wokenDay - step24).toBeLessThanOrEqual(dayNow + 2)

    // Multi-decade 1e12 ms gap (24B steps at 24fps, 1T steps at 1000fps) proves O(1) without wall-clock flakes
    const hugeNow = 1000 + 1e12
    const woken24 = advanceRafSchedule(1000, hugeNow, 24)
    expect(woken24).toBeGreaterThan(hugeNow + 2)
    expect(woken24 - step24).toBeLessThanOrEqual(hugeNow + 2)
    expect(advanceRafSchedule(1000, hugeNow, 1000)).toBe(hugeNow + 1)

    // Invalid fps falls back to 24fps
    expect(advanceRafSchedule(0, 50, 0)).toBeCloseTo(50 + step24, 6)
    expect(advanceRafSchedule(0, 50, Number.NaN)).toBeCloseTo(50 + step24, 6)
  })

  test('createRafFallback schedules in O(1) after a huge sleep gap', () => {
    let now = 0
    const delays: number[] = []
    const raf = createRafFallback(
      () => now,
      () => 24,
      (_cb, delay) => {
        delays.push(delay)
        return delays.length as unknown as ReturnType<typeof setTimeout>
      }
    )

    raf(() => {})
    expect(delays[0]).toBeCloseTo(1000 / 24, 3)

    // Jump 1e12 ms ahead (~24 billion 24fps steps — an O(N) loop cannot finish)
    now = 1e12
    raf(() => {})
    expect(delays[1]).toBeGreaterThan(2)
    expect(delays[1]).toBeLessThanOrEqual(1000 / 24 + 2.1)
  })

  test('RAF callback never passes DOMHighResTimeStamp to onRender and honors targetFps', () => {
    const h = createSchedulerHarness({
      onRender: () => {
        h.state.forced = false
      }
    })

    h.scheduler.scheduleRaf()
    // Simulate 60Hz native RAF for 1 second (60 ticks with DOMHighResTimeStamp > 0)
    for (let i = 0; i < 60; i++) {
      h.state.now = i * (1000 / 60)
      h.tickRaf(h.state.now + 1234.5) // Non-zero DOMHighResTimeStamp!
    }

    // Never receives DOMHighResTimeStamp!
    expect(h.renders.every((r) => r.argCount === 0)).toBe(true)
    // Throttled to ~24fps on 60Hz display (not 60 renders!)
    expect(h.renders.length).toBeGreaterThanOrEqual(23)
    expect(h.renders.length).toBeLessThanOrEqual(26)

    // Forced render bypasses targetFps throttle immediately on next tick
    const beforeForcedCount = h.renders.length
    h.state.forced = true
    h.state.now += 1000 / 60
    h.tickRaf(h.state.now + 1234.5)
    expect(h.renders.length).toBe(beforeForcedCount + 1)

    h.state.paused = true
    h.scheduler.cancelRaf()
    expect(h.pendingRafs.size).toBe(0)
  })

  test('RAF throttling handles targetFps <= 0, NaN, > refreshRate, backwards clock, and seek reset without stalling', () => {
    for (const badFps of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 120, 5000]) {
      const h = createSchedulerHarness({ now: 100, targetFps: badFps })

      h.scheduler.scheduleRaf()
      for (let i = 0; i < 12; i++) {
        h.state.now += 1000 / 60
        h.tickRaf()
      }

      // Must always make forward progress and render all ticks when fps >= 60 or non-positive
      expect(h.renders.length).toBeGreaterThanOrEqual(12)

      // Backwards clock jump must not stall the next tick
      h.state.now = 10
      const beforeBackwards = h.renders.length
      h.tickRaf()
      expect(h.renders.length).toBe(beforeBackwards + 1)

      h.scheduler.destroy()
    }

    // Resetting throttle mid-interval (e.g., seek while playing at 24fps on 60Hz) renders on the very next tick
    const h = createSchedulerHarness({ now: 1000, targetFps: 24 })
    h.scheduler.scheduleRaf()
    h.tickRaf()
    expect(h.renders).toHaveLength(1)

    // Tick 2 at +16.67ms would normally be throttled at 24fps, but resetThrottle() lets it render immediately
    h.state.now += 16.67
    h.scheduler.resetThrottle()
    h.tickRaf()
    expect(h.renders).toHaveLength(2)
    h.scheduler.destroy()
  })
})

describe('Paused seek/scrub coalescing', () => {
  test('coalesces 100 rapid paused seeks into a single render at the final timestamp', () => {
    let currentTime = 0
    const renderedTimes: number[] = []
    const h = createSchedulerHarness({
      paused: true,
      onRender: () => renderedTimes.push(currentTime)
    })

    for (let i = 1; i <= 100; i++) {
      currentTime = i * 0.1
      h.scheduler.schedulePausedRender()
    }

    // Only one macrotask scheduled and zero synchronous renders
    expect(h.timers.size).toBe(1)
    expect(renderedTimes).toEqual([])

    // Flush the single coalesced macrotask
    h.flushTimers()

    expect(renderedTimes).toHaveLength(1)
    expect(renderedTimes[0]).toBeCloseTo(10.0, 6)
  })

  test('cancels or suppresses pending paused render on resume, freeTrack, or destroy', () => {
    const h = createSchedulerHarness({ paused: true })

    // Explicit cancelPausedRender clears timer
    h.scheduler.schedulePausedRender()
    expect(h.scheduler.hasPendingPausedRender).toBe(true)
    h.scheduler.cancelPausedRender()
    expect(h.scheduler.hasPendingPausedRender).toBe(false)
    expect(h.timers.size).toBe(0)

    // Resume before timer fires suppresses paused render via !isPaused() guard
    h.scheduler.schedulePausedRender()
    h.state.paused = false
    h.flushTimers()
    expect(h.scheduler.hasPendingPausedRender).toBe(false)
    expect(h.renders).toHaveLength(0)

    // Track unloaded (freeTrack -> canRenderPaused() === false) suppresses timer & flush
    h.state.paused = true
    h.state.canRenderPaused = false
    h.scheduler.schedulePausedRender()
    h.flushTimers()
    expect(h.renders).toHaveLength(0)
    h.scheduler.schedulePausedRender()
    expect(h.scheduler.flushPausedRender()).toBe(false)
    expect(h.renders).toHaveLength(0)

    // Destroy also cancels pending paused render
    h.state.canRenderPaused = true
    h.scheduler.schedulePausedRender()
    expect(h.scheduler.hasPendingPausedRender).toBe(true)
    h.scheduler.destroy()
    expect(h.scheduler.hasPendingPausedRender).toBe(false)
    expect(h.timers.size).toBe(0)
    expect(h.renders).toHaveLength(0)
  })

  test('flushPausedRender renders pending paused seek synchronously once and clears timer', () => {
    let currentTime = 0
    const renderedTimes: number[] = []
    const h = createSchedulerHarness({
      paused: true,
      onRender: () => renderedTimes.push(currentTime)
    })

    // Nothing pending -> flush is a no-op
    expect(h.scheduler.flushPausedRender()).toBe(false)

    // Burst of 50 paused seeks followed immediately by getStats() flush
    for (let i = 1; i <= 50; i++) {
      currentTime = i * 0.2
      h.scheduler.schedulePausedRender()
    }
    expect(h.scheduler.hasPendingPausedRender).toBe(true)
    expect(h.scheduler.flushPausedRender()).toBe(true)
    expect(h.scheduler.hasPendingPausedRender).toBe(false)
    expect(h.timers.size).toBe(0)
    expect(renderedTimes).toEqual([10])

    // Second flush does not double-render
    expect(h.scheduler.flushPausedRender()).toBe(false)
    expect(renderedTimes).toEqual([10])
  })

  test('rapid paused setCurrentTime followed by immediate resume renders once at new timestamp without delay', () => {
    let currentTime = 1.0
    const renderedTimes: number[] = []
    const h = createSchedulerHarness({
      paused: true,
      now: 500,
      onRender: () => renderedTimes.push(currentTime)
    })

    // Paused seek schedules coalesced macrotask
    currentTime = 42.5
    h.scheduler.schedulePausedRender()
    expect(h.timers.size).toBe(1)

    // Immediate resume cancels paused timer, resets throttle, and schedules RAF
    h.state.paused = false
    h.scheduler.cancelPausedRender()
    h.scheduler.resetThrottle()
    h.scheduler.scheduleRaf()
    expect(h.timers.size).toBe(0)
    expect(renderedTimes).toEqual([])

    // Very first RAF tick renders immediately at 42.5
    h.tickRaf(516.67)
    expect(renderedTimes).toEqual([42.5])
  })
})

describe('frameTimeline demand force baseline tracking', () => {
  test('does not force consecutive demand frames when no prepare ran, and forces once after prepare', () => {
    const sent: Array<{ target: string; data: Record<string, unknown> }> = []
    const renderer = createMockRenderer({
      _video: { paused: false, ended: false, playbackRate: 1 },
      _videoWidth: 3840,
      _videoHeight: 2160,
      _frameTimeline: new Float64Array([0, 1 / 24, 2 / 24, 3 / 24, 4 / 24]),
      framePrefetch: 0,
      _adaptiveTiming: false,
      _prepareDirtiedBaseline: false,
      renderAhead: 0,
      _postWorkerMessage: () => {},
      sendMessage: (target: string, data: Record<string, unknown>) => sent.push({ target, data })
    })

    // Demand 1 & 2 with no prior prepare -> force: false
    renderer._demandRender({ mediaTime: 1 / 24, width: 3840, height: 2160 })
    renderer._demandRender({ mediaTime: 2 / 24, width: 3840, height: 2160 })
    expect(sent.map((m) => m.data.force)).toEqual([false, false])

    // Simulate a prepare dirtying libass baseline
    renderer._prepareDirtiedBaseline = true
    renderer._demandRender({ mediaTime: 3 / 24, width: 3840, height: 2160 })
    // Following demand has clean baseline again -> force: false
    renderer._demandRender({ mediaTime: 4 / 24, width: 3840, height: 2160 })
    expect(sent.map((m) => m.data.force)).toEqual([false, false, true, false])

    // Explicit metadata.force still forces
    renderer._demandRender({ mediaTime: 4 / 24, width: 3840, height: 2160, force: true })
    expect(sent[4].data.force).toBe(true)
  })
})

describe('Paused video progress event filtering', () => {
  test('50 progress events while paused cause 0 epoch bumps, 0 prepared clears, and 0 demand renders', () => {
    const demands: unknown[] = []
    const clockSyncs: unknown[] = []
    let epochBumps = 0

    const renderer = createMockRenderer({
      _onDemandRender: true,
      _video: {
        paused: true,
        ended: false,
        currentTime: 5.0,
        playbackRate: 1,
        videoWidth: 1920,
        videoHeight: 1080
      },
      _playstate: true,
      _frameTimeline: new Float64Array([0, 5.0, 5.042, 5.083]),
      framePrefetch: 2,
      _bumpRenderEpoch: () => {
        epochBumps++
        renderer._renderEpoch++
      },
      _activatePresentation: () => true,
      _requestDemandRender: (m: unknown) => demands.push(m),
      setCurrentTime: (...args: unknown[]) => clockSyncs.push(args)
    })

    // Initial pause sync
    renderer._syncVideoClock(new Event('pause'))
    expect(epochBumps).toBe(1)
    expect(demands).toHaveLength(1)
    expect(clockSyncs).toHaveLength(1)

    // Now fire 50 progress events and 10 stalled events while paused
    for (let i = 0; i < 50; i++) {
      renderer._syncVideoClock(new Event('progress'))
    }
    for (let i = 0; i < 10; i++) {
      renderer._syncVideoClock(new Event('stalled'))
    }

    expect(epochBumps).toBe(1)
    expect(demands).toHaveLength(1)
    expect(clockSyncs).toHaveLength(1)
  })

  test('setVideo does not subscribe to the progress event', () => {
    const addedEvents: string[] = []
    const FakeHTMLVideoElement = class {}

    withGlobals({ HTMLVideoElement: FakeHTMLVideoElement, window: {}, ResizeObserver: undefined }, () => {
      const video = Object.assign(new FakeHTMLVideoElement(), {
        paused: true,
        ended: false,
        videoWidth: 0,
        videoHeight: 0,
        currentTime: 0,
        playbackRate: 1,
        addEventListener: (type: string) => addedEvents.push(type),
        removeEventListener: () => {}
      })

      const renderer = createMockRenderer({
        _onDemandRender: true,
        _removeListeners: () => {},
        _scheduleRVFC: () => {},
        _syncVideoClock: () => {},
        _boundTimeUpdate: () => {},
        _boundSetRate: () => {},
        _boundResize: () => {},
        _boundUpdateColorSpace: () => {}
      })

      renderer.setVideo(video)
      expect(addedEvents).not.toContain('progress')
      expect(addedEvents).toContain('pause')
      expect(addedEvents).toContain('seeked')
    })
  })
})

describe('Slow-device livelock recovery and dynamic prefetch suspension', () => {
  test('rescues consecutive obsolete fallbacks, suspends prefetch under slow renders, and resumes when fast', () => {
    const timeline = Float64Array.from({ length: 40 }, (_, i) => i / 60) // 16.67ms frame period
    const presented: number[] = []
    const workerMessages: Array<{ target: string; data: Record<string, unknown> }> = []
    const origNow = performance.now

    let fakeNow = 1000
    performance.now = () => fakeNow

    try {
      const renderer = createMockRenderer({
        _video: { paused: false, ended: false, currentTime: 0, playbackRate: 1 },
        _videoWidth: 3840,
        _videoHeight: 2160,
        _canvasctrl: { width: 3840, height: 2160 },
        _frameTimeline: timeline,
        framePrefetch: 2,
        _adaptiveTiming: false,
        renderAhead: 0,
        _prepareFailureEpoch: -1,
        _prefetchSuspended: false,
        _slowRenderStreak: 0,
        _fastRenderStreak: 0,
        _consecutiveObsoleteFallbacks: 0,
        _lastPaintedEpoch: -1,
        _lastPaintedFrameIndex: undefined,
        _prepareForce: true,
        _prepareDirtiedBaseline: false,
        _prepareQueue: [1, 2],
        _prepareRequests: new Map(),
        _pendingDemandTimes: [],
        _nextPrepareId: 1,
        busy: false,
        _postWorkerMessage: (target: string, data: Record<string, unknown>) => {
          if (target !== 'presentation') workerMessages.push({ target, data })
        },
        sendMessage: (target: string, data: Record<string, unknown>) => {
          workerMessages.push({ target, data })
        },
        _presentPreparedFrame: (frame: { index?: number; bitmap?: { close(): void } }, _pid: number) => {
          presented.push(frame.index ?? -1)
          frame.bitmap?.close()
        },
        _dispatchReadyWhenFrameBufferFilled: () => {}
      })

      // Frame 0 starts as prepare fallback at t=1000
      renderer._lastPresentedFrameIndex = 0
      renderer.busy = true
      renderer._demandRender({ mediaTime: timeline[0], width: 3840, height: 2160, presentationId: 1 })
      expect(workerMessages.at(-1)?.target).toBe('prepare')

      // Slow render takes 50ms (> 16.67ms frame period); playhead moved to frame 3
      fakeNow += 50
      renderer._lastPresentedFrameIndex = 3
      renderer._video.currentTime = timeline[3]
      renderer._pendingDemandTimes.push({ mediaTime: timeline[3], width: 3840, height: 2160, presentationId: 2 })

      // 1st obsolete fallback is skipped once to jump to queued frame 3
      renderer._preparedFrame({
        prepareId: 1,
        renderEpoch: 1,
        time: timeline[0],
        width: 3840,
        height: 2160,
        bitmap: { close: () => {} }
      })
      expect(presented).toEqual([])
      expect(workerMessages.at(-1)?.target).toBe('prepare') // dispatched frame 3

      // Frame 3 also takes 50ms; playhead moved to frame 6
      fakeNow += 50
      renderer._lastPresentedFrameIndex = 6
      renderer._video.currentTime = timeline[6]
      renderer._pendingDemandTimes.push({ mediaTime: timeline[6], width: 3840, height: 2160, presentationId: 3 })

      // 2nd obsolete fallback MUST be rescued & presented, AND prefetch MUST suspend!
      renderer._preparedFrame({
        prepareId: 2,
        renderEpoch: 1,
        time: timeline[3],
        width: 3840,
        height: 2160,
        bitmap: { close: () => {} }
      })
      expect(presented).toEqual([3])
      expect(renderer._prefetchSuspended).toBe(true)
      expect(renderer._prepareQueue).toEqual([])
      // Queued frame 6 was dispatched as normal 'demand' (NOT 'prepare')!
      expect(workerMessages.at(-1)?.target).toBe('demand')
      expect(workerMessages.at(-1)?.data.force).toBe(true) // first demand after prepare

      // Next demand (frame 7) has clean baseline -> force: false!
      const reqId6 = workerMessages.at(-1)?.data.requestId as number
      fakeNow += 45
      renderer._observeDemandCompletion(reqId6, 1, true)
      renderer._demandRender({ mediaTime: timeline[7], width: 3840, height: 2160, presentationId: 4 })
      expect(workerMessages.at(-1)?.target).toBe('demand')
      expect(workerMessages.at(-1)?.data.force).toBe(false)

      // Cached (non-painted) completions do NOT prematurely resume prefetch
      for (let i = 0; i < 10; i++) {
        const reqId = workerMessages.at(-1)?.data.requestId as number
        fakeNow += 1
        renderer._observeDemandCompletion(reqId, 1, false)
        renderer._demandRender({ mediaTime: timeline[8 + i], width: 3840, height: 2160, presentationId: 5 + i })
      }
      expect(renderer._prefetchSuspended).toBe(true)

      // 6 consecutive fast painted renders (< 16.67 * 0.65 = 10.8ms) resume prefetch!
      for (let i = 0; i < 6; i++) {
        const reqId = workerMessages.at(-1)?.data.requestId as number
        fakeNow += 5
        renderer._observeDemandCompletion(reqId, 1, true)
        if (i < 5) {
          renderer._demandRender({ mediaTime: timeline[20 + i], width: 3840, height: 2160, presentationId: 20 + i })
        }
      }
      expect(renderer._prefetchSuspended).toBe(false)
    } finally {
      performance.now = origNow
    }
  })

  test('prefetch overload detection scales by playback rate, resists VFR glitches and single hiccups, and resets on seek/rate drop', () => {
    // VFR timeline: 24fps with a single 2ms glitch at index 2
    const vfrTimeline = new Float64Array([0, 0.0417, 0.0834, 0.0854, 0.1271, 0.1688, 0.2105])
    const video = { paused: false, ended: false, currentTime: 0.0834, playbackRate: 1 }
    const renderer = createMockRenderer({
      _onDemandRender: false,
      _video: video,
      _frameTimeline: vfrTimeline,
      framePrefetch: 2,
      _prefetchSuspended: false,
      _slowRenderStreak: 0,
      _fastRenderStreak: 0,
      _consecutiveObsoleteFallbacks: 0,
      _prepareQueue: [],
      setCurrentTime: () => {}
    })

    // Local median ignores the single 2ms VFR glitch -> period is ~41.7ms
    expect(renderer._framePeriodMsAt(2)).toBeCloseTo(41.7, 1)

    // 0.5x rate doubles frame period (~83.4ms), so 50ms render is NOT slow
    video.playbackRate = 0.5
    expect(renderer._framePeriodMsAt(2)).toBeCloseTo(83.4, 1)
    renderer._observeRenderDuration(50, 2)
    renderer._observeRenderDuration(50, 2)
    expect(renderer._prefetchSuspended).toBe(false)

    // 4x rate quarters frame period (~10.4ms); single transient hiccup does NOT suspend
    video.playbackRate = 4
    expect(renderer._framePeriodMsAt(2)).toBeCloseTo(10.425, 1)
    renderer._observeRenderDuration(20, 2)
    expect(renderer._prefetchSuspended).toBe(false)
    renderer._observeRenderDuration(5, 2) // recovers streak
    expect(renderer._slowRenderStreak).toBe(0)

    // Two consecutive slow frames at 4x DO suspend prefetch
    renderer._observeRenderDuration(20, 2)
    renderer._observeRenderDuration(20, 2)
    expect(renderer._prefetchSuspended).toBe(true)

    // Dropping playback rate from 4x back to 1x resets _prefetchSuspended
    renderer._lastSyncedPlaybackRate = 4
    renderer._lastSyncedMediaTime = 0.0834
    video.playbackRate = 1
    renderer._syncVideoClock(new Event('ratechange'))
    expect(renderer._prefetchSuspended).toBe(false)

    // Re-suspend, then verify small seek (<= 5s) keeps suspension while large seek (> 5s) clears it
    renderer._prefetchSuspended = true
    renderer._lastSyncedMediaTime = 10
    video.currentTime = 12
    renderer._syncVideoClock(new Event('seeked'))
    expect(renderer._prefetchSuspended).toBe(true)

    video.currentTime = 30
    renderer._syncVideoClock(new Event('seeked'))
    expect(renderer._prefetchSuspended).toBe(false)
  })
})

describe('Bounded refresh-rate sampling lifecycle', () => {
  test('does not spin while paused, stops after 48 valid samples while playing, and restarts on visibility/resize', () => {
    withFakeDomRaf((dom) => {
      const video = { paused: true, ended: false, currentTime: 0, playbackRate: 1 }
      const renderer = createMockRenderer({
        _video: video,
        _playstate: true,
        _frameTimeline: new Float64Array([0, 0.0417]),
        _canvasParent: {},
        _lastRefreshRafTime: undefined
      })

      // While paused: must NOT start rAF loop
      renderer._startRefreshSampling()
      expect(dom.totalRafRequests).toBe(0)
      expect(dom.rafs.size).toBe(0)

      // Start playing: collects 48 valid intervals (49 ticks) then STOPS automatically
      video.paused = false
      renderer._playstate = false
      renderer._startRefreshSampling()
      expect(dom.rafs.size).toBe(1)

      dom.drainRaf(16.67, 100)

      expect(renderer._refreshSamples.length).toBe(48)
      expect(dom.totalRafRequests).toBe(49)
      expect(dom.rafs.size).toBe(0)
      expect(renderer._refreshRafHandle).toBeNull()

      // Calling _startRefreshSampling() again without reset is a no-op once 48 samples exist
      renderer._startRefreshSampling()
      expect(dom.totalRafRequests).toBe(49)

      // Resetting (e.g. on visibilitychange -> visible or resize) starts a fresh bounded burst
      renderer._startRefreshSampling(true)
      expect(renderer._refreshSamples.length).toBe(0)
      expect(dom.rafs.size).toBe(1)

      // Tab hidden immediately stops sampling
      dom.visibilityState = 'hidden'
      renderer._stopRefreshSampling()
      expect(dom.rafs.size).toBe(0)
      renderer._startRefreshSampling(true)
      expect(dom.rafs.size).toBe(0)

      // Pause stops sampling mid-flight
      dom.visibilityState = 'visible'
      renderer._startRefreshSampling(true)
      expect(dom.rafs.size).toBe(1)
      video.paused = true
      renderer._playstate = true
      dom.tickOnce(16.67)
      expect(dom.rafs.size).toBe(0)
      expect(renderer._refreshRafHandle).toBeNull()
    })
  })

  test('refresh sampler is safe without DOM, never leaks listeners across setFrameTimeline/destroy, and re-samples after paused monitor change', () => {
    // 1. Non-DOM environment (no document/window) does not throw
    withGlobals({ document: undefined, window: undefined }, () => {
      const headless = createMockRenderer({
        _boundVisibilityChange: () => {},
        _boundWindowResize: () => {}
      })
      expect(() => headless._attachRefreshListeners()).not.toThrow()
      expect(headless._refreshListenersAttached).toBe(true)
      expect(() => headless._detachRefreshListeners()).not.toThrow()
      expect(headless._refreshListenersAttached).toBe(false)
    })

    // 2. Listener attach/detach is strictly balanced (0 leaks across repeated setFrameTimeline + destroy)
    withFakeDomRaf((dom) => {
      const video = {
        paused: false,
        ended: false,
        currentTime: 0,
        playbackRate: 1,
        removeEventListener: () => {}
      }
      const renderer = createMockRenderer({
        _video: video,
        _canvasParent: {},
        _frameTimeline: new Float64Array([0, 0.0417]),
        framePrefetch: 2,
        _boundVisibilityChange: () => {},
        _boundWindowResize: () => {},
        _bumpRenderEpoch: () => {},
        sendMessage: () => Promise.resolve(),
        _syncVideoClock: () => {},
        _currentExactFrameMediaTime: () => 0,
        _primePreparedFrames: () => {},
        _dispatchNextPreparation: () => {},
        _clearPreparedFrames: () => {},
        _clearStagePools: () => {},
        _cancelRVFC: () => {},
        _cancelColorSpaceRVFC: () => {},
        _gpuSnapshotPool: [],
        _pendingWorkerRejectors: new Set(),
        _worker: { terminate: () => {} },
        _postWorkerMessage: () => {}
      })

      renderer.setFrameTimeline([0, 0.0417])
      renderer.setFrameTimeline([0, 0.0167]) // second call must not double-attach
      expect(dom.docListeners.added).toBe(1)
      expect(dom.winListeners.added).toBe(1)

      // Collect 48 samples at 60Hz (16.67ms)
      dom.drainRaf(16.67, 60)
      expect(renderer._refreshSamples.length).toBe(48)

      // Pause and simulate moving to a 120Hz monitor (triggers reset while paused!)
      video.paused = true
      renderer._playstate = true
      renderer._startRefreshSampling(true)
      expect(renderer._refreshSamples.length).toBe(0) // stale 60Hz samples cleared!
      expect(dom.rafs.size).toBe(0) // does not spin while paused

      // Resume on 120Hz monitor -> immediately collects 48 fresh 8.33ms samples and stops
      video.paused = false
      renderer._playstate = false
      renderer._startRefreshSampling()
      expect(dom.rafs.size).toBe(1)
      dom.drainRaf(8.33, 60)
      expect(renderer._refreshSamples.length).toBe(48)
      expect(renderer._refreshSamples[0]).toBeCloseTo(8.33, 2)
      expect(dom.rafs.size).toBe(0)

      // Clearing timeline detaches cleanly with 0 leaks
      renderer.setFrameTimeline(null)
      expect(dom.docListeners.removed).toBe(1)
      expect(dom.winListeners.removed).toBe(1)
      renderer._detachRefreshListeners() // idempotent
      expect(dom.docListeners.removed).toBe(1)
      expect(dom.winListeners.removed).toBe(1)

      // Re-attaching timeline and calling destroy() cancels active refresh rAF and detaches all listeners
      renderer.setFrameTimeline([0, 0.0417])
      expect(dom.docListeners.added).toBe(2)
      expect(dom.winListeners.added).toBe(2)
      expect(dom.rafs.size).toBe(1)

      renderer.destroy()
      expect(dom.rafs.size).toBe(0)
      expect(renderer._refreshRafHandle).toBeNull()
      expect(dom.docListeners.removed).toBe(2)
      expect(dom.winListeners.removed).toBe(2)
      expect(renderer._refreshListenersAttached).toBe(false)
    })
  })
})
