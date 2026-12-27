import { describe, expect, test } from 'bun:test'
import {
  AssStreamDecoder,
  LARGE_SUBTITLE_BYTES,
  collectAssFontNames,
  concatBytes,
  fetchBoundedAsset,
  hasRenderableAssPrefix,
  parseContentRange,
  splitByteRanges
} from '../src/ts/asset-loader'

const encoder = new TextEncoder()

const rangeFromHeaders = (headers?: HeadersInit): { start: number; end: number | null } | null => {
  const value = new Headers(headers).get('range')
  if (!value) return null
  const closed = /^\s*bytes\s*=\s*(\d+)-(\d+)\s*$/i.exec(value)
  if (closed) return { start: Number(closed[1]), end: Number(closed[2]) }
  const open = /^\s*bytes\s*=\s*(\d+)-\s*$/i.exec(value)
  if (open) return { start: Number(open[1]), end: null }
  return null
}

const bytesOf = (size: number, fill = 7): Uint8Array => new Uint8Array(size).fill(fill)

const patternedBytes = (size: number, seed = 1): Uint8Array => {
  const buf = new Uint8Array(size)
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + seed) & 0xff
  return buf
}

const rangedFetch = (file: Uint8Array): typeof fetch => {
  return (async (_input, init) => {
    const range = rangeFromHeaders(init?.headers)
    if (!range) {
      return new Response(file, {
        status: 200,
        headers: { 'content-length': String(file.byteLength), 'accept-ranges': 'bytes' }
      })
    }

    if (range.start >= file.byteLength) {
      return new Response(null, { status: 416 })
    }

    const end = range.end == null ? file.byteLength - 1 : Math.min(range.end, file.byteLength - 1)
    const slice = file.subarray(range.start, end + 1)
    return new Response(slice, {
      status: 206,
      headers: {
        'content-length': String(slice.byteLength),
        'content-range': `bytes ${range.start}-${end}/${file.byteLength}`,
        'accept-ranges': 'bytes'
      }
    })
  }) as typeof fetch
}

const streamFromChunks = (
  chunks: readonly Uint8Array[],
  failAfter?: Error
): ReadableStream<Uint8Array> => {
  let idx = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++])
        return
      }
      if (failAfter) controller.error(failAfter)
      else controller.close()
    }
  })
}

describe('content-range parsing', () => {
  test('reads a closed range and total size', () => {
    expect(parseContentRange('bytes 0-255999/1000000')).toEqual({ start: 0, end: 255999, total: 1000000 })
  })

  test('allows an unknown total', () => {
    expect(parseContentRange('bytes 256000-511999/*')).toEqual({ start: 256000, end: 511999, total: null })
  })

  test('rejects unsatisfiable and inverted ranges', () => {
    expect(parseContentRange('bytes */1000')).toBeNull()
    expect(parseContentRange('bytes 10-5/20')).toBeNull()
    expect(parseContentRange('bytes 0-999/500')).toBeNull()
  })
})

describe('byte range splitting', () => {
  test('splits inclusive remaining bytes into chunks', () => {
    expect(splitByteRanges(256, 1023, 256)).toEqual([
      { start: 256, end: 511 },
      { start: 512, end: 767 },
      { start: 768, end: 1023 }
    ])
  })

  test('returns nothing when the remaining window is empty', () => {
    expect(splitByteRanges(100, 99, 256)).toEqual([])
  })
})

describe('ASS stream decoder', () => {
  test('holds a trailing incomplete line and UTF-8 code point', () => {
    const decoder = new AssStreamDecoder()
    const first = decoder.push(encoder.encode('Dialogue: 0,hello\nDialogue: 1,'))
    expect(first.newComplete).toBe('Dialogue: 0,hello\n')
    expect(first.completeText).toBe('Dialogue: 0,hello\n')

    const euro = encoder.encode('café')
    const split = decoder.push(euro.subarray(0, euro.byteLength - 1))
    expect(split.newComplete).toBe('')

    const rest = decoder.push(euro.subarray(euro.byteLength - 1))
    expect(rest.newComplete).toBe('')
    expect(decoder.finish()).toBe('Dialogue: 0,hello\nDialogue: 1,café')
  })

  test('detects a prefix that libass can start rendering', () => {
    const prefix = `[Script Info]\nTitle: test\n[V4+ Styles]\nFormat: Name,Fontname\nStyle: Default,Arial\n[Events]\nFormat: Layer,Start,End,Style,Text\nDialogue: 0,0:00:00.00,0:00:01.00,Default,Hi\n`
    expect(hasRenderableAssPrefix(prefix)).toBe(true)
    expect(hasRenderableAssPrefix('[Script Info]\nTitle: test\n')).toBe(false)
  })

  test('collects style and override font names from a fragment', () => {
    expect(collectAssFontNames('Style: Default,Arial,20\nDialogue: 0,0,0,Default,,0,0,0,,{\\fnRoboto}Hi}')).toEqual([
      'Arial',
      'Roboto'
    ])
  })

  test('tracks renderable prefix incrementally across delayed [Events] after a large [Fonts] block', () => {
    const header =
      '[Script Info]\nTitle: delayed\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n[Fonts]\nfontname: test.ttf\n'
    const fontsBlock = ('!' .repeat(80) + '\n').repeat(4000) // ~324 KB embedded font block
    const events =
      '[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:00.00,0:00:01.00,Default,Hello\nDialogue: 0,0:00:01.00,0:00:02.00,Default,Tail'
    const full = header + fontsBlock + events
    const bytes = encoder.encode(full)

    const decoder = new AssStreamDecoder()
    let readyAtChunk = -1
    const chunkSize = 4096
    let chunkIndex = 0
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      const res = decoder.push(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)))
      if (readyAtChunk === -1 && res.hasRenderablePrefix) {
        readyAtChunk = chunkIndex
        expect(hasRenderableAssPrefix(decoder.getCompleteText())).toBe(true)
      }
      chunkIndex++
    }

    expect(readyAtChunk).toBeGreaterThan(70)
    expect(decoder.hasRenderablePrefix).toBe(true)
    const { content, tail } = decoder.finishWithTail()
    expect(tail).toBe('Dialogue: 0,0:00:01.00,0:00:02.00,Default,Tail')
    expect(content).toBe(full)
  })
})

describe('fetchBoundedAsset (default streaming GET)', () => {
  test('uses a single streaming GET without Range header by default', async () => {
    const file = patternedBytes(600_000)
    const requests: Array<string | null> = []
    const chunks: Uint8Array[] = []
    const infos: Array<{ offset: number; total: number | null }> = []

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        requests.push(new Headers(init?.headers).get('range'))
        return new Response(
          streamFromChunks([file.subarray(0, 200_000), file.subarray(200_000, 400_000), file.subarray(400_000)]),
          {
            status: 200,
            headers: { 'content-length': String(file.byteLength), 'accept-ranges': 'bytes' }
          }
        )
      }) as typeof fetch,
      onChunk: (chunk, info) => {
        chunks.push(chunk)
        infos.push(info)
      }
    })

    expect(requests).toEqual([null])
    expect(bytes).toEqual(file)
    expect(concatBytes(chunks)).toEqual(file)
    expect(infos).toEqual([
      { offset: 0, total: 600_000 },
      { offset: 200_000, total: 600_000 },
      { offset: 400_000, total: 600_000 }
    ])
  })

  test('reports null total when Content-Length is absent and supports gzip responses', async () => {
    const file = encoder.encode('Dialogue: 0,0:00:00.00,0:00:01.00,Default,compressed payload\n')
    const totals: Array<number | null> = []
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async () =>
        new Response(streamFromChunks([file.subarray(0, 20), file.subarray(20)]), {
          status: 200,
          headers: { 'content-encoding': 'gzip', 'content-length': '24' }
        })) as typeof fetch,
      onChunk: (_chunk, info) => {
        totals.push(info.total)
      }
    })

    expect(bytes).toEqual(file)
    expect(totals).toEqual([null, null])
  })

  test('rejects a declared length above the byte cap without retrying', async () => {
    let calls = 0
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 32,
        timeoutMs: 1000,
        label: 'Subtitle',
        fetchImpl: (async () => {
          calls++
          return new Response(bytesOf(8), {
            status: 200,
            headers: { 'content-length': String(LARGE_SUBTITLE_BYTES) }
          })
        }) as typeof fetch
      })
    ).rejects.toThrow('Subtitle files are limited to 32 bytes')
    expect(calls).toBe(1)
  })

  test('cancels a stream that grows past the byte cap without retrying', async () => {
    let calls = 0
    const file = bytesOf(64)
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 16,
        timeoutMs: 1000,
        label: 'Subtitle',
        fetchImpl: (async () => {
          calls++
          return new Response(file, { status: 200 })
        }) as typeof fetch
      })
    ).rejects.toThrow('Subtitle files are limited to 16 bytes')
    expect(calls).toBe(1)
  })

  test('does not retry HTTP 403/404/500/304 error status codes or caller onChunk errors', async () => {
    for (const status of [304, 403, 404, 500]) {
      let httpCalls = 0
      await expect(
        fetchBoundedAsset(`https://cdn.example/status-${status}.ass`, {
          maxBytes: 1024,
          timeoutMs: 1000,
          label: 'Subtitle',
          fetchImpl: (async () => {
            httpCalls++
            return new Response(null, { status })
          }) as typeof fetch
        })
      ).rejects.toThrow(`Subtitle request failed with HTTP ${status}`)
      expect(httpCalls).toBe(1)
    }

    let cbCalls = 0
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 1024,
        timeoutMs: 1000,
        fetchImpl: (async () => {
          cbCalls++
          return new Response(streamFromChunks([bytesOf(10)]), {
            status: 200,
            headers: { 'content-length': '10', 'accept-ranges': 'bytes' }
          })
        }) as typeof fetch,
        onChunk: () => {
          throw new Error('decoder exploded')
        }
      })
    ).rejects.toThrow('decoder exploded')
    expect(cbCalls).toBe(1)
  })

  test('handles 204 No Content and zero-byte 200 responses cleanly without retrying', async () => {
    let calls204 = 0
    const chunks204: Uint8Array[] = []
    const res204 = await fetchBoundedAsset('https://cdn.example/empty-204', {
      maxBytes: 1024,
      timeoutMs: 1000,
      fetchImpl: (async () => {
        calls204++
        return new Response(null, { status: 204 })
      }) as typeof fetch,
      onChunk: (c) => {
        chunks204.push(c)
      }
    })
    expect(calls204).toBe(1)
    expect(res204.byteLength).toBe(0)
    expect(chunks204.length).toBe(0)

    let callsZero = 0
    const chunksZero: Uint8Array[] = []
    const resZero = await fetchBoundedAsset('https://cdn.example/empty-200', {
      maxBytes: 1024,
      timeoutMs: 1000,
      fetchImpl: (async () => {
        callsZero++
        return new Response(new Uint8Array(0), { status: 200, headers: { 'content-length': '0' } })
      }) as typeof fetch,
      onChunk: (c) => {
        chunksZero.push(c)
      }
    })
    expect(callsZero).toBe(1)
    expect(resZero.byteLength).toBe(0)
    expect(chunksZero.length).toBe(0)
  })

  test('aborts before calling fetch when AbortSignal is already aborted (0 network requests)', async () => {
    let calls = 0
    const controller = new AbortController()
    controller.abort()

    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 1024,
        timeoutMs: 1000,
        signal: controller.signal,
        fetchImpl: (async () => {
          calls++
          return new Response(bytesOf(8), { status: 200 })
        }) as typeof fetch
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(0)
  })

  test('cancels compressed streaming 200 immediately when expanded bytes exceed maxBytes without buffering or retrying', async () => {
    for (const encoding of ['gzip', 'br', 'deflate']) {
      let calls = 0
      let cancelled = false
      let pulled = 0
      const emittedChunks: Uint8Array[] = []

      await expect(
        fetchBoundedAsset(`https://cdn.example/sub.${encoding}`, {
          maxBytes: 100,
          timeoutMs: 1000,
          label: 'Subtitle',
          fetchImpl: (async () => {
            calls++
            const stream = new ReadableStream<Uint8Array>({
              pull(controller) {
                pulled++
                controller.enqueue(bytesOf(60))
              },
              cancel() {
                cancelled = true
              }
            })
            return new Response(stream, {
              status: 200,
              headers: {
                'content-encoding': encoding,
                // Compressed wire Content-Length is small (< maxBytes), but expanded stream exceeds maxBytes
                'content-length': '20'
              }
            })
          }) as typeof fetch,
          onChunk: (chunk) => {
            emittedChunks.push(chunk)
          }
        })
      ).rejects.toThrow('Subtitle files are limited to 100 bytes')

      expect(calls).toBe(1)
      expect(cancelled).toBe(true)
      expect(pulled).toBeLessThanOrEqual(3)
      expect(concatBytes(emittedChunks).byteLength).toBe(60)
    }
  })

  test('fetches data: and blob: URLs cleanly in a single GET without Range headers', async () => {
    const payload = encoder.encode('[Script Info]\nTitle: inline\n')
    const dataUrl = `data:text/plain;base64,${Buffer.from(payload).toString('base64')}`
    const fromData = await fetchBoundedAsset(dataUrl, {
      maxBytes: 1024,
      timeoutMs: 1000
    })
    expect(fromData).toEqual(payload)

    const blobUrl = URL.createObjectURL(new Blob([payload], { type: 'text/plain' }))
    try {
      const fromBlob = await fetchBoundedAsset(blobUrl, {
        maxBytes: 1024,
        timeoutMs: 1000
      })
      expect(fromBlob).toEqual(payload)
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  })

  test('times out a hanging request without retrying', async () => {
    let calls = 0
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 1024,
        timeoutMs: 20,
        label: 'Subtitle',
        fetchImpl: (async (_input, init) => {
          calls++
          return new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            })
          })
        }) as typeof fetch
      })
    ).rejects.toThrow('Subtitle request timed out')
    expect(calls).toBe(1)
  })

  test('propagates an external abort without retrying', async () => {
    let calls = 0
    const controller = new AbortController()
    const pending = fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      signal: controller.signal,
      fetchImpl: (async (_input, init) => {
        calls++
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'))
          })
        })
      }) as typeof fetch
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toBe(1)
  })
})

describe('fetchBoundedAsset (dropped-connection recovery)', () => {
  test('resumes seamlessly with Range and ETag after a mid-stream network error', async () => {
    const file = patternedBytes(1024, 5)
    const requests: string[] = []
    const emitted: Uint8Array[] = []
    const etag = '"sub-etag-1"'

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        const range = new Headers(init?.headers).get('range')
        requests.push(range || 'GET')
        if (!range) {
          return new Response(streamFromChunks([file.subarray(0, 400)], new TypeError('connection reset')), {
            status: 200,
            headers: {
              'content-length': String(file.byteLength),
              'accept-ranges': 'bytes',
              etag
            }
          })
        }
        expect(range).toBe('bytes=400-')
        return new Response(streamFromChunks([file.subarray(400, 700), file.subarray(700)]), {
          status: 206,
          headers: {
            'content-length': String(file.byteLength - 400),
            'content-range': `bytes 400-${file.byteLength - 1}/${file.byteLength}`,
            'accept-ranges': 'bytes',
            etag
          }
        })
      }) as typeof fetch,
      onChunk: (chunk) => {
        emitted.push(chunk)
      }
    })

    expect(requests).toEqual(['GET', 'bytes=400-'])
    expect(bytes).toEqual(file)
    expect(concatBytes(emitted)).toEqual(file)
  })

  test('resumes across two consecutive drops and handles premature EOF truncation', async () => {
    const file = patternedBytes(900, 11)
    const requests: string[] = []
    const lastModified = 'Wed, 21 Oct 2025 07:28:00 GMT'

    const bytes = await fetchBoundedAsset('https://cdn.example/font.woff2', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        const range = new Headers(init?.headers).get('range')
        requests.push(range || 'GET')
        if (!range) {
          // Silent truncation before declared Content-Length (premature EOF)
          return new Response(streamFromChunks([file.subarray(0, 300)]), {
            status: 200,
            headers: {
              'content-length': String(file.byteLength),
              'accept-ranges': 'bytes',
              'last-modified': lastModified
            }
          })
        }
        if (range === 'bytes=300-') {
          return new Response(streamFromChunks([file.subarray(300, 600)], new TypeError('drop 2')), {
            status: 206,
            headers: {
              'content-length': '600',
              'content-range': 'bytes 300-899/900',
              'last-modified': lastModified
            }
          })
        }
        expect(range).toBe('bytes=600-')
        return new Response(streamFromChunks([file.subarray(600)]), {
          status: 206,
          headers: {
            'content-length': '300',
            'content-range': 'bytes 600-899/900',
            'last-modified': lastModified
          }
        })
      }) as typeof fetch
    })

    expect(requests).toEqual(['GET', 'bytes=300-', 'bytes=600-'])
    expect(bytes).toEqual(file)
  })

  test('stops retrying after maxResumeAttempts is exhausted', async () => {
    const file = patternedBytes(1000, 2)
    let calls = 0

    await expect(
      fetchBoundedAsset('https://cdn.example/font.woff2', {
        maxBytes: 4096,
        timeoutMs: 1000,
        maxResumeAttempts: 2,
        fetchImpl: (async (_input, init) => {
          calls++
          const range = rangeFromHeaders(init?.headers)
          if (!range) {
            return new Response(streamFromChunks([file.subarray(0, 100)], new TypeError('drop initial')), {
              status: 200,
              headers: { 'content-length': '1000', 'accept-ranges': 'bytes', etag: '"v1"' }
            })
          }
          return new Response(
            streamFromChunks([file.subarray(range.start, range.start + 100)], new TypeError('drop resume')),
            {
              status: 206,
              headers: {
                'content-length': String(1000 - range.start),
                'content-range': `bytes ${range.start}-999/1000`,
                etag: '"v1"'
              }
            }
          )
        }) as typeof fetch
      })
    ).rejects.toThrow('drop resume')
    expect(calls).toBe(3) // 1 initial GET + 2 bounded resume attempts
  })

  test('never splices corrupted bytes when ETag changes on 206 resume and falls back to clean GET', async () => {
    const fileV1 = patternedBytes(800, 1)
    const fileV2 = patternedBytes(800, 99)
    const requests: string[] = []
    let getCount = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        const range = new Headers(init?.headers).get('range')
        requests.push(range || 'GET')
        if (!range) {
          getCount++
          if (getCount === 1) {
            return new Response(streamFromChunks([fileV1.subarray(0, 400)], new TypeError('drop')), {
              status: 200,
              headers: { 'content-length': '800', 'accept-ranges': 'bytes', etag: '"v1"' }
            })
          }
          return new Response(streamFromChunks([fileV2]), {
            status: 200,
            headers: { 'content-length': '800', 'accept-ranges': 'bytes', etag: '"v2"' }
          })
        }
        // Server mutated file to v2 before resume arrived
        return new Response(streamFromChunks([fileV2.subarray(400)]), {
          status: 206,
          headers: {
            'content-length': '400',
            'content-range': 'bytes 400-799/800',
            etag: '"v2"'
          }
        })
      }) as typeof fetch
    })

    expect(requests).toEqual(['GET', 'bytes=400-', 'GET'])
    expect(bytes).toEqual(fileV2)
  })

  test('never splices when 206 Content-Range start offset mismatches bytesRead', async () => {
    const file = patternedBytes(600, 4)
    const requests: string[] = []
    let getCount = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        const range = new Headers(init?.headers).get('range')
        requests.push(range || 'GET')
        if (!range) {
          getCount++
          if (getCount === 1) {
            return new Response(streamFromChunks([file.subarray(0, 200)], new TypeError('drop')), {
              status: 200,
              headers: { 'content-length': '600', 'accept-ranges': 'bytes', etag: '"v1"' }
            })
          }
          return new Response(streamFromChunks([file]), {
            status: 200,
            headers: { 'content-length': '600', etag: '"v1"' }
          })
        }
        // Misbehaving server returns wrong start offset 150 instead of 200
        return new Response(streamFromChunks([file.subarray(150)]), {
          status: 206,
          headers: {
            'content-length': '450',
            'content-range': 'bytes 150-599/600',
            etag: '"v1"'
          }
        })
      }) as typeof fetch
    })

    expect(requests).toEqual(['GET', 'bytes=200-', 'GET'])
    expect(bytes).toEqual(file)
  })

  test('rejects weak ETag (W/...) for Range byte-splicing and falls back to clean GET retry', async () => {
    const file = patternedBytes(600, 12)
    const requests: string[] = []
    const emitted: Uint8Array[] = []
    let attempt = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/weak.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        requests.push(new Headers(init?.headers).get('range') || 'GET')
        attempt++
        if (attempt === 1) {
          return new Response(streamFromChunks([file.subarray(0, 250)], new TypeError('drop')), {
            status: 200,
            headers: {
              'content-length': '600',
              'accept-ranges': 'bytes',
              etag: 'W/"weak-v1"',
              'last-modified': 'Wed, 21 Oct 2025 07:28:00 GMT'
            }
          })
        }
        return new Response(streamFromChunks([file.subarray(0, 300), file.subarray(300)]), {
          status: 200,
          headers: { 'content-length': '600', 'accept-ranges': 'bytes', etag: 'W/"weak-v1"' }
        })
      }) as typeof fetch,
      onChunk: (chunk) => {
        emitted.push(chunk)
      }
    })

    expect(requests).toEqual(['GET', 'GET'])
    expect(bytes).toEqual(file)
    expect(concatBytes(emitted)).toEqual(file)
  })

  test('does not byte-splice unvalidated dynamic responses lacking both ETag and Last-Modified', async () => {
    const file = patternedBytes(600, 15)
    const requests: string[] = []
    const emitted: Uint8Array[] = []
    let attempt = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/dynamic.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        requests.push(new Headers(init?.headers).get('range') || 'GET')
        attempt++
        if (attempt === 1) {
          return new Response(streamFromChunks([file.subarray(0, 200)], new TypeError('drop')), {
            status: 200,
            headers: {
              'content-length': '600',
              'accept-ranges': 'bytes'
              // Neither ETag nor Last-Modified present
            }
          })
        }
        return new Response(streamFromChunks([file]), {
          status: 200,
          headers: { 'content-length': '600', 'accept-ranges': 'bytes' }
        })
      }) as typeof fetch,
      onChunk: (chunk) => {
        emitted.push(chunk)
      }
    })

    expect(requests).toEqual(['GET', 'GET'])
    expect(bytes).toEqual(file)
    expect(concatBytes(emitted)).toEqual(file)
  })

  test('cleanly retries compressed gzip stream on mid-stream drop without duplicating onChunk bytes', async () => {
    const file = patternedBytes(700, 21)
    const requests: string[] = []
    const emitted: Uint8Array[] = []
    const offsets: number[] = []
    let attempt = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        requests.push(new Headers(init?.headers).get('range') || 'GET')
        attempt++
        if (attempt === 1) {
          return new Response(streamFromChunks([file.subarray(0, 300)], new TypeError('gzip drop')), {
            status: 200,
            headers: {
              'content-encoding': 'gzip',
              'accept-ranges': 'bytes',
              etag: '"gz-v1"'
            }
          })
        }
        return new Response(streamFromChunks([file.subarray(0, 200), file.subarray(200, 450), file.subarray(450)]), {
          status: 200,
          headers: {
            'content-encoding': 'gzip',
            'accept-ranges': 'bytes',
            etag: '"gz-v1"'
          }
        })
      }) as typeof fetch,
      onChunk: (chunk, info) => {
        emitted.push(chunk)
        offsets.push(info.offset)
      }
    })

    expect(requests).toEqual(['GET', 'GET'])
    expect(bytes).toEqual(file)
    expect(concatBytes(emitted)).toEqual(file)
    expect(offsets).toEqual([0, 300, 450])
  })

  test('times out cleanly when timeout fires during a mid-stream Range resume attempt', async () => {
    const file = patternedBytes(800, 6)
    const requests: string[] = []

    await expect(
      fetchBoundedAsset('https://cdn.example/font.woff2', {
        maxBytes: 4096,
        timeoutMs: 40,
        label: 'Font',
        fetchImpl: (async (_input, init) => {
          const range = new Headers(init?.headers).get('range')
          requests.push(range || 'GET')
          if (!range) {
            return new Response(streamFromChunks([file.subarray(0, 300)], new TypeError('drop')), {
              status: 200,
              headers: { 'content-length': '800', 'accept-ranges': 'bytes', etag: '"f1"' }
            })
          }
          // Hang during resume until timeout aborts the signal
          return new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            })
          })
        }) as typeof fetch
      })
    ).rejects.toThrow('Font request timed out')

    expect(requests).toEqual(['GET', 'bytes=300-'])
  })

  test('performs one clean retry without duplicating onChunk bytes when server lacks Range support', async () => {
    const file = patternedBytes(500, 7)
    const requests: string[] = []
    const emitted: Uint8Array[] = []
    let attempt = 0

    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 1000,
      fetchImpl: (async (_input, init) => {
        requests.push(new Headers(init?.headers).get('range') || 'GET')
        attempt++
        if (attempt === 1) {
          return new Response(streamFromChunks([file.subarray(0, 200)], new TypeError('drop')), {
            status: 200,
            headers: { 'content-length': '500' } // no Accept-Ranges
          })
        }
        return new Response(streamFromChunks([file.subarray(0, 250), file.subarray(250)]), {
          status: 200,
          headers: { 'content-length': '500' }
        })
      }) as typeof fetch,
      onChunk: (chunk) => {
        emitted.push(chunk)
      }
    })

    expect(requests).toEqual(['GET', 'GET'])
    expect(bytes).toEqual(file)
    expect(concatBytes(emitted)).toEqual(file)
  })

  test('retries once on transient initial network failure and fails if retry also fails', async () => {
    const file = encoder.encode('recovered')
    let calls = 0
    const okBytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      fetchImpl: (async () => {
        calls++
        if (calls === 1) throw new TypeError('transient socket error')
        return new Response(file, { status: 200 })
      }) as typeof fetch
    })
    expect(calls).toBe(2)
    expect(okBytes).toEqual(file)

    let failCalls = 0
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 1024,
        timeoutMs: 1000,
        fetchImpl: (async () => {
          failCalls++
          throw new TypeError('persistent outage')
        }) as typeof fetch
      })
    ).rejects.toThrow('persistent outage')
    expect(failCalls).toBe(2)
  })
})

describe('fetchBoundedAsset (explicit preferRange mode)', () => {
  test('streams a full 200 response when the server ignores Range', async () => {
    const file = encoder.encode('hello subtitle')
    const chunks: Uint8Array[] = []
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      preferRange: true,
      fetchImpl: (async () =>
        new Response(file, {
          status: 200,
          headers: { 'content-length': String(file.byteLength) }
        })) as typeof fetch,
      onChunk: (chunk) => {
        chunks.push(chunk)
      }
    })

    expect(new TextDecoder().decode(bytes)).toBe('hello subtitle')
    expect(concatBytes(chunks)).toEqual(bytes)
  })

  test('probes with Range and delivers remaining chunks progressively in order without tail blocking', async () => {
    const file = patternedBytes(1000, 9)
    const requests: string[] = []
    const chunkOffsets: number[] = []
    let releaseTail!: () => void
    const tailGate = new Promise<void>((resolve) => {
      releaseTail = resolve
    })
    let sawMiddleBeforeTail = false

    const pending = fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 4096,
      timeoutMs: 2000,
      preferRange: true,
      rangeChunkBytes: 256,
      rangeConcurrency: 4,
      fetchImpl: (async (input, init) => {
        const range = new Headers(init?.headers).get('range') || 'GET'
        requests.push(range)
        if (range === 'bytes=768-999') {
          await tailGate
        }
        return rangedFetch(file)(input, init)
      }) as typeof fetch,
      onChunk: (_chunk, info) => {
        chunkOffsets.push(info.offset)
        if (info.offset === 512) {
          sawMiddleBeforeTail = true
          releaseTail()
        }
      }
    })

    const bytes = await pending
    expect(bytes).toEqual(file)
    expect(sawMiddleBeforeTail).toBe(true)
    expect(requests[0]).toBe('bytes=0-255')
    expect(requests.slice(1).sort()).toEqual(['bytes=256-511', 'bytes=512-767', 'bytes=768-999'].sort())
    expect(chunkOffsets).toEqual([0, 256, 512, 768])
  })

  test('falls back to GET when Range is rejected', async () => {
    const file = encoder.encode('[Script Info]\n')
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      preferRange: true,
      fetchImpl: (async (_input, init) => {
        if (new Headers(init?.headers).has('range')) {
          return new Response(null, { status: 416 })
        }
        return new Response(file, { status: 200 })
      }) as typeof fetch
    })
    expect(new TextDecoder().decode(bytes)).toBe('[Script Info]\n')
  })

  test('falls back to GET when a Range probe is blocked', async () => {
    const file = encoder.encode('[Events]\n')
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      preferRange: true,
      fetchImpl: (async (_input, init) => {
        if (new Headers(init?.headers).has('range')) {
          throw new TypeError('Failed to fetch')
        }
        return new Response(file, { status: 200 })
      }) as typeof fetch
    })
    expect(new TextDecoder().decode(bytes)).toBe('[Events]\n')
  })

  test('falls back to GET when a 206 body is compressed', async () => {
    const file = encoder.encode('full file')
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      preferRange: true,
      fetchImpl: (async (_input, init) => {
        if (new Headers(init?.headers).has('range')) {
          return new Response(file.subarray(0, 4), {
            status: 206,
            headers: {
              'content-encoding': 'gzip',
              'content-range': 'bytes 0-3/9'
            }
          })
        }
        return new Response(file, { status: 200 })
      }) as typeof fetch
    })
    expect(new TextDecoder().decode(bytes)).toBe('full file')
  })

  test('rejects a ranged file whose total exceeds the cap', async () => {
    await expect(
      fetchBoundedAsset('https://cdn.example/sub.ass', {
        maxBytes: 32,
        timeoutMs: 1000,
        preferRange: true,
        label: 'Subtitle',
        fetchImpl: (async () =>
          new Response(bytesOf(8), {
            status: 206,
            headers: { 'content-range': 'bytes 0-7/64' }
          })) as typeof fetch
      })
    ).rejects.toThrow('Subtitle files are limited to 32 bytes')
  })

  test('continues unknown-total ranges until the server returns 416', async () => {
    const file = bytesOf(300, 3)
    const bytes = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 1024,
      timeoutMs: 1000,
      preferRange: true,
      rangeChunkBytes: 128,
      fetchImpl: (async (_input, init) => {
        const range = rangeFromHeaders(init?.headers)
        if (!range) return new Response(file, { status: 200 })
        if (range.start >= file.byteLength) return new Response(null, { status: 416 })
        const end = range.end == null ? file.byteLength - 1 : Math.min(range.end, file.byteLength - 1)
        const slice = file.subarray(range.start, end + 1)
        return new Response(slice, {
          status: 206,
          headers: { 'content-range': `bytes ${range.start}-${end}/*` }
        })
      }) as typeof fetch
    })
    expect(bytes).toEqual(file)
  })

  test('streams chunks in order without retaining raw bytes when collectBytes is false', async () => {
    const file = encoder.encode('chunk-0\n'.repeat(200))
    const received: Uint8Array[] = []
    const offsets: number[] = []

    const returned = await fetchBoundedAsset('https://cdn.example/sub.ass', {
      maxBytes: 10_000,
      timeoutMs: 1000,
      rangeChunkBytes: 256,
      rangeConcurrency: 4,
      collectBytes: false,
      fetchImpl: rangedFetch(file),
      onChunk: (chunk, info) => {
        received.push(chunk.slice())
        offsets.push(info.offset)
      }
    })

    expect(returned.byteLength).toBe(0)
    expect(concatBytes(received)).toEqual(file)
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets)
  })
})
