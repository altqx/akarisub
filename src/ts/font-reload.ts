export interface FontReloadSchedulerOptions {
  /** Coalesce delay when no font fetch batch is in flight (default: 16ms). */
  delayMs?: number
  /** Debounce interval while a font batch is active so waves coalesce (default: 250ms). */
  batchDelayMs?: number
  /** Returns true while font fetches or pending font families are still in flight. */
  isBatchActive?: () => boolean
}

export interface FontReloadScheduler {
  /** Coalesce font writes into one reload after delayMs (or batchDelayMs during an active batch). */
  schedule(): void
  /** Run a pending reload now; does nothing when no reload is pending. */
  flush(): void
  /** Cancel any pending reload without running it. */
  cancel(): void
  /** Immediately flush a pending reload once an active font batch drains. */
  onBatchIdle(): void
}

export const createFontReloadScheduler = (
  reload: () => void,
  delayOrOptions: number | FontReloadSchedulerOptions = 16
): FontReloadScheduler => {
  const options: FontReloadSchedulerOptions =
    typeof delayOrOptions === 'number' ? { delayMs: delayOrOptions } : delayOrOptions
  const delayMs = options.delayMs ?? 16
  const batchDelayMs = options.batchDelayMs ?? 250
  const isBatchActive = options.isBatchActive ?? (() => false)

  let pending: ReturnType<typeof setTimeout> | null = null
  let pendingIsBatch = false

  const clearPending = (): void => {
    if (!pending) return
    clearTimeout(pending)
    pending = null
    pendingIsBatch = false
  }

  const runNow = (): void => {
    clearPending()
    reload()
  }

  return {
    schedule: () => {
      if (isBatchActive()) {
        // Debounce while a batch is active so multi-wave network fetches coalesce
        // instead of rebuilding Fontconfig/libass on every wave, while still
        // delivering a progressive reload if a fetch stalls past batchDelayMs.
        clearPending()
        pendingIsBatch = true
        pending = setTimeout(runNow, batchDelayMs)
        return
      }
      if (pending && !pendingIsBatch) return
      clearPending()
      pendingIsBatch = false
      pending = setTimeout(runNow, delayMs)
    },
    flush: () => {
      if (!pending) return
      runNow()
    },
    cancel: () => {
      clearPending()
    },
    onBatchIdle: () => {
      if (!pending || isBatchActive()) return
      runNow()
    }
  }
}
