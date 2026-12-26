import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { advanceRafSchedule } from '../src/ts/timing'
import { createRafFallback, createWorkerRenderScheduler } from '../src/ts/worker-scheduler'

describe('Fix 1: RAF force flag, targetFps throttling, and O(1) fallback schedule', () => {
  test('advanceRafSchedule jumps long sleeps in O(1) and matches exact boundary semantics', () => {
    const step24 = 1000 / 24
    // Initial call
    expect(advanceRafSchedule(0, 100, 24)).toBeCloseTo(100 + step24, 6)
    // Future timestamp unchanged when still > now + 2
    expect(advanceRafSchedule(150, 100, 24)).toBe(150)
    // Exact boundary now + 2 === nextRaf advances by exactly 1 step
    expect(advanceRafSchedule(102, 100, 24)).toBeCloseTo(102 + step24, 6)
    // Huge 24-hour wake gap completes in O(1) and lands strictly after now + 2 within 1 step
    const t0 = performance.now()
    const woken = advanceRafSchedule(1000, 1000 + 86_400_000, 24)
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(5)
    expect(woken).toBeGreaterThan(1000 + 86_400_000 + 2)
    expect(woken - step24).toBeLessThanOrEqual(1000 + 86_400_000 + 2)
    // Invalid fps falls back to 24fps
    expect(advanceRafSchedule(0, 50, 0)).toBeCloseTo(50 + step24, 6)
    expect(advanceRafSchedule(0, 50, Number.NaN)).toBeCloseTo(50 + step24, 6)
  })

  test('createRafFallback schedules in O(1) after a multi-hour sleep', () => {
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

    // Jump 12 hours ahead
    now = 12 * 3600 * 1000
    const t0 = performance.now()
    raf(() => {})
    expect(performance.now() - t0).toBeLessThan(5)
    expect(delays[1]).toBeGreaterThan(2)
    expect(delays[1]).toBeLessThanOrEqual(1000 / 24 + 2.1)
  })

  test('RAF callback never passes DOMHighResTimeStamp as truthy force and honors targetFps', () => {
    let now = 0
    let paused = false
    let forced = false
    let nextRafId = 1
    const pendingRafs = new Map<number, (ts?: number) => void>()
    const renders: Array<{ now: number; force: boolean | number }> = []

    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: (cb) => {
        const id = nextRafId++
        pendingRafs.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id) => {
        pendingRafs.delete(id)
      },
      nowMs: () => now,
      getTargetFps: () => 24,
      isPaused: () => paused,
      isOnDemand: () => false,
      hasForcedRender: () => forced,
      canRenderPaused: () => true,
      onRender: (force) => {
        renders.push({ now, force })
        forced = false
      }
    })

    scheduler.scheduleRaf()
    // Simulate 60Hz native RAF for 1 second (60 ticks with DOMHighResTimeStamp > 0)
    for (let i = 0; i < 60; i++) {
      now = i * (1000 / 60)
      const entries = [...pendingRafs.entries()]
      pendingRafs.clear()
      for (const [, cb] of entries) {
        cb(now + 1234.5) // Non-zero DOMHighResTimeStamp!
      }
    }

    // Never forced by timestamp!
    expect(renders.every((r) => r.force === false)).toBe(true)
    // Throttled to ~24fps on 60Hz display (not 60 renders!)
    expect(renders.length).toBeGreaterThanOrEqual(23)
    expect(renders.length).toBeLessThanOrEqual(26)

    // Forced render bypasses targetFps throttle immediately on next tick
    const beforeForcedCount = renders.length
    forced = true
    now += 1000 / 60
    const entries = [...pendingRafs.entries()]
    pendingRafs.clear()
    for (const [, cb] of entries) cb(now + 1234.5)
    expect(renders.length).toBe(beforeForcedCount + 1)

    paused = true
    scheduler.cancelRaf()
    expect(pendingRafs.size).toBe(0)
  })
})

describe('Fix 2: Paused seek/scrub storm coalescing', () => {
  test('coalesces 100 rapid paused seeks into a single render at the final timestamp', () => {
    let paused = true
    let currentTime = 0
    let timerId = 1
    const timers = new Map<number, () => void>()
    const renderedTimes: number[] = []

    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      nowMs: () => 0,
      getTargetFps: () => 24,
      isPaused: () => paused,
      isOnDemand: () => false,
      hasForcedRender: () => false,
      canRenderPaused: () => true,
      onRender: () => renderedTimes.push(currentTime),
      scheduleTimer: (cb) => {
        const id = timerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number)
      }
    })

    for (let i = 1; i <= 100; i++) {
      currentTime = i * 0.1
      scheduler.schedulePausedRender()
    }

    // Only one macrotask scheduled and zero synchronous renders
    expect(timers.size).toBe(1)
    expect(renderedTimes).toEqual([])

    // Flush the single coalesced macrotask
    for (const cb of [...timers.values()]) cb()
    timers.clear()

    expect(renderedTimes).toHaveLength(1)
    expect(renderedTimes[0]).toBeCloseTo(10.0, 6)
  })

  test('cancels pending paused render on resume, freeTrack, or destroy', () => {
    let paused = true
    let timerId = 1
    const timers = new Map<number, () => void>()
    let renderCount = 0

    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      nowMs: () => 0,
      getTargetFps: () => 24,
      isPaused: () => paused,
      isOnDemand: () => false,
      hasForcedRender: () => false,
      canRenderPaused: () => true,
      onRender: () => renderCount++,
      scheduleTimer: (cb) => {
        const id = timerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number)
      }
    })

    scheduler.schedulePausedRender()
    expect(scheduler.hasPendingPausedRender).toBe(true)
    scheduler.cancelPausedRender()
    expect(scheduler.hasPendingPausedRender).toBe(false)
    expect(timers.size).toBe(0)

    // Destroy also cancels pending paused render
    scheduler.schedulePausedRender()
    expect(scheduler.hasPendingPausedRender).toBe(true)
    scheduler.destroy()
    expect(scheduler.hasPendingPausedRender).toBe(false)
    expect(timers.size).toBe(0)
    expect(renderCount).toBe(0)
  })
})

describe('Fix 3: frameTimeline demand force only when prepare dirtied baseline', () => {
  test('does not force consecutive demand frames when no prepare ran, and forces once after prepare', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    const sent: Array<{ target: string; data: Record<string, unknown> }> = []

    Object.assign(renderer, {
      _video: { paused: false, ended: false, playbackRate: 1 },
      _playstate: false,
      _videoWidth: 3840,
      _videoHeight: 2160,
      _frameTimeline: new Float64Array([0, 1 / 24, 2 / 24, 3 / 24, 4 / 24]),
      framePrefetch: 0,
      _adaptiveTiming: false,
      _nextPresentationId: 1,
      _latestPresentationId: 0,
      _nextDemandId: 1,
      _demandTimings: new Map(),
      _renderEpoch: 1,
      _prepareDirtiedBaseline: false,
      _workerReady: true,
      renderAhead: 0,
      timeOffset: 0,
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

describe('Fix 4: Paused video progress event storm', () => {
  test('50 progress events while paused cause 0 epoch bumps, 0 prepared clears, and 0 demand renders', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    const demands: unknown[] = []
    const clockSyncs: unknown[] = []
    let epochBumps = 0

    Object.assign(renderer, {
      _destroyed: false,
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
      _timeOffset: 0,
      _frameTimeline: new Float64Array([0, 5.0, 5.042, 5.083]),
      framePrefetch: 2,
      _renderEpoch: 1,
      _nextPresentationId: 1,
      _latestPresentationId: 0,
      _workerReady: true,
      _refreshSamples: [],
      _refreshRafHandle: null,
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
    const renderer = Object.create(AkariSub.prototype) as any
    const addedEvents: string[] = []
    const FakeHTMLVideoElement = class {}
    const origHTMLVideoElement = (globalThis as any).HTMLVideoElement
    const origWindow = (globalThis as any).window
    const origResizeObserver = (globalThis as any).ResizeObserver

    try {
      ;(globalThis as any).HTMLVideoElement = FakeHTMLVideoElement
      ;(globalThis as any).window = {}
      ;(globalThis as any).ResizeObserver = undefined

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

      Object.assign(renderer, {
        _destroyed: false,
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
    } finally {
      ;(globalThis as any).HTMLVideoElement = origHTMLVideoElement
      ;(globalThis as any).window = origWindow
      ;(globalThis as any).ResizeObserver = origResizeObserver
    }
  })
})

describe('Fix 5: Slow-device livelock recovery and dynamic prefetch suspension', () => {
  test('rescues consecutive obsolete fallbacks, suspends prefetch under slow renders, and resumes when fast', () => {
    const timeline = Float64Array.from({ length: 40 }, (_, i) => i / 60) // 16.67ms frame period
    const renderer = Object.create(AkariSub.prototype) as any
    const presented: number[] = []
    const workerMessages: Array<{ target: string; data: Record<string, unknown> }> = []
    const origNow = performance.now

    let fakeNow = 1000
    performance.now = () => fakeNow

    try {
      Object.assign(renderer, {
        _destroyed: false,
        _workerReady: true,
        _video: { paused: false, ended: false, currentTime: 0, playbackRate: 1 },
        _playstate: false,
        _videoWidth: 3840,
        _videoHeight: 2160,
        _canvasctrl: { width: 3840, height: 2160 },
        _frameTimeline: timeline,
        framePrefetch: 2,
        _adaptiveTiming: false,
        renderAhead: 0,
        timeOffset: 0,
        _renderEpoch: 1,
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
        _demandTimings: new Map(),
        _nextPrepareId: 1,
        _nextDemandId: 1,
        _nextPresentationId: 1,
        _latestPresentationId: 0,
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
})

describe('Fix 6: Bounded refresh-rate sampling lifecycle', () => {
  test('does not spin while paused, stops after 48 valid samples while playing, and restarts on visibility/resize', () => {
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    const origDoc = globalThis.document

    let nextId = 1
    const rafCallbacks = new Map<number, (time: number) => void>()
    let totalRafRequests = 0
    let visibilityState: 'visible' | 'hidden' = 'visible'

    try {
      ;(globalThis as any).requestAnimationFrame = (cb: (time: number) => void) => {
        totalRafRequests++
        const id = nextId++
        rafCallbacks.set(id, cb)
        return id
      }
      ;(globalThis as any).cancelAnimationFrame = (id: number) => {
        rafCallbacks.delete(id)
      }
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          get visibilityState() {
            return visibilityState
          }
        }
      })

      const renderer = Object.create(AkariSub.prototype) as any
      const video = { paused: true, ended: false, currentTime: 0, playbackRate: 1 }
      Object.assign(renderer, {
        _destroyed: false,
        _video: video,
        _playstate: true,
        _frameTimeline: new Float64Array([0, 0.0417]),
        _canvasParent: {},
        _refreshSamples: [],
        _refreshRafHandle: null,
        _lastRefreshRafTime: undefined
      })

      // While paused: must NOT start rAF loop
      renderer._startRefreshSampling()
      expect(totalRafRequests).toBe(0)
      expect(rafCallbacks.size).toBe(0)

      // Start playing: collects 48 valid intervals (49 ticks) then STOPS automatically
      video.paused = false
      renderer._playstate = false
      renderer._startRefreshSampling()
      expect(rafCallbacks.size).toBe(1)

      let ts = 1000
      for (let i = 0; i < 100; i++) {
        if (rafCallbacks.size === 0) break
        const entries = [...rafCallbacks.entries()]
        rafCallbacks.clear()
        ts += 16.67
        for (const [, cb] of entries) cb(ts)
      }

      expect(renderer._refreshSamples.length).toBe(48)
      expect(totalRafRequests).toBe(49)
      expect(rafCallbacks.size).toBe(0)
      expect(renderer._refreshRafHandle).toBeNull()

      // Calling _startRefreshSampling() again without reset is a no-op once 48 samples exist
      renderer._startRefreshSampling()
      expect(totalRafRequests).toBe(49)

      // Resetting (e.g. on visibilitychange -> visible or resize) starts a fresh bounded burst
      renderer._startRefreshSampling(true)
      expect(renderer._refreshSamples.length).toBe(0)
      expect(rafCallbacks.size).toBe(1)

      // Tab hidden immediately stops sampling
      visibilityState = 'hidden'
      renderer._stopRefreshSampling()
      expect(rafCallbacks.size).toBe(0)
      renderer._startRefreshSampling(true)
      expect(rafCallbacks.size).toBe(0)

      // Pause stops sampling mid-flight
      visibilityState = 'visible'
      renderer._startRefreshSampling(true)
      expect(rafCallbacks.size).toBe(1)
      video.paused = true
      renderer._playstate = true
      const entries = [...rafCallbacks.entries()]
      rafCallbacks.clear()
      for (const [, cb] of entries) cb(ts + 16.67)
      expect(rafCallbacks.size).toBe(0)
      expect(renderer._refreshRafHandle).toBeNull()
    } finally {
      ;(globalThis as any).requestAnimationFrame = origRaf
      ;(globalThis as any).cancelAnimationFrame = origCancelRaf
      if (origDoc === undefined) {
        Reflect.deleteProperty(globalThis, 'document')
      } else {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: origDoc })
      }
    }
  })
})

describe('PR #20 risk-hardening edge cases', () => {
  test('flushPausedRender renders pending paused seek synchronously once and clears timer', () => {
    let paused = true
    let currentTime = 0
    let timerId = 1
    const timers = new Map<number, () => void>()
    const renderedTimes: number[] = []

    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      nowMs: () => 0,
      getTargetFps: () => 24,
      isPaused: () => paused,
      isOnDemand: () => false,
      hasForcedRender: () => false,
      canRenderPaused: () => true,
      onRender: () => renderedTimes.push(currentTime),
      scheduleTimer: (cb) => {
        const id = timerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number)
      }
    })

    // Nothing pending -> flush is a no-op
    expect(scheduler.flushPausedRender()).toBe(false)

    // Burst of 50 paused seeks followed immediately by getStats() flush
    for (let i = 1; i <= 50; i++) {
      currentTime = i * 0.2
      scheduler.schedulePausedRender()
    }
    expect(scheduler.hasPendingPausedRender).toBe(true)
    expect(scheduler.flushPausedRender()).toBe(true)
    expect(scheduler.hasPendingPausedRender).toBe(false)
    expect(timers.size).toBe(0)
    expect(renderedTimes).toEqual([10])

    // Second flush does not double-render
    expect(scheduler.flushPausedRender()).toBe(false)
    expect(renderedTimes).toEqual([10])
  })

  test('rapid paused setCurrentTime followed by immediate resume renders once at new timestamp without delay', () => {
    let paused = true
    let now = 500
    let currentTime = 1.0
    let timerId = 1
    let rafSeq = 1
    const timers = new Map<number, () => void>()
    const rafs = new Map<number, (ts?: number) => void>()
    const renders: Array<{ time: number; force: boolean | number }> = []

    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: (cb) => {
        const id = rafSeq++
        rafs.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id) => {
        rafs.delete(id)
      },
      nowMs: () => now,
      getTargetFps: () => 24,
      isPaused: () => paused,
      isOnDemand: () => false,
      hasForcedRender: () => false,
      canRenderPaused: () => true,
      onRender: (force) => renders.push({ time: currentTime, force }),
      scheduleTimer: (cb) => {
        const id = timerId++
        timers.set(id, cb)
        return id as unknown as ReturnType<typeof setTimeout>
      },
      clearTimer: (id) => {
        timers.delete(id as unknown as number)
      }
    })

    // Paused seek schedules coalesced macrotask
    currentTime = 42.5
    scheduler.schedulePausedRender()
    expect(timers.size).toBe(1)

    // Immediate resume cancels paused timer, resets throttle, and schedules RAF
    paused = false
    scheduler.cancelPausedRender()
    scheduler.resetThrottle()
    scheduler.scheduleRaf()
    expect(timers.size).toBe(0)
    expect(renders).toEqual([])

    // Very first RAF tick renders immediately at 42.5 with force=false
    const entries = [...rafs.entries()]
    rafs.clear()
    for (const [, cb] of entries) cb(516.67)
    expect(renders).toEqual([{ time: 42.5, force: false }])
  })

  test('RAF throttling handles targetFps <= 0, NaN, > refreshRate, backwards clock, and seek reset without stalling', () => {
    for (const badFps of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 120, 5000]) {
      let now = 100
      let rafSeq = 1
      const rafs = new Map<number, (ts?: number) => void>()
      let renderCount = 0

      const scheduler = createWorkerRenderScheduler({
        usingNativeRaf: true,
        requestAnimationFrame: (cb) => {
          const id = rafSeq++
          rafs.set(id, cb)
          return id
        },
        cancelAnimationFrame: (id) => {
          rafs.delete(id)
        },
        nowMs: () => now,
        getTargetFps: () => badFps,
        isPaused: () => false,
        isOnDemand: () => false,
        hasForcedRender: () => false,
        canRenderPaused: () => true,
        onRender: () => renderCount++
      })

      scheduler.scheduleRaf()
      for (let i = 0; i < 12; i++) {
        now += 1000 / 60
        const entries = [...rafs.entries()]
        rafs.clear()
        for (const [, cb] of entries) cb(now)
      }

      // Must always make forward progress and render all ticks when fps >= 60 or non-positive
      expect(renderCount).toBeGreaterThanOrEqual(12)

      // Backwards clock jump must not stall the next tick
      now = 10
      const beforeBackwards = renderCount
      const entries = [...rafs.entries()]
      rafs.clear()
      for (const [, cb] of entries) cb(now)
      expect(renderCount).toBe(beforeBackwards + 1)

      scheduler.destroy()
    }

    // Resetting throttle mid-interval (e.g., seek while playing at 24fps on 60Hz) renders on the very next tick
    let now = 1000
    let rafSeq = 1
    const rafs = new Map<number, (ts?: number) => void>()
    let renderCount = 0
    const scheduler = createWorkerRenderScheduler({
      usingNativeRaf: true,
      requestAnimationFrame: (cb) => {
        const id = rafSeq++
        rafs.set(id, cb)
        return id
      },
      cancelAnimationFrame: (id) => {
        rafs.delete(id)
      },
      nowMs: () => now,
      getTargetFps: () => 24,
      isPaused: () => false,
      isOnDemand: () => false,
      hasForcedRender: () => false,
      canRenderPaused: () => true,
      onRender: () => renderCount++
    })

    scheduler.scheduleRaf()
    // Tick 1 renders immediately
    const tick = () => {
      const entries = [...rafs.entries()]
      rafs.clear()
      for (const [, cb] of entries) cb(now)
    }
    tick()
    expect(renderCount).toBe(1)

    // Tick 2 at +16.67ms would normally be throttled at 24fps, but resetThrottle() lets it render immediately
    now += 16.67
    scheduler.resetThrottle()
    tick()
    expect(renderCount).toBe(2)
    scheduler.destroy()
  })

  test('prefetch overload detection scales by playback rate, resists VFR glitches and single hiccups, and resets on seek/rate drop', () => {
    // VFR timeline: 24fps with a single 2ms glitch at index 2
    const vfrTimeline = new Float64Array([0, 0.0417, 0.0834, 0.0854, 0.1271, 0.1688, 0.2105])
    const renderer = Object.create(AkariSub.prototype) as any
    const video = { paused: false, ended: false, currentTime: 0.0834, playbackRate: 1 }

    Object.assign(renderer, {
      _destroyed: false,
      _onDemandRender: false,
      _video: video,
      _playstate: false,
      _timeOffset: 0,
      _frameTimeline: vfrTimeline,
      framePrefetch: 2,
      _prefetchSuspended: false,
      _slowRenderStreak: 0,
      _fastRenderStreak: 0,
      _consecutiveObsoleteFallbacks: 0,
      _prepareQueue: [],
      _refreshSamples: [],
      _refreshRafHandle: null,
      _refreshRafGeneration: 0,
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

  test('refresh sampler is safe without DOM, never leaks listeners across setFrameTimeline/destroy, and re-samples after paused monitor change', () => {
    const origDoc = globalThis.document
    const origWin = globalThis.window
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame

    try {
      // 1. Non-DOM environment (no document/window) does not throw
      Object.defineProperty(globalThis, 'document', { configurable: true, value: undefined })
      Object.defineProperty(globalThis, 'window', { configurable: true, value: undefined })

      const headless = Object.create(AkariSub.prototype) as any
      Object.assign(headless, {
        _destroyed: false,
        _refreshListenersAttached: false,
        _refreshRafHandle: null,
        _refreshRafGeneration: 0,
        _refreshSamples: [],
        _boundVisibilityChange: () => {},
        _boundWindowResize: () => {}
      })
      expect(() => headless._attachRefreshListeners()).not.toThrow()
      expect(() => headless._detachRefreshListeners()).not.toThrow()

      // 2. Listener attach/detach is strictly balanced (0 leaks across repeated setFrameTimeline + destroy)
      let docAdded = 0
      let docRemoved = 0
      let winAdded = 0
      let winRemoved = 0
      let nextRafId = 1
      const rafs = new Map<number, (ts: number) => void>()

      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          visibilityState: 'visible',
          addEventListener: () => docAdded++,
          removeEventListener: () => docRemoved++
        }
      })
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          addEventListener: () => winAdded++,
          removeEventListener: () => winRemoved++
        }
      })
      ;(globalThis as any).requestAnimationFrame = (cb: (ts: number) => void) => {
        const id = nextRafId++
        rafs.set(id, cb)
        return id
      }
      ;(globalThis as any).cancelAnimationFrame = (id: number) => {
        rafs.delete(id)
      }

      const video = { paused: false, ended: false, currentTime: 0, playbackRate: 1 }
      const renderer = Object.create(AkariSub.prototype) as any
      Object.assign(renderer, {
        _destroyed: false,
        _video: video,
        _playstate: false,
        _canvasParent: {},
        _frameTimeline: new Float64Array([0, 0.0417]),
        framePrefetch: 2,
        _refreshSamples: [],
        _refreshRafHandle: null,
        _refreshRafGeneration: 0,
        _refreshListenersAttached: false,
        _boundVisibilityChange: () => {},
        _boundWindowResize: () => {},
        _bumpRenderEpoch: () => {},
        sendMessage: () => Promise.resolve(),
        _syncVideoClock: () => {},
        _currentExactFrameMediaTime: () => 0,
        _primePreparedFrames: () => {},
        _dispatchNextPreparation: () => {}
      })

      renderer.setFrameTimeline([0, 0.0417])
      renderer.setFrameTimeline([0, 0.0167]) // second call must not double-attach
      expect(docAdded).toBe(1)
      expect(winAdded).toBe(1)

      // Collect 48 samples at 60Hz (16.67ms)
      let ts = 1000
      for (let i = 0; i < 60 && rafs.size > 0; i++) {
        const entries = [...rafs.entries()]
        rafs.clear()
        ts += 16.67
        for (const [, cb] of entries) cb(ts)
      }
      expect(renderer._refreshSamples.length).toBe(48)

      // Pause and simulate moving to a 120Hz monitor (triggers reset while paused!)
      video.paused = true
      renderer._playstate = true
      renderer._startRefreshSampling(true)
      expect(renderer._refreshSamples.length).toBe(0) // stale 60Hz samples cleared!
      expect(rafs.size).toBe(0) // does not spin while paused

      // Resume on 120Hz monitor -> immediately collects 48 fresh 8.33ms samples and stops
      video.paused = false
      renderer._playstate = false
      renderer._startRefreshSampling()
      expect(rafs.size).toBe(1)
      for (let i = 0; i < 60 && rafs.size > 0; i++) {
        const entries = [...rafs.entries()]
        rafs.clear()
        ts += 8.33
        for (const [, cb] of entries) cb(ts)
      }
      expect(renderer._refreshSamples.length).toBe(48)
      expect(renderer._refreshSamples[0]).toBeCloseTo(8.33, 2)
      expect(rafs.size).toBe(0)

      // Clearing timeline detaches cleanly with 0 leaks
      renderer.setFrameTimeline(null)
      expect(docRemoved).toBe(1)
      expect(winRemoved).toBe(1)
      renderer._detachRefreshListeners() // idempotent
      expect(docRemoved).toBe(1)
      expect(winRemoved).toBe(1)
    } finally {
      ;(globalThis as any).requestAnimationFrame = origRaf
      ;(globalThis as any).cancelAnimationFrame = origCancelRaf
      if (origDoc === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: origDoc })
      if (origWin === undefined) Reflect.deleteProperty(globalThis, 'window')
      else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin })
    }
  })
})
