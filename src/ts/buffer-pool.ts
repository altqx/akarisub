export const DEFAULT_MAX_POOLED_BUFFERS = 3
export const DEFAULT_MAX_POOL_BYTES = 64 * 1024 * 1024
export const DEFAULT_SHRINK_STREAK = 60
export const DEFAULT_MAX_SCRATCH_BYTES = 40 * 1024 * 1024

const PAGE_ALIGN_BYTES = 64 * 1024
const MAX_GROWTH_HEADROOM_BYTES = 2 * 1024 * 1024
const EXACT_ALLOC_THRESHOLD_BYTES = 24 * 1024 * 1024
const SHRINK_MIN_BYTES = 1024 * 1024

function alignBufferSize(minBytes: number, maxCap: number): number {
  if (minBytes <= 0) return 0
  if (minBytes >= EXACT_ALLOC_THRESHOLD_BYTES) return minBytes
  const headroom = Math.min(Math.ceil(minBytes * 0.25), MAX_GROWTH_HEADROOM_BYTES)
  const target = Math.ceil((minBytes + headroom) / PAGE_ALIGN_BYTES) * PAGE_ALIGN_BYTES
  return Math.min(maxCap > 0 ? Math.max(minBytes, maxCap) : target, target)
}

export interface TransferBufferPoolOptions {
  maxBuffers?: number
  maxTotalBytes?: number
  shrinkStreak?: number
}

/**
 * Bounded pool of transferable ArrayBuffers returned from the main thread to
 * the worker so steady-state frames reuse physical pages instead of triggering
 * OS zero-fill page faults on every allocation.
 */
export class TransferBufferPool {
  private readonly _pool: ArrayBuffer[] = []
  private readonly _maxBuffers: number
  private readonly _maxTotalBytes: number
  private readonly _shrinkStreakLimit: number
  private _totalBytes = 0
  private _shrinkStreak = 0

  constructor(options: TransferBufferPoolOptions = {}) {
    this._maxBuffers = Math.max(1, options.maxBuffers ?? DEFAULT_MAX_POOLED_BUFFERS)
    this._maxTotalBytes = Math.max(PAGE_ALIGN_BYTES, options.maxTotalBytes ?? DEFAULT_MAX_POOL_BYTES)
    this._shrinkStreakLimit = Math.max(1, options.shrinkStreak ?? DEFAULT_SHRINK_STREAK)
  }

  get size(): number {
    return this._pool.length
  }

  get totalBytes(): number {
    return this._totalBytes
  }

  acquire(minBytes: number): Uint8ClampedArray<ArrayBuffer> {
    if (minBytes <= 0) return new Uint8ClampedArray(0)

    let bestIndex = -1
    let bestSize = Infinity
    for (let i = this._pool.length - 1; i >= 0; i--) {
      const buf = this._pool[i]
      const len = buf.byteLength
      if (len === 0) {
        // Detached buffer (should not happen, but purge defensively).
        this._pool.splice(i, 1)
        continue
      }
      if (len >= minBytes && len < bestSize) {
        bestSize = len
        bestIndex = i
      }
    }

    if (bestIndex >= 0) {
      const buf = this._pool[bestIndex]
      const len = buf.byteLength
      if (len > SHRINK_MIN_BYTES && len > minBytes * 4) {
        this._shrinkStreak++
        if (this._shrinkStreak >= this._shrinkStreakLimit) {
          this._shrinkStreak = 0
          // Drop oversized pooled buffers and allocate a right-sized replacement.
          this._pool.splice(bestIndex, 1)
          this._totalBytes = Math.max(0, this._totalBytes - len)
          this._evictOversized(minBytes)
          const allocBytes = alignBufferSize(minBytes, this._maxTotalBytes)
          return new Uint8ClampedArray(new ArrayBuffer(allocBytes), 0, minBytes)
        }
      } else {
        this._shrinkStreak = 0
      }

      this._pool.splice(bestIndex, 1)
      this._totalBytes = Math.max(0, this._totalBytes - len)
      return new Uint8ClampedArray(buf, 0, minBytes)
    }

    this._shrinkStreak = 0
    const allocBytes = alignBufferSize(minBytes, this._maxTotalBytes)
    return new Uint8ClampedArray(new ArrayBuffer(allocBytes), 0, minBytes)
  }

  release(buffer: ArrayBuffer | null | undefined): boolean {
    if (!(buffer instanceof ArrayBuffer)) return false
    const len = buffer.byteLength
    if (len === 0 || len > this._maxTotalBytes) return false
    if (this._pool.includes(buffer)) return false

    // If the pool is already full of buffers at least as large as the incoming
    // one and total bytes would stay within budget only by evicting a larger
    // buffer, keep the larger reusable buffers.
    while (this._pool.length >= this._maxBuffers || this._totalBytes + len > this._maxTotalBytes) {
      let smallestIndex = -1
      let smallestSize = Infinity
      for (let i = 0; i < this._pool.length; i++) {
        const size = this._pool[i].byteLength
        if (size < smallestSize) {
          smallestSize = size
          smallestIndex = i
        }
      }
      if (smallestIndex < 0) return false
      if (this._pool.length >= this._maxBuffers && smallestSize >= len && this._totalBytes <= this._maxTotalBytes) {
        return false
      }
      const evicted = this._pool.splice(smallestIndex, 1)[0]
      this._totalBytes = Math.max(0, this._totalBytes - evicted.byteLength)
    }

    this._pool.push(buffer)
    this._totalBytes += len
    return true
  }

  clear(): void {
    this._pool.length = 0
    this._totalBytes = 0
    this._shrinkStreak = 0
  }

  private _evictOversized(minBytes: number): void {
    for (let i = this._pool.length - 1; i >= 0; i--) {
      const len = this._pool[i].byteLength
      if (len > SHRINK_MIN_BYTES && len > minBytes * 4) {
        this._pool.splice(i, 1)
        this._totalBytes = Math.max(0, this._totalBytes - len)
      }
    }
  }
}

export interface ScratchBufferOptions {
  maxRetainedBytes?: number
  shrinkStreak?: number
}

/**
 * Reusable worker-local non-shared Uint8ClampedArray scratch buffer for
 * prepared snapshots and `-mt` SharedArrayBuffer -> ImageData copies.
 */
export class ScratchBuffer {
  private _buffer: Uint8ClampedArray<ArrayBuffer> | null = null
  private readonly _maxRetainedBytes: number
  private readonly _shrinkStreakLimit: number
  private _shrinkStreak = 0

  constructor(options: ScratchBufferOptions = {}) {
    this._maxRetainedBytes = Math.max(PAGE_ALIGN_BYTES, options.maxRetainedBytes ?? DEFAULT_MAX_SCRATCH_BYTES)
    this._shrinkStreakLimit = Math.max(1, options.shrinkStreak ?? DEFAULT_SHRINK_STREAK)
  }

  get byteLength(): number {
    return this._buffer?.byteLength ?? 0
  }

  acquire(minBytes: number): Uint8ClampedArray<ArrayBuffer> {
    if (minBytes <= 0) return new Uint8ClampedArray(0)

    const current = this._buffer
    if (current && current.buffer.byteLength > 0 && current.byteLength >= minBytes) {
      if (current.byteLength > SHRINK_MIN_BYTES && current.byteLength > minBytes * 4) {
        this._shrinkStreak++
        if (this._shrinkStreak >= this._shrinkStreakLimit) {
          this._shrinkStreak = 0
          const allocBytes = alignBufferSize(minBytes, this._maxRetainedBytes)
          const next = new Uint8ClampedArray(new ArrayBuffer(allocBytes))
          this._buffer = allocBytes <= this._maxRetainedBytes ? next : null
          return next.byteLength === minBytes ? next : next.subarray(0, minBytes)
        }
      } else {
        this._shrinkStreak = 0
      }
      return current.byteLength === minBytes ? current : current.subarray(0, minBytes)
    }

    this._shrinkStreak = 0
    const allocBytes = alignBufferSize(minBytes, this._maxRetainedBytes)
    const next = new Uint8ClampedArray(new ArrayBuffer(allocBytes))
    this._buffer = allocBytes <= this._maxRetainedBytes ? next : null
    return next.byteLength === minBytes ? next : next.subarray(0, minBytes)
  }

  clear(): void {
    this._buffer = null
    this._shrinkStreak = 0
  }
}
