import { isAbortError } from './asset-loader'

export const MAX_CONCURRENT_FONT_FETCHES = 16
export const DEFAULT_MAX_RUNTIME_FONT_BYTES = 256 * 1024 * 1024

export interface FontAcquisitionDeps {
  fetchFont: (url: string, signal: AbortSignal) => Promise<Uint8Array>
  admitFont: (bytes: Uint8Array, isFallback: boolean) => boolean
  admitFontBytes?: (bytes: Uint8Array, isFallback: boolean, remainingBudget: number) => number
  onBatchIdle?: () => void
  maxConcurrent?: number
  maxRuntimeBytes?: number
  onError?: (error: unknown, url: string) => void
}

interface InFlightEntry {
  url: string
  isFallback: boolean
  waiters: Array<(success: boolean) => void>
}

export interface FontAcquisitionController {
  readonly generation: number
  readonly activeFetches: number
  readonly queuedFetches: number
  readonly runtimeBytes: number
  readonly remainingBytes: number
  chargeBytes: (bytes: number) => void
  hasLoadedUrl: (url: string, isFallback?: boolean) => boolean
  markLoadedUrl: (url: string, isAttached: boolean) => void
  fetch: (url: string, isFallback: boolean, settled?: (success: boolean) => void) => void
  reset: () => void
}

/**
 * Coordinates runtime font URL downloads with:
 * - bounded concurrency (default 16 for HTTP/2 & HTTP/3 multiplexing)
 * - in-flight and completed URL deduplication across aliased font families
 * - per-generation AbortController cancellation on track switches
 * - generation-checked WASM/MEMFS admission to prevent stale font pollution
 */
export const createFontAcquisition = (deps: FontAcquisitionDeps): FontAcquisitionController => {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? MAX_CONCURRENT_FONT_FETCHES)
  const maxRuntimeBytes = deps.maxRuntimeBytes ?? DEFAULT_MAX_RUNTIME_FONT_BYTES
  const onError = deps.onError ?? ((error) => console.error(error))

  // Map of URL -> true if admitted at attached priority, false if admitted at fallback priority.
  const loadedFontUrls = new Map<string, boolean>()
  const inFlightFontUrls = new Map<string, InFlightEntry>()
  const queuedFetches: Array<() => void> = []
  const activeReleases = new Set<() => void>()

  let currentGeneration = 0
  let activeCount = 0
  let runtimeFontBytes = 0
  let abortController = new AbortController()

  const isAlreadyLoaded = (url: string, isFallback: boolean): boolean => {
    const loadedAttached = loadedFontUrls.get(url)
    if (loadedAttached === undefined) return false
    return isFallback || loadedAttached
  }

  const settleWaiters = (waiters: Array<(success: boolean) => void>, success: boolean): void => {
    for (const cb of waiters) cb(success)
  }

  const reset = (): void => {
    currentGeneration++
    const prevController = abortController
    abortController = new AbortController()

    queuedFetches.length = 0

    // Release all active concurrency slots immediately so the next track isn't
    // throttled behind slow or unresponsive fetches from the superseded track.
    for (const release of activeReleases) release()
    activeReleases.clear()
    activeCount = 0

    const staleEntries = [...inFlightFontUrls.values()]
    inFlightFontUrls.clear()
    for (const entry of staleEntries) {
      settleWaiters(entry.waiters, false)
    }

    prevController.abort()
  }

  const fetch = (url: string, isFallback: boolean, settled?: (success: boolean) => void): void => {
    if (isAlreadyLoaded(url, isFallback)) {
      settled?.(true)
      return
    }

    const existing = inFlightFontUrls.get(url)
    if (existing) {
      if (!isFallback) existing.isFallback = false
      if (settled) existing.waiters.push(settled)
      return
    }

    const entry: InFlightEntry = {
      url,
      isFallback,
      waiters: settled ? [settled] : []
    }
    inFlightFontUrls.set(url, entry)

    const generation = currentGeneration
    const signal = abortController.signal

    const run = (): void => {
      if (generation !== currentGeneration) return

      activeCount++
      let released = false
      const releaseSlot = (): void => {
        if (released) return
        released = true
        activeReleases.delete(releaseSlot)
        if (generation === currentGeneration) {
          activeCount = Math.max(0, activeCount - 1)
          const next = queuedFetches.shift()
          if (next) next()
          else if (activeCount === 0) deps.onBatchIdle?.()
        }
      }
      activeReleases.add(releaseSlot)

      void deps
        .fetchFont(url, signal)
        .then((fontData) => {
          if (generation !== currentGeneration) return

          const activeEntry = inFlightFontUrls.get(url)
          if (activeEntry !== entry) return
          inFlightFontUrls.delete(url)

          const remainingBudget = maxRuntimeBytes - runtimeFontBytes
          if (remainingBudget <= 0 || fontData.byteLength > remainingBudget) {
            onError(new Error('Font budget exceeded'), url)
            settleWaiters(entry.waiters, false)
            return
          }

          let success = false
          let charged = 0
          try {
            if (deps.admitFontBytes) {
              charged = deps.admitFontBytes(fontData, entry.isFallback, remainingBudget)
              success = charged > 0
            } else {
              charged = fontData.byteLength
              success = deps.admitFont(fontData, entry.isFallback)
            }
          } catch (error) {
            onError(error, url)
            settleWaiters(entry.waiters, false)
            return
          }

          if (success) {
            runtimeFontBytes += charged
            const prevAttached = loadedFontUrls.get(url) ?? false
            loadedFontUrls.set(url, prevAttached || !entry.isFallback)
          }
          settleWaiters(entry.waiters, success)
        })
        .catch((error) => {
          if (generation !== currentGeneration) return
          const activeEntry = inFlightFontUrls.get(url)
          if (activeEntry === entry) {
            inFlightFontUrls.delete(url)
            if (!isAbortError(error)) onError(error, url)
            settleWaiters(entry.waiters, false)
          } else if (!isAbortError(error)) {
            onError(error, url)
          }
        })
        .finally(releaseSlot)
    }

    if (activeCount < maxConcurrent) run()
    else queuedFetches.push(run)
  }

  return {
    get generation() {
      return currentGeneration
    },
    get activeFetches() {
      return activeCount
    },
    get queuedFetches() {
      return queuedFetches.length
    },
    get runtimeBytes() {
      return runtimeFontBytes
    },
    get remainingBytes() {
      return Math.max(0, maxRuntimeBytes - runtimeFontBytes)
    },
    chargeBytes: (bytes: number) => {
      if (bytes > 0) runtimeFontBytes += bytes
    },
    hasLoadedUrl: (url: string, isFallback = true) => isAlreadyLoaded(url, isFallback),
    markLoadedUrl: (url: string, isAttached: boolean) => {
      const prev = loadedFontUrls.get(url) ?? false
      loadedFontUrls.set(url, prev || isAttached)
    },
    fetch,
    reset
  }
}
