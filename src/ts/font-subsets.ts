import type { FontBytes, FontFamilySource, FontSubsetSource } from './types'
import {
  CodepointIndex,
  collectUnicodeScriptsFromAss,
  codepointsOverlapRanges,
  parseUnicodeRange,
  scriptAliasesOverlap,
  type UnicodeRange
} from './unicode-scripts'
import { findEventsHeaderIndex } from './utils'

export type { FontFamilySource, FontSubsetSource }

export type AvailableFontsMap = Record<string, FontFamilySource>

const isFontBytes = (value: unknown): value is FontBytes => {
  return typeof value === 'string' || value instanceof Uint8Array
}

export const isFontSubsetSource = (value: unknown): value is FontSubsetSource => {
  return value != null && typeof value === 'object' && 'src' in value && isFontBytes((value as FontSubsetSource).src)
}

/** Normalize a family entry to a list of subset descriptors. */
export const normalizeFontFamilySource = (value: unknown): FontSubsetSource[] => {
  if (isFontBytes(value)) return [{ src: value }]
  if (Array.isArray(value)) {
    const subsets: FontSubsetSource[] = []
    for (const item of value) {
      if (isFontBytes(item) || isFontSubsetSource(item)) {
        subsets.push(...normalizeFontFamilySource(item))
      }
    }
    return subsets
  }
  if (isFontSubsetSource(value)) return [{ ...value }]
  return []
}

export const fontFamilyHasSubsets = (value: unknown): boolean => {
  const subsets = normalizeFontFamilySource(value)
  return subsets.some((subset) => subset.unicodeRange != null || (subset.scripts != null && subset.scripts.length > 0))
}

/** Return true when any family in `availableFonts` declares `unicodeRange` or `scripts` subsets. */
export const availableFontsHaveSubsets = (availableFonts: AvailableFontsMap | null | undefined): boolean => {
  if (!availableFonts) return false
  for (const key in availableFonts) {
    if (Object.prototype.hasOwnProperty.call(availableFonts, key) && fontFamilyHasSubsets(availableFonts[key])) {
      return true
    }
  }
  return false
}

/** Return true when any subset in `availableFonts` declares a `unicodeRange` touching ASCII (`< 0x80`). */
export const availableFontsHaveAsciiUnicodeRange = (availableFonts: AvailableFontsMap | null | undefined): boolean => {
  if (!availableFonts) return false
  for (const key in availableFonts) {
    if (!Object.prototype.hasOwnProperty.call(availableFonts, key)) continue
    const subsets = normalizeFontFamilySource(availableFonts[key])
    for (let i = 0; i < subsets.length; i++) {
      const rangeStr = subsets[i].unicodeRange
      if (!rangeStr) continue
      const ranges = parseUnicodeRange(rangeStr)
      if (ranges.length > 0 && ranges[0][0] < 0x80) return true
    }
  }
  return false
}

export const normalizeFontFamilyKey = (name: string): string => {
  let normalized = name.trim().toLowerCase()
  if (normalized.startsWith('@')) normalized = normalized.substring(1).trim()
  return normalized
}

const STYLES_SECTION_RE = /^\[v4\+?\s*styles?\][ \t]*$/im
const NEXT_SECTION_RE = /[\r\n]\[[^\r\n\]]+\]/g
const FRAGMENT_STYLE_LINE_RE = /^Style:[^,\r\n]*,([^,\r\n]+)/gm
const FN_OVERRIDE_RE = /\\fn([^\\}\r\n]+)(?=[\\}])/g

const scanFnOverrideFonts = (text: string, startIdx: number, out: Set<string>): void => {
  FN_OVERRIDE_RE.lastIndex = startIdx
  let match: RegExpExecArray | null
  while ((match = FN_OVERRIDE_RE.exec(text))) {
    const key = normalizeFontFamilyKey(match[1])
    if (key) out.add(key)
  }
}

const extractStylesSectionFonts = (content: string, out: Set<string>): boolean => {
  const stylesMatch = STYLES_SECTION_RE.exec(content)
  if (!stylesMatch) return false
  const bodyStart = stylesMatch.index + stylesMatch[0].length
  NEXT_SECTION_RE.lastIndex = bodyStart
  const nextMatch = NEXT_SECTION_RE.exec(content)
  const bodyEnd = nextMatch ? nextMatch.index : content.length
  const stylesBody = content.slice(bodyStart, bodyEnd)

  let fontnameCol = 1
  const lines = stylesBody.split(/[\r\n]+/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line) continue
    if (line.startsWith('Format:')) {
      const cols = line.slice(7).split(',')
      for (let c = 0; c < cols.length; c++) {
        if (cols[c].trim().toLowerCase() === 'fontname') {
          fontnameCol = c
          break
        }
      }
    } else if (line.startsWith('Style:')) {
      const cols = line.slice(6).split(',')
      if (fontnameCol < cols.length) {
        const key = normalizeFontFamilyKey(cols[fontnameCol])
        if (key) out.add(key)
      }
    }
  }
  return true
}

/**
 * Extract deduplicated normalized font family names from ASS content or a
 * line-aligned streaming fragment without allocating a full `[Events]` copy.
 */
export const extractAssFontFamilies = (
  content: string,
  options?: { isFragment?: boolean; scanStyles?: boolean; scanFn?: boolean }
): Set<string> => {
  const out = new Set<string>()
  if (!content) return out
  const isFragment = options?.isFragment ?? false
  const scanStyles = options?.scanStyles ?? true
  const scanFn = options?.scanFn ?? true

  if (scanStyles && content.includes('Style:')) {
    const foundSection = extractStylesSectionFonts(content, out)
    if (!foundSection && isFragment) {
      FRAGMENT_STYLE_LINE_RE.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = FRAGMENT_STYLE_LINE_RE.exec(content))) {
        const key = normalizeFontFamilyKey(match[1])
        if (key) out.add(key)
      }
    }
  }

  if (scanFn) {
    const eventsIdx = findEventsHeaderIndex(content)
    if (eventsIdx !== -1) {
      scanFnOverrideFonts(content, eventsIdx, out)
    } else if (isFragment && content.includes('\\fn')) {
      scanFnOverrideFonts(content, 0, out)
    }
  }

  return out
}

/** Extract deduplicated normalized `\\fn` font family names from raw event texts. */
export const extractEventFontFamilies = (texts: readonly string[]): Set<string> => {
  const out = new Set<string>()
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]
    if (text && text.includes('\\fn')) {
      scanFnOverrideFonts(text, 0, out)
    }
  }
  return out
}

export const subsetIdentity = (family: string, index: number, subset: FontSubsetSource): string => {
  const src = subset.src
  if (typeof src === 'string') return `${family}#${index}:${src}`
  return `${family}#${index}:bytes:${src.byteLength}:${src.byteOffset ?? 0}`
}

export type FontSubsetMatch = {
  family: string
  index: number
  subset: FontSubsetSource
  identity: string
}

const subsetHasConstraints = (subset: FontSubsetSource): boolean => {
  return subset.unicodeRange != null || (subset.scripts != null && subset.scripts.length > 0)
}

/**
 * A subset with no range/script constraints is the whole font and always
 * loads. Constrained slices load when they overlap `neededScripts` or
 * `text` (or a pre-built `CodepointIndex`).
 */
export const subsetMatchesNeed = (
  subset: FontSubsetSource,
  neededScripts: ReadonlySet<string>,
  text?: string | CodepointIndex
): boolean => {
  if (!subsetHasConstraints(subset)) return true

  if (scriptAliasesOverlap(neededScripts, subset.scripts)) return true

  if (subset.unicodeRange) {
    const ranges = parseUnicodeRange(subset.unicodeRange)
    if (text instanceof CodepointIndex) {
      if (text.overlapsRanges(ranges)) return true
    } else if (text) {
      if (codepointsOverlapRanges(text, ranges, true)) return true
    } else if (unicodeRangesCoverScripts(ranges, neededScripts)) {
      return true
    }
  }

  return false
}

const SCRIPT_PROBE_CODEPOINTS: Record<string, number> = {
  latn: 0x41,
  cyrl: 0x0410,
  grek: 0x0391,
  arab: 0x0627,
  hebr: 0x05d0,
  armn: 0x0531,
  geor: 0x10d0,
  ethi: 0x1200,
  deva: 0x0905,
  beng: 0x0985,
  taml: 0x0b85,
  thai: 0x0e01,
  lao: 0x0e81,
  khmr: 0x1780,
  mymr: 0x1000,
  hira: 0x3042,
  kana: 0x30a2,
  hang: 0xac00,
  hani: 0x4e00
}

const unicodeRangesCoverScripts = (ranges: readonly UnicodeRange[], neededScripts: ReadonlySet<string>): boolean => {
  if (ranges.length === 0 || neededScripts.size === 0) return false
  for (const script of neededScripts) {
    const codepoint = SCRIPT_PROBE_CODEPOINTS[script]
    if (codepoint == null) continue
    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i]
      if (codepoint >= range[0] && codepoint <= range[1]) return true
    }
  }
  return false
}

/**
 * Pick the slices of `family` that should be fetched for the current
 * scripts/text. Unconstrained sources always match. Already-loaded subset
 * identities in `loadedIdentities` are skipped before range matching.
 */
export const matchFontSubsets = (
  family: string,
  source: unknown,
  neededScripts: ReadonlySet<string>,
  text?: string | CodepointIndex,
  loadedIdentities?: ReadonlySet<string>
): FontSubsetMatch[] => {
  const subsets = normalizeFontFamilySource(source)
  const matches: FontSubsetMatch[] = []
  let index: CodepointIndex | undefined = text instanceof CodepointIndex ? text : undefined
  const rawText = typeof text === 'string' && text.length > 0 ? text : undefined

  for (let i = 0; i < subsets.length; i++) {
    const subset = subsets[i]
    const identity = subsetIdentity(family, i, subset)
    if (loadedIdentities?.has(identity)) continue

    if (!subsetHasConstraints(subset)) {
      matches.push({ family, index: i, subset, identity })
      continue
    }

    if (scriptAliasesOverlap(neededScripts, subset.scripts)) {
      matches.push({ family, index: i, subset, identity })
      continue
    }

    if (subset.unicodeRange) {
      const ranges = parseUnicodeRange(subset.unicodeRange)
      if (ranges.length === 0) continue
      if (index) {
        if (index.overlapsRanges(ranges)) {
          matches.push({ family, index: i, subset, identity })
        }
      } else if (rawText) {
        index = CodepointIndex.fromAss(rawText)
        if (index.overlapsRanges(ranges)) {
          matches.push({ family, index: i, subset, identity })
        }
      } else if (unicodeRangesCoverScripts(ranges, neededScripts)) {
        matches.push({ family, index: i, subset, identity })
      }
    }
  }
  return matches
}

export const collectNeededScripts = (
  text: string,
  previous: ReadonlySet<string> = new Set(['latn'])
): Set<string> => {
  const scripts = new Set<string>(previous)
  collectUnicodeScriptsFromAss(text, scripts)
  return scripts
}

