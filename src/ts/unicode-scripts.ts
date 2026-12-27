/** Inclusive Unicode codepoint range. */
export type UnicodeRange = readonly [start: number, end: number]

/** OpenType-style script tags used for font subset matching. */
export type UnicodeScript =
  | 'arab'
  | 'armn'
  | 'beng'
  | 'cyrl'
  | 'deva'
  | 'ethi'
  | 'geor'
  | 'grek'
  | 'hang'
  | 'hani'
  | 'hebr'
  | 'hira'
  | 'kana'
  | 'khmr'
  | 'lao'
  | 'latn'
  | 'mymr'
  | 'taml'
  | 'thai'

type ScriptRange = readonly [start: number, end: number, script: UnicodeScript]

/**
 * Compact coverage for scripts that dominate subtitle font payload.
 * Ranges are inclusive and sorted by start for binary search.
 */
const SCRIPT_RANGES: readonly ScriptRange[] = [
  [0x0000, 0x024f, 'latn'],
  [0x0370, 0x03ff, 'grek'],
  [0x0400, 0x04ff, 'cyrl'],
  [0x0500, 0x052f, 'cyrl'],
  [0x0530, 0x058f, 'armn'],
  [0x0590, 0x05ff, 'hebr'],
  [0x0600, 0x06ff, 'arab'],
  [0x0750, 0x077f, 'arab'],
  [0x08a0, 0x08ff, 'arab'],
  [0x0900, 0x097f, 'deva'],
  [0x0980, 0x09ff, 'beng'],
  [0x0b80, 0x0bff, 'taml'],
  [0x0e00, 0x0e7f, 'thai'],
  [0x0e80, 0x0eff, 'lao'],
  [0x1000, 0x109f, 'mymr'],
  [0x10a0, 0x10ff, 'geor'],
  [0x1100, 0x11ff, 'hang'],
  [0x1200, 0x139f, 'ethi'],
  [0x1780, 0x17ff, 'khmr'],
  [0x1ab0, 0x1aff, 'latn'],
  [0x1c80, 0x1c8f, 'cyrl'],
  [0x1e00, 0x1eff, 'latn'],
  [0x2c60, 0x2c7f, 'latn'],
  [0x2de0, 0x2dff, 'cyrl'],
  [0x2e80, 0x2eff, 'hani'],
  [0x2f00, 0x2fdf, 'hani'],
  [0x3000, 0x303f, 'hani'],
  [0x3040, 0x309f, 'hira'],
  [0x30a0, 0x30ff, 'kana'],
  [0x3100, 0x312f, 'hani'],
  [0x3130, 0x318f, 'hang'],
  [0x31a0, 0x31bf, 'hani'],
  [0x31f0, 0x31ff, 'kana'],
  [0x3400, 0x4dbf, 'hani'],
  [0x4e00, 0x9fff, 'hani'],
  [0xa640, 0xa69f, 'cyrl'],
  [0xa720, 0xa7ff, 'latn'],
  [0xab30, 0xab6f, 'latn'],
  [0xac00, 0xd7af, 'hang'],
  [0xf900, 0xfaff, 'hani'],
  [0xfb50, 0xfdff, 'arab'],
  [0xfe70, 0xfefc, 'arab'],
  [0xff65, 0xff9f, 'kana'],
  [0x20000, 0x2a6df, 'hani'],
  [0x2a700, 0x2b73f, 'hani'],
  [0x2b740, 0x2b81f, 'hani'],
  [0x2b820, 0x2ceaf, 'hani']
]

const SCRIPT_ALIAS_TABLE: Record<string, readonly UnicodeScript[]> = {
  latin: ['latn'],
  latn: ['latn'],
  cyrillic: ['cyrl'],
  cyrl: ['cyrl'],
  greek: ['grek'],
  grek: ['grek'],
  arabic: ['arab'],
  arab: ['arab'],
  hebrew: ['hebr'],
  hebr: ['hebr'],
  armenian: ['armn'],
  armn: ['armn'],
  georgian: ['geor'],
  geor: ['geor'],
  ethiopic: ['ethi'],
  ethi: ['ethi'],
  devanagari: ['deva'],
  deva: ['deva'],
  bengali: ['beng'],
  beng: ['beng'],
  tamil: ['taml'],
  taml: ['taml'],
  thai: ['thai'],
  lao: ['lao'],
  khmer: ['khmr'],
  khmr: ['khmr'],
  myanmar: ['mymr'],
  burmese: ['mymr'],
  mymr: ['mymr'],
  hiragana: ['hira'],
  hira: ['hira'],
  katakana: ['kana'],
  kana: ['kana'],
  hangul: ['hang'],
  hang: ['hang'],
  han: ['hani'],
  hani: ['hani'],
  kanji: ['hani'],
  cjk: ['hani', 'hira', 'kana', 'hang'],
  jp: ['hira', 'kana', 'hani'],
  ja: ['hira', 'kana', 'hani'],
  japanese: ['hira', 'kana', 'hani'],
  kr: ['hang', 'hani'],
  ko: ['hang', 'hani'],
  korean: ['hang', 'hani'],
  cn: ['hani'],
  zh: ['hani'],
  chinese: ['hani'],
  sc: ['hani'],
  tc: ['hani']
}

const UNICODE_RANGE_TOKEN = /U\+([0-9A-Fa-f?]+)(?:-([0-9A-Fa-f?]+))?/gi
const MAX_UNICODE_RANGE_CACHE = 4096
const unicodeRangeCache = new Map<string, readonly UnicodeRange[]>()

const parseHexWildcard = (token: string, wildcardNibble: number): number => {
  let value = 0
  for (let i = 0; i < token.length; i++) {
    const ch = token.charCodeAt(i)
    let digit: number
    if (ch >= 0x30 && ch <= 0x39) {
      digit = ch - 0x30
    } else if (ch >= 0x41 && ch <= 0x46) {
      digit = ch - 0x41 + 10
    } else if (ch >= 0x61 && ch <= 0x66) {
      digit = ch - 0x61 + 10
    } else if (ch === 0x3f /* '?' */) {
      digit = wildcardNibble
    } else {
      return Number.NaN
    }
    value = value * 16 + digit
  }
  return value
}

/** Expand CSS `unicode-range` into sorted, merged inclusive codepoint ranges (cached). */
export const parseUnicodeRange = (value: string): readonly UnicodeRange[] => {
  const cached = unicodeRangeCache.get(value)
  if (cached) return cached

  let ranges: UnicodeRange[] = []
  UNICODE_RANGE_TOKEN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = UNICODE_RANGE_TOKEN.exec(value))) {
    const startToken = match[1]
    const endToken = match[2]
    const start = parseHexWildcard(startToken, 0)
    const end = parseHexWildcard(endToken ?? startToken, 0xf)
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start) {
      ranges.push([start, end])
    }
  }

  if (ranges.length > 1) {
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const merged: UnicodeRange[] = [ranges[0]]
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1]
      const curr = ranges[i]
      if (curr[0] <= prev[1] + 1) {
        if (curr[1] > prev[1]) {
          merged[merged.length - 1] = [prev[0], curr[1]]
        }
      } else {
        merged.push(curr)
      }
    }
    ranges = merged
  }

  for (let i = 0; i < ranges.length; i++) {
    Object.freeze(ranges[i])
  }
  const frozen = Object.freeze(ranges)

  if (unicodeRangeCache.size >= MAX_UNICODE_RANGE_CACHE) {
    const oldest = unicodeRangeCache.keys().next().value
    if (oldest !== undefined) unicodeRangeCache.delete(oldest)
  }
  unicodeRangeCache.set(value, frozen)
  return frozen
}

const scriptAt = (codepoint: number): UnicodeScript | null => {
  let low = 0
  let high = SCRIPT_RANGES.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const [start, end, script] = SCRIPT_RANGES[mid]
    if (codepoint < start) {
      high = mid - 1
      continue
    }
    if (codepoint > end) {
      low = mid + 1
      continue
    }
    return script
  }
  return null
}

const fastScriptAtBmp = (codepoint: number): UnicodeScript | null => {
  if (codepoint >= 0x4e00 && codepoint <= 0x9fff) return 'hani'
  if (codepoint >= 0x3040 && codepoint <= 0x309f) return 'hira'
  if (codepoint >= 0x30a0 && codepoint <= 0x30ff) return 'kana'
  if (codepoint >= 0xac00 && codepoint <= 0xd7af) return 'hang'
  return scriptAt(codepoint)
}

/**
 * Compact presence index for Unicode codepoints seen in subtitle text.
 * Uses an 8 KiB BMP bitset (`Uint32Array(2048)`) plus a lazy `Set<number>` for
 * astral (`> 0xFFFF`) codepoints so matching hundreds of `unicodeRange` subsets
 * is O(R) bitwise work instead of rescanning the text per subset.
 */
export class CodepointIndex {
  readonly bmp: Uint32Array = new Uint32Array(2048)
  astral: Set<number> | null = null
  minCp: number = 0x110000
  maxCp: number = -1
  hasAny: boolean = false

  static fromText(text: string, scripts?: Set<string>): CodepointIndex {
    return new CodepointIndex().addText(text, { skipAssOverrides: false, scripts, recordAscii: true })
  }

  static fromAss(text: string, scripts?: Set<string>, recordAscii: boolean = true): CodepointIndex {
    return new CodepointIndex().addAssText(text, scripts, recordAscii)
  }

  addAssText(text: string, scripts?: Set<string>, recordAscii: boolean = true): this {
    return this.addText(text, { skipAssOverrides: true, scripts, recordAscii })
  }

  addText(
    text: string,
    options?: { skipAssOverrides?: boolean; scripts?: Set<string>; recordAscii?: boolean }
  ): this {
    const len = text.length
    if (len === 0) return this

    const skipOverrides = options?.skipAssOverrides ?? false
    const scripts = options?.scripts
    const recordAscii = options?.recordAscii ?? true
    const bmp = this.bmp
    let minCp = this.minCp
    let maxCp = this.maxCp
    let hasAny = this.hasAny
    let hasLatn = scripts ? scripts.has('latn') : true
    let hasHani = scripts ? scripts.has('hani') : true
    let hasHira = scripts ? scripts.has('hira') : true
    let hasKana = scripts ? scripts.has('kana') : true
    let hasHang = scripts ? scripts.has('hang') : true
    let prevScriptCp = -1
    let noMoreCloseBrace = false
    let astral = this.astral

    for (let i = 0; i < len; ) {
      const c = text.charCodeAt(i)
      if (c < 0x80) {
        if (skipOverrides && c === 0x7b && !noMoreCloseBrace) {
          const close = text.indexOf('}', i + 1)
          if (close !== -1) {
            i = close + 1
            continue
          }
          noMoreCloseBrace = true
        }
        if (recordAscii) {
          bmp[c >>> 5] |= 1 << (c & 31)
        }
        if (!hasLatn) {
          hasLatn = true
          scripts!.add('latn')
        }
        i++
        continue
      }

      if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000
          i += 2
          if (astral === null) {
            astral = new Set<number>()
            this.astral = astral
          }
          if (!astral.has(cp)) {
            astral.add(cp)
            if (cp < minCp) minCp = cp
            if (cp > maxCp) maxCp = cp
            hasAny = true
          }
          if (scripts && cp !== prevScriptCp) {
            prevScriptCp = cp
            const script = scriptAt(cp)
            if (script) {
              if (script === 'hani') hasHani = true
              scripts.add(script)
            }
          }
          continue
        }
      }

      i++
      const word = c >>> 5
      const bit = 1 << (c & 31)
      if ((bmp[word] & bit) === 0) {
        bmp[word] |= bit
        if (c < minCp) minCp = c
        if (c > maxCp) maxCp = c
        hasAny = true
      }
      if (scripts) {
        if (c <= 0x024f) {
          if (!hasLatn) {
            hasLatn = true
            scripts.add('latn')
          }
        } else if (c >= 0x4e00 && c <= 0x9fff) {
          if (!hasHani) {
            hasHani = true
            scripts.add('hani')
          }
        } else if (c >= 0x3040 && c <= 0x309f) {
          if (!hasHira) {
            hasHira = true
            scripts.add('hira')
          }
        } else if (c >= 0x30a0 && c <= 0x30ff) {
          if (!hasKana) {
            hasKana = true
            scripts.add('kana')
          }
        } else if (c >= 0xac00 && c <= 0xd7af) {
          if (!hasHang) {
            hasHang = true
            scripts.add('hang')
          }
        } else if (c !== prevScriptCp) {
          prevScriptCp = c
          const script = scriptAt(c)
          if (script) {
            if (script === 'latn') hasLatn = true
            else if (script === 'hani') hasHani = true
            else if (script === 'kana') hasKana = true
            else if (script === 'hang') hasHang = true
            scripts.add(script)
          }
        }
      }
    }

    if (recordAscii) {
      for (let w = 0; w < 4; w++) {
        const bits = bmp[w]
        if (bits !== 0) {
          hasAny = true
          const loCp = (w << 5) | (31 - Math.clz32(bits & -bits))
          if (loCp < minCp) minCp = loCp
          const hiCp = (w << 5) | (31 - Math.clz32(bits))
          if (hiCp > maxCp) maxCp = hiCp
        }
      }
    }

    this.minCp = minCp
    this.maxCp = maxCp
    this.hasAny = hasAny
    return this
  }

  has(codepoint: number): boolean {
    if (!this.hasAny || codepoint < this.minCp || codepoint > this.maxCp) return false
    if (codepoint <= 0xffff) {
      return (this.bmp[codepoint >>> 5] & (1 << (codepoint & 31))) !== 0
    }
    return this.astral !== null && this.astral.has(codepoint)
  }

  overlapsRanges(ranges: readonly UnicodeRange[]): boolean {
    if (!this.hasAny || ranges.length === 0) return false
    const minCp = this.minCp
    const maxCp = this.maxCp
    const bmp = this.bmp
    const astral = this.astral

    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i]
      const start = range[0]
      const end = range[1]
      if (end < minCp || start > maxCp) continue

      const bmpStart = start > minCp ? start : minCp
      const bmpLimit = maxCp < 0xffff ? maxCp : 0xffff
      const bmpEnd = end < bmpLimit ? end : bmpLimit

      if (bmpStart <= bmpEnd) {
        const startWord = bmpStart >>> 5
        const endWord = bmpEnd >>> 5
        const loMask = ~0 << (bmpStart & 31)
        const hiMask = 0xffffffff >>> (31 - (bmpEnd & 31))
        if (startWord === endWord) {
          if ((bmp[startWord] & loMask & hiMask) !== 0) return true
        } else {
          if ((bmp[startWord] & loMask) !== 0) return true
          for (let w = startWord + 1; w < endWord; w++) {
            if (bmp[w] !== 0) return true
          }
          if ((bmp[endWord] & hiMask) !== 0) return true
        }
      }

      if (astral !== null && end > 0xffff && maxCp > 0xffff) {
        const astralStart = start > 0x10000 ? start : 0x10000
        const astralEnd = end < maxCp ? end : maxCp
        if (astralStart <= astralEnd) {
          for (const cp of astral) {
            if (cp >= astralStart && cp <= astralEnd) return true
          }
        }
      }
    }
    return false
  }

  reset(): void {
    this.bmp.fill(0)
    this.astral?.clear()
    this.minCp = 0x110000
    this.maxCp = -1
    this.hasAny = false
  }
}

/** Resolve a user-facing script alias (`cjk`, `jp`, `latin`) to OpenType tags. */
export const expandScriptAlias = (value: string): UnicodeScript[] => {
  const key = value.trim().toLowerCase()
  const mapped = SCRIPT_ALIAS_TABLE[key]
  return mapped ? [...mapped] : []
}

export const expandScriptList = (values: readonly string[] | undefined): Set<UnicodeScript> => {
  const scripts = new Set<UnicodeScript>()
  if (!values) return scripts
  for (const value of values) {
    for (const script of expandScriptAlias(value)) scripts.add(script)
  }
  return scripts
}

/** Zero-allocation check whether any script alias in `offeredAliases` overlaps `needed`. */
export const scriptAliasesOverlap = (
  needed: ReadonlySet<string>,
  offeredAliases: readonly string[] | undefined
): boolean => {
  if (!offeredAliases || offeredAliases.length === 0 || needed.size === 0) return false
  for (let i = 0; i < offeredAliases.length; i++) {
    const mapped = SCRIPT_ALIAS_TABLE[offeredAliases[i].trim().toLowerCase()]
    if (!mapped) continue
    for (let j = 0; j < mapped.length; j++) {
      if (needed.has(mapped[j])) return true
    }
  }
  return false
}

/** Drop ASS override blocks so `{\an8}` does not count as Latin text. */
export const stripAssOverrides = (text: string): string => {
  return text.replace(/\{[^}]*\}/g, '')
}

export const forEachCodepoint = (text: string, visit: (codepoint: number) => void | boolean): void => {
  const len = text.length
  for (let i = 0; i < len; ) {
    const c = text.charCodeAt(i)
    let cp = c
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 2
      } else {
        i++
      }
    } else {
      i++
    }
    if (visit(cp) === false) return
  }
}

const scanUnicodeScripts = (
  text: string,
  skipOverrides: boolean,
  into: Set<string>
): void => {
  const len = text.length
  let hasLatn = into.has('latn')
  let noMoreCloseBrace = false
  let prevCp = -1

  for (let i = 0; i < len; ) {
    const c = text.charCodeAt(i)
    if (c < 0x80) {
      if (skipOverrides && c === 0x7b && !noMoreCloseBrace) {
        const close = text.indexOf('}', i + 1)
        if (close !== -1) {
          i = close + 1
          continue
        }
        noMoreCloseBrace = true
      }
      if (!hasLatn) {
        hasLatn = true
        into.add('latn')
      }
      i++
      continue
    }

    if (c <= 0x024f) {
      if (!hasLatn) {
        hasLatn = true
        into.add('latn')
      }
      i++
      continue
    }

    let cp = c
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 2
      } else {
        i++
      }
    } else {
      i++
    }

    if (cp === prevCp) continue
    prevCp = cp
    const script = cp <= 0xffff ? fastScriptAtBmp(cp) : scriptAt(cp)
    if (script) {
      if (script === 'latn') hasLatn = true
      into.add(script)
    }
  }
}

/** Collect OpenType script tags present in `text`. */
export const collectUnicodeScripts = (text: string): Set<UnicodeScript> => {
  const scripts = new Set<UnicodeScript>()
  scanUnicodeScripts(text, false, scripts)
  return scripts
}

/** Collect OpenType script tags present in ASS `text`, skipping `{...}` override blocks inline. */
export const collectUnicodeScriptsFromAss = (text: string, into?: Set<string>): Set<UnicodeScript> => {
  const scripts = (into ?? new Set<UnicodeScript>()) as Set<UnicodeScript>
  scanUnicodeScripts(text, true, scripts)
  return scripts
}

export const codepointsOverlapRanges = (
  text: string,
  ranges: readonly UnicodeRange[],
  skipAssOverrides: boolean = false
): boolean => {
  const rangeCount = ranges.length
  if (rangeCount === 0 || text.length === 0) return false
  const len = text.length
  let noMoreCloseBrace = false

  for (let i = 0; i < len; ) {
    const c = text.charCodeAt(i)
    if (skipAssOverrides && c === 0x7b && !noMoreCloseBrace) {
      const close = text.indexOf('}', i + 1)
      if (close !== -1) {
        i = close + 1
        continue
      }
      noMoreCloseBrace = true
    }

    let cp = c
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((c - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 2
      } else {
        i++
      }
    } else {
      i++
    }

    for (let r = 0; r < rangeCount; r++) {
      const range = ranges[r]
      if (cp >= range[0] && cp <= range[1]) return true
    }
  }
  return false
}

export const scriptsOverlap = (
  needed: ReadonlySet<string>,
  offered: ReadonlySet<string> | readonly string[] | undefined
): boolean => {
  if (!offered) return false
  if (offered instanceof Set) {
    for (const script of offered) {
      if (needed.has(script)) return true
    }
    return false
  }
  for (const script of offered) {
    if (needed.has(script)) return true
  }
  return false
}

export const mergeScriptSets = (into: Set<string>, from: Iterable<string>): void => {
  for (const script of from) into.add(script)
}
