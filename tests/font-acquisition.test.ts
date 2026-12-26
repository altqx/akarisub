import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { MAX_CONCURRENT_FONT_FETCHES, createFontAcquisition } from '../src/ts/font-acquisition'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('createFontAcquisition', () => {
  test('defaults concurrency to 16 for HTTP/2 & HTTP/3 multiplexing', async () => {
    expect(MAX_CONCURRENT_FONT_FETCHES).toBe(16)

    let peakConcurrent = 0
    let current = 0
    const acq = createFontAcquisition({
      fetchFont: async (_url, _signal) => {
        current++
        peakConcurrent = Math.max(peakConcurrent, current)
        await sleep(15)
        current--
        return new Uint8Array(64)
      },
      admitFont: () => true
    })

    const results = await Promise.all(
      Array.from(
        { length: 32 },
        (_, i) => new Promise<boolean>((resolve) => acq.fetch(`https://cdn.example/slice-${i}.woff2`, true, resolve))
      )
    )

    expect(results.every(Boolean)).toBe(true)
    expect(peakConcurrent).toBe(16)
  })

  test('deduplicates in-flight and completed font URLs across aliased families', async () => {
    let fetches = 0
    let admissions = 0

    const acq = createFontAcquisition({
      fetchFont: async () => {
        fetches++
        await sleep(10)
        return new Uint8Array(128)
      },
      admitFont: () => {
        admissions++
        return true
      }
    })

    // 20 aliased families requesting the exact same URL simultaneously
    const firstWave = await Promise.all(
      Array.from(
        { length: 20 },
        () => new Promise<boolean>((resolve) => acq.fetch('https://cdn.example/noto.woff2', true, resolve))
      )
    )
    expect(firstWave).toEqual(Array(20).fill(true))
    expect(fetches).toBe(1)
    expect(admissions).toBe(1)

    // Switching tracks and requesting the same already-admitted URL requires 0 fetches
    acq.reset()
    let syncSettled = false
    acq.fetch('https://cdn.example/noto.woff2', true, (ok) => {
      syncSettled = ok
    })
    expect(syncSettled).toBe(true)
    expect(fetches).toBe(1)
    expect(admissions).toBe(1)
  })

  test('aborts stale in-flight fetches on reset and prevents stale WASM/MEMFS admissions', async () => {
    const signals: AbortSignal[] = []
    const admittedUrls: string[] = []
    const resolvers = new Map<string, (bytes: Uint8Array) => void>()

    const acq = createFontAcquisition({
      maxConcurrent: 2,
      fetchFont: (url, signal) => {
        signals.push(signal)
        return new Promise<Uint8Array>((resolve) => {
          // Deliberately ignore signal to also verify generation check even on late resolution
          resolvers.set(url, resolve)
        })
      },
      admitFont: (bytes) => {
        admittedUrls.push(`size:${bytes.byteLength}`)
        return true
      },
      onError: () => {}
    })

    const track1Settled: boolean[] = []
    acq.fetch('https://cdn.example/t1-a.woff2', true, (ok) => track1Settled.push(ok))
    acq.fetch('https://cdn.example/t1-b.woff2', true, (ok) => track1Settled.push(ok))
    acq.fetch('https://cdn.example/t1-c.woff2', true, (ok) => track1Settled.push(ok)) // queued

    expect(signals.length).toBe(2)
    expect(signals[0].aborted).toBe(false)
    expect(acq.activeFetches).toBe(2)

    // Track switch!
    acq.reset()
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(true)
    expect(track1Settled).toEqual([false, false, false])
    // Concurrency slots are immediately freed for track 2
    expect(acq.activeFetches).toBe(0)

    // Track 2 starts immediately without waiting for slow track 1 fetches
    let track2Ok = false
    acq.fetch('https://cdn.example/t2-a.woff2', true, (ok) => {
      track2Ok = ok
    })
    expect(resolvers.has('https://cdn.example/t2-a.woff2')).toBe(true)

    // Even if stale track 1 fetches resolve late, they MUST NOT be admitted or consume runtime bytes
    resolvers.get('https://cdn.example/t1-a.woff2')!(new Uint8Array(1000))
    resolvers.get('https://cdn.example/t1-b.woff2')!(new Uint8Array(2000))
    resolvers.get('https://cdn.example/t2-a.woff2')!(new Uint8Array(333))
    await sleep(5)

    expect(track2Ok).toBe(true)
    expect(admittedUrls).toEqual(['size:333'])
    expect(acq.runtimeBytes).toBe(333)
    expect(acq.hasLoadedUrl('https://cdn.example/t1-a.woff2')).toBe(false)
    expect(acq.hasLoadedUrl('https://cdn.example/t2-a.woff2')).toBe(true)
  })

  test('enforces runtime font byte budget and settles waiters cleanly', async () => {
    const errors: unknown[] = []
    const acq = createFontAcquisition({
      maxRuntimeBytes: 100,
      fetchFont: async () => new Uint8Array(80),
      admitFont: () => true,
      onError: (err) => errors.push(err)
    })

    const first = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/f1.woff2', true, r))
    const second = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/f2.woff2', true, r))
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(acq.runtimeBytes).toBe(80)
    expect(errors.length).toBe(1)
  })
})

describe('AkariSub local font handling', () => {
  const invokeGetLocalFont = async (
    navigatorStub: unknown,
    fontName = 'Missing Font'
  ): Promise<{ target: string; data: any }> => {
    const originalNavigator = (globalThis as any).navigator
    ;(globalThis as any).navigator = navigatorStub
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('localFontResult was never sent')), 500)
        const instance: any = {
          _destroyed: false,
          _replyLocalFontFailure: (AkariSub.prototype as any)._replyLocalFontFailure,
          _sendLocalFont: (AkariSub.prototype as any)._sendLocalFont,
          sendMessage: async (target: string, data: any) => {
            clearTimeout(timer)
            resolve({ target, data })
          }
        }
        ;(AkariSub.prototype as any)._getLocalFont.call(instance, { font: fontName })
      })
    } finally {
      ;(globalThis as any).navigator = originalNavigator
    }
  }

  test('replies localFontResult success:false immediately when permission is prompt', async () => {
    const reply = await invokeGetLocalFont({
      permissions: { query: async () => ({ state: 'prompt' }) }
    })
    expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
  })

  test('replies localFontResult success:false immediately when permission is denied', async () => {
    const reply = await invokeGetLocalFont({
      permissions: { query: async () => ({ state: 'denied' }) }
    })
    expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
  })

  test('replies localFontResult success:false immediately when permissions.query rejects', async () => {
    const origWarn = console.warn
    console.warn = () => {}
    try {
      const reply = await invokeGetLocalFont({
        permissions: { query: async () => Promise.reject(new TypeError('Unsupported permission')) }
      })
      expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
    } finally {
      console.warn = origWarn
    }
  })

  test('replies localFontResult success:false immediately when permissions.query throws synchronously', async () => {
    const origWarn = console.warn
    console.warn = () => {}
    try {
      const reply = await invokeGetLocalFont({
        permissions: {
          query: () => {
            throw new TypeError('Sync error')
          }
        }
      })
      expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
    } finally {
      console.warn = origWarn
    }
  })

  test('replies localFontResult success:false immediately when navigator.permissions.query is unavailable', async () => {
    const reply = await invokeGetLocalFont({})
    expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
  })

  test('_sendLocalFont transfers freshly allocated ArrayBuffer via Transferable while public addFont does not', async () => {
    const rawBuffer = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer
    const workerCalls: Array<{ options: any }> = []
    const sentMessages: Array<{ target: string; data: any }> = []

    const instance: any = {
      _destroyed: false,
      _workerReady: true,
      _loaded: Promise.resolve(),
      _destroyedSignal: new Promise(() => {}),
      _nextFontRequestId: 1,
      _bumpRenderEpoch: () => {},
      _syncVideoClock: () => {},
      _addFontInternal: (AkariSub.prototype as any)._addFontInternal,
      addFont: (AkariSub.prototype as any).addFont,
      _getLocalFontIndex: async () =>
        new Map([
          [
            'noto sans',
            {
              blob: async () => ({ arrayBuffer: async () => rawBuffer })
            }
          ]
        ]),
      _fetchFromWorker: async (options: any) => {
        workerCalls.push({ options })
        return { success: true }
      },
      sendMessage: async (target: string, data: any) => {
        sentMessages.push({ target, data })
      }
    }

    await (AkariSub.prototype as any)._sendLocalFont.call(instance, 'noto sans')
    expect(workerCalls.length).toBe(1)
    expect(workerCalls[0].options.target).toBe('addFont')
    expect(workerCalls[0].options.transferable).toEqual([rawBuffer])
    expect(sentMessages).toEqual([{ target: 'localFontResult', data: { font: 'noto sans', success: true } }])

    // Public addFont must NOT transfer caller-owned buffer
    const callerBytes = new Uint8Array([9, 8, 7, 6])
    await instance.addFont(callerBytes)
    expect(workerCalls.length).toBe(2)
    expect(workerCalls[1].options.transferable).toBeUndefined()
  })
})
