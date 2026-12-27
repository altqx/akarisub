import { describe, expect, test } from 'bun:test'
import { createFontReloadScheduler } from '../src/ts/font-reload'

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('createFontReloadScheduler', () => {
  test('flush with nothing pending does not reload', () => {
    let reloads = 0
    const scheduler = createFontReloadScheduler(() => reloads++, { delayMs: 5 })
    scheduler.flush()
    expect(reloads).toBe(0)
  })

  test('coalesces repeated schedules into one reload', async () => {
    let reloads = 0
    const scheduler = createFontReloadScheduler(() => reloads++, { delayMs: 5 })
    scheduler.schedule()
    scheduler.schedule()
    scheduler.schedule()
    expect(reloads).toBe(0)
    await wait(30)
    expect(reloads).toBe(1)
  })

  test('flush runs the pending reload synchronously and cancels the timer', async () => {
    let reloads = 0
    const scheduler = createFontReloadScheduler(() => reloads++, { delayMs: 5 })
    scheduler.schedule()
    scheduler.flush()
    expect(reloads).toBe(1)
    await wait(30)
    expect(reloads).toBe(1)
  })

  test('schedules again after a flush', async () => {
    let reloads = 0
    const scheduler = createFontReloadScheduler(() => reloads++, { delayMs: 5 })
    scheduler.schedule()
    scheduler.flush()
    scheduler.schedule()
    await wait(30)
    expect(reloads).toBe(2)
  })

  test('cancel suppresses a pending reload', async () => {
    let reloads = 0
    const scheduler = createFontReloadScheduler(() => reloads++, { delayMs: 10 })
    scheduler.schedule()
    scheduler.cancel()
    await wait(30)
    expect(reloads).toBe(0)
  })

  test('coalesces multi-wave schedules during an active batch and flushes immediately on idle', async () => {
    let reloads = 0
    let active = 3
    const scheduler = createFontReloadScheduler(() => reloads++, {
      delayMs: 5,
      batchDelayMs: 60,
      isBatchActive: () => active > 0
    })

    // Three waves arriving 25ms apart (< batchDelayMs, > delayMs) should coalesce.
    for (let wave = 0; wave < 3; wave++) {
      scheduler.schedule()
      expect(reloads).toBe(0)
      if (wave < 2) await wait(25)
    }

    // Batch still active: onBatchIdle must not flush yet.
    scheduler.onBatchIdle()
    expect(reloads).toBe(0)

    // Batch drains: onBatchIdle flushes immediately without waiting batchDelayMs.
    active = 0
    scheduler.onBatchIdle()
    expect(reloads).toBe(1)

    // Timer was cancelled so no second reload occurs later.
    await wait(80)
    expect(reloads).toBe(1)
  })

  test('reloads progressively when a batch stalls past batchDelayMs', async () => {
    let reloads = 0
    let active = 1
    const scheduler = createFontReloadScheduler(() => reloads++, {
      delayMs: 5,
      batchDelayMs: 30,
      isBatchActive: () => active > 0
    })

    scheduler.schedule()
    expect(reloads).toBe(0)
    await wait(55)
    expect(reloads).toBe(1)

    // When the stalled fetch later finishes with no new writes, onBatchIdle is a no-op.
    active = 0
    scheduler.onBatchIdle()
    expect(reloads).toBe(1)
  })

  test('switches back to short delayMs once a batch is no longer active', async () => {
    let reloads = 0
    let active = 1
    const scheduler = createFontReloadScheduler(() => reloads++, {
      delayMs: 8,
      batchDelayMs: 120,
      isBatchActive: () => active > 0
    })

    scheduler.schedule()
    active = 0
    // A standalone write after the batch ends should not wait batchDelayMs.
    scheduler.schedule()
    await wait(35)
    expect(reloads).toBe(1)
  })
})
