import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { fetchBoundedAsset } from '../src/ts/asset-loader'
import { MAX_CONCURRENT_FONT_FETCHES, createFontAcquisition } from '../src/ts/font-acquisition'
import { createStartupPrefetchPlan } from '../src/ts/startup-prefetch'
import { withGlobals } from './helpers/media-mocks'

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
      admitFontBytes: (bytes) => bytes.byteLength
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
      admitFontBytes: (bytes) => {
        admissions++
        return bytes.byteLength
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
      admitFontBytes: (bytes) => {
        admittedUrls.push(`size:${bytes.byteLength}`)
        return bytes.byteLength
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
      admitFontBytes: (bytes) => bytes.byteLength,
      onError: (err) => errors.push(err)
    })

    const first = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/f1.woff2', true, r))
    const second = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/f2.woff2', true, r))
    expect(first).toBe(true)
    expect(second).toBe(false)
    expect(acq.runtimeBytes).toBe(80)
    expect(errors.length).toBe(1)
  })

  test('never caches failed font URL fetches so a retry after transient offline error succeeds', async () => {
    let attempts = 0
    const acq = createFontAcquisition({
      fetchFont: async () => {
        attempts++
        if (attempts === 1) throw new TypeError('offline')
        return new Uint8Array(64)
      },
      admitFontBytes: (bytes) => bytes.byteLength,
      onError: () => {}
    })

    const first = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/flaky.woff2', true, r))
    expect(first).toBe(false)
    expect(acq.hasLoadedUrl('https://cdn.example/flaky.woff2')).toBe(false)

    // Subsequent retry (or track switch) re-fetches and succeeds
    const second = await new Promise<boolean>((r) => acq.fetch('https://cdn.example/flaky.woff2', true, r))
    expect(second).toBe(true)
    expect(attempts).toBe(2)
    expect(acq.hasLoadedUrl('https://cdn.example/flaky.woff2')).toBe(true)

    // Rejected admission must also not be cached as loaded
    let rejectAttempts = 0
    const acq2 = createFontAcquisition({
      fetchFont: async () => {
        rejectAttempts++
        return new Uint8Array(32)
      },
      admitFontBytes: (bytes) => (rejectAttempts > 1 ? bytes.byteLength : 0),
      onError: () => {}
    })
    const bad = await new Promise<boolean>((r) => acq2.fetch('https://cdn.example/bad.woff2', true, r))
    expect(bad).toBe(false)
    expect(acq2.hasLoadedUrl('https://cdn.example/bad.woff2')).toBe(false)
    const recovered = await new Promise<boolean>((r) => acq2.fetch('https://cdn.example/bad.woff2', true, r))
    expect(recovered).toBe(true)
    expect(rejectAttempts).toBe(2)
  })

  test('supports data: and blob: font URLs cleanly with deduplication', async () => {
    const fontBytes = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])
    const dataUrl = `data:font/woff2;base64,${Buffer.from(fontBytes).toString('base64')}`
    const blobUrl = URL.createObjectURL(new Blob([fontBytes], { type: 'font/woff2' }))
    const admitted: Uint8Array[] = []
    let fetchCount = 0

    try {
      const acq = createFontAcquisition({
        fetchFont: async (url, signal) => {
          fetchCount++
          return fetchBoundedAsset(url, { maxBytes: 1024, timeoutMs: 1000, signal })
        },
        admitFontBytes: (bytes) => {
          admitted.push(bytes)
          return bytes.byteLength
        }
      })

      const [d1, d2, b1, b2] = await Promise.all([
        new Promise<boolean>((r) => acq.fetch(dataUrl, true, r)),
        new Promise<boolean>((r) => acq.fetch(dataUrl, true, r)),
        new Promise<boolean>((r) => acq.fetch(blobUrl, true, r)),
        new Promise<boolean>((r) => acq.fetch(blobUrl, true, r))
      ])

      expect([d1, d2, b1, b2]).toEqual([true, true, true, true])
      expect(fetchCount).toBe(2)
      expect(admitted).toEqual([fontBytes, fontBytes])
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  })
})

describe('createStartupPrefetchPlan', () => {
  test('aborts all in-flight fallbackFonts, attachedFonts, and subUrl immediately on WASM failure or destroy', async () => {
    const fontSignals: AbortSignal[] = []
    let subAborted = false
    const subController = new AbortController()

    const plan = createStartupPrefetchPlan({
      fallbackFonts: [{ fontKey: 'liberation sans', identity: 'liberation sans#0', src: 'https://cdn.example/fb.woff2' }],
      attachedFonts: ['https://cdn.example/attached.woff2', 'https://cdn.example/fb.woff2'],
      subUrl: 'https://cdn.example/ep1.ass',
      hasInlineSubContent: false,
      hasEncryptedSubContent: false,
      fetchFont: (_url, signal) => {
        fontSignals.push(signal)
        return new Promise<Uint8Array>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        })
      },
      fetchSubtitleUrl: () =>
        new Promise((_resolve, reject) => {
          subController.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
      abortSubtitleUrl: () => {
        subAborted = true
        subController.abort()
      }
    })

    // Shared URL between fallbackFonts and attachedFonts is deduplicated (2 unique font URLs)
    expect(fontSignals.length).toBe(2)
    expect(plan.subUrl).not.toBeNull()
    expect(plan.signal.aborted).toBe(false)

    // Simulate loadWasm() failure or mid-init destroy()
    plan.abort()

    expect(plan.signal.aborted).toBe(true)
    expect(fontSignals.every((s) => s.aborted)).toBe(true)
    expect(subAborted).toBe(true)

    // All prefetched promises settle cleanly without unhandled rejections
    const [fbRes, attRes, subRes] = await Promise.all([
      plan.fallbackFonts[0].fetchPromise!,
      plan.attachedFonts[0].fetchPromise!,
      plan.subUrl!
    ])
    expect(fbRes.ok).toBe(false)
    expect(attRes.ok).toBe(false)
    expect(subRes.ok).toBe(false)
  })

  test('starts zero subtitle fetches when subContent or encryptedSubContent is provided', () => {
    let subFetches = 0

    const inlinePlan = createStartupPrefetchPlan({
      fallbackFonts: [],
      attachedFonts: [],
      subUrl: 'https://cdn.example/ignored.ass',
      hasInlineSubContent: true,
      hasEncryptedSubContent: false,
      fetchFont: async () => new Uint8Array(0),
      fetchSubtitleUrl: async () => {
        subFetches++
        return { content: '', emittedPartialReady: false }
      }
    })
    expect(inlinePlan.subUrl).toBeNull()

    const encryptedPlan = createStartupPrefetchPlan({
      fallbackFonts: [],
      attachedFonts: [],
      subUrl: 'https://cdn.example/ignored.ass',
      hasInlineSubContent: false,
      hasEncryptedSubContent: true,
      fetchFont: async () => new Uint8Array(0),
      fetchSubtitleUrl: async () => {
        subFetches++
        return { content: '', emittedPartialReady: false }
      }
    })
    expect(encryptedPlan.subUrl).toBeNull()
    expect(subFetches).toBe(0)
  })

  test('propagates subUrl 404 or timeout errors cleanly without unhandled rejections', async () => {
    const plan = createStartupPrefetchPlan({
      fallbackFonts: [],
      attachedFonts: [],
      subUrl: 'https://cdn.example/missing.ass',
      hasInlineSubContent: false,
      hasEncryptedSubContent: false,
      fetchFont: async () => new Uint8Array(0),
      fetchSubtitleUrl: async () => {
        throw new Error('Subtitle request failed with HTTP 404')
      }
    })

    // Allow microtasks to run before awaiting (verifies no unhandled rejection while WASM is loading)
    await sleep(5)
    const result = await plan.subUrl!
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect((result.error as Error).message).toBe('Subtitle request failed with HTTP 404')
    }
  })
})

describe('AkariSub local font handling', () => {
  const invokeGetLocalFont = async (
    navigatorStub: unknown,
    fontName = 'Missing Font'
  ): Promise<{ reply: { target: string; data: any } | null; sendLocalFontCalls: string[]; warnings: unknown[][] }> => {
    const sendLocalFontCalls: string[] = []
    const warnings: unknown[][] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      return await withGlobals({ navigator: navigatorStub }, () =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('localFontResult was never sent')), 500)
          const instance: any = {
            _destroyed: false,
            _replyLocalFontFailure: (AkariSub.prototype as any)._replyLocalFontFailure,
            _sendLocalFont: (font: string) => {
              sendLocalFontCalls.push(font)
              clearTimeout(timer)
              resolve({ reply: null, sendLocalFontCalls, warnings })
            },
            sendMessage: async (target: string, data: any) => {
              clearTimeout(timer)
              resolve({ reply: { target, data }, sendLocalFontCalls, warnings })
            }
          }
          ;(AkariSub.prototype as any)._getLocalFont.call(instance, { font: fontName })
        })
      )
    } finally {
      console.warn = origWarn
    }
  }

  test.each([
    {
      label: 'permission is prompt',
      navigatorStub: { permissions: { query: async () => ({ state: 'prompt' }) } },
      expectWarn: false
    },
    {
      label: 'permissions.query rejects',
      navigatorStub: { permissions: { query: async () => Promise.reject(new TypeError('Unsupported permission')) } },
      expectWarn: true
    },
    {
      label: 'permissions.query throws synchronously',
      navigatorStub: {
        permissions: {
          query: () => {
            throw new TypeError('Sync error')
          }
        }
      },
      expectWarn: true
    },
    {
      label: 'navigator.permissions.query is unavailable',
      navigatorStub: {},
      expectWarn: false
    }
  ])(
    'replies localFontResult success:false without calling _sendLocalFont when $label',
    async ({ navigatorStub, expectWarn }) => {
      const { reply, sendLocalFontCalls, warnings } = await invokeGetLocalFont(navigatorStub)
      expect(sendLocalFontCalls).toEqual([])
      expect(reply).toEqual({ target: 'localFontResult', data: { font: 'Missing Font', success: false } })
      expect(warnings).toHaveLength(expectWarn ? 1 : 0)
    }
  )

  test('dispatches _sendLocalFont when permission is granted', async () => {
    const { reply, sendLocalFontCalls, warnings } = await invokeGetLocalFont({
      permissions: { query: async () => ({ state: 'granted' }) }
    })
    expect(sendLocalFontCalls).toEqual(['Missing Font'])
    expect(reply).toBeNull()
    expect(warnings).toEqual([])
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
