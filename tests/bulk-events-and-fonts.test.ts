import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import AkariSub from '../src/ts/akarisub'
import type { ASSEvent } from '../src/ts/types'
import {
  dropBlur,
  endsInsideEmbeddedAssets,
  findEventsSectionBounds,
  fixPlayRes,
  stripEmbeddedAssetSections,
  stripEmbeddedAssetSectionsBytes,
  stripLeadingEmbeddedAssetTail,
  unpackEvents
} from '../src/ts/utils'

const encoder = new TextEncoder()

const packManualEvents = (events: Omit<ASSEvent, '_index'>[], redact = false) => {
  const count = events.length
  const ints = new Int32Array(count * 8)
  const parts: string[] = []
  for (let i = 0; i < count; i++) {
    const e = events[i]
    const base = i * 8
    ints[base] = e.Start
    ints[base + 1] = e.Duration
    ints[base + 2] = e.ReadOrder
    ints[base + 3] = e.Layer
    ints[base + 4] = Number(e.Style)
    ints[base + 5] = e.MarginL
    ints[base + 6] = e.MarginR
    ints[base + 7] = e.MarginV
    if (!redact) {
      parts.push(e.Name, '\0', e.Effect, '\0', e.Text, '\0')
    }
  }
  const strBytes = redact ? new Uint8Array(0) : encoder.encode(parts.join(''))
  return { count, ints, strBytes }
}

describe('unpackEvents and packed getEvents', () => {
  test('unpacks empty, ASCII, Unicode/CJK/emoji, empty strings, and high style indices identically', () => {
    expect(unpackEvents(0, new Int32Array(0), new Uint8Array(0))).toEqual([])

    const sample: Omit<ASSEvent, '_index'>[] = [
      {
        Start: 0,
        Duration: 2500,
        ReadOrder: 0,
        Layer: 0,
        Style: '0',
        MarginL: 10,
        MarginR: 20,
        MarginV: 30,
        Name: '',
        Effect: '',
        Text: 'Hello, world!'
      },
      {
        Start: 3100,
        Duration: 4200,
        ReadOrder: 7,
        Layer: 2,
        Style: '300',
        MarginL: 0,
        MarginR: 0,
        MarginV: 0,
        Name: 'さくら 🌸',
        Effect: 'karaoke;scroll',
        Text: '{\\an8\\pos(640,360)}日本語・한국어・中文 🎬 "quoted" \\N line2'
      },
      {
        Start: 9000,
        Duration: 0,
        ReadOrder: 8,
        Layer: -1,
        Style: '-1',
        MarginL: 0,
        MarginR: 0,
        MarginV: 0,
        Name: '',
        Effect: '',
        Text: ''
      }
    ]

    const packed = packManualEvents(sample)
    const unpacked = unpackEvents(packed.count, packed.ints, packed.strBytes)
    expect(unpacked).toEqual(sample.map((event, i) => ({ ...event, _index: i })))
  })

  test('redacted packed events leave strings empty while preserving all int fields', () => {
    const sample: Omit<ASSEvent, '_index'>[] = [
      {
        Start: 1200,
        Duration: 3400,
        ReadOrder: 5,
        Layer: 1,
        Style: '2',
        MarginL: 12,
        MarginR: 14,
        MarginV: 16,
        Name: 'SecretSpeaker',
        Effect: 'SecretEffect',
        Text: 'SecretDialogue'
      }
    ]

    const packed = packManualEvents(sample, true)
    const unpacked = unpackEvents(packed.count, packed.ints, packed.strBytes)
    expect(unpacked).toEqual([
      {
        Start: 1200,
        Duration: 3400,
        ReadOrder: 5,
        Layer: 1,
        Style: '2',
        MarginL: 12,
        MarginR: 14,
        MarginV: 16,
        Name: '',
        Effect: '',
        Text: '',
        _index: 0
      }
    ])
  })

  test('AkariSub.getEvents unpacks packed binary payloads and falls back to legacy events arrays', async () => {
    const sample: Omit<ASSEvent, '_index'>[] = [
      {
        Start: 1000,
        Duration: 2000,
        ReadOrder: 0,
        Layer: 0,
        Style: '0',
        MarginL: 0,
        MarginR: 0,
        MarginV: 0,
        Name: 'Alice',
        Effect: '',
        Text: 'Packed event'
      }
    ]
    const packed = packManualEvents(sample)

    const packedRenderer = Object.create(AkariSub.prototype) as AkariSub & {
      _fetchFromWorker: (msg: Record<string, unknown>) => Promise<unknown>
    }
    packedRenderer._fetchFromWorker = async () => ({
      target: 'getEvents',
      packed: true,
      ...packed
    })
    await expect(packedRenderer.getEvents()).resolves.toEqual([{ ...sample[0], _index: 0 }])

    const legacyRenderer = Object.create(AkariSub.prototype) as AkariSub & {
      _fetchFromWorker: (msg: Record<string, unknown>) => Promise<unknown>
    }
    legacyRenderer._fetchFromWorker = async () => ({
      target: 'getEvents',
      events: [{ ...sample[0], _index: 0 }]
    })
    await expect(legacyRenderer.getEvents()).resolves.toEqual([{ ...sample[0], _index: 0 }])
  })

  test('AkariSub.debug setter syncs setDebug to worker on change only', () => {
    const sent: Array<{ target: string; data: Record<string, unknown> }> = []
    const renderer = Object.create(AkariSub.prototype) as any
    renderer._debug = false
    renderer._destroyed = false
    renderer._worker = {}
    renderer.sendMessage = async (target: string, data: Record<string, unknown>) => {
      sent.push({ target, data })
    }

    renderer.debug = false
    expect(sent).toEqual([])
    renderer.debug = true
    expect(renderer.debug).toBe(true)
    expect(sent).toEqual([{ target: 'setDebug', data: { debug: true } }])
    renderer.debug = false
    expect(sent).toEqual([
      { target: 'setDebug', data: { debug: true } },
      { target: 'setDebug', data: { debug: false } }
    ])
  })
})

describe('embedded [Fonts] and [Graphics] preservation', () => {
  const trickyFontPayload = [
    'fontname: FakeEmbedded_0.ttf',
    '!!#$%&()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`',
    '[NOT_A_SECTION_UU_LINE_STARTING_WITH_BRACKET_AND_ENDING_WITH_BRACKET]',
    '\\pos(1920,1080)\\move(1920,1080,100,200)\\fs60\\blur5\\bord4\\p1 m 0 0 l 100 100',
    '[\\]^_`!#$%&()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  ].join('\n')

  const trickyGraphicsPayload = [
    'filename: sprite.png',
    '\\blur8\\pos(3840,2160)\\fs99\\p1 m 10 20 l 30 40',
    '[ANOTHER_UU_LINE_WITH_BRACKETS]'
  ].join('\n')

  test('fixPlayRes scales [Events] while preserving [Fonts] and [Graphics] byte-for-byte', () => {
    const ass = [
      '[Script Info]',
      'PlayResX: 1280',
      'PlayResY: 720',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize',
      'Style: Default,Arial,40',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\pos(1920,1080)\\fs60\\blur3\\bord3}Scaled',
      '',
      '[Fonts]',
      trickyFontPayload,
      '',
      '[Graphics]',
      trickyGraphicsPayload
    ].join('\n')

    const fixed = fixPlayRes(ass)

    // Events tags are scaled from 1080p -> 720p (2/3)
    expect(fixed).toContain('{\\pos(1280,720)\\fs40\\blur2\\bord2}Scaled')

    // [Fonts] and [Graphics] blocks remain byte-for-byte identical
    const origFontsIdx = ass.indexOf('[Fonts]')
    const fixedFontsIdx = fixed.indexOf('[Fonts]')
    expect(fixedFontsIdx).toBeGreaterThan(0)
    expect(fixed.slice(fixedFontsIdx)).toBe(ass.slice(origFontsIdx))
  })

  test('fixPlayRes preserves [Fonts] placed before [Events] and ignores oversized tags inside [Fonts]', () => {
    const ass = [
      '[Script Info]',
      'PlayResX: 1280',
      'PlayResY: 720',
      '',
      '[Fonts]',
      trickyFontPayload,
      '',
      '[Events]',
      'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\pos(640,360)}AlreadyInBounds'
    ].join('\n')

    // Because [Fonts] has \pos(1920,1080) but [Events] only has \pos(640,360),
    // fixPlayRes must NOT be tricked by [Fonts] into scaling [Events].
    expect(fixPlayRes(ass)).toBe(ass)
  })

  test('dropBlur strips \\blur from [Events] while preserving [Fonts] and [Graphics] byte-for-byte', () => {
    const ass = [
      '[Script Info]',
      'Title: BlurTest',
      '',
      '[Events]',
      'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\blur4.5\\fs40}Clear',
      '',
      '[Fonts]',
      trickyFontPayload,
      '',
      '[Graphics]',
      trickyGraphicsPayload
    ].join('\n')

    const dropped = dropBlur(ass)
    expect(dropped).toContain('{\\fs40}Clear')
    expect(dropped.slice(dropped.indexOf('[Fonts]'))).toBe(ass.slice(ass.indexOf('[Fonts]')))
  })

  test('stripEmbeddedAssetSections and stripEmbeddedAssetSectionsBytes produce identical output', () => {
    const assWithBomCrlf =
      '\uFEFF[Script Info]\r\nTitle: Test\r\n\r\n[Fonts]\r\n' +
      trickyFontPayload.replace(/\n/g, '\r\n') +
      '\r\n[Events]\r\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,日本語\r\n[Graphics]\r\n' +
      trickyGraphicsPayload.replace(/\n/g, '\r\n')

    const strippedStr = stripEmbeddedAssetSections(assWithBomCrlf)
    const strippedBytes = new TextDecoder('utf-8').decode(
      stripEmbeddedAssetSectionsBytes(encoder.encode(assWithBomCrlf))
    )

    expect(strippedStr).not.toContain('FakeEmbedded_0.ttf')
    expect(strippedStr).not.toContain('sprite.png')
    expect(strippedStr).toContain('[Script Info]')
    expect(strippedStr).toContain('[Events]')
    expect(strippedStr).toContain('日本語')
    expect(strippedBytes).toBe(strippedStr.replace(/^\uFEFF/, ''))

    const bounds = findEventsSectionBounds(assWithBomCrlf)
    expect(bounds).not.toBeNull()
    const eventsSlice = assWithBomCrlf.slice(bounds!.start, bounds!.end)
    expect(eventsSlice).toContain('日本語')
    expect(eventsSlice).not.toContain('sprite.png')
  })

  test('streaming embedded asset chunk helpers track entry and exit', () => {
    expect(endsInsideEmbeddedAssets('[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi\n')).toBe(false)
    expect(endsInsideEmbeddedAssets('[Events]\nDialogue: ...\n[Fonts]\nfontname: a.ttf\nABCD\n')).toBe(true)
    expect(stripLeadingEmbeddedAssetTail('MORE_UU_DATA\n[FAKE_UU_BRACKET]\n')).toBeNull()
    expect(stripLeadingEmbeddedAssetTail('MORE_UU_DATA\n[Events]\nDialogue: ok\n')).toBe('[Events]\nDialogue: ok\n')
  })
})

const wasmGluePath = resolve(import.meta.dir, '../pkg/akarisub.js')
const wasmBinPath = resolve(import.meta.dir, '../pkg/akarisub.wasm')
const defaultFontPath = resolve(import.meta.dir, '../assets/default.woff2')
const hasWasm = existsSync(wasmGluePath) && existsSync(wasmBinPath) && existsSync(defaultFontPath)

async function loadWasmModule() {
  if (typeof (globalThis as any).self === 'undefined') {
    ;(globalThis as any).self = globalThis
  }
  const { default: factory } = await import(wasmGluePath)
  const wasmBytes = readFileSync(wasmBinPath)
  const mod = await factory({ wasm: wasmBytes })
  return mod as any
}

const writeCString = (mod: any, str: string): number => {
  const bytes = encoder.encode(str)
  const ptr = mod._malloc(bytes.length + 1)
  ;(globalThis as any).HEAPU8.set(bytes, ptr)
  ;(globalThis as any).HEAPU8[ptr + bytes.length] = 0
  return ptr
}

const readCStringFromHeap = (ptr: number): string => {
  if (!ptr) return ''
  const heap: Uint8Array = (globalThis as any).HEAPU8
  let end = ptr
  while (heap[end] !== 0) end++
  return new TextDecoder('utf-8').decode(heap.subarray(ptr, end))
}

describe.skipIf(!hasWasm)('WASM integration: pack_events, log_level, styleOverride slot reuse', () => {
  test('akarisub_pack_events matches legacy per-field getters 100% identically', async () => {
    const mod = await loadWasmModule()
    const fallbackPtr = writeCString(mod, '')
    const handle = mod._akarisub_create(1280, 720, fallbackPtr, 0)
    mod._free(fallbackPtr)

    try {
      const lines = [
        '[Script Info]',
        'ScriptType: v4.00+',
        'PlayResX: 1280',
        'PlayResY: 720',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
        'Style: Sign,Arial,36,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,8,15,25,35,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello World',
        'Dialogue: 2,0:00:04.00,0:00:07.25,Sign,さくら 🌸,12,34,56,Banner;20,{\\an8}日本語テスト & 漢字 🎬',
        'Dialogue: 1,0:00:08.00,0:00:08.00,Default,,0,0,0,,'
      ]
      for (let i = 0; i < 500; i++) {
        const s = 10 + i
        const h = Math.floor(s / 3600)
        const m = Math.floor((s % 3600) / 60)
        const sec = s % 60
        const ts = `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.00`
        const te = `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.50`
        lines.push(`Dialogue: ${i % 3},${ts},${te},${i % 2 === 0 ? 'Default' : 'Sign'},Speaker${i % 5},0,0,0,,Line #${i} テスト`)
      }

      const trackPtr = writeCString(mod, lines.join('\n'))
      mod._akarisub_create_track_mem(handle, trackPtr)
      mod._free(trackPtr)

      const count: number = mod._akarisub_get_event_count(handle)
      expect(count).toBe(503)

      // Legacy per-field read
      const legacy: ASSEvent[] = []
      for (let i = 0; i < count; i++) {
        legacy.push({
          Start: mod._akarisub_event_get_int(handle, i, 0),
          Duration: mod._akarisub_event_get_int(handle, i, 1),
          ReadOrder: mod._akarisub_event_get_int(handle, i, 2),
          Layer: mod._akarisub_event_get_int(handle, i, 3),
          Style: String(mod._akarisub_event_get_int(handle, i, 4)),
          MarginL: mod._akarisub_event_get_int(handle, i, 5),
          MarginR: mod._akarisub_event_get_int(handle, i, 6),
          MarginV: mod._akarisub_event_get_int(handle, i, 7),
          Name: readCStringFromHeap(mod._akarisub_event_get_str(handle, i, 0)),
          Text: readCStringFromHeap(mod._akarisub_event_get_str(handle, i, 2)),
          Effect: readCStringFromHeap(mod._akarisub_event_get_str(handle, i, 1)),
          _index: i
        })
      }

      // Bulk packed read
      const metaPtr = mod._malloc(16)
      let intsPtr = 0
      let strsPtr = 0
      try {
        const ok = mod._akarisub_pack_events(handle, 0, metaPtr)
        expect(ok).toBe(1)
        const heap: Uint8Array = (globalThis as any).HEAPU8
        const meta = new Int32Array(heap.buffer, metaPtr, 4)
        const packedCount = meta[0]
        intsPtr = meta[1] >>> 0
        strsPtr = meta[2] >>> 0
        const strsLen = meta[3] >>> 0

        const ints = new Int32Array(packedCount * 8)
        ints.set(new Int32Array(heap.buffer, intsPtr, packedCount * 8))
        const strBytes = new Uint8Array(strsLen)
        strBytes.set(heap.subarray(strsPtr, strsPtr + strsLen))

        const packed = unpackEvents(packedCount, ints, strBytes)
        expect(packed).toEqual(legacy)
      } finally {
        if (strsPtr) mod._free(strsPtr)
        if (intsPtr) mod._free(intsPtr)
        mod._free(metaPtr)
      }

      // Redacted bulk packed read
      const metaPtr2 = mod._malloc(16)
      let intsPtr2 = 0
      let strsPtr2 = 0
      try {
        const ok = mod._akarisub_pack_events(handle, 1, metaPtr2)
        expect(ok).toBe(1)
        const heap: Uint8Array = (globalThis as any).HEAPU8
        const meta = new Int32Array(heap.buffer, metaPtr2, 4)
        const packedCount = meta[0]
        intsPtr2 = meta[1] >>> 0
        strsPtr2 = meta[2] >>> 0
        const strsLen2 = meta[3] >>> 0
        expect(strsPtr2).toBe(0)
        expect(strsLen2).toBe(0)

        const ints = new Int32Array(packedCount * 8)
        ints.set(new Int32Array(heap.buffer, intsPtr2, packedCount * 8))
        const redacted = unpackEvents(packedCount, ints, new Uint8Array(0))
        expect(redacted[0]).toEqual({ ...legacy[0], Name: '', Effect: '', Text: '' })
        expect(redacted[1]).toEqual({ ...legacy[1], Name: '', Effect: '', Text: '' })
      } finally {
        if (strsPtr2) mod._free(strsPtr2)
        if (intsPtr2) mod._free(intsPtr2)
        mod._free(metaPtr2)
      }
    } finally {
      mod._akarisub_destroy(handle)
    }
  })

  test('log_level suppresses MSGL_WARN spam when debug is false and enables it when debug is true', async () => {
    const mod = await loadWasmModule()
    const assMissingGlyphs = [
      '[Script Info]',
      'ScriptType: v4.00+',
      'PlayResX: 1280',
      'PlayResY: 720',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Default,Liberation Sans,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,2,2,10,10,10,1',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:00.00,0:00:01.50,Default,,0,0,0,,日本語テスト',
      'Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,漢字文字確認',
      'Dialogue: 0,0:00:03.00,0:00:04.50,Default,,0,0,0,,別行表示検証'
    ].join('\n')

    const origLog = console.log
    const origErr = console.error
    const logs: string[] = []
    console.log = (...args: unknown[]) => logs.push(args.join(' '))
    console.error = (...args: unknown[]) => logs.push(args.join(' '))

    const outPtr = mod._malloc(4096 * 4)
    try {
      // 1. debug = 0 => zero warning spam on missing glyphs
      const fbPtr = writeCString(mod, 'Liberation Sans')
      const hSilent = mod._akarisub_create(1280, 720, fbPtr, 0)
      mod._free(fbPtr)

      const fontBytes = readFileSync(defaultFontPath)
      const fPtr = mod._malloc(fontBytes.length)
      ;(globalThis as any).HEAPU8.set(fontBytes, fPtr)
      const fnPtr = writeCString(mod, 'default.woff2')
      expect(mod._akarisub_add_font(hSilent, fnPtr, fPtr, fontBytes.length)).toBe(1)
      mod._free(fnPtr)
      mod._akarisub_reload_fonts(hSilent)

      const trackPtr1 = writeCString(mod, assMissingGlyphs)
      mod._akarisub_create_track_mem(hSilent, trackPtr1)
      mod._free(trackPtr1)
      mod._akarisub_render_blend_collect(hSilent, 1.0, 1, outPtr, 4096)

      const silentWarnings = logs.filter((line) => line.includes('fontselect:'))
      expect(silentWarnings.length).toBe(0)

      // 2. Enable log_level = 3 dynamically => fontselect warnings appear for new missing glyphs
      mod._akarisub_set_log_level(hSilent, 3)
      mod._akarisub_render_blend_collect(hSilent, 2.0, 1, outPtr, 4096)
      const debugWarnings = logs.filter((line) => line.includes('fontselect:'))
      expect(debugWarnings.length).toBeGreaterThan(0)

      // 3. Disable log_level = 1 dynamically => warnings stop again on new missing glyphs
      const countBeforeSilence = logs.length
      mod._akarisub_set_log_level(hSilent, 1)
      mod._akarisub_render_blend_collect(hSilent, 3.5, 1, outPtr, 4096)
      expect(logs.length).toBe(countBeforeSilence)

      mod._akarisub_destroy(hSilent)
    } finally {
      mod._free(outPtr)
      console.log = origLog
      console.error = origErr
    }
  })

  test('repeated styleOverride reuses a single style slot instead of growing getStyleCount', async () => {
    const mod = await loadWasmModule()
    const fbPtr = writeCString(mod, '')
    const handle = mod._akarisub_create(1280, 720, fbPtr, 0)
    mod._free(fbPtr)

    try {
      const ass = [
        '[Script Info]',
        'ScriptType: v4.00+',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize',
        'Style: Default,Arial,48',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Test'
      ].join('\n')
      const trackPtr = writeCString(mod, ass)
      mod._akarisub_create_track_mem(handle, trackPtr)
      mod._free(trackPtr)

      const initialStyles = mod._akarisub_get_style_count(handle)
      // Simulate worker's overrideStyleIndex slot reuse pattern directly against WASM
      let overrideIdx = -1
      for (let i = 0; i < 50; i++) {
        if (overrideIdx < 0 || overrideIdx >= mod._akarisub_get_style_count(handle)) {
          overrideIdx = mod._akarisub_alloc_style(handle)
        }
        mod._akarisub_style_set_num(handle, overrideIdx, 0, 20 + i)
        mod._akarisub_style_override_index(handle, overrideIdx)
      }
      expect(mod._akarisub_get_style_count(handle)).toBe(initialStyles + 1)
      expect(mod._akarisub_style_get_num(handle, overrideIdx, 0)).toBe(69)
    } finally {
      mod._akarisub_destroy(handle)
    }
  })
})
