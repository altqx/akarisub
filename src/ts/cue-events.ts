import { isSubtitleBytes } from './streaming'
import type { CueEvent, EncryptedSubtitleContent, PerformanceWarning, PreloadTrackSource } from './types'

/** One 60 Hz refresh. Frames slower than this are reported as `slow-frame`. */
export const SLOW_FRAME_MS = 16

export interface CueTimeWindow {
  fromMs: number
  untilMs: number
}

const EMPTY_INT32 = new Int32Array(0)
const EMPTY_FLOAT64 = new Float64Array(0)
const EMPTY_ACTIVE: readonly number[] = Object.freeze([])

const upperBound = (values: Int32Array, length: number, target: number): number => {
  let lo = 0
  let hi = length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Interval index over interleaved `[startMs, durationMs]` cue tuples.
 *
 * Builds sorted-by-Start typed arrays lazily on first query:
 * - Already non-decreasing tracks (the common ASS case): O(N) single pass, zero sort.
 * - Unsorted tracks: stable O(N) LSD radix sort (insertion sort for small N).
 *
 * Queries:
 * - Steady playback within `[validFromMs, validUntilMs)`: O(1), zero allocations.
 * - Boundary crossing or random seek: O(log N + K) via binary search + `prefixMaxEnd`.
 * - `findEmptyWindow(nowMs)`: strictly O(log N), without WASM calls or heap allocations.
 */
export class CueIntervalIndex {
  private source: Int32Array = EMPTY_INT32
  private count = 0
  private dirty = false

  private starts: Int32Array = EMPTY_INT32
  private ends: Float64Array = EMPTY_FLOAT64
  private origIndices: Int32Array = EMPTY_INT32
  private prefixMaxEnd: Float64Array = EMPTY_FLOAT64

  private windowValid = false
  private validFromMs = 0
  private validUntilMs = 0
  private cachedActive: readonly number[] = EMPTY_ACTIVE

  get size(): number {
    return this.count
  }

  get activeWindow(): CueTimeWindow | null {
    if (this.dirty || !this.windowValid) return null
    return { fromMs: this.validFromMs, untilMs: this.validUntilMs }
  }

  clear(): void {
    this.source = EMPTY_INT32
    this.count = 0
    this.dirty = false
    this.starts = EMPTY_INT32
    this.ends = EMPTY_FLOAT64
    this.origIndices = EMPTY_INT32
    this.prefixMaxEnd = EMPTY_FLOAT64
    this.invalidateActiveWindow()
  }

  setSource(cueTimes: Int32Array, count: number): void {
    const clampedCount = Math.max(0, Math.min(count, cueTimes.length >>> 1))
    this.source = cueTimes
    this.count = clampedCount
    this.dirty = clampedCount > 0
    if (clampedCount === 0) {
      this.starts = EMPTY_INT32
      this.ends = EMPTY_FLOAT64
      this.origIndices = EMPTY_INT32
      this.prefixMaxEnd = EMPTY_FLOAT64
    }
    this.invalidateActiveWindow()
  }

  /**
   * Extend an existing index after events were appended at indices `[oldCount, newCount)`
   * without mutating earlier entries. When already built and the new events are chronological,
   * updates in O(delta); otherwise marks dirty for lazy rebuild on the next query.
   */
  appendFromSource(cueTimes: Int32Array, newCount: number): void {
    const clampedCount = Math.max(0, Math.min(newCount, cueTimes.length >>> 1))
    if (clampedCount < this.count) {
      this.setSource(cueTimes, clampedCount)
      return
    }
    this.source = cueTimes
    if (clampedCount === this.count) return

    const oldCount = this.count
    this.count = clampedCount
    this.invalidateActiveWindow()

    if (this.dirty) return

    let prevStart = oldCount > 0 ? this.starts[oldCount - 1] : Number.NEGATIVE_INFINITY
    for (let i = oldCount; i < clampedCount; i++) {
      const s = cueTimes[i * 2]
      if (s < prevStart) {
        this.dirty = true
        return
      }
      prevStart = s
    }

    this.ensureCapacity(clampedCount, oldCount)
    this.fillSequential(oldCount, clampedCount)
  }

  /** Mark the index dirty after an in-place mutation of the backing `cueTimes` buffer. */
  invalidate(): void {
    if (this.count > 0) this.dirty = true
    this.invalidateActiveWindow()
  }

  /** O(1) check whether the active cue set at `nowMs` is guaranteed identical to the last `queryActive`. */
  isActiveWindowHit(nowMs: number): boolean {
    return !this.dirty && this.windowValid && nowMs >= this.validFromMs && nowMs < this.validUntilMs
  }

  /**
   * Return original event indices active at `nowMs` (`Start <= nowMs < Start + Duration`),
   * ordered by ascending original index.
   */
  queryActive(nowMs: number): readonly number[] {
    if (this.isActiveWindowHit(nowMs)) return this.cachedActive
    this.ensureBuilt()

    const count = this.count
    if (count === 0) {
      this.validFromMs = Number.NEGATIVE_INFINITY
      this.validUntilMs = Number.POSITIVE_INFINITY
      this.windowValid = true
      this.cachedActive = EMPTY_ACTIVE
      return EMPTY_ACTIVE
    }

    const starts = this.starts
    const ends = this.ends
    const origIndices = this.origIndices
    const prefixMaxEnd = this.prefixMaxEnd

    const upper = upperBound(starts, count, nowMs)
    let validFromMs = Number.NEGATIVE_INFINITY
    let validUntilMs = upper < count ? starts[upper] : Number.POSITIVE_INFINITY

    let active: number[] | null = null
    let i = upper - 1
    for (; i >= 0 && prefixMaxEnd[i] > nowMs; i--) {
      const e = ends[i]
      if (e > nowMs) {
        if (!active) active = [origIndices[i]]
        else active.push(origIndices[i])
        const s = starts[i]
        if (s > validFromMs) validFromMs = s
        if (e < validUntilMs) validUntilMs = e
      } else if (e > validFromMs) {
        validFromMs = e
      }
    }
    if (i >= 0 && prefixMaxEnd[i] > validFromMs) {
      validFromMs = prefixMaxEnd[i]
    }

    if (active && active.length > 1) {
      active.sort((a, b) => a - b)
    }

    const result: readonly number[] = active ?? EMPTY_ACTIVE
    this.validFromMs = validFromMs
    this.validUntilMs = validUntilMs
    this.windowValid = true
    this.cachedActive = result
    return result
  }

  /**
   * When no event is active at `nowMs`, returns the maximal empty interval `[fromMs, untilMs)`
   * containing `nowMs` in O(log N) time. Returns `null` when at least one event is active.
   * Does not alter the cached active-cue validity window.
   */
  findEmptyWindow(nowMs: number): CueTimeWindow | null {
    this.ensureBuilt()
    const count = this.count
    if (count === 0) {
      return { fromMs: Number.NEGATIVE_INFINITY, untilMs: Number.POSITIVE_INFINITY }
    }

    const upper = upperBound(this.starts, count, nowMs)
    if (upper > 0 && this.prefixMaxEnd[upper - 1] > nowMs) {
      return null
    }

    return {
      fromMs: upper > 0 ? this.prefixMaxEnd[upper - 1] : Number.NEGATIVE_INFINITY,
      untilMs: upper < count ? this.starts[upper] : Number.POSITIVE_INFINITY
    }
  }

  private invalidateActiveWindow(): void {
    this.windowValid = false
    this.validFromMs = 0
    this.validUntilMs = 0
    this.cachedActive = EMPTY_ACTIVE
  }

  private ensureCapacity(needed: number, copyCount: number): void {
    if (needed <= this.starts.length) return
    const nextCapacity = Math.max(needed, this.starts.length * 2, 16)
    const nextStarts = new Int32Array(nextCapacity)
    const nextEnds = new Float64Array(nextCapacity)
    const nextOrigIndices = new Int32Array(nextCapacity)
    const nextPrefixMaxEnd = new Float64Array(nextCapacity)
    if (copyCount > 0) {
      nextStarts.set(this.starts.subarray(0, copyCount))
      nextEnds.set(this.ends.subarray(0, copyCount))
      nextOrigIndices.set(this.origIndices.subarray(0, copyCount))
      nextPrefixMaxEnd.set(this.prefixMaxEnd.subarray(0, copyCount))
    }
    this.starts = nextStarts
    this.ends = nextEnds
    this.origIndices = nextOrigIndices
    this.prefixMaxEnd = nextPrefixMaxEnd
  }

  private fillSequential(from: number, to: number): void {
    const source = this.source
    const starts = this.starts
    const ends = this.ends
    const origIndices = this.origIndices
    const prefixMaxEnd = this.prefixMaxEnd
    let maxEnd = from > 0 ? prefixMaxEnd[from - 1] : Number.NEGATIVE_INFINITY
    for (let i = from; i < to; i++) {
      const s = source[i * 2]
      const d = source[i * 2 + 1]
      const e = d > 0 ? s + d : s
      starts[i] = s
      ends[i] = e
      origIndices[i] = i
      if (e > maxEnd) maxEnd = e
      prefixMaxEnd[i] = maxEnd
    }
  }

  private ensureBuilt(): void {
    if (!this.dirty) return
    this.dirty = false

    const count = this.count
    const source = this.source
    if (this.starts.length < count || (this.starts.length > count * 4 && this.starts.length > 1024)) {
      this.starts = new Int32Array(count)
      this.ends = new Float64Array(count)
      this.origIndices = new Int32Array(count)
      this.prefixMaxEnd = new Float64Array(count)
    }

    let isSorted = true
    let prevStart = source[0]
    for (let i = 1; i < count; i++) {
      const s = source[i * 2]
      if (s < prevStart) {
        isSorted = false
        break
      }
      prevStart = s
    }

    if (isSorted) {
      this.fillSequential(0, count)
      return
    }

    const starts = this.starts
    const ends = this.ends
    const origIndices = this.origIndices
    const prefixMaxEnd = this.prefixMaxEnd

    if (count <= 64) {
      for (let i = 0; i < count; i++) {
        const s = source[i * 2]
        let j = i - 1
        while (j >= 0 && source[origIndices[j] * 2] > s) {
          origIndices[j + 1] = origIndices[j]
          j--
        }
        origIndices[j + 1] = i
      }
    } else {
      // Stable O(N) 8-bit LSD radix sort over signed 32-bit start timestamps.
      let srcKeys = new Uint32Array(count)
      let srcOrder = new Int32Array(count)
      let dstKeys = new Uint32Array(count)
      let dstOrder = new Int32Array(count)
      for (let i = 0; i < count; i++) {
        srcKeys[i] = (source[i * 2] ^ 0x80000000) >>> 0
        srcOrder[i] = i
      }

      const counts = new Int32Array(256)
      for (let shift = 0; shift < 32; shift += 8) {
        counts.fill(0)
        let allSame = true
        const firstBucket = (srcKeys[0] >>> shift) & 0xff
        for (let i = 0; i < count; i++) {
          const b = (srcKeys[i] >>> shift) & 0xff
          counts[b]++
          if (b !== firstBucket) allSame = false
        }
        if (allSame) continue

        let offset = 0
        for (let b = 0; b < 256; b++) {
          const c = counts[b]
          counts[b] = offset
          offset += c
        }
        for (let i = 0; i < count; i++) {
          const k = srcKeys[i]
          const b = (k >>> shift) & 0xff
          const pos = counts[b]++
          dstKeys[pos] = k
          dstOrder[pos] = srcOrder[i]
        }
        const tmpKeys = srcKeys
        srcKeys = dstKeys
        dstKeys = tmpKeys
        const tmpOrder = srcOrder
        srcOrder = dstOrder
        dstOrder = tmpOrder
      }
      origIndices.set(srcOrder)
    }

    let maxEnd = Number.NEGATIVE_INFINITY
    for (let i = 0; i < count; i++) {
      const idx = origIndices[i]
      const s = source[idx * 2]
      const d = source[idx * 2 + 1]
      const e = d > 0 ? s + d : s
      starts[i] = s
      ends[i] = e
      if (e > maxEnd) maxEnd = e
      prefixMaxEnd[i] = maxEnd
    }
  }
}

/** Preserve cue events unless a caller explicitly opts out of active-cue tracking. */
export const resolveCueTracking = (value: boolean | undefined): boolean => value !== false

/**
 * Snap a media time to the integer millisecond libass uses for
 * `Start <= now < Start + Duration`.
 */
export const toLibassTimestampMs = (seconds: number): number => {
  if (!Number.isFinite(seconds)) return 0

  const rawMilliseconds = seconds * 1000
  const nearestMillisecond = Math.round(rawMilliseconds)
  const magnitude = Math.abs(rawMilliseconds) > 1 ? Math.abs(rawMilliseconds) : 1
  const roundOffTolerance = magnitude * Number.EPSILON * 4
  if (Math.abs(rawMilliseconds - nearestMillisecond) <= roundOffTolerance) {
    return nearestMillisecond
  }
  return Math.floor(rawMilliseconds)
}

export const diffActiveCues = (
  previous: ReadonlyMap<number, CueEvent>,
  next: ReadonlyMap<number, CueEvent>
): { entered: CueEvent[]; exited: CueEvent[] } => {
  const entered: CueEvent[] = []
  const exited: CueEvent[] = []

  for (const [index, cue] of next) {
    if (!previous.has(index)) entered.push(cue)
  }
  for (const [index, cue] of previous) {
    if (!next.has(index)) exited.push(cue)
  }

  return { entered, exited }
}

export const classifyPerformanceWarnings = (sample: {
  renderTimeMs?: number
  droppedDelta?: number
  pendingRenders?: number
  maxPendingRenders?: number
}): PerformanceWarning[] => {
  const warnings: PerformanceWarning[] = []
  const renderTimeMs = sample.renderTimeMs
  if (renderTimeMs != null && renderTimeMs > SLOW_FRAME_MS) {
    warnings.push({ kind: 'slow-frame', renderTimeMs })
  }
  const droppedDelta = sample.droppedDelta
  if (droppedDelta != null && droppedDelta > 0) {
    warnings.push({ kind: 'dropped-frames', droppedFrames: droppedDelta })
  }
  const pendingRenders = sample.pendingRenders
  const maxPending = sample.maxPendingRenders ?? 3
  if (pendingRenders != null && pendingRenders >= maxPending) {
    warnings.push({ kind: 'queue-backlog', pendingRenders })
  }
  return warnings
}

const isEncryptedSubtitleContent = (value: unknown): value is EncryptedSubtitleContent => {
  if (value == null || typeof value !== 'object') return false
  if (!('contentKey' in value) || value.contentKey == null || typeof value.contentKey !== 'object') return false
  if (
    !('resourceDigest' in value) ||
    !ArrayBuffer.isView(value.resourceDigest) ||
    value.resourceDigest instanceof DataView
  ) {
    return false
  }
  const encrypted = 'encrypted' in value ? value.encrypted : undefined
  const encryptedChunks = 'encryptedChunks' in value ? value.encryptedChunks : undefined
  const hasEncrypted = encrypted instanceof ArrayBuffer
  const hasChunks = Array.isArray(encryptedChunks) && encryptedChunks.every((chunk) => chunk instanceof ArrayBuffer)
  if (hasEncrypted === hasChunks) return false
  if (encrypted !== undefined && !hasEncrypted) return false
  if (encryptedChunks !== undefined && !hasChunks) return false
  if ('chunkCount' in value && value.chunkCount !== undefined && typeof value.chunkCount !== 'number') return false
  return true
}

export const parsePreloadTrackSource = (input: unknown): PreloadTrackSource => {
  if (isSubtitleBytes(input)) {
    return { kind: 'content', content: input }
  }

  if (input == null || typeof input !== 'object' || !('kind' in input)) {
    throw new Error('Invalid preload track source')
  }

  if (input.kind === 'url' && 'url' in input && typeof input.url === 'string' && input.url.length > 0) {
    return { kind: 'url', url: input.url }
  }
  if (input.kind === 'content' && 'content' in input && isSubtitleBytes(input.content)) {
    return { kind: 'content', content: input.content }
  }
  if (input.kind === 'encrypted' && 'content' in input && isEncryptedSubtitleContent(input.content)) {
    return { kind: 'encrypted', content: input.content }
  }

  throw new Error('Invalid preload track source')
}
