import { describe, expect, test } from 'bun:test'
import { ScratchBuffer, TransferBufferPool } from '../src/ts/buffer-pool'

describe('TransferBufferPool', () => {
  test('recycles and reuses the same ArrayBuffer across ping-pong frames', () => {
    const pool = new TransferBufferPool({ maxBuffers: 2, maxTotalBytes: 8 * 1024 * 1024 })
    const first = pool.acquire(100_000)
    const firstBuf = first.buffer
    expect(first.byteLength).toBe(100_000)
    expect(pool.size).toBe(0)

    expect(pool.release(firstBuf)).toBe(true)
    expect(pool.size).toBe(1)
    expect(pool.totalBytes).toBe(firstBuf.byteLength)

    const second = pool.acquire(80_000)
    expect(second.buffer).toBe(firstBuf)
    expect(second.byteLength).toBe(80_000)
    expect(pool.size).toBe(0)
    expect(pool.totalBytes).toBe(0)
  })

  test('grows when a larger frame arrives and enforces maxBuffers and byte caps', () => {
    const pool = new TransferBufferPool({ maxBuffers: 2, maxTotalBytes: 2 * 1024 * 1024 })
    const small = new ArrayBuffer(256 * 1024)
    const medium = new ArrayBuffer(512 * 1024)
    const large = new ArrayBuffer(1024 * 1024)

    expect(pool.release(small)).toBe(true)
    expect(pool.release(medium)).toBe(true)
    // Pool is full (2/2); releasing a larger buffer evicts the smallest.
    expect(pool.release(large)).toBe(true)
    expect(pool.size).toBe(2)
    expect(pool.totalBytes).toBe(medium.byteLength + large.byteLength)

    // Releasing a smaller buffer when full of larger buffers is rejected.
    expect(pool.release(new ArrayBuffer(128 * 1024))).toBe(false)
    expect(pool.size).toBe(2)

    // Buffers larger than maxTotalBytes are rejected.
    expect(pool.release(new ArrayBuffer(3 * 1024 * 1024))).toBe(false)

    // Acquire picks best-fit (smallest buffer >= minBytes).
    const fit = pool.acquire(400 * 1024)
    expect(fit.buffer).toBe(medium)
    expect(pool.size).toBe(1)
  })

  test('shrinks oversized pooled buffers after a sustained streak of small frames', () => {
    const pool = new TransferBufferPool({ maxBuffers: 2, maxTotalBytes: 32 * 1024 * 1024, shrinkStreak: 3 })
    const huge = new ArrayBuffer(8 * 1024 * 1024)

    // First two small frames reuse the large buffer without reallocating.
    for (let i = 0; i < 2; i++) {
      expect(pool.release(huge)).toBe(true)
      const view = pool.acquire(64 * 1024)
      expect(view.buffer).toBe(huge)
    }

    // On the 3rd consecutive small frame, the oversized buffer is retired.
    expect(pool.release(huge)).toBe(true)
    const shrunk = pool.acquire(64 * 1024)
    expect(shrunk.buffer).not.toBe(huge)
    expect(shrunk.buffer.byteLength).toBeLessThan(512 * 1024)
    expect(pool.size).toBe(0)
  })

  test('ignores detached, duplicate, and invalid buffers and clears cleanly', () => {
    const pool = new TransferBufferPool()
    expect(pool.release(null)).toBe(false)
    expect(pool.release(undefined)).toBe(false)
    expect(pool.release(new ArrayBuffer(0))).toBe(false)

    const buf = new ArrayBuffer(128 * 1024)
    expect(pool.release(buf)).toBe(true)
    expect(pool.release(buf)).toBe(false)
    expect(pool.size).toBe(1)

    // Simulate a detached buffer sitting in the pool.
    const transferable = new ArrayBuffer(128 * 1024)
    expect(pool.release(transferable)).toBe(true)
    structuredClone(transferable, { transfer: [transferable] })
    expect(transferable.byteLength).toBe(0)

    const acquired = pool.acquire(64 * 1024)
    expect(acquired.buffer).toBe(buf)
    expect(pool.size).toBe(0)

    pool.release(buf)
    pool.clear()
    expect(pool.size).toBe(0)
    expect(pool.totalBytes).toBe(0)
  })

  test('fits two full-screen 4K buffers under the default 64 MiB cap', () => {
    const pool = new TransferBufferPool()
    const bytes4k = 3840 * 2160 * 4
    const a = pool.acquire(bytes4k)
    const b = pool.acquire(bytes4k)
    expect(a.buffer.byteLength).toBe(bytes4k)
    expect(b.buffer.byteLength).toBe(bytes4k)
    expect(pool.release(a.buffer)).toBe(true)
    expect(pool.release(b.buffer)).toBe(true)
    expect(pool.size).toBe(2)
    expect(pool.totalBytes).toBe(bytes4k * 2)
  })
})

describe('ScratchBuffer', () => {
  test('reuses backing storage, grows on demand, shrinks after sustained small use, and clears', () => {
    const scratch = new ScratchBuffer({ maxRetainedBytes: 8 * 1024 * 1024, shrinkStreak: 2 })
    const a = scratch.acquire(256 * 1024)
    const b = scratch.acquire(128 * 1024)
    expect(b.buffer).toBe(a.buffer)
    expect(b.byteLength).toBe(128 * 1024)

    const grown = scratch.acquire(4 * 1024 * 1024)
    expect(grown.buffer).not.toBe(a.buffer)
    expect(scratch.byteLength).toBeGreaterThanOrEqual(4 * 1024 * 1024)

    // Sustained small frames shrink back down.
    const small1 = scratch.acquire(64 * 1024)
    expect(small1.buffer).toBe(grown.buffer)
    const small2 = scratch.acquire(64 * 1024)
    expect(small2.buffer).not.toBe(grown.buffer)
    expect(small2.buffer.byteLength).toBeLessThan(512 * 1024)

    // Oversized outlier above maxRetainedBytes is not pinned.
    const outlier = scratch.acquire(10 * 1024 * 1024)
    expect(outlier.byteLength).toBe(10 * 1024 * 1024)
    expect(scratch.byteLength).toBe(0)

    scratch.acquire(128 * 1024)
    expect(scratch.byteLength).toBeGreaterThan(0)
    scratch.clear()
    expect(scratch.byteLength).toBe(0)
  })
})
