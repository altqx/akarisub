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
  onRender: () => void
  scheduleTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void
}

export interface WorkerRenderScheduler {
  readonly hasActiveRaf: boolean
  readonly hasPendingPausedRender: boolean
  renderLoop: () => void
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

  const onAnimationFrame = (_timestamp?: number): void => {
    rafId = null
    if (options.isPaused() || options.isOnDemand()) return

    if (options.usingNativeRaf && !options.hasForcedRender()) {
      const rawFps = options.getTargetFps()
      if (
        Number.isFinite(rawFps) &&
        rawFps > 0 &&
        nextNativeRafRenderAt > 0 &&
        advanceRafSchedule(nextNativeRafRenderAt, options.nowMs(), rawFps) === nextNativeRafRenderAt
      ) {
        rafId = options.requestAnimationFrame(onAnimationFrame)
        return
      }
    }

    renderLoop()
  }

  const renderLoop = (): void => {
    rafId = null
    if (options.usingNativeRaf && !options.isPaused()) {
      nextNativeRafRenderAt = advanceRafSchedule(nextNativeRafRenderAt, options.nowMs(), options.getTargetFps())
    }
    options.onRender()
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
    renderLoop()
    return true
  }

  const schedulePausedRender = (): void => {
    if (pausedRenderTimer !== null) return
    pausedRenderTimer = scheduleTimer(() => {
      pausedRenderTimer = null
      if (!options.isPaused() || options.isOnDemand() || !options.canRenderPaused()) return
      renderLoop()
    }, 0)
  }

  return {
    get hasActiveRaf() {
      return rafId !== null
    },
    get hasPendingPausedRender() {
      return pausedRenderTimer !== null
    },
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
