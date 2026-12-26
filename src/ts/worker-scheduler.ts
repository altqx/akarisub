import { advanceRafSchedule } from './timing'

export interface WorkerRenderSchedulerOptions {
  usingNativeRaf: boolean
  requestAnimationFrame: (callback: (timestamp?: number) => void) => number
  cancelAnimationFrame: (id: number) => void
  nowMs: () => number
  getTargetFps: () => number
  isPaused: () => boolean
  isOnDemand: () => boolean
  hasForcedRender: () => boolean
  canRenderPaused: () => boolean
  onRender: (force: boolean | number) => void
  scheduleTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void
}

export interface WorkerRenderScheduler {
  readonly hasActiveRaf: boolean
  readonly hasPendingPausedRender: boolean
  onAnimationFrame: (timestamp?: number) => void
  renderLoop: (force?: boolean | number) => void
  scheduleRaf: () => void
  cancelRaf: () => void
  schedulePausedRender: () => void
  flushPausedRender: () => boolean
  cancelPausedRender: () => void
  resetThrottle: () => void
  destroy: () => void
}

export const createRafFallback = (
  nowMs: () => number,
  getTargetFps: () => number,
  scheduleTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout> = setTimeout
): ((callback: () => void) => number) => {
  let nextRaf = 0
  return (callback: () => void): number => {
    const now = nowMs()
    nextRaf = advanceRafSchedule(nextRaf, now, getTargetFps())
    const delay = Math.max(nextRaf - now, 0)
    return scheduleTimer(callback, delay) as unknown as number
  }
}

export const createWorkerRenderScheduler = (options: WorkerRenderSchedulerOptions): WorkerRenderScheduler => {
  const scheduleTimer = options.scheduleTimer ?? setTimeout
  const clearTimer = options.clearTimer ?? clearTimeout

  let rafId: number | null = null
  let pausedRenderTimer: ReturnType<typeof setTimeout> | null = null
  let nextNativeRafRenderAt = 0

  const cancelRaf = (): void => {
    if (rafId !== null) {
      options.cancelAnimationFrame(rafId)
      rafId = null
    }
    nextNativeRafRenderAt = 0
  }

  const cancelPausedRender = (): void => {
    if (pausedRenderTimer !== null) {
      clearTimer(pausedRenderTimer)
      pausedRenderTimer = null
    }
  }

  // Wrapper around renderLoop so requestAnimationFrame's DOMHighResTimeStamp
  // argument is never forwarded as a truthy `force` flag.
  const onAnimationFrame = (_timestamp?: number): void => {
    rafId = null
    if (options.isPaused() || options.isOnDemand()) return

    if (options.usingNativeRaf && !options.hasForcedRender()) {
      const rawFps = options.getTargetFps()
      if (Number.isFinite(rawFps) && rawFps > 0) {
        const fps = Math.min(1000, rawFps)
        const step = 1000 / fps
        const margin = Math.min(2, step * 0.25)
        const now = options.nowMs()
        if (nextNativeRafRenderAt > 0 && nextNativeRafRenderAt - now <= step * 2 && now + margin < nextNativeRafRenderAt) {
          rafId = options.requestAnimationFrame(onAnimationFrame)
          return
        }
      }
    }

    renderLoop(false)
  }

  const renderLoop = (force?: boolean | number): void => {
    rafId = null
    if (options.usingNativeRaf && !options.isPaused()) {
      nextNativeRafRenderAt = advanceRafSchedule(nextNativeRafRenderAt, options.nowMs(), options.getTargetFps())
    }
    options.onRender(force ?? false)
    if (!options.isPaused() && !options.isOnDemand()) {
      rafId = options.requestAnimationFrame(onAnimationFrame)
    }
  }

  const scheduleRaf = (): void => {
    if (rafId !== null) return
    rafId = options.requestAnimationFrame(onAnimationFrame)
  }

  const flushPausedRender = (): boolean => {
    if (pausedRenderTimer === null) return false
    clearTimer(pausedRenderTimer)
    pausedRenderTimer = null
    if (!options.isPaused() || options.isOnDemand() || !options.canRenderPaused()) return false
    renderLoop(false)
    return true
  }

  const schedulePausedRender = (): void => {
    if (pausedRenderTimer !== null) return
    pausedRenderTimer = scheduleTimer(() => {
      pausedRenderTimer = null
      if (!options.isPaused() || options.isOnDemand() || !options.canRenderPaused()) return
      renderLoop(false)
    }, 0)
  }

  return {
    get hasActiveRaf() {
      return rafId !== null
    },
    get hasPendingPausedRender() {
      return pausedRenderTimer !== null
    },
    onAnimationFrame,
    renderLoop,
    scheduleRaf,
    cancelRaf,
    schedulePausedRender,
    flushPausedRender,
    cancelPausedRender,
    resetThrottle: () => {
      nextNativeRafRenderAt = 0
    },
    destroy: () => {
      cancelPausedRender()
      cancelRaf()
    }
  }
}
