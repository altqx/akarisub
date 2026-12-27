import { describe, expect, test } from 'bun:test'
import { fetchBoundedAsset, MAX_SUBTITLE_BYTES } from '../src/ts/asset-loader'
import { TransferBufferPool } from '../src/ts/buffer-pool'
import { webgpuCanvasConfiguration } from '../src/ts/color-space'
import { GPURecovery } from '../src/ts/gpu-recovery'
import { PreparedPresentation } from '../src/ts/prepared-presentation'
import { parseStreamingTrackOptions } from '../src/ts/streaming'
import { encodedLength } from '../src/ts/subtitle-budget'
import { estimateRefreshIntervalMs } from '../src/ts/timing'
import { TrackLifecycle, type TrackLoader } from '../src/ts/track-lifecycle'
import { collectUnicodeScripts } from '../src/ts/unicode-scripts'
import { fixPlayRes, getVideoPosition, parseAss } from '../src/ts/utils'
import AkariSub from '../src/ts/akarisub'

const streamFromChunks = (chunks: Uint8Array[], tailError?: Error): ReadableStream<Uint8Array> => {
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
        return
      }
      if (tailError) controller.error(tailError)
      else controller.close()
    }
  })
}

const createTrackLoader = (overrides: Partial<TrackLoader> = {}): TrackLoader => ({
  load: async () => ({ content: new Uint8Array(), emittedPartialReady: false }),
  decrypt: async () => new Uint8Array(),
  prepare: (content) => (typeof content === 'string' ? content : content instanceof Uint8Array ? content : new Uint8Array(content)),
  scanFonts: () => {},
  waitFonts: async () => {},
  flushFonts: () => {},
  changed: () => {},
  protect: () => {},
  install: () => {},
  partial: () => false,
  removePartial: () => {},
  ...overrides
})

describe('Audit bug fixes regressions', () => {
  test('B-098: TrackLifecycle.setUrl keeps encrypted-track protection active until load succeeds', async () => {
    let protectedState = true
    let resolveLoad!: (res: { content: Uint8Array; emittedPartialReady: boolean }) => void
    const loadPromise = new Promise<{ content: Uint8Array; emittedPartialReady: boolean }>((resolve) => {
      resolveLoad = resolve
    })

    const lifecycle = new TrackLifecycle(
      createTrackLoader({
        load: () => loadPromise,
        protect: (flag) => {
          protectedState = flag
        },
        install: (_content, encrypted) => {
          protectedState = encrypted
        }
      })
    )

    const pending = lifecycle.setUrl('https://example.invalid/slow.ass')
    await Promise.resolve()
    // Must remain protected while the replacement URL is still in flight
    expect(protectedState).toBe(true)

    resolveLoad({
      content: new TextEncoder().encode('[Script Info]\nTitle: plain\n'),
      emittedPartialReady: false
    })
    await pending
    expect(protectedState).toBe(false)
  })

  test('B-099: TrackLifecycle.preload does not scanFonts on decrypted encrypted-track bytes', async () => {
    let scanned = 0
    const lifecycle = new TrackLifecycle(
      createTrackLoader({
        decrypt: async () => new TextEncoder().encode('[Script Info]\n[V4+ Styles]\nStyle: Default,SecretFont,20\n'),
        scanFonts: () => {
          scanned++
        }
      })
    )

    const id = await lifecycle.preload({
      kind: 'encrypted',
      content: { encrypted: new ArrayBuffer(16), contentKey: 'k' } as any
    })
    expect(id).toBeGreaterThan(0)
    expect(scanned).toBe(0)
  })

  test('B-091/B-119: fetchBoundedAsset refuses to splice mutated bytes on clean retry after onChunk emitted bytes', async () => {
    const v1 = new Uint8Array(800).fill(1)
    const v2 = new Uint8Array(800).fill(2)
    let getCount = 0
    const emitted: Uint8Array[] = []

    await expect(
      fetchBoundedAsset('https://cdn.example/mutating.ass', {
        maxBytes: 4096,
        timeoutMs: 1000,
        collectBytes: false,
        onChunk: (chunk) => {
          emitted.push(chunk.slice())
        },
        fetchImpl: (async (_input, init) => {
          const range = new Headers(init?.headers).get('range')
          if (!range) {
            getCount++
            if (getCount === 1) {
              return new Response(streamFromChunks([v1.subarray(0, 400)], new TypeError('drop')), {
                status: 200,
                headers: { 'content-length': '800', 'accept-ranges': 'bytes', etag: '"v1"' }
              })
            }
            return new Response(streamFromChunks([v2]), {
              status: 200,
              headers: { 'content-length': '800', 'accept-ranges': 'bytes', etag: '"v2"' }
            })
          }
          return new Response(streamFromChunks([v2.subarray(400)]), {
            status: 206,
            headers: {
              'content-length': '400',
              'content-range': 'bytes 400-799/800',
              etag: '"v2"'
            }
          })
        }) as typeof fetch
      })
    ).rejects.toThrow(/changed during/)

    expect(emitted.length).toBeGreaterThan(0)
    expect(emitted.every((chunk) => chunk.every((b) => b === 1))).toBe(true)
  })

  test('fetchBoundedAsset resumes unchanged onChunk download via clean GET + prefix check when 206 omits validators', async () => {
    const file = new Uint8Array(800)
    for (let i = 0; i < file.length; i++) file[i] = (i * 31 + 7) & 0xff
    const emitted: Uint8Array[] = []
    let getCount = 0

    await fetchBoundedAsset('https://cdn.example/omit-validator.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      collectBytes: false,
      onChunk: (chunk) => {
        emitted.push(chunk.slice())
      },
      fetchImpl: (async (_input, init) => {
        const range = new Headers(init?.headers).get('range')
        if (!range) {
          getCount++
          if (getCount === 1) {
            return new Response(streamFromChunks([file.subarray(0, 400)], new TypeError('drop')), {
              status: 200,
              headers: {
                'content-length': '800',
                'accept-ranges': 'bytes',
                etag: '"v1"',
                'last-modified': 'Mon, 01 Jan 2024 00:00:00 GMT'
              }
            })
          }
          return new Response(streamFromChunks([file]), {
            status: 200,
            headers: { 'content-length': '800' }
          })
        }
        // CDN 206 omits ETag and Last-Modified — unverifiable, not an explicit conflict
        return new Response(streamFromChunks([file.subarray(400)]), {
          status: 206,
          headers: {
            'content-length': '400',
            'content-range': 'bytes 400-799/800'
          }
        })
      }) as typeof fetch
    })

    const combined = new Uint8Array(emitted.reduce((n, c) => n + c.byteLength, 0))
    let off = 0
    for (const c of emitted) {
      combined.set(c, off)
      off += c.byteLength
    }
    expect(getCount).toBe(2)
    expect(combined).toEqual(file)
  })

  test('fixPlayRes scales leading-dot decimal coordinates in vector clips (e.g. m .5 6)', () => {
    const ass = [
      '[Script Info]',
      'PlayResX: 640',
      'PlayResY: 360',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\pos(1920,1080)\\clip(m .5 6 l -.5 12)}Hi'
    ].join('\n')
    const fixed = fixPlayRes(ass)
    expect(fixed).toContain('\\clip(m 0.17 2 l -0.17 4)')
  })

  test('B-003: _getSubtitleTransfers never transfers a sliced Uint8Array backing ArrayBuffer', () => {
    const shared = new ArrayBuffer(64)
    const slice = new Uint8Array(shared, 8, 16)
    const transfers = (AkariSub as any)._getSubtitleTransfers(slice)
    expect(transfers).toEqual([])

    const owned = new ArrayBuffer(32)
    expect((AkariSub as any)._getSubtitleTransfers(owned)).toEqual([owned])
  })

  test('B-050: fixPlayRes preserves coordinates when PlayResX or PlayResY is 0', () => {
    const ass = [
      '[Script Info]',
      'PlayResX: 0',
      'PlayResY: 0',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize',
      'Style: Default,Arial,24',
      '[Events]',
      'Format: Layer, Start, End, Style, Text',
      'Dialogue: 0,0:00:00.00,0:00:05.00,Default,{\\pos(100,200)}Hello'
    ].join('\n')
    const fixed = fixPlayRes(ass, 1920, 1080)
    expect(fixed).not.toContain('\\pos(0,0)')
    expect(fixed).not.toContain('Arial,0')
  })

  test('B-052 & B-053: getVideoPosition handles 0x0 video without NaN and parseAss handles UTF-8 BOM', () => {
    const pos = getVideoPosition(1280, 720, 0, 0)
    expect(Number.isNaN(pos.height)).toBe(false)
    expect(Number.isNaN(pos.y)).toBe(false)

    const bomAss = '\uFEFF[Script Info]\nPlayResX: 1920\n[Events]\nFormat: Layer, Text\nDialogue: 0,Hi\n'
    const parsed = parseAss(bomAss)
    expect(parsed.some((s) => s.name === 'Script Info')).toBe(true)
    expect(parsed.some((s) => s.name === 'Events')).toBe(true)
  })

  test('B-086: U+FEFF BOM is not classified as Arabic script', () => {
    const scripts = collectUnicodeScripts('\uFEFFHello')
    expect(scripts.has('arab')).toBe(false)
    expect(scripts.has('latn')).toBe(true)
  })

  test('B-100: estimateRefreshIntervalMs accepts 360 Hz display samples (~2.78ms)', () => {
    const samples = Array.from({ length: 12 }, () => 1000 / 360)
    expect(estimateRefreshIntervalMs(samples)).toBeCloseTo(1000 / 360, 2)
  })

  test('B-082: webgpuCanvasConfiguration clamps rec2020 to display-p3 instead of invalid WebIDL value', () => {
    const cfg = webgpuCanvasConfiguration({ colorSpace: 'rec2020', hdr: true })
    expect(cfg.colorSpace).toBe('display-p3')
    expect(cfg.toneMapping).toEqual({ mode: 'extended' })
  })

  test('B-072: TransferBufferPool ignores and purges detached buffers without corrupting byte budget', () => {
    const pool = new TransferBufferPool({ maxBuffers: 2, maxTotalBytes: 256 * 1024 })
    const buf = pool.acquire(256)
    const ab = buf.buffer
    pool.release(ab)
    expect(pool.totalBytes).toBe(ab.byteLength)
    // Detach buffer while already stored in pool
    structuredClone(ab, { transfer: [ab] })
    expect(ab.byteLength).toBe(0)
    const buf2 = pool.acquire(512)
    expect(pool.totalBytes).toBe(0)
    pool.release(buf2.buffer)
    expect(pool.acquire(512).buffer).toBe(buf2.buffer)
  })

  test('B-102: parseStreamingTrackOptions rejects invalid format and preserves valid defaults', () => {
    expect(() => parseStreamingTrackOptions({ format: 'srt' as any })).toThrow()
    const opts = parseStreamingTrackOptions({ format: 'ass' })
    expect(opts.format).toBe('ass')
    expect(opts.header).toBeUndefined()
  })

  test('B-093: encodedLength accurately bounds UTF-8 bytes without false positives on small ASCII strings', () => {
    expect(encodedLength('hello')).toBe(5)
    expect(encodedLength('こんにちは')).toBe(15)
    expect(encodedLength('a'.repeat(100), MAX_SUBTITLE_BYTES)).toBe(100)
  })

  test('B-075: GPURecovery fails to fallback instead of declaring recovery when a second loss arrives during replay', async () => {
    const currentRenderer: any = { id: 'r1', destroy: () => {} }
    let active: any = currentRenderer
    let recoveredCount = 0
    let fallbackCount = 0

    const recovery = new GPURecovery({
      current: () => active,
      use: (r) => {
        active = r
      },
      begin: () => {},
      replay: async (r) => {
        // Second loss arrives mid-replay!
        recovery.begin(r, 'device-lost')
      },
      recovered: () => {
        recoveredCount++
      },
      fallback: () => {
        fallbackCount++
      },
      discard: () => {}
    })

    expect(recovery.begin(currentRenderer, 'device-lost')).toBe(true)
    await recovery.restore(currentRenderer)
    expect(recoveredCount).toBe(0)
    expect(fallbackCount).toBe(1)
  })

  test('B-104: PreparedPresentation.commit clears retired stage references so a reused stage is never double-released', () => {
    const released: unknown[] = []
    const stage1 = { isConnected: true, style: { opacity: '0', zIndex: '0' }, remove: () => {} } as any
    const stage2 = { isConnected: true, style: { opacity: '0', zIndex: '0' }, remove: () => {} } as any

    const pres = new PreparedPresentation({
      canvas: () => ({ style: { opacity: '1' } } as any),
      isDestroyed: () => false,
      now: () => 0,
      stage: () => {},
      committed: () => {},
      release: (s: unknown) => released.push(s),
      closeBitmap: () => {},
      baseDisplayTime: () => 0,
      hasFrameTimeline: () => true,
      isPlaying: () => true,
      isGpu: () => false,
      retainGpuSnapshot: () => {},
      onSwap: () => {}
    } as any)

    const f1: any = { width: 100, height: 100, stage: stage1 }
    const f2: any = { width: 100, height: 100, stage: stage2 }
    pres.register(stage1, 1)
    pres.store(1, f1)
    pres.present(f1, 100)
    pres.register(stage2, 2)
    pres.store(2, f2)
    pres.present(f2, 200)

    expect(f1.stage).toBeUndefined()
    expect(released).toEqual([stage1])

    pres.clear()
    expect(released.filter((s) => s === stage1)).toHaveLength(1)
  })
})
