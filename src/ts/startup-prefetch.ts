export type SettledResult<T> = { ok: true; value: T } | { ok: false; error: unknown }

export interface StartupSubtitleResult {
  content: string | Uint8Array
  emittedPartialReady: boolean
  fontsScanned?: boolean
}

export interface StartupFallbackFontInput {
  fontKey: string
  identity: string
  src: string | Uint8Array
}

export interface StartupFallbackFontEntry extends StartupFallbackFontInput {
  fetchPromise?: Promise<SettledResult<Uint8Array>>
}

export interface StartupAttachedFontEntry {
  font: string | Uint8Array
  fetchPromise?: Promise<SettledResult<Uint8Array>>
}

export interface StartupPrefetchOptions {
  fallbackFonts: readonly StartupFallbackFontInput[]
  attachedFonts: readonly (string | Uint8Array)[]
  subUrl?: string | null
  hasInlineSubContent: boolean
  hasEncryptedSubContent: boolean
  fetchFont: (url: string, signal: AbortSignal) => Promise<Uint8Array>
  fetchSubtitleUrl: (url: string) => Promise<StartupSubtitleResult>
  abortSubtitleUrl?: () => void
}

export interface StartupPrefetchPlan {
  readonly signal: AbortSignal
  readonly fallbackFonts: StartupFallbackFontEntry[]
  readonly subUrl: Promise<SettledResult<StartupSubtitleResult>> | null
  readonly attachedFonts: StartupAttachedFontEntry[]
  abort: () => void
}

const settlePromise = <T>(promise: Promise<T>): Promise<SettledResult<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error })
  )

/**
 * Launches all cold-startup network fetches (fallback fonts, optional subtitle
 * URL, attached fonts) concurrently under a single AbortController so that any
 * WASM failure or mid-init destroy() aborts every in-flight request immediately
 * with zero zombie fetches or unhandled rejections.
 */
export const createStartupPrefetchPlan = (options: StartupPrefetchOptions): StartupPrefetchPlan => {
  const controller = new AbortController()
  const startupFontFetches = new Map<string, Promise<SettledResult<Uint8Array>>>()

  const prefetchFontUrl = (url: string): Promise<SettledResult<Uint8Array>> => {
    let existing = startupFontFetches.get(url)
    if (!existing) {
      existing = settlePromise(options.fetchFont(url, controller.signal))
      startupFontFetches.set(url, existing)
    }
    return existing
  }

  const fallbackFonts: StartupFallbackFontEntry[] = options.fallbackFonts.map((item) => ({
    ...item,
    fetchPromise: typeof item.src === 'string' ? prefetchFontUrl(item.src) : undefined
  }))

  const shouldFetchSubUrl =
    !options.hasEncryptedSubContent &&
    !options.hasInlineSubContent &&
    typeof options.subUrl === 'string' &&
    options.subUrl.length > 0

  const subUrl = shouldFetchSubUrl ? settlePromise(options.fetchSubtitleUrl(options.subUrl!)) : null

  const attachedFonts: StartupAttachedFontEntry[] = options.attachedFonts.map((font) => ({
    font,
    fetchPromise: typeof font === 'string' ? prefetchFontUrl(font) : undefined
  }))

  let aborted = false
  const abort = (): void => {
    if (aborted) return
    aborted = true
    controller.abort()
    if (shouldFetchSubUrl) {
      options.abortSubtitleUrl?.()
    }
  }

  return {
    signal: controller.signal,
    fallbackFonts,
    subUrl,
    attachedFonts,
    abort
  }
}
