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

const formatByteLimit = (maxBytes: number): string => {
  if (maxBytes >= 1024 * 1024 && maxBytes % (1024 * 1024) === 0) {
    return `${maxBytes / (1024 * 1024)} MiB`
  }
  return `${maxBytes} bytes`
}

class AssetLimitError extends Error {
  constructor(label: string, maxBytes: number) {
    super(`${label} files are limited to ${formatByteLimit(maxBytes)}`)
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

class AssetVersionMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssetVersionMismatchError'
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

const unwrapDropError = (error: unknown): unknown =>
  error instanceof StreamDropError && error.original ? error.original : error

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

const sha256Compress = (h: Uint32Array, block: Uint8Array, offset: number, w: Uint32Array): void => {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4
    w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0
  }
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15]
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)
    const y = w[i - 2]
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10)
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
  }
  let a = h[0]
  let b = h[1]
  let c = h[2]
  let d = h[3]
  let e = h[4]
  let f = h[5]
  let g = h[6]
  let hh = h[7]
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
    const ch = (e & f) ^ (~e & g)
    const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
    const maj = (a & b) ^ (a & c) ^ (b & c)
    const temp2 = (S0 + maj) >>> 0
    hh = g
    g = f
    f = e
    e = (d + temp1) >>> 0
    d = c
    c = b
    b = a
    a = (temp1 + temp2) >>> 0
  }
  h[0] = (h[0] + a) >>> 0
  h[1] = (h[1] + b) >>> 0
  h[2] = (h[2] + c) >>> 0
  h[3] = (h[3] + d) >>> 0
  h[4] = (h[4] + e) >>> 0
  h[5] = (h[5] + f) >>> 0
  h[6] = (h[6] + g) >>> 0
  h[7] = (h[7] + hh) >>> 0
}

class StreamingSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ])
  private readonly buf = new Uint8Array(64)
  private readonly w = new Uint32Array(64)
  private bufLen = 0
  private totalBytes = 0

  update(chunk: Uint8Array): void {
    let offset = 0
    let remaining = chunk.byteLength
    this.totalBytes += remaining
    if (this.bufLen > 0) {
      const take = Math.min(64 - this.bufLen, remaining)
      this.buf.set(chunk.subarray(0, take), this.bufLen)
      this.bufLen += take
      offset += take
      remaining -= take
      if (this.bufLen === 64) {
        sha256Compress(this.h, this.buf, 0, this.w)
        this.bufLen = 0
      }
    }
    while (remaining >= 64) {
      sha256Compress(this.h, chunk, offset, this.w)
      offset += 64
      remaining -= 64
    }
    if (remaining > 0) {
      this.buf.set(chunk.subarray(offset), 0)
      this.bufLen = remaining
    }
  }

  snapshotDigest(): Uint8Array {
    const h = new Uint32Array(this.h)
    const padLen = this.bufLen < 56 ? 64 : 128
    const pad = new Uint8Array(padLen)
    pad.set(this.buf.subarray(0, this.bufLen), 0)
    pad[this.bufLen] = 0x80
    const view = new DataView(pad.buffer)
    const hiBits = Math.floor(this.totalBytes / 0x20000000)
    const loBits = (this.totalBytes << 3) >>> 0
    view.setUint32(padLen - 8, hiBits, false)
    view.setUint32(padLen - 4, loBits, false)
    sha256Compress(h, pad, 0, this.w)
    if (padLen === 128) sha256Compress(h, pad, 64, this.w)
    const out = new Uint8Array(32)
    const outView = new DataView(out.buffer)
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i], false)
    return out
  }
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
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
    limitBytes?: number
    label: string
    collectBytes?: boolean
    onChunk?: (chunk: Uint8Array) => void | Promise<void>
  }
): Promise<Uint8Array> => {
  const collectBytes = options.collectBytes !== false
  const limitBytes = options.limitBytes ?? options.maxBytes
  const declaredLength = parseContentLength(response)
  if (declaredLength !== null && declaredLength > options.maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new AssetLimitError(options.label, limitBytes)
  }

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > options.maxBytes) throw new AssetLimitError(options.label, limitBytes)
    if (bytes.byteLength > 0) await options.onChunk?.(bytes)
    return collectBytes ? bytes : new Uint8Array(0)
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > options.maxBytes) {
        throw new AssetLimitError(options.label, limitBytes)
      }
      if (collectBytes) chunks.push(value)
      await options.onChunk?.(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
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
    limitBytes?: number
    expectedLength: number | null
    identityEncoding: boolean
    label: string
    pieces?: Uint8Array[]
    onPart: (chunk: Uint8Array) => void | Promise<void>
  }
): Promise<number> => {
  const limitBytes = options.limitBytes ?? options.maxAdditionalBytes
  const declaredLength = parseContentLength(response)
  if (declaredLength !== null && declaredLength > options.maxAdditionalBytes) {
    await response.body?.cancel().catch(() => {})
    throw new AssetLimitError(options.label, limitBytes)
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
    if (bytes.byteLength > options.maxAdditionalBytes) throw new AssetLimitError(options.label, limitBytes)
    if (bytes.byteLength > 0) {
      options.pieces?.push(bytes)
      try {
        await options.onPart(bytes)
      } catch (error) {
        if (error instanceof AssetLimitError || error instanceof AssetVersionMismatchError) throw error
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
  try {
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
        throw new AssetLimitError(options.label, limitBytes)
      }
      options.pieces?.push(value)
      try {
        await options.onPart(value)
      } catch (error) {
        await reader.cancel().catch(() => {})
        if (error instanceof AssetLimitError || error instanceof AssetVersionMismatchError) throw error
        throw new AssetCallbackError(error)
      }
    }
  } finally {
    reader.releaseLock()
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
  const emittedHasher = options.onChunk ? new StreamingSha256() : null
  const emitAt = async (chunk: Uint8Array, streamOffset: number, total: number | null): Promise<void> => {
    if (chunk.byteLength === 0) return
    const endOffset = streamOffset + chunk.byteLength
    if (endOffset > options.maxBytes) throw new AssetLimitError(label, options.maxBytes)
    if (!options.onChunk) return
    if (endOffset <= emittedOffset) return
    let slice = chunk
    let emitOffset = streamOffset
    if (streamOffset < emittedOffset) {
      slice = chunk.subarray(emittedOffset - streamOffset)
      emitOffset = emittedOffset
    }
    emittedOffset = endOffset
    emittedHasher!.update(slice)
    await options.onChunk(slice, { offset: emitOffset, total })
  }

  const fetchViaRangeProbe = async (): Promise<Uint8Array> => {
    let offset = 0
    const emit = async (chunk: Uint8Array, total: number | null): Promise<void> => {
      if (chunk.byteLength === 0) return
      const chunkOffset = offset
      offset += chunk.byteLength
      if (offset > options.maxBytes) throw new AssetLimitError(label, options.maxBytes)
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
      throw new AssetLimitError(label, options.maxBytes)
    }
    if (!contentRange || contentRange.start !== 0) {
      await probe.body?.cancel().catch(() => {})
      return readFull(await get())
    }
    const firstExpectedLength = contentRange.end - contentRange.start + 1
    if (firstExpectedLength > options.maxBytes) {
      await probe.body?.cancel().catch(() => {})
      throw new AssetLimitError(label, options.maxBytes)
    }

    const probeRawEtag = probe.headers.get('etag')?.trim() || null
    const probeStrongEtag = probeRawEtag && !/^W\//i.test(probeRawEtag) ? probeRawEtag : null
    const probeLastModified = probe.headers.get('last-modified')?.trim() || null
    const checkRangeValidator = (response: Response): boolean => {
      if (probeStrongEtag !== null) {
        const chunkEtag = response.headers.get('etag')?.trim() || null
        if (!chunkEtag || /^W\//i.test(chunkEtag) || chunkEtag !== probeStrongEtag) return false
      }
      if (probeLastModified !== null) {
        const chunkLastMod = response.headers.get('last-modified')?.trim() || null
        if (chunkLastMod !== probeLastModified) return false
      }
      return true
    }

    const first = await readResponseBytes(probe, {
      maxBytes: firstExpectedLength,
      limitBytes: options.maxBytes,
      label,
      collectBytes,
      onChunk: (chunk) => emit(chunk, contentRange.total ?? null)
    })
    if (offset !== firstExpectedLength) {
      throw new Error(`${label} range response truncated (${offset}/${firstExpectedLength} bytes)`)
    }
    const pieces: Uint8Array[] = collectBytes ? [first] : []
    const knownTotal = contentRange.total ?? null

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
        const expectedLength = range.end - range.start + 1
        const response = await get({ Range: `bytes=${range.start}-${range.end}` })
        if (response.status !== 206) {
          await response.body?.cancel().catch(() => {})
          throw new AssetHttpError(label, response.status)
        }
        if (!isIdentityEncoding(response.headers.get('content-encoding'))) {
          await response.body?.cancel().catch(() => {})
          throw new Error(`${label} range response used non-identity Content-Encoding`)
        }
        const chunkRange = parseContentRange(response.headers.get('content-range') || '')
        if (
          !chunkRange ||
          chunkRange.start !== range.start ||
          chunkRange.end !== range.end ||
          (chunkRange.total !== null && chunkRange.total !== knownTotal) ||
          !checkRangeValidator(response)
        ) {
          await response.body?.cancel().catch(() => {})
          throw new Error(`${label} range response Content-Range or validator mismatch`)
        }
        const bytes = await readResponseBytes(response, {
          maxBytes: expectedLength,
          label
        })
        if (bytes.byteLength !== expectedLength) {
          throw new Error(`${label} range response truncated (${bytes.byteLength}/${expectedLength} bytes)`)
        }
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
      if (!isIdentityEncoding(response.headers.get('content-encoding'))) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`${label} range response used non-identity Content-Encoding`)
      }

      const nextRange = parseContentRange(response.headers.get('content-range') || '')
      if (nextRange?.total != null && nextRange.total > options.maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw new AssetLimitError(label, options.maxBytes)
      }
      if (!nextRange || nextRange.start !== offset || nextRange.end > end || !checkRangeValidator(response)) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`${label} range response Content-Range or validator mismatch`)
      }
      const expectedLength = nextRange.end - nextRange.start + 1
      if (offset + expectedLength > options.maxBytes) {
        await response.body?.cancel().catch(() => {})
        throw new AssetLimitError(label, options.maxBytes)
      }

      const beforeOffset = offset
      const chunk = await readResponseBytes(response, {
        maxBytes: expectedLength,
        limitBytes: options.maxBytes,
        label,
        collectBytes,
        onChunk: (part) => emit(part, nextRange.total ?? null)
      })
      if (offset - beforeOffset !== expectedLength) {
        throw new Error(`${label} range response truncated (${offset - beforeOffset}/${expectedLength} bytes)`)
      }
      if (collectBytes) pieces.push(chunk)
      if (nextRange.total != null && offset >= nextRange.total) break
    }

    return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
  }

  const fetchStreamingWithResume = async (): Promise<Uint8Array> => {
    const maxCleanRetries = 1
    let cleanRetriesUsed = 0
    let preloadedResponse: Response | null = null
    let emittedStrongEtag: string | null = null
    let emittedLastModified: string | null = null
    let emittedExpectedTotal: number | null = null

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
        throw new AssetLimitError(label, options.maxBytes)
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

      const needPrefixVerification = Boolean(options.onChunk && emittedOffset > 0)
      let prefixVerified = !needPrefixVerification
      let expectedPrefixDigest: Uint8Array | null = null
      let retryPrefixHasher: StreamingSha256 | null = null
      const prefixTargetOffset = emittedOffset

      if (needPrefixVerification) {
        const strongEtagChanged =
          emittedStrongEtag !== null && initialEtag !== null && !hasWeakEtag && initialEtag !== emittedStrongEtag
        const lastModChanged =
          emittedLastModified !== null && initialLastModified !== null && initialLastModified !== emittedLastModified
        const totalChanged =
          (emittedExpectedTotal !== null && expectedTotal !== null && expectedTotal !== emittedExpectedTotal) ||
          (expectedTotal !== null && expectedTotal < prefixTargetOffset)
        if (strongEtagChanged || lastModChanged || totalChanged) {
          await response.body?.cancel().catch(() => {})
          throw new AssetVersionMismatchError(`${label} changed during retry after emitting ${prefixTargetOffset} bytes`)
        }
        expectedPrefixDigest = emittedHasher!.snapshotDigest()
        retryPrefixHasher = new StreamingSha256()
      } else if (options.onChunk) {
        emittedStrongEtag = initialEtag
        emittedLastModified = initialLastModified
        emittedExpectedTotal = expectedTotal
      }

      const pieces: Uint8Array[] = []
      let bytesRead = 0

      try {
        await streamResponseInto(response, {
          maxAdditionalBytes: options.maxBytes,
          limitBytes: options.maxBytes,
          expectedLength: expectedTotal,
          identityEncoding,
          label,
          pieces: collectBytes ? pieces : undefined,
          onPart: async (chunk) => {
            const chunkOffset = bytesRead
            bytesRead += chunk.byteLength
            if (needPrefixVerification && !prefixVerified) {
              const overlapEnd = Math.min(bytesRead, prefixTargetOffset)
              const overlapLen = overlapEnd - chunkOffset
              if (overlapLen > 0) {
                retryPrefixHasher!.update(overlapLen === chunk.byteLength ? chunk : chunk.subarray(0, overlapLen))
              }
              if (bytesRead >= prefixTargetOffset) {
                if (!bytesEqual(retryPrefixHasher!.snapshotDigest(), expectedPrefixDigest!)) {
                  throw new AssetVersionMismatchError(
                    `${label} content changed during retry after emitting ${prefixTargetOffset} bytes`
                  )
                }
                prefixVerified = true
              } else {
                return
              }
            }
            await emitAt(chunk, chunkOffset, expectedTotal)
          }
        })
        if (needPrefixVerification && !prefixVerified) {
          throw new AssetVersionMismatchError(
            `${label} content truncated during retry (${bytesRead} < ${prefixTargetOffset} emitted bytes)`
          )
        }
        return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
      } catch (error) {
        if (
          error instanceof AssetLimitError ||
          error instanceof AssetCallbackError ||
          error instanceof AssetVersionMismatchError ||
          error instanceof AssetHttpError ||
          isAborted() ||
          isAbortError(error)
        ) {
          throw error
        }

        let lastDropError: unknown = error
        let needCleanRetry = false

        if (canRangeResumeBase && prefixVerified && bytesRead > 0 && maxResumeAttempts > 0) {
          let resumeAttempts = 0
          let resumeTotal = expectedTotal

          while (resumeAttempts < maxResumeAttempts) {
            if (isAborted()) throw unwrapDropError(lastDropError)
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
                return collectBytes ? concatBytes(pieces) : new Uint8Array(0)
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
              throw unwrapDropError(lastDropError)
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
              throw new AssetLimitError(label, options.maxBytes)
            }

            const resumedEtag = resumed.headers.get('etag')?.trim() || null
            const resumedHasWeakEtag = Boolean(resumedEtag && /^W\//i.test(resumedEtag))
            const resumedLastModified = resumed.headers.get('last-modified')?.trim() || null
            const etagMatches = !resumedHasWeakEtag && (initialEtag === null || resumedEtag === initialEtag)
            const lastModMatches = initialLastModified === null || resumedLastModified === initialLastModified
            const totalMatches =
              resumeTotal === null || parsedRange?.total == null || parsedRange.total === resumeTotal
            const rangeMatches = parsedRange !== null && parsedRange.start === bytesRead

            const etagConflicted =
              initialEtag !== null && resumedEtag !== null && !resumedHasWeakEtag && resumedEtag !== initialEtag
            const lastModConflicted =
              initialLastModified !== null &&
              resumedLastModified !== null &&
              resumedLastModified !== initialLastModified
            const totalConflicted =
              resumeTotal !== null && parsedRange?.total != null && parsedRange.total !== resumeTotal

            if (!resumedIdentity || !rangeMatches || !etagMatches || !lastModMatches || !totalMatches) {
              await resumed.body?.cancel().catch(() => {})
              if (options.onChunk && emittedOffset > 0 && (etagConflicted || lastModConflicted || totalConflicted)) {
                throw new AssetVersionMismatchError(
                  `${label} changed during stream resume after emitting ${emittedOffset} bytes`
                )
              }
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
                limitBytes: options.maxBytes,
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
                resumeReadError instanceof AssetVersionMismatchError ||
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

        throw unwrapDropError(lastDropError)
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
