import { describe, expect, test } from 'bun:test'
import { CueIntervalIndex, isCueActiveAt, type CueTimeWindow } from '../src/ts/cue-events'

interface RawCue {
  start: number
  duration: number
}

const packCues = (cues: readonly RawCue[]): Int32Array => {
  const arr = new Int32Array(cues.length * 2)
  for (let i = 0; i < cues.length; i++) {
    arr[i * 2] = cues[i].start
    arr[i * 2 + 1] = cues[i].duration
  }
  return arr
}

const naiveActive = (cues: readonly RawCue[], nowMs: number): number[] => {
  const out: number[] = []
  for (let i = 0; i < cues.length; i++) {
    if (isCueActiveAt(cues[i].start, cues[i].duration, nowMs)) out.push(i)
  }
  return out
}

const naiveEmptyWindow = (cues: readonly RawCue[], nowMs: number): CueTimeWindow | null => {
  let maxEnded = Number.NEGATIVE_INFINITY
  let nextStart = Number.POSITIVE_INFINITY
  for (let i = 0; i < cues.length; i++) {
    const start = cues[i].start
    const duration = cues[i].duration
    const end = duration > 0 ? start + duration : start
    if (start <= nowMs && nowMs < end) return null
    if (start <= nowMs && end > maxEnded) maxEnded = end
    if (start > nowMs && start < nextStart) nextStart = start
  }
  return { fromMs: maxEnded, untilMs: nextStart }
}

const makeRng = (seed: number) => {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const verifyAgainstNaive = (cues: readonly RawCue[], probeTimes: readonly number[]): void => {
  const index = new CueIntervalIndex()
  index.setSource(packCues(cues), cues.length)

  for (const t of probeTimes) {
    const expectedActive = naiveActive(cues, t)
    const actualActive = [...index.queryActive(t)]
    expect(actualActive).toEqual(expectedActive)

    const win = index.activeWindow
    expect(win).not.toBeNull()
    expect(win!.fromMs).toBeLessThanOrEqual(t)
    expect(win!.untilMs).toBeGreaterThan(t)
    expect(index.isActiveWindowHit(t)).toBe(true)

    // Probe boundaries of the cached active window: interior must match, edges must stay valid.
    if (Number.isFinite(win!.fromMs)) {
      expect(naiveActive(cues, win!.fromMs)).toEqual(expectedActive)
      expect(index.isActiveWindowHit(win!.fromMs)).toBe(true)
      expect(index.isActiveWindowHit(win!.fromMs - 1)).toBe(false)
    }
    if (Number.isFinite(win!.untilMs)) {
      expect(naiveActive(cues, win!.untilMs - 1)).toEqual(expectedActive)
      expect(index.isActiveWindowHit(win!.untilMs - 1)).toBe(true)
      expect(index.isActiveWindowHit(win!.untilMs)).toBe(false)
    }

    // findEmptyWindow must match naive AND not clobber the cached active window.
    const savedWindow = { ...win! }
    const expectedEmpty = naiveEmptyWindow(cues, t)
    const actualEmpty = index.findEmptyWindow(t)
    expect(actualEmpty).toEqual(expectedEmpty)
    expect(index.activeWindow).toEqual(savedWindow)
  }
}

describe('CueIntervalIndex', () => {
  test('handles empty track cleanly', () => {
    const index = new CueIntervalIndex()
    expect(index.size).toBe(0)
    expect(index.queryActive(0)).toEqual([])
    expect(index.isActiveWindowHit(123456)).toBe(true)
    expect(index.findEmptyWindow(5000)).toEqual({
      fromMs: Number.NEGATIVE_INFINITY,
      untilMs: Number.POSITIVE_INFINITY
    })
  })

  test('matches naive reference on sorted, boundary-exact, and empty-gap cases', () => {
    const cues: RawCue[] = [
      { start: 0, duration: 1000 },
      { start: 1000, duration: 500 },
      { start: 2500, duration: 1000 },
      { start: 5000, duration: 2000 }
    ]
    verifyAgainstNaive(cues, [-100, -1, 0, 1, 999, 1000, 1499, 1500, 2000, 2499, 2500, 3499, 3500, 4999, 5000, 6999, 7000, 99999])
  })

  test('handles overlapping, nested, zero-duration, negative-duration, and negative-start cues', () => {
    const cues: RawCue[] = [
      { start: -500, duration: 800 }, // [-500, 300)
      { start: -200, duration: 0 }, // zero duration
      { start: 0, duration: 10000 }, // long nested background [0, 10000)
      { start: 1000, duration: -250 }, // negative duration
      { start: 2000, duration: 1500 }, // [2000, 3500)
      { start: 2000, duration: 500 }, // same start [2000, 2500)
      { start: 2200, duration: 0 }, // zero duration inside active cues
      { start: 4000, duration: 0 }, // zero duration inside long cue
      { start: 12000, duration: 0 }, // zero duration in empty gap
      { start: 15000, duration: 1000 }
    ]
    verifyAgainstNaive(cues, [
      -1000, -501, -500, -200, -1, 0, 299, 300, 999, 1000, 1999, 2000, 2199, 2200, 2499, 2500, 3499, 3500, 3999, 4000,
      9999, 10000, 11999, 12000, 12001, 14999, 15000, 15999, 16000
    ])
  })

  test('sorts small unsorted tracks via insertion sort (<= 64) and matches naive reference', () => {
    const cues: RawCue[] = [
      { start: 9000, duration: 1000 },
      { start: 1000, duration: 2000 },
      { start: -300, duration: 500 },
      { start: 5000, duration: 500 },
      { start: 1000, duration: 4000 },
      { start: 0, duration: 1000 },
      { start: 3000, duration: 0 },
      { start: 2500, duration: 3000 }
    ]
    verifyAgainstNaive(cues, [-500, -300, 0, 199, 200, 999, 1000, 2500, 2999, 3000, 4999, 5000, 5499, 5500, 8999, 9000, 10000, 12000])
  })

  test('sorts large unsorted tracks via LSD radix sort (> 64, including negatives) and matches naive reference', () => {
    const rng = makeRng(42)
    const cues: RawCue[] = []
    for (let i = 0; i < 400; i++) {
      // Mix negative, small, and multi-hour timestamps across all 4 bytes.
      const start = Math.floor((rng() - 0.15) * 100_000)
      const duration = rng() < 0.08 ? 0 : rng() < 0.04 ? -100 : Math.floor(rng() * 5000) + 1
      cues.push({ start, duration })
    }
    const probes: number[] = [-30_000, -1, 0, 1, 100_000]
    for (let i = 0; i < 200; i++) {
      probes.push(Math.floor((rng() - 0.15) * 110_000))
    }
    // Also probe exact starts and ends of a sample of cues
    for (let i = 0; i < 40; i++) {
      const c = cues[i * 10]
      probes.push(c.start - 1, c.start, c.start + Math.max(0, c.duration) - 1, c.start + Math.max(0, c.duration))
    }
    verifyAgainstNaive(cues, probes)
  })

  test('avoids 32-bit signed overflow on Start + Duration', () => {
    const cues: RawCue[] = [
      { start: 2_000_000_000, duration: 500_000_000 },
      { start: 2_147_483_647, duration: 1000 }
    ]
    verifyAgainstNaive(cues, [1_999_999_999, 2_000_000_000, 2_147_483_646, 2_147_483_647, 2_499_999_999, 2_500_000_000])
  })

  test('supports chronological O(1) appendFromSource, out-of-order append, invalidate, and clear', () => {
    const cues: RawCue[] = [
      { start: 1000, duration: 1000 },
      { start: 3000, duration: 1000 }
    ]
    let buf = new Int32Array(32)
    buf.set(packCues(cues))

    const index = new CueIntervalIndex()
    index.setSource(buf, 2)
    expect([...index.queryActive(1500)]).toEqual([0])
    expect(index.isActiveWindowHit(1800)).toBe(true)

    // Chronological append onto an already-built index.
    cues.push({ start: 5000, duration: 1000 }, { start: 7000, duration: 2000 })
    buf.set(packCues(cues))
    index.appendFromSource(buf, 4)
    expect(index.isActiveWindowHit(1800)).toBe(false)
    expect([...index.queryActive(5500)]).toEqual([2])
    expect(index.findEmptyWindow(4500)).toEqual({ fromMs: 4000, untilMs: 5000 })

    // Out-of-order append falls back cleanly to lazy rebuild.
    cues.push({ start: 2000, duration: 2500 })
    buf.set(packCues(cues))
    index.appendFromSource(buf, 5)
    expect([...index.queryActive(2200)]).toEqual([4])
    expect([...index.queryActive(3500)]).toEqual([1, 4])
    expect(index.findEmptyWindow(4500)).toEqual({ fromMs: 4500, untilMs: 5000 })

    // In-place mutation (simulating setEvent) + invalidate.
    cues[1] = { start: 6000, duration: 500 }
    buf[1 * 2] = 6000
    buf[1 * 2 + 1] = 500
    index.invalidate()
    expect([...index.queryActive(3500)]).toEqual([4])
    expect([...index.queryActive(6200)]).toEqual([1])

    // Shrinking via appendFromSource resets cleanly.
    cues.length = 1
    buf = packCues(cues)
    index.appendFromSource(buf, 1)
    expect(index.size).toBe(1)
    expect([...index.queryActive(1500)]).toEqual([0])
    expect(index.findEmptyWindow(2500)).toEqual({ fromMs: 2000, untilMs: Number.POSITIVE_INFINITY })

    // Clear resets to empty.
    index.clear()
    expect(index.size).toBe(0)
    expect(index.queryActive(1500)).toEqual([])
  })
})

describe('worker cue index, empty window, and event mutations', () => {
  const createMockWorker = async (opts: { cueTracking?: boolean } = {}) => {
    // Minimal mock WASM glue loaded by worker.ts via data URL.
    const mockGlueSource = `
export default async function initMockWasm() {
  const memory = new WebAssembly.Memory({ initial: 16 });
  const heapU8 = new Uint8Array(memory.buffer);
  const heap32 = new Int32Array(memory.buffer);
  let heapTop = 4096;
  const events = [];
  const styles = [{ Name: 'Default' }];
  let lastRenderWasActive = false;
  let lastRenderSignature = '';
  const stats = {
    getEmptyWindowCalls: 0,
    getEventTimeRangeCalls: 0,
    eventGetIntCalls: 0,
    renderCalls: 0
  };
  globalThis.__mockWasmStats = stats;

  const alloc = (bytes) => {
    const ptr = heapTop;
    heapTop = (heapTop + Math.max(8, bytes) + 7) & ~7;
    return ptr;
  };
  const writeCString = (text) => {
    const encoded = new TextEncoder().encode(text);
    const ptr = alloc(encoded.length + 1);
    heapU8.set(encoded, ptr);
    heapU8[ptr + encoded.length] = 0;
    return ptr;
  };
  const readCString = (ptr) => {
    let end = ptr;
    while (heapU8[end] !== 0) end++;
    return new TextDecoder().decode(heapU8.subarray(ptr, end));
  };

  const styleNamePtr = writeCString('Default');
  const emptyStrPtr = writeCString('');

  self.wasmMemory = memory;
  self.HEAPU8 = heapU8;
  self.HEAPU8C = new Uint8ClampedArray(memory.buffer);

  return {
    wasmMemory: memory,
    HEAPU8: heapU8,
    HEAPU32: new Uint32Array(memory.buffer),
    HEAP32: heap32,
    FS_createPath: () => {},
    FS_createDataFile: () => {},
    FS: {
      mkdir: () => {},
      writeFile: () => {},
      stat: () => ({ size: 0 }),
      unlink: () => {}
    },
    _malloc: alloc,
    _free: () => {},
    _akarisub_create: () => 1,
    _akarisub_destroy: () => {},
    _akarisub_set_drop_animations: () => {},
    _akarisub_set_adaptive_blend_layouts: () => {},
    _akarisub_create_track_mem: (_h, ptr) => {
      events.length = 0;
      lastRenderWasActive = false;
      lastRenderSignature = '';
      const text = readCString(ptr);
      for (const line of text.split(/\\r?\\n/)) {
        const m = line.match(/^Dialogue:\\s*(\\d+),(\\d+):(\\d+):(\\d+)\\.(\\d+),(\\d+):(\\d+):(\\d+)\\.(\\d+),([^,]*),([^,]*),\\d+,\\d+,\\d+,[^,]*,(.*)$/);
        if (!m) continue;
        const start = ((+m[2] * 3600 + +m[3] * 60 + +m[4]) * 1000) + (+m[5] * 10);
        const end = ((+m[6] * 3600 + +m[7] * 60 + +m[8]) * 1000) + (+m[9] * 10);
        events.push({
          Start: start,
          Duration: Math.max(0, end - start),
          ReadOrder: events.length,
          Layer: +m[1],
          Style: 0,
          MarginL: 0,
          MarginR: 0,
          MarginV: 0,
          NamePtr: writeCString(m[10]),
          EffectPtr: emptyStrPtr,
          TextPtr: writeCString(m[12])
        });
      }
    },
    _akarisub_remove_track: () => { events.length = 0; lastRenderSignature = ''; },
    _akarisub_new_track: () => { events.length = 0; lastRenderSignature = ''; },
    _akarisub_process_data: (_h, ptr, size) => {
      const text = new TextDecoder().decode(heapU8.subarray(ptr, ptr + size));
      for (const line of text.split(/\\r?\\n/)) {
        const m = line.match(/^Dialogue:\\s*(\\d+),(\\d+):(\\d+):(\\d+)\\.(\\d+),(\\d+):(\\d+):(\\d+)\\.(\\d+),([^,]*),([^,]*),\\d+,\\d+,\\d+,[^,]*,(.*)$/);
        if (!m) continue;
        const start = ((+m[2] * 3600 + +m[3] * 60 + +m[4]) * 1000) + (+m[5] * 10);
        const end = ((+m[6] * 3600 + +m[7] * 60 + +m[8]) * 1000) + (+m[9] * 10);
        events.push({
          Start: start,
          Duration: Math.max(0, end - start),
          ReadOrder: events.length,
          Layer: +m[1],
          Style: 0,
          MarginL: 0,
          MarginR: 0,
          MarginV: 0,
          NamePtr: writeCString(m[10]),
          EffectPtr: emptyStrPtr,
          TextPtr: writeCString(m[12])
        });
      }
    },
    _akarisub_process_codec_private: () => {},
    _akarisub_process_chunk: (_h, ptr, size, startMs, durMs) => {
      const text = new TextDecoder().decode(heapU8.subarray(ptr, ptr + size));
      events.push({
        Start: startMs,
        Duration: durMs,
        ReadOrder: events.length,
        Layer: 0,
        Style: 0,
        MarginL: 0,
        MarginR: 0,
        MarginV: 0,
        NamePtr: emptyStrPtr,
        EffectPtr: emptyStrPtr,
        TextPtr: writeCString(text)
      });
    },
    _akarisub_flush_events: () => { events.length = 0; lastRenderSignature = ''; },
    _akarisub_prune_events: (_h, deadlineMs) => {
      let write = 0;
      for (let i = 0; i < events.length; i++) {
        const end = events[i].Start + Math.max(0, events[i].Duration);
        if (end >= deadlineMs) events[write++] = events[i];
      }
      events.length = write;
      lastRenderSignature = '';
    },
    _akarisub_configure_prune: () => {},
    _akarisub_set_check_readorder: () => {},
    _akarisub_resize_canvas: () => {},
    _akarisub_add_font: () => {},
    _akarisub_reload_fonts: () => {},
    _akarisub_set_default_font: () => {},
    _akarisub_set_fallback_fonts: () => {},
    _akarisub_set_use_fontconfig_provider: () => {},
    _akarisub_set_memory_limits: () => {},
    _akarisub_get_event_count: () => events.length,
    _akarisub_alloc_event: () => {
      events.push({
        Start: 0, Duration: 0, ReadOrder: events.length, Layer: 0, Style: 0,
        MarginL: 0, MarginR: 0, MarginV: 0,
        NamePtr: emptyStrPtr, EffectPtr: emptyStrPtr, TextPtr: emptyStrPtr
      });
      return events.length - 1;
    },
    _akarisub_remove_event: (_h, idx) => {
      if (idx >= 0 && idx < events.length) events.splice(idx, 1);
      lastRenderSignature = '';
    },
    _akarisub_event_get_int: (_h, idx, field) => {
      stats.eventGetIntCalls++;
      const e = events[idx];
      if (!e) return 0;
      if (field === 0) return e.Start;
      if (field === 1) return e.Duration;
      if (field === 2) return e.ReadOrder;
      if (field === 3) return e.Layer;
      if (field === 4) return e.Style;
      return 0;
    },
    _akarisub_event_set_int: (_h, idx, field, val) => {
      const e = events[idx];
      if (!e) return;
      if (field === 0) e.Start = val | 0;
      else if (field === 1) e.Duration = val | 0;
      else if (field === 2) e.ReadOrder = val | 0;
      else if (field === 3) e.Layer = val | 0;
      else if (field === 4) e.Style = val | 0;
    },
    _akarisub_event_get_str: (_h, idx, field) => {
      const e = events[idx];
      if (!e) return emptyStrPtr;
      if (field === 0) return e.NamePtr;
      if (field === 1) return e.EffectPtr;
      if (field === 2) return e.TextPtr;
      return emptyStrPtr;
    },
    _akarisub_event_set_str: (_h, idx, field, ptr) => {
      const e = events[idx];
      if (!e) return;
      const copy = writeCString(readCString(ptr));
      if (field === 0) e.NamePtr = copy;
      else if (field === 1) e.EffectPtr = copy;
      else if (field === 2) e.TextPtr = copy;
    },
    _akarisub_get_style_count: () => {
      self.postMessage({ target: '__mockStats', stats: { ...stats } });
      return styles.length;
    },
    _akarisub_alloc_style: () => 0,
    _akarisub_remove_style: () => {},
    _akarisub_style_get_num: () => 0,
    _akarisub_style_set_num: () => {},
    _akarisub_style_get_str: () => styleNamePtr,
    _akarisub_style_set_str: () => {},
    _akarisub_style_override_index: () => {},
    _akarisub_disable_style_override: () => {},
    _akarisub_get_track_color_space: () => 0,
    _akarisub_get_event_time_range: (_h, outPtr) => {
      stats.getEventTimeRangeCalls++;
      if (events.length === 0) return 0;
      heap32[outPtr >> 2] = events[0].Start;
      heap32[(outPtr >> 2) + 1] = events[events.length - 1].Start + events[events.length - 1].Duration;
      return 1;
    },
    _akarisub_get_empty_window: (_h, tm, outPtr) => {
      stats.getEmptyWindowCalls++;
      const now = Math.floor(tm * 1000);
      let next = -1;
      for (const e of events) {
        if (e.Start <= now && now < e.Start + Math.max(0, e.Duration)) return 0;
        if (e.Start > now && (next < 0 || e.Start < next)) next = e.Start;
      }
      heap32[outPtr >> 2] = next;
      return 1;
    },
    _akarisub_render_blend_collect: (_h, tm, force, outPtr) => {
      stats.renderCalls++;
      const now = Math.floor(tm * 1000);
      const active = [];
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (e.Start <= now && now < e.Start + Math.max(0, e.Duration)) active.push(i);
      }
      const sig = active.join(',');
      const changed = sig !== lastRenderSignature ? 2 : 0;
      lastRenderSignature = sig;
      lastRenderWasActive = active.length > 0;
      const base = outPtr >> 2;
      heap32[base] = changed;
      heap32[base + 2] = 0;
      // Match real AkariSub.cpp: when changed === 0 && !force, count is 0 even when active!
      if (active.length === 0 || (changed === 0 && !force)) {
        heap32[base + 1] = 0;
        return 0;
      }
      const imgPtr = alloc(4);
      heap32[base + 1] = 1;
      heap32[base + 3] = 0;
      heap32[base + 4] = 0;
      heap32[base + 5] = 1;
      heap32[base + 6] = 1;
      heap32[base + 7] = imgPtr;
      return 1;
    },
    _akarisub_render_image_collect: (_h, tm, force, outPtr) => {
      return 0;
    },
    _akarisub_render_raw_collect: () => 0
  };
}
`
    const glueUrl = `data:text/javascript;base64,${Buffer.from(mockGlueSource).toString('base64')}`
    const worker = new Worker(new URL('../src/ts/worker.ts', import.meta.url))
    const messages: any[] = []
    const waiters: Array<() => void> = []

    worker.onmessage = (event: MessageEvent) => {
      messages.push(event.data)
      while (waiters.length > 0) waiters.shift()!()
    }

    const waitFor = async (predicate: (msg: any) => boolean, timeoutMs = 5000): Promise<any> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const idx = messages.findIndex(predicate)
        if (idx >= 0) return messages.splice(idx, 1)[0]
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 20)
          waiters.push(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      throw new Error(`Timed out waiting for worker message. Seen: ${JSON.stringify(messages.map((m) => m?.target))}`)
    }

    const drainCues = () => {
      const cues: any[] = []
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.target === 'cues') {
          cues.unshift(messages.splice(i, 1)[0])
        }
      }
      return cues
    }

    const demand = async (time: number, requestId: number) => {
      worker.postMessage({ target: 'demand', time, requestId, renderEpoch: 1 })
      const info = await waitFor((m) => m?.target === 'renderInfo')
      return info
    }

    const header =
      '[Script Info]\nScriptType: v4.00+\nPlayResX: 640\nPlayResY: 360\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,Arial,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'

    worker.postMessage({
      target: 'init',
      wasmUrl: 'mock://akarisub.wasm',
      glueUrl,
      subContent: `${header}Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,hello\nDialogue: 0,0:00:06.00,0:00:08.00,Default,,0,0,0,,world\n`,
      fonts: [],
      availableFonts: {},
      fallbackFonts: [],
      lazyFonts: false,
      debug: false,
      targetFps: 60,
      renderAhead: 0,
      adaptiveTiming: false,
      frameTimelineMode: false,
      cueTracking: opts.cueTracking ?? true,
      useLocalFonts: false,
      useFontconfigProvider: false,
      hasBitmapBug: false,
      width: 640,
      height: 360,
      onDemandRender: true,
      blendMode: 'wasm',
      asyncRender: false
    })

    await waitFor((m) => m?.target === 'ready')
    // Drain any init-side messages
    messages.length = 0

    const getMockStats = async () => {
      worker.postMessage({ target: 'getStyleCount' })
      await waitFor((m) => m?.target === 'getStyleCount')
      // Return the latest __mockStats snapshot posted right before getStyleCount.
      let latest: any = null
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.target === '__mockStats') {
          if (!latest) latest = messages[i].stats
          messages.splice(i, 1)
        }
      }
      return latest
    }

    return { worker, messages, waitFor, drainCues, demand, getMockStats, header }
  }

  test('skips WASM on empty windows, emits accurate cues across createEvent/setEvent/removeEvent/pruneEvents/flushEvents', async () => {
    const { worker, waitFor, drainCues, demand, getMockStats, header } = await createMockWorker()
    try {
      // 1. Active subtitle at 1.5s -> enters cue 0.
      const r1 = await demand(1.5, 1)
      expect(r1.cached).toBe(false)
      let cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].entered.map((c: any) => c.index)).toEqual([0])
      expect(cues[0].exited).toEqual([])

      // 2. Unchanged static subtitle frames at 1.6s, 1.7s -> no cue events, no empty window false trigger.
      await demand(1.6, 2)
      await demand(1.7, 3)
      expect(drainCues()).toEqual([])

      // 3. Enter empty gap [3.0, 6.0) at 3.5s -> exits cue 0, caches empty window.
      const rGap1 = await demand(3.5, 4)
      expect(rGap1.cached).toBe(false)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].exited.map((c: any) => c.index)).toEqual([0])

      // 4. Subsequent frames inside [3.0, 6.0) (both forward and backward!) hit emptyWindow cache!
      const rGap2 = await demand(4.2, 5)
      expect(rGap2.cached).toBe(true)
      const rGap3 = await demand(3.1, 6)
      expect(rGap3.cached).toBe(true)
      expect(drainCues()).toEqual([])

      // 5. Empty-to-empty seek to 9.0s (past cue 1 [6.0, 8.0)): first frame renders, next frame hits new empty window!
      const rGap4 = await demand(9.0, 7)
      expect(rGap4.cached).toBe(false)
      const rGap5 = await demand(9.5, 8)
      expect(rGap5.cached).toBe(true)

      // 6. createEvent adds cue 2 at [10.0, 12.0) via extendCueTimes -> invalidates empty window & tracks cue!
      worker.postMessage({
        target: 'createEvent',
        event: { Start: 10000, Duration: 2000, Text: 'created' }
      })
      const rCreated = await demand(10.5, 9)
      expect(rCreated.cached).toBe(false)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].entered.map((c: any) => c.index)).toEqual([2])
      expect(cues[0].entered[0].text).toBe('created')

      // 7. setEvent moves cue 2 to [20.0, 22.0) -> cue 2 exits at 10.6s and enters at 20.5s!
      worker.postMessage({
        target: 'setEvent',
        index: 2,
        event: { Start: 20000, Duration: 2000 }
      })
      await demand(10.6, 10)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].exited.map((c: any) => c.index)).toEqual([2])

      await demand(20.5, 11)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].entered.map((c: any) => c.index)).toEqual([2])

      // 8. removeEvent removes cue 2 -> exits cue 2 and empty window covers 20.6s.
      worker.postMessage({ target: 'removeEvent', index: 2 })
      await demand(20.6, 12)
      cues = drainCues()
      expect(cues.some((c: any) => c.exited.some((e: any) => e.index === 2))).toBe(true)
      const rAfterRemove = await demand(20.7, 13)
      expect(rAfterRemove.cached).toBe(true)

      // 9. Streaming: initStreamingTrack, appendSubtitleChunk, pruneEvents, flushEvents.
      worker.postMessage({ target: 'initStreamingTrack', options: { header, format: 'ass' } })
      await waitFor((m) => m?.target === 'trackReady')
      drainCues()

      worker.postMessage({ target: 'appendSubtitleChunk', content: 'chunk-a', start: 2, duration: 2 })
      await waitFor((m) => m?.target === 'streamingAck')
      worker.postMessage({ target: 'appendSubtitleChunk', content: 'chunk-b', start: 8, duration: 2 })
      await waitFor((m) => m?.target === 'streamingAck')

      await demand(2.5, 14)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].entered.map((c: any) => c.text)).toEqual(['chunk-a'])

      // Empty gap between chunk-a [2,4) and chunk-b [8,10)
      await demand(5.0, 15)
      drainCues()
      const rStreamGap = await demand(6.0, 16)
      expect(rStreamGap.cached).toBe(true)

      // pruneEvents before 5s removes chunk-a, keeping chunk-b at index 0.
      worker.postMessage({ target: 'pruneEvents', before: 5 })
      await demand(8.5, 17)
      cues = drainCues()
      expect(cues).toHaveLength(1)
      expect(cues[0].entered.map((c: any) => c.text)).toEqual(['chunk-b'])

      // flushEvents clears all remaining cues.
      worker.postMessage({ target: 'flushEvents' })
      await demand(8.6, 18)
      cues = drainCues()
      expect(cues.some((c: any) => c.exited.some((e: any) => e.text === 'chunk-b'))).toBe(true)
      const rFlushedGap = await demand(8.7, 19)
      expect(rFlushedGap.cached).toBe(true)

      // Verify zero WASM getEmptyWindow calls and zero dead getEventTimeRange scans.
      const stats = await getMockStats()
      expect(stats.getEmptyWindowCalls).toBe(0)
      expect(stats.getEventTimeRangeCalls).toBe(0)
    } finally {
      worker.terminate()
    }
  })

  test('createEvent and setEvent scale linearly (no O(N^2) rebuildCueTimes) and cueTracking=false skips computeEmptyWindow on static frames', async () => {
    const { worker, demand, getMockStats } = await createMockWorker({ cueTracking: true })
    try {
      const before = await getMockStats()
      const N = 200
      for (let i = 0; i < N; i++) {
        worker.postMessage({
          target: 'createEvent',
          event: { Start: i * 1000, Duration: 500, Text: `e${i}` }
        })
      }
      const afterCreate = await getMockStats()
      // O(1) extendCueTimes does <= 6 eventGetInt calls per createEvent, vs ~N^2 = 40,000!
      expect(afterCreate.eventGetIntCalls - before.eventGetIntCalls).toBeLessThan(N * 8)

      for (let i = 0; i < 50; i++) {
        worker.postMessage({
          target: 'setEvent',
          index: i,
          event: { Start: i * 1000 + 100, Duration: 400 }
        })
      }
      const afterSet = await getMockStats()
      // O(1) updateCueTime does 2 eventGetInt calls per setEvent, vs 50 * 2 * 200 = 20,000!
      expect(afterSet.eventGetIntCalls - afterCreate.eventGetIntCalls).toBeLessThan(50 * 4)
      expect(afterSet.getEventTimeRangeCalls).toBe(0)
    } finally {
      worker.terminate()
    }

    // Also verify cueTracking: false still uses WASM getEmptyWindow ONLY on real empty frames,
    // NOT on unchanged active-subtitle frames!
    const noCue = await createMockWorker({ cueTracking: false })
    try {
      // First active frame at 1.5s: changed=2, count=1 -> NOT empty.
      await noCue.demand(1.5, 1)
      // 20 static subtitle frames at 1.51..1.70: changed=0, count=0 -> MUST NOT call getEmptyWindow!
      for (let i = 1; i <= 20; i++) {
        await noCue.demand(1.5 + i * 0.01, i + 1)
      }
      const afterStatic = await noCue.getMockStats()
      expect(afterStatic.getEmptyWindowCalls).toBe(0)

      // Enter genuine empty gap at 3.5s -> calls WASM getEmptyWindow ONCE, then skips WASM!
      await noCue.demand(3.5, 30)
      const rCached = await noCue.demand(4.0, 31)
      expect(rCached.cached).toBe(true)
      const afterGap = await noCue.getMockStats()
      expect(afterGap.getEmptyWindowCalls).toBe(1)
    } finally {
      noCue.worker.terminate()
    }
  })
})
