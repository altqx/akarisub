/**
 * WASM glue and binary URL resolution.
 */

function runtimeLocation(): { origin?: string; href?: string } | undefined {
  if (typeof location !== 'undefined' && location) return location
  if (typeof window !== 'undefined' && window.location) return window.location
  return undefined
}

function locationBaseCandidates(preferOrigin: boolean): string[] {
  const loc = runtimeLocation()
  if (!loc) return []

  const candidates: string[] = []
  const push = (value: string | undefined): void => {
    if (value && value !== 'null' && !candidates.includes(value)) {
      candidates.push(value)
    }
  }

  if (preferOrigin) {
    push(loc.origin)
    push(loc.href)
  } else {
    push(loc.href)
    push(loc.origin)
  }

  if (loc.href && loc.href.startsWith('blob:')) {
    try {
      push(new URL(loc.href.slice(5)).origin)
    } catch {
      // Ignore unparseable blob inner URL.
    }
  }

  return candidates
}

function resolveFallbackUrl(fallbackPath: string): string {
  for (const base of locationBaseCandidates(true)) {
    try {
      return new URL(fallbackPath, base).href
    } catch {
      // Try next candidate (e.g., opaque or blob: href).
    }
  }
  return fallbackPath
}

/** Get the bundled fallback font URL (returns an absolute URL whenever a valid base URL is available). */
export function getDefaultFontUrl(): string {
  try {
    return new URL('../../assets/default.woff2', import.meta.url).href
  } catch {
    return resolveFallbackUrl('/akarisub/default.woff2')
  }
}

/** Get the WASM file URL (returns an absolute URL whenever a valid base URL is available). */
export function getWasmUrl(): string {
  try {
    return new URL('../../pkg/akarisub.wasm', import.meta.url).href
  } catch {
    return resolveFallbackUrl('/akarisub/akarisub.wasm')
  }
}

/** Get the WASM glue script URL (returns an absolute URL whenever a valid base URL is available). */
export function getWasmGlueUrl(): string {
  try {
    return new URL('../../pkg/akarisub.js', import.meta.url).href
  } catch {
    return resolveFallbackUrl('/akarisub/akarisub.js')
  }
}

/** Pthread SIMD WASM URL. Requires COOP/COEP (`crossOriginIsolated`). */
export function getMtWasmUrl(): string {
  try {
    return new URL('../../pkg/akarisub-mt.wasm', import.meta.url).href
  } catch {
    return resolveFallbackUrl('/akarisub/akarisub-mt.wasm')
  }
}

/** Pthread SIMD WASM glue URL. */
export function getMtWasmGlueUrl(): string {
  try {
    return new URL('../../pkg/akarisub-mt.js', import.meta.url).href
  } catch {
    return resolveFallbackUrl('/akarisub/akarisub-mt.js')
  }
}

/** Derive a glue URL from a WASM URL when the caller only provided wasmUrl. */
export function glueUrlFromWasmUrl(wasmUrl: string): string {
  try {
    const derivedUrl = new URL(wasmUrl)
    derivedUrl.pathname = derivedUrl.pathname.replace(/\.wasm$/, '.js')
    return derivedUrl.href
  } catch {
    // Relative URL — resolve against the runtime location when possible.
  }

  for (const base of locationBaseCandidates(false)) {
    try {
      const derivedUrl = new URL(wasmUrl, base)
      derivedUrl.pathname = derivedUrl.pathname.replace(/\.wasm$/, '.js')
      return derivedUrl.href
    } catch {
      // Try next base (e.g., blob: href falls back to origin).
    }
  }

  return wasmUrl.replace(/\.wasm(?=[?#]|$)/, '.js')
}
