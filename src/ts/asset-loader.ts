export const MAX_SUBTITLE_BYTES = 32 * 1024 * 1024
export const SUBTITLE_FETCH_TIMEOUT_MS = 30_000
export const RANGE_CHUNK_BYTES = 256 * 1024
export const RANGE_CONCURRENCY = 4
export const LARGE_SUBTITLE_BYTES = 500_000
export const DEFAULT_MAX_RESUME_ATTEMPTS = 2

export type ByteRange = {
  start: number
  end: number
}

export type AssetChunkInfo = {
  offset: number
  total: number | null
}

export type FetchBoundedAssetOptions = {
  maxBytes: number
  timeoutMs: number
  signal?: AbortSignal
  rangeChunkBytes?: number
  rangeConcurrency?: number
  /** Opt-in to Range-chunked probing instead of default single streaming GET. */
  preferRange?: boolean
  /** Maximum mid-stream Range resume attempts after a dropped connection (default: 2). */
  maxResumeAttempts?: number
  label?: string
  fetchImpl?: typeof fetch
  onChunk?: (chunk: Uint8Array, info: AssetChunkInfo) => void | Promise<void>
  /** When false, skip retaining/concatenating raw bytes (use `onChunk` to consume). Defaults to true. */
  collectBytes?: boolean
}

class AssetLimitError extends Error {
  constructor(label: string) {
    super(`${label} files are limited to 32 MiB`)
    this.name = 'AssetLimitError'
  }
}

class AssetHttpError extends Error {
  readonly status: number
  constructor(label: string, status: number) {
    super(`${label} request failed with HTTP ${status}`)
    this.name = 'AssetHttpError'
    this.status = status
  }
}

class AssetCallbackError extends Error {
  readonly original: unknown
  constructor(original: unknown) {
    super('Asset onChunk callback failed')
    this.name = 'AssetCallbackError'
    this.original = original
  }
}

class StreamDropError extends Error {
  readonly original?: unknown
  constructor(message: string, original?: unknown) {
    super(message)
    this.name = 'StreamDropError'
    this.original = original
  }
}

export const isAbortError = (error: unknown): boolean => {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  return error instanceof Error && error.name === 'AbortError'
}

const mergeAbortSignals = (
  signals: readonly (AbortSignal | undefined)[]
): { signal: AbortSignal; cleanup: () => void } => {
  const controller = new AbortController()
  const cleanups: Array<() => void> = []
  const abortWith = (signal: AbortSignal): void => {
    controller.abort(signal.reason)
  }

  for (const signal of signals) {
    if (!signal) continue
    if (signal.aborted) {
      abortWith(signal)
      return { signal: controller.signal, cleanup: () => {} }
    }
    const listener = () => abortWith(signal)
    signal.addEventListener('abort', listener, { once: true })
    cleanups.push(() => signal.removeEventListener('abort', listener))
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const fn of cleanups) fn()
      cleanups.length = 0
    }
  }
}

export const parseContentRange = (header: string): { start: number; end: number; total: number | null } | null => {
  const match = /^\s*bytes\s+(?:\*|(\d+)-(\d+))\s*\/\s*(\d+|\*)\s*$/i.exec(header)
  if (!match || match[1] === undefined) return null

  const start = Number(match[1])
  const end = Number(match[2])
  const total = match[3] === '*' ? null : Number(match[3])
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) return null
  if (total !== null && (!Number.isInteger(total) || total <= end)) return null
  return { start, end, total }
}

const parseUnsatisfiableContentRangeTotal = (header: string): number | null => {
  const match = /^\s*bytes\s+\*\s*\/\s*(\d+)\s*$/i.exec(header)
  if (!match) return null
  const total = Number(match[1])
  return Number.isInteger(total) && total >= 0 ? total : null
}

const parseContentLength = (response: Response): number | null => {
  const raw = response.headers.get('content-length')
  if (raw === null || raw.trim() === '') return null
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? value : null
}

const acceptsByteRanges = (response: Response): boolean => {
  const raw = response.headers.get('accept-ranges')
  if (!raw) return false
  return raw.split(',').some((part) => part.trim().toLowerCase() === 'bytes')
}

export const splitByteRanges = (start: number, lastInclusive: number, chunkBytes: number): ByteRange[] => {
  if (chunkBytes <= 0 || start < 0 || start > lastInclusive) return []

  const ranges: ByteRange[] = []
  for (let offset = start; offset <= lastInclusive; offset += chunkBytes) {
    ranges.push({ start: offset, end: Math.min(offset + chunkBytes - 1, lastInclusive) })
  }
  return ranges
}

export const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  return result
}

const isIdentityEncoding = (value: string | null): boolean => {
  if (!value) return true
  return value.split(',').every((part) => {
    const encoding = part.trim().toLowerCase()
    return encoding === '' || encoding === 'identity'
  })
}

const readResponseBytes = async (
  response: Response,
  options: {
    maxBytes: number
    label: string
    collectBytes?: boolean
    onChunk?: (chunk: Uint8Array) => void | Promise<void>
  }
): Promise<Uint8Array> => {
  const collectBytes = options.collectBytes !== false
  const declaredLength = parseContentLength(response)
  if (declaredLength !== null && declaredLength > options.maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new AssetLimitError(options.label)
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > options.maxBytes) throw new AssetLimitError(options.label)
    if (bytes.byteLength > 0) await options.onChunk?.(bytes)
    return collectBytes ? bytes : new Uint8Array(0)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > options.maxBytes) {
      await reader.cancel().catch(() => {})
      throw new AssetLimitError(options.label)
    }
    if (collectBytes) chunks.push(value)
    await options.onChunk?.(value)
  }
  return collectBytes ? concatBytes(chunks) : new Uint8Array(0)
}

/**
 * Stream a Response body into `pieces`, classifying network/truncation failures
 * separately from byte-cap, abort, and caller callback errors so mid-stream
 * drops can be transparently resumed or retried.
 */
const streamResponseInto = async (
  response: Response,
  options: {
    maxAdditionalBytes: number
    expectedLength: number | null
    identityEncoding: boolean
    label: string
    pieces?: Uint8Array[]
    onPart: (chunk: Uint8Array) => void | Promise<void>
  }
): Promise<number> => {
  const declaredLength = parseContentLength(response)
  if (declaredLength !== null && declaredLength > options.maxAdditionalBytes) {
    await response.body?.cancel().catch(() => {})
    throw new AssetLimitError(options.label)
  }

  const targetLength = options.identityEncoding ? (options.expectedLength ?? declaredLength) : null

  if (!response.body) {
    let raw: ArrayBuffer
    try {
      raw = await response.arrayBuffer()
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new StreamDropError(`${options.label} stream failed`, error)
    }
    const bytes = new Uint8Array(raw)
    if (bytes.byteLength > options.maxAdditionalBytes) throw new AssetLimitError(options.label)
    if (bytes.byteLength > 0) {
      options.pieces?.push(bytes)
      try {
        await options.onPart(bytes)
      } catch (error) {
        if (error instanceof AssetLimitError) throw error
        throw new AssetCallbackError(error)
      }
    }
    if (targetLength !== null && bytes.byteLength < targetLength) {
      throw new StreamDropError(`${options.label} response truncated (${bytes.byteLength}/${targetLength} bytes)`)
    }
    return bytes.byteLength
  }

  const reader = response.body.getReader()
  let readBytes = 0
  while (true) {
    let result: ReadableStreamReadResult<Uint8Array>
    try {
      result = await reader.read()
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new StreamDropError(`${options.label} stream interrupted`, error)
    }
    if (result.done) break
    const value = result.value
    if (!value || value.byteLength === 0) continue
    readBytes += value.byteLength
    if (readBytes > options.maxAdditionalBytes) {
      await reader.cancel().catch(() => {})
      throw new AssetLimitError(options.label)
    }
    options.pieces?.push(value)
    try {
      await options.onPart(value)
    } catch (error) {
      await reader.cancel().catch(() => {})
      if (error instanceof AssetLimitError) throw error
      throw new AssetCallbackError(error)
    }
  }

  if (targetLength !== null && readBytes < targetLength) {
    throw new StreamDropError(`${options.label} response truncated (${readBytes}/${targetLength} bytes)`)
  }
  return readBytes
}

const mapPool = async <T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length)
  let next = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index], index)
    }
  }

  const count = Math.min(Math.max(1, concurrency), items.length)
  await Promise.all(Array.from({ length: count }, () => worker()))
  return results
}

const STYLES_PREFIX_RE = /\[v4\+?\s*styles\]/i
const EVENTS_PREFIX_RE = /\[events\]/i
const DIALOGUE_PREFIX_RE = /^(?:dialogue|comment)\s*:/im

export class AssStreamDecoder {
  private readonly decoder = new TextDecoder('utf-8')
  private leftover = ''
  private chunks: string[] = []
  private _seenStyles = false
  private _seenEvents = false
  private _seenDialogue = false

  get seenStyles(): boolean {
    return this._seenStyles
  }

  get seenEvents(): boolean {
    return this._seenEvents
  }

  get seenDialogue(): boolean {
    return this._seenDialogue
  }

  get hasRenderablePrefix(): boolean {
    return this._seenStyles && this._seenEvents && this._seenDialogue
  }

  private scanPrefixState(fragment: string): void {
    if (!fragment || this.hasRenderablePrefix) return
    if (!this._seenStyles && STYLES_PREFIX_RE.test(fragment)) {
      this._seenStyles = true
    }
    if (!this._seenEvents && EVENTS_PREFIX_RE.test(fragment)) {
      this._seenEvents = true
    }
    if (!this._seenDialogue && DIALOGUE_PREFIX_RE.test(fragment)) {
      this._seenDialogue = true
    }
  }

  getCompleteText(chunkCount: number = this.chunks.length): string {
    const count = Math.min(chunkCount, this.chunks.length)
    if (count === 0) return ''
    if (count === 1) return this.chunks[0]
    return count === this.chunks.length ? this.chunks.join('') : this.chunks.slice(0, count).join('')
  }

  push(chunk: Uint8Array): { completeText: string; newComplete: string; hasRenderablePrefix: boolean } {
    const combined = this.leftover + this.decoder.decode(chunk, { stream: true })
    const lastNewline = Math.max(combined.lastIndexOf('\n'), combined.lastIndexOf('\r'))
    if (lastNewline === -1) {
      this.leftover = combined
      const endCount = this.chunks.length
      const self = this
      return {
        newComplete: '',
        hasRenderablePrefix: this.hasRenderablePrefix,
        get completeText(): string {
          return self.getCompleteText(endCount)
        }
      }
    }

    const newComplete = combined.slice(0, lastNewline + 1)
    this.leftover = combined.slice(lastNewline + 1)
    this.chunks.push(newComplete)
    this.scanPrefixState(newComplete)
    const endCount = this.chunks.length
    const self = this
    return {
      newComplete,
      hasRenderablePrefix: this.hasRenderablePrefix,
      get completeText(): string {
        return self.getCompleteText(endCount)
      }
    }
  }

  finishWithTail(): { content: string; tail: string } {
    const tail = this.leftover + this.decoder.decode()
    this.leftover = ''
    if (tail) {
      this.chunks.push(tail)
      this.scanPrefixState(tail)
    }
    const content = this.chunks.length === 0 ? '' : this.chunks.length === 1 ? this.chunks[0] : this.chunks.join('')
    this.chunks = []
    return { content, tail }
  }

  finish(): string {
    return this.finishWithTail().content
  }
}

export const hasRenderableAssPrefix = (text: string): boolean => {
  return STYLES_PREFIX_RE.test(text) && EVENTS_PREFIX_RE.test(text) && DIALOGUE_PREFIX_RE.test(text)
}

export const collectAssFontNames = (fragment: string): string[] => {
  const names: string[] = []
  const styleMatches = fragment.matchAll(/^Style:[^,]*,([^,]+)/gm)
  for (const match of styleMatches) {
    const name = match[1].trim()
    if (name) names.push(name)
  }

  const fnMatches = fragment.matchAll(/\\fn([^\\}]*?)[\\}]/g)
  for (const match of fnMatches) {
    const name = match[1].trim()
    if (name) names.push(name)
  }
  return names
}

export const fetchBoundedAsset = async (url: string, options: FetchBoundedAssetOptions): Promise<Uint8Array> => {
  if (options.signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError')
  }

  const label = options.label || 'Asset'
  const rangeChunkBytes = options.rangeChunkBytes ?? RANGE_CHUNK_BYTES
  const rangeConcurrency = options.rangeConcurrency ?? RANGE_CONCURRENCY
  const maxResumeAttempts = Math.max(0, options.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS)
  const fetchImpl = options.fetchImpl ?? fetch
  const collectBytes = options.collectBytes !== false
  const timeout = new AbortController()
  const run = new AbortController()
  const timeoutId = setTimeout(() => timeout.abort(), options.timeoutMs)
  const { signal, cleanup: cleanupSignals } = mergeAbortSignals([options.signal, timeout.signal, run.signal])

  const isAborted = (): boolean => timeout.signal.aborted || Boolean(options.signal?.aborted) || run.signal.aborted

  const get = (headers?: HeadersInit): Promise<Response> =>
    headers ? fetchImpl(url, { signal, headers }) : fetchImpl(url, { signal })

  let emittedOffset = 0
  const emitAt = async (chunk: Uint8Array, streamOffset: number, total: number | null): Promise<void> => {
    if (chunk.byteLength === 0) return
    const endOffset = streamOffset + chunk.byteLength
    if (endOffset > options.maxBytes) throw new AssetLimitError(label)
    if (endOffset <= emittedOffset) return
    let slice = chunk
    let emitOffset = streamOffset
    if (streamOffset < emittedOffset) {
      slice = chunk.subarray(emittedOffset - streamOffset)
      emitOffset = emittedOffset
    }
    emittedOffset = endOffset
    await options.onChunk?.(slice, { offset: emitOffset, total })
  }

  const fetchViaRangeProbe = async (): Promise<Uint8Array> => {
    let offset = 0
    const emit = async (chunk: Uint8Array, total: number | null): Promise<void> => {
      if (chunk.byteLength === 0) return
      const chunkOffset = offset
      offset += chunk.byteLength
      if (offset > options.maxBytes) throw new AssetLimitError(label)
      await options.onChunk?.(chunk, { offset: chunkOffset, total })
    }

    const readFull = async (response: Response): Promise<Uint8Array> => {
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new AssetHttpError(label, response.status)
      }
      const total = parseContentLength(response)
      return readResponseBytes(response, {
        maxBytes: options.maxBytes,
        label,
        collectBytes,
        onChunk: (chunk) => emit(chunk, total)
      })
    }

    let probe: Response
    try {
      probe = await get({ Range: `bytes=0-${Math.max(0, rangeChunkBytes - 1)}` })
    } catch (error) {
      if (isAborted() || isAbortError(error)) throw error
      return readFull(await get())
    }
    const rangeIsUsable = probe.status === 206 && isIdentityEncoding(probe.headers.get('content-encoding'))

    if (!probe.ok && probe.status !== 206) {
      await probe.body?.cancel().catch(() => {})
      if (probe.status === 400 || probe.status === 405 || probe.status === 416 || probe.status === 501) {
        return readFull(await get())
      }
      throw new AssetHttpError(label, probe.status)
    }

    if (probe.status === 206 && !rangeIsUsable) {
      await probe.body?.cancel().catch(() => {})
      return readFull(await get())
    }

    if (probe.status !== 206) {
      return readFull(probe)
    }

    const contentRange = parseContentRange(probe.headers.get('content-range') || '')
    if (contentRange?.total != null && contentRange.total > options.maxBytes) {
      await probe.body?.cancel().catch(() => {})
      throw new AssetLimitError(label)
    }

    const first = await readResponseBytes(probe, {
      maxBytes: options.maxBytes,
      label,
      collectBytes,
      onChunk: (chunk) => emit(chunk, contentRange?.total ?? null)
    })
    const pieces: Uint8Array[] = collectBytes ? [first] : []
    const knownTotal = contentRange?.total ?? null

    if (knownTotal != null && offset >= knownTotal) return collectBytes ? first : new Uint8Array(0)

    if (knownTotal != null) {
      const remaining = splitByteRanges(offset, knownTotal - 1, rangeChunkBytes)
      if (remaining.length === 0) return collectBytes ? first : new Uint8Array(0)

      // Deliver ranges progressively in order as soon as each contiguous prefix arrives
      // instead of blocking on the slowest tail range.
      const ready = new Map<number, Uint8Array>()
      let nextToEmit = 0
      let emitChain: Promise<void> = Promise.resolve()

      const flushReady = (): Promise<void> => {
        emitChain = emitChain.then(async () => {
          while (ready.has(nextToEmit)) {
            const bytes = ready.get(nextToEmit)!
            ready.delete(nextToEmit)
            nextToEmit++
            if (collectBytes) pieces.push(bytes)
            await emit(bytes, knownTotal)
          }
        })
        return emitChain
      }

      await mapPool(remaining, rangeConcurrency, async (range, index) => {
        const response = await get({ Range: `bytes=${range.start}-${range.end}` })
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => {})
          throw new AssetHttpError(label, response.status)
        }
        const bytes = await readResponseBytes(response, {
          maxBytes: range.end - range.start + 1,
          label
        })
        ready.set(index, bytes)
        await flushReady()
      })
      await emitChain
      return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
    }

    while (offset < options.maxBytes) {
      const end = offset + rangeChunkBytes - 1
      const response = await get({ Range: `bytes=${offset}-${end}` })
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {})
        break
      }
      if (response.status !== 206) {
        await response.body?.cancel().catch(() => {})
        throw new AssetHttpError(label, response.status)
      }

      const nextRange = parseContentRange(response.headers.get('content-range') || '')
      if (nextRange?.total != null && nextRange.total > options.maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw new AssetLimitError(label)
      }

      const beforeOffset = offset
      const chunk = await readResponseBytes(response, {
        maxBytes: options.maxBytes - offset,
        label,
        collectBytes,
        onChunk: (part) => emit(part, nextRange?.total ?? null)
      })
      if (offset === beforeOffset) break
      if (collectBytes) pieces.push(chunk)
      if (nextRange?.total != null && offset >= nextRange.total) break
    }

    return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
  }

  const fetchStreamingWithResume = async (): Promise<Uint8Array> => {
    const maxCleanRetries = 1
    let cleanRetriesUsed = 0
    let preloadedResponse: Response | null = null

    while (true) {
      let response: Response
      if (preloadedResponse) {
        response = preloadedResponse
        preloadedResponse = null
      } else {
        try {
          response = await get()
        } catch (error) {
          if (isAborted() || isAbortError(error)) throw error
          if (cleanRetriesUsed < maxCleanRetries) {
            cleanRetriesUsed++
            continue
          }
          throw error
        }
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new AssetHttpError(label, response.status)
      }

      const identityEncoding = isIdentityEncoding(response.headers.get('content-encoding'))
      const declaredLength = parseContentLength(response)
      if (declaredLength !== null && declaredLength > options.maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw new AssetLimitError(label)
      }

      const expectedTotal = identityEncoding ? declaredLength : null
      const rawEtag = response.headers.get('etag')?.trim() || null
      const hasWeakEtag = Boolean(rawEtag && /^W\//i.test(rawEtag))
      const initialEtag = hasWeakEtag ? null : rawEtag
      const initialLastModified = response.headers.get('last-modified')?.trim() || null
      // Per RFC 9110 §13.1.5 / §14.2, safe byte-range splicing requires:
      // 1) uncompressed identity transfer, 2) explicit Accept-Ranges: bytes,
      // 3) no weak ETag (W/"..."), and 4) at least one validator (strong ETag or Last-Modified).
      // Dynamic/unversioned endpoints without validators fall back to clean full-GET retry instead of splicing.
      const hasValidator = initialEtag !== null || initialLastModified !== null
      const canRangeResumeBase = identityEncoding && acceptsByteRanges(response) && !hasWeakEtag && hasValidator

      const pieces: Uint8Array[] = []
      let bytesRead = 0

      try {
        await streamResponseInto(response, {
          maxAdditionalBytes: options.maxBytes,
          expectedLength: expectedTotal,
          identityEncoding,
          label,
          pieces: collectBytes ? pieces : undefined,
          onPart: async (chunk) => {
            const chunkOffset = bytesRead
            bytesRead += chunk.byteLength
            await emitAt(chunk, chunkOffset, expectedTotal)
          }
        })
        return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
      } catch (error) {
        if (
          error instanceof AssetLimitError ||
          error instanceof AssetCallbackError ||
          error instanceof AssetHttpError ||
          isAborted() ||
          isAbortError(error)
        ) {
          throw error
        }

        let lastDropError: unknown = error
        let needCleanRetry = false

        if (canRangeResumeBase && bytesRead > 0 && maxResumeAttempts > 0) {
          let resumeAttempts = 0
          let resumeTotal = expectedTotal

          while (resumeAttempts < maxResumeAttempts) {
            if (isAborted()) throw lastDropError
            resumeAttempts++

            let resumed: Response
            try {
              resumed = await get({ Range: `bytes=${bytesRead}-` })
            } catch (resumeFetchError) {
              if (isAborted() || isAbortError(resumeFetchError)) throw resumeFetchError
              lastDropError = resumeFetchError
              continue
            }

            if (resumed.status === 416) {
              const unsatisfiedTotal = parseUnsatisfiableContentRangeTotal(resumed.headers.get('content-range') || '')
              await resumed.body?.cancel().catch(() => {})
              if (resumeTotal === null && unsatisfiedTotal === bytesRead) {
                return concatBytes(pieces)
              }
              needCleanRetry = true
              lastDropError = new AssetHttpError(label, resumed.status)
              break
            }

            if (resumed.status === 200) {
              if (cleanRetriesUsed < maxCleanRetries) {
                cleanRetriesUsed++
                preloadedResponse = resumed
                needCleanRetry = true
                break
              }
              await resumed.body?.cancel().catch(() => {})
              throw lastDropError
            }

            if (resumed.status !== 206) {
              await resumed.body?.cancel().catch(() => {})
              lastDropError = new AssetHttpError(label, resumed.status)
              needCleanRetry = true
              break
            }

            const resumedIdentity = isIdentityEncoding(resumed.headers.get('content-encoding'))
            const parsedRange = parseContentRange(resumed.headers.get('content-range') || '')
            if (parsedRange?.total != null && parsedRange.total > options.maxBytes) {
              await resumed.body?.cancel().catch(() => {})
              throw new AssetLimitError(label)
            }

            const resumedEtag = resumed.headers.get('etag')?.trim() || null
            const resumedHasWeakEtag = Boolean(resumedEtag && /^W\//i.test(resumedEtag))
            const resumedLastModified = resumed.headers.get('last-modified')?.trim() || null
            const etagMatches = !resumedHasWeakEtag && (initialEtag === null || resumedEtag === initialEtag)
            const lastModMatches = initialLastModified === null || resumedLastModified === initialLastModified
            const totalMatches =
              resumeTotal === null || parsedRange?.total == null || parsedRange.total === resumeTotal
            const rangeMatches = parsedRange !== null && parsedRange.start === bytesRead

            if (!resumedIdentity || !rangeMatches || !etagMatches || !lastModMatches || !totalMatches) {
              await resumed.body?.cancel().catch(() => {})
              lastDropError = new StreamDropError(`${label} resume validator or Content-Range mismatch`)
              needCleanRetry = true
              break
            }

            if (resumeTotal === null && parsedRange.total !== null) {
              resumeTotal = parsedRange.total
            }

            const expectedSegmentLength = parsedRange.end - parsedRange.start + 1
            try {
              await streamResponseInto(resumed, {
                maxAdditionalBytes: options.maxBytes - bytesRead,
                expectedLength: expectedSegmentLength,
                identityEncoding: true,
                label,
                pieces: collectBytes ? pieces : undefined,
                onPart: async (chunk) => {
                  const chunkOffset = bytesRead
                  bytesRead += chunk.byteLength
                  await emitAt(chunk, chunkOffset, resumeTotal)
                }
              })

              if (resumeTotal !== null && bytesRead < resumeTotal) {
                lastDropError = new StreamDropError(
                  `${label} resumed stream incomplete (${bytesRead}/${resumeTotal} bytes)`
                )
                continue
              }
              return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
            } catch (resumeReadError) {
              if (
                resumeReadError instanceof AssetLimitError ||
                resumeReadError instanceof AssetCallbackError ||
                isAborted() ||
                isAbortError(resumeReadError)
              ) {
                throw resumeReadError
              }
              lastDropError = resumeReadError
            }
          }
        } else {
          needCleanRetry = true
        }

        if (preloadedResponse) {
          continue
        }

        if (needCleanRetry && cleanRetriesUsed < maxCleanRetries) {
          cleanRetriesUsed++
          continue
        }

        throw lastDropError instanceof StreamDropError && lastDropError.original
          ? lastDropError.original
          : lastDropError
      }
    }
  }

  try {
    return options.preferRange ? await fetchViaRangeProbe() : await fetchStreamingWithResume()
  } catch (error) {
    run.abort()
    if (error instanceof AssetCallbackError) throw error.original
    if (timeout.signal.aborted && !options.signal?.aborted) {
      throw new Error(`${label} request timed out`)
    }
    if (isAbortError(error)) throw error
    if (options.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError')
    }
    throw error
  } finally {
    clearTimeout(timeoutId)
    cleanupSignals()
  }
}
