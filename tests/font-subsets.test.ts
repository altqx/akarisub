import { describe, expect, test } from 'bun:test'
import {
  CodepointIndex,
  collectUnicodeScripts,
  collectUnicodeScriptsFromAss,
  expandScriptAlias,
  parseUnicodeRange,
  stripAssOverrides
} from '../src/ts/unicode-scripts'
import {
  availableFontsHaveAsciiUnicodeRange,
  availableFontsHaveSubsets,
  collectNeededScripts,
  extractAssFontFamilies,
  extractEventFontFamilies,
  fontFamilyHasSubsets,
  matchFontSubsets,
  normalizeFontFamilySource,
  subsetIdentity
} from '../src/ts/font-subsets'

describe('unicode-range parsing', () => {
  test('parses closed ranges, singles, and wildcards', () => {
    expect(parseUnicodeRange('U+0000-00FF, U+3040-309F')).toEqual([
      [0x0000, 0x00ff],
      [0x3040, 0x309f]
    ])
    expect(parseUnicodeRange('U+20B4')).toEqual([[0x20b4, 0x20b4]])
    expect(parseUnicodeRange('U+00??')).toEqual([[0x0000, 0x00ff]])
  })

  test('caches, sorts, and merges overlapping or adjacent ranges', () => {
    const first = parseUnicodeRange('U+4E10-4E20, U+4E00-4E0F, U+0041-005A, u+0050-0060')
    expect(first).toEqual([
      [0x0041, 0x0060],
      [0x4e00, 0x4e20]
    ])
    const second = parseUnicodeRange('U+4E10-4E20, U+4E00-4E0F, U+0041-005A, u+0050-0060')
    expect(second).toBe(first)
  })
})

describe('script detection', () => {
  test('maps CJK and aliases', () => {
    expect([...collectUnicodeScripts('Hello')]).toEqual(['latn'])
    expect(collectUnicodeScripts('こんにちは').has('hira')).toBe(true)
    expect(collectUnicodeScripts('カタカナ').has('kana')).toBe(true)
    expect(collectUnicodeScripts('字幕').has('hani')).toBe(true)
    expect(collectUnicodeScripts('한글').has('hang')).toBe(true)
    expect(collectUnicodeScripts('𠀀').has('hani')).toBe(true)
    expect(expandScriptAlias('cjk').sort()).toEqual(['hang', 'hani', 'hira', 'kana'])
    expect(expandScriptAlias('jp')).toEqual(['hira', 'kana', 'hani'])
  })

  test('ignores ASS override tags when collecting scripts without stripping unclosed braces', () => {
    expect(stripAssOverrides('{\\an8\\fnArial}字幕')).toBe('字幕')
    expect(collectUnicodeScriptsFromAss('{\\an8}字幕').has('hani')).toBe(true)
    expect(collectUnicodeScriptsFromAss('{\\an8}字幕').has('latn')).toBe(false)
    // Unclosed `{` behaves like /\{[^}]*\}/g and is not stripped.
    expect(collectUnicodeScriptsFromAss('{unclosed').has('latn')).toBe(true)
  })
})

describe('CodepointIndex', () => {
  test('indexes BMP, ASCII, CJK, and astral/emoji codepoints while skipping ASS overrides', () => {
    const scripts = new Set<string>()
    const index = CodepointIndex.fromAss('{\\an8\\fnArial}Hello 字幕 😀 𠀀', scripts)

    expect(scripts.has('latn')).toBe(true)
    expect(scripts.has('hani')).toBe(true)
    expect(index.has('H'.codePointAt(0)!)).toBe(true)
    expect(index.has('A'.codePointAt(0)!)).toBe(false) // Only appeared inside {\fnArial}
    expect(index.has('字'.codePointAt(0)!)).toBe(true)
    expect(index.has(0x1f600)).toBe(true)
    expect(index.has(0x20000)).toBe(true)

    expect(index.overlapsRanges([[0x0041, 0x0041]])).toBe(false)
    expect(index.overlapsRanges([[0x0048, 0x0048]])).toBe(true)
    expect(index.overlapsRanges([[0x4e00, 0x9fff]])).toBe(true)
    expect(index.overlapsRanges([[0x1f600, 0x1f64f]])).toBe(true)
    expect(index.overlapsRanges([[0x20000, 0x2a6df]])).toBe(true)
    expect(index.overlapsRanges([[0x1f700, 0x1f7ff]])).toBe(false)
  })

  test('handles BMP bitset word boundaries (bit 0, bit 31, cross-word, and U+FFFF)', () => {
    const index = CodepointIndex.fromText('\u0000\u001f\u0020\uffff')
    expect(index.overlapsRanges([[0x0000, 0x0000]])).toBe(true)
    expect(index.overlapsRanges([[0x0001, 0x001e]])).toBe(false)
    expect(index.overlapsRanges([[0x001f, 0x001f]])).toBe(true)
    expect(index.overlapsRanges([[0x001f, 0x0020]])).toBe(true)
    expect(index.overlapsRanges([[0x0021, 0xfffe]])).toBe(false)
    expect(index.overlapsRanges([[0xffff, 0xffff]])).toBe(true)
  })

  test('supports recordAscii=false fast path for non-ASCII subset matching', () => {
    const scripts = new Set<string>(['latn'])
    const index = CodepointIndex.fromAss('Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,字幕', scripts, false)
    expect(index.has('D'.codePointAt(0)!)).toBe(false)
    expect(index.has('字'.codePointAt(0)!)).toBe(true)
    expect(scripts.has('hani')).toBe(true)
    expect(index.overlapsRanges(parseUnicodeRange('U+4E00-9FFF'))).toBe(true)
  })

  test('handles astral-only text cleanly', () => {
    const index = CodepointIndex.fromAss('{\\fnArial}😀')
    expect(index.hasAny).toBe(true)
    expect(index.overlapsRanges([[0x0000, 0xffff]])).toBe(false)
    expect(index.overlapsRanges([[0x1f600, 0x1f64f]])).toBe(true)
  })
})

describe('font subset matching', () => {
  test('treats a URL as a single unconstrained source', () => {
    expect(normalizeFontFamilySource('/fonts/noto.woff2')).toEqual([{ src: '/fonts/noto.woff2' }])
    expect(fontFamilyHasSubsets('/fonts/noto.woff2')).toBe(false)
    expect(availableFontsHaveSubsets({ noto: '/fonts/noto.woff2' })).toBe(false)
    expect(
      fontFamilyHasSubsets([
        { src: '/latin.woff2', unicodeRange: 'U+0000-00FF' },
        { src: '/han.woff2', scripts: ['hani'] }
      ])
    ).toBe(true)
    expect(
      availableFontsHaveSubsets({
        noto: [{ src: '/han.woff2', unicodeRange: 'U+4E00-9FFF' }]
      })
    ).toBe(true)
    expect(
      availableFontsHaveAsciiUnicodeRange({
        noto: [{ src: '/han.woff2', unicodeRange: 'U+4E00-9FFF' }]
      })
    ).toBe(false)
    expect(
      availableFontsHaveAsciiUnicodeRange({
        noto: [{ src: '/latin.woff2', unicodeRange: 'U+0000-00FF' }]
      })
    ).toBe(true)
  })

  test('loads only slices that overlap the current scripts', () => {
    const family = [
      { src: '/latin.woff2', unicodeRange: 'U+0000-00FF' },
      { src: '/hira.woff2', scripts: ['hira'] },
      { src: '/han.woff2', scripts: ['hani'] },
      { src: '/hang.woff2', scripts: ['hang'] }
    ]
    const latinOnly = collectNeededScripts('Hello')
    expect(matchFontSubsets('noto', family, latinOnly).map((item) => item.subset.src)).toEqual(['/latin.woff2'])

    const japanese = collectNeededScripts('Hello こんにちは字幕', latinOnly)
    expect(matchFontSubsets('noto', family, japanese, 'Hello こんにちは字幕').map((item) => item.subset.src)).toEqual([
      '/latin.woff2',
      '/hira.woff2',
      '/han.woff2'
    ])
  })

  test('matches unicodeRange subsets across ASCII, CJK, astral, overrides, and skips already-loaded subsets', () => {
    const family = [
      { src: '/ascii.woff2', unicodeRange: 'U+0041-005A' },
      { src: '/cjk-0.woff2', unicodeRange: 'U+4E00-5FFF' },
      { src: '/cjk-1.woff2', unicodeRange: 'U+6000-6FFF' },
      { src: '/emoji.woff2', unicodeRange: 'U+1F600-1F64F' }
    ]

    // `{\fnArial}` must not match `/ascii.woff2` (U+0041-005A).
    const scripts = new Set<string>()
    const idx = CodepointIndex.fromAss('{\\an8\\fnArial}字幕😀', scripts)
    const firstMatches = matchFontSubsets('noto', family, scripts, idx)
    expect(firstMatches.map((m) => m.subset.src)).toEqual(['/cjk-0.woff2', '/emoji.woff2'])

    // Already-loaded subsets are skipped before range matching.
    const loaded = new Set<string>(firstMatches.map((m) => m.identity))
    expect(matchFontSubsets('noto', family, scripts, idx, loaded)).toEqual([])

    // Adding a new event with ASCII 'Z' and CJK U+611B only matches the two newly needed slices.
    idx.addAssText('Z愛', scripts)
    const nextMatches = matchFontSubsets('noto', family, scripts, idx, loaded)
    expect(nextMatches.map((m) => m.subset.src)).toEqual(['/ascii.woff2', '/cjk-1.woff2'])
    expect(nextMatches.map((m) => m.identity)).toEqual([
      subsetIdentity('noto', 0, family[0]),
      subsetIdentity('noto', 2, family[2])
    ])
  })

  test('unconstrained sources always match and CodepointIndex respects skipAssOverrides', () => {
    expect(matchFontSubsets('full', [{ src: '/full.woff2' }], new Set(['latn'])).map((m) => m.subset.src)).toEqual([
      '/full.woff2'
    ])
    expect(CodepointIndex.fromText('{\\fnArial}字幕').overlapsRanges([[0x0041, 0x005a]])).toBe(true)
    expect(CodepointIndex.fromAss('{\\fnArial}字幕').overlapsRanges([[0x0041, 0x005a]])).toBe(false)
    expect(
      matchFontSubsets('ascii', [{ src: '/ascii.woff2', unicodeRange: 'U+0041-005A' }], new Set(), '{\\fnArial}字幕')
    ).toEqual([])
  })
})

describe('font family extraction and deduplication', () => {
  test('deduplicates thousands of repeated \\fn tags and discovers unique fonts past 1000 tags', () => {
    const repeated = Array.from({ length: 4500 }, (_, i) =>
      `Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fnArial\\fs20}line ${i}`
    ).join('\n')
    const ass = `[Script Info]
Title: test

[V4+ Styles]
Format: Name, Fontsize, Fontname, PrimaryColour
Style: Default,20,@MS Gothic,&H00FFFFFF
Style: Sign,20,Arial,&H00FFFFFF

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${repeated}
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\fnRoboto\\fnNoto Sans JP}late unique
`
    const families = extractAssFontFamilies(ass)
    expect([...families].sort()).toEqual(['arial', 'ms gothic', 'noto sans jp', 'roboto'])
  })

  test('extracts deduplicated \\fn families across batched appendEvents texts', () => {
    const texts = [
      '{\\fnNoto Sans JP}こんにちは',
      '{\\fnNoto Sans JP\\b1}字幕',
      '{\\fn@MS Mincho\\fnInter}mixed',
      'plain text without overrides',
      '{\\fn}reset font'
    ]
    const families = extractEventFontFamilies(texts)
    expect([...families].sort()).toEqual(['inter', 'ms mincho', 'noto sans jp'])

    // Verify batched CodepointIndex + subset matching across the event batch.
    const subsets = Array.from({ length: 50 }, (_, i) => ({
      src: `/sub-${i}.woff2`,
      unicodeRange: `U+${(0x4e00 + i * 0x100).toString(16)}-${(0x4eff + i * 0x100).toString(16)}`
    }))
    const scripts = new Set<string>(['latn'])
    const batchIndex = new CodepointIndex()
    for (const t of texts) batchIndex.addAssText(t, scripts, false)
    const matches = matchFontSubsets('noto sans jp', subsets, scripts, batchIndex)
    // '字' is U+5B57 (subset 13: 0x5B00-0x5BFF), '幕' is U+5E55 (subset 16: 0x5E00-0x5EFF).
    expect(matches.map((m) => m.index)).toEqual([13, 16])
  })
})
