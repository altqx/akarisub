import type { ASSEvent } from './types'
export {
  webYCbCrMap,
  colorMatrixConversionMap,
  libassYCbCrMap,
  getColorSpaceFilterUrl,
  getColorMatrix3,
  applyColorMatrixToRgba,
  isIdentityColorMatrix,
  IDENTITY_COLOR_MATRIX
} from './color-space'
export type { CanvasColorSpace, VideoColorProfile, VideoPrimaries, VideoTransfer, ColorMatrix3 } from './color-space'

/** Canvas pixel size after device-pixel-ratio and prescale limits. */
export function computeCanvasSize(
  width: number,
  height: number,
  prescaleFactor: number,
  prescaleHeightLimit: number,
  maxRenderHeight: number,
  pixelRatio: number = globalThis.devicePixelRatio || 1
): { width: number; height: number } {
  const scalefactor = prescaleFactor <= 0 ? 1.0 : prescaleFactor
  const ratio = pixelRatio > 0 && Number.isFinite(pixelRatio) ? pixelRatio : 1

  if (height <= 0 || width <= 0) {
    return { width: 0, height: 0 }
  }

  const sgn = scalefactor < 1 ? -1 : 1
  let newH = height * ratio

  if (sgn * newH * scalefactor <= sgn * prescaleHeightLimit) {
    newH *= scalefactor
  } else if (sgn * newH < sgn * prescaleHeightLimit) {
    newH = prescaleHeightLimit
  }

  if (maxRenderHeight > 0 && newH > maxRenderHeight) {
    newH = maxRenderHeight
  }

  width *= newH / height
  height = newH

  // Canvas backing dimensions truncate fractions. Send the same integers to
  // the worker so checking a prepared canvas does not resize (and clear) it.
  return { width: Math.floor(width), height: Math.floor(height) }
}

/** Letterboxed video rectangle inside the element's layout box. */
export function getVideoPosition(
  video: HTMLVideoElement,
  videoWidth: number = video.videoWidth,
  videoHeight: number = video.videoHeight
): { width: number; height: number; x: number; y: number } {
  const offsetWidth = Number.isFinite(video.offsetWidth) ? video.offsetWidth : 0
  const offsetHeight = Number.isFinite(video.offsetHeight) ? video.offsetHeight : 0
  if (!(videoWidth > 0 && videoHeight > 0 && Number.isFinite(videoWidth) && Number.isFinite(videoHeight))) {
    return { width: offsetWidth, height: offsetHeight, x: 0, y: 0 }
  }

  const videoRatio = videoWidth / videoHeight
  const elementRatio = offsetWidth / offsetHeight

  let width = offsetWidth
  let height = offsetHeight

  if (elementRatio > videoRatio) {
    width = Math.floor(offsetHeight * videoRatio)
  } else {
    height = Math.floor(offsetWidth / videoRatio)
  }

  const x = (offsetWidth - width) / 2
  const y = (offsetHeight - height) / 2

  return { width, height, x, y }
}

/**
 * Fix alpha bug in some browsers (transparent pixels rendered as non-black).
 */
export function fixAlpha(uint8: Uint8ClampedArray, hasAlphaBug: boolean): Uint8ClampedArray {
  if (!hasAlphaBug) return uint8

  const len = uint8.length
  const len4 = len - (len % 16) // Process 4 pixels at a time (16 bytes)

  let j = 3
  for (; j < len4; j += 16) {
    if (uint8[j] < 2) uint8[j] = 1
    if (uint8[j + 4] < 2) uint8[j + 4] = 1
    if (uint8[j + 8] < 2) uint8[j + 8] = 1
    if (uint8[j + 12] < 2) uint8[j + 12] = 1
  }

  for (; j < len; j += 4) {
    if (uint8[j] < 2) uint8[j] = 1
  }

  return uint8
}

/** One key/value or comment line inside an {@linkcode ASSSection}. */
export interface ASSBodyEntry {
  /** Present for `;` comment lines. */
  type?: 'comment'
  /** ASS key such as `Dialogue` or `Format`. */
  key?: string
  /** Raw string, format columns, or a Format-keyed record. */
  value: string | string[] | Record<string, string>
}

/** A `[Section]` block from an ASS/SSA file. */
export interface ASSSection {
  /** Section title without brackets, for example `Events`. */
  name: string
  /** Ordered lines in this section. */
  body: ASSBodyEntry[]
}

const EVENTS_HEADER_RE = /^\uFEFF?[\t ]*\[events\][\t ]*$/im

/** Return the character offset of the `[Events]` section header line, or `-1` if absent. */
export function findEventsHeaderIndex(content: string): number {
  const match = EVENTS_HEADER_RE.exec(content)
  return match ? match.index : -1
}

/** Parse ASS/SSA text into named sections. Stops before `[Events]` when `stopAtEvents` is set. */
export function parseAss(content: string, stopAtEvents: boolean = false): ASSSection[] {
  const sections: ASSSection[] = []
  let source = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  if (stopAtEvents) {
    const eventsIdx = findEventsHeaderIndex(source)
    if (eventsIdx !== -1) {
      source = source.slice(0, eventsIdx)
    }
  }
  const lines = source.split(/[\r\n]+/g)
  const lineCount = lines.length
  let format: string[] | null = null
  let currentSection: ASSSection | null = null

  for (let i = 0; i < lineCount; i++) {
    const line = lines[i]
    if (!line || /^\s*$/.test(line)) continue

    const trimmed = line.trim()
    if (trimmed[0] === '[') {
      const m = trimmed.match(/^\[(.*)\]$/)
      if (m) {
        if (stopAtEvents && m[1].toLowerCase() === 'events') {
          break
        }
        format = null
        currentSection = { name: m[1], body: [] }
        sections.push(currentSection)
        continue
      }
    }

    if (!currentSection) continue

    if (line[0] === ';') {
      currentSection.body.push({
        type: 'comment',
        value: line.substring(1)
      })
    } else {
      const colonIdx = line.indexOf(':')
      if (colonIdx === -1) continue

      const key = line.substring(0, colonIdx)
      let value: string | string[] | Record<string, string> = line.substring(colonIdx + 1).trim()

      if (format || key === 'Format') {
        let valueArr = value.split(',')
        if (format && valueArr.length > format.length) {
          const lastPart = valueArr.slice(format.length - 1).join(',')
          valueArr = valueArr.slice(0, format.length - 1)
          valueArr.push(lastPart)
        }

        const arrLen = valueArr.length
        for (let j = 0; j < arrLen; j++) {
          valueArr[j] = valueArr[j].trim()
        }

        if (format) {
          const tmp: Record<string, string> = {}
          const formatLen = Math.min(format.length, arrLen)
          for (let j = 0; j < formatLen; j++) {
            tmp[format[j]] = valueArr[j]
          }
          value = tmp
        } else {
          value = valueArr
        }
      }

      if (key === 'Format') {
        format = value as string[]
      }

      currentSection.body.push({ key, value })
    }
  }

  return sections
}

const blurRegex = /\\blur(?:[0-9]+\.)?[0-9]+/gm

const EMBEDDED_ASSET_HEADER_RE = /(?:^\uFEFF?|\r?\n)[\t ]*\[(?:Fonts|Graphics)\][\t ]*(?=\r?\n|$)/gi
const KNOWN_SECTION_HEADER_RE =
  /(?:^\uFEFF?|\r?\n)[\t ]*\[(?:Script Info|V4\+* Styles?|Events|Fonts|Graphics|Aegisub [^\]\r\n]+)\][\t ]*(?=\r?\n|$)/gi
const EVENTS_SECTION_HEADER_RE = /(?:^\uFEFF?|\r?\n)[\t ]*\[Events\][\t ]*(?=\r?\n|$)/gi
const ANY_SECTION_HEADER_RE = /\r?\n[\t ]*\[[^\]\r\n]+\][\t ]*(?=\r?\n|$)/g

const skipLeadingNewline = (content: string, index: number): number => {
  let pos = index
  if (content.charCodeAt(pos) === 13) pos++
  if (content.charCodeAt(pos) === 10) pos++
  return pos
}

/**
 * Locate `[Fonts]` and `[Graphics]` blocks in an ASS document without letting
 * UU-encoded lines that happen to start with `[` prematurely end a block.
 */
export function getEmbeddedAssetRanges(content: string): Array<readonly [start: number, end: number]> {
  const ranges: Array<readonly [number, number]> = []
  EMBEDDED_ASSET_HEADER_RE.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = EMBEDDED_ASSET_HEADER_RE.exec(content)) !== null) {
    const start = skipLeadingNewline(content, match.index)
    const afterHeader = match.index + match[0].length
    KNOWN_SECTION_HEADER_RE.lastIndex = afterHeader
    const nextHeader = KNOWN_SECTION_HEADER_RE.exec(content)

    let end: number
    if (nextHeader) {
      end = skipLeadingNewline(content, nextHeader.index)
      EMBEDDED_ASSET_HEADER_RE.lastIndex = nextHeader.index
    } else {
      end = content.length
      EMBEDDED_ASSET_HEADER_RE.lastIndex = content.length
    }

    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1]) {
      const prev = ranges[ranges.length - 1]
      ranges[ranges.length - 1] = [prev[0], Math.max(prev[1], end)]
    } else {
      ranges.push([start, end])
    }
  }

  return ranges
}

/** Return ASS text with `[Fonts]` and `[Graphics]` UU-encoded blocks removed. */
export function stripEmbeddedAssetSections(content: string): string {
  const ranges = getEmbeddedAssetRanges(content)
  if (ranges.length === 0) return content
  if (ranges.length === 1 && ranges[0][1] === content.length) {
    return content.slice(0, ranges[0][0])
  }
  let out = ''
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start > cursor) out += content.slice(cursor, start)
    cursor = end
  }
  if (cursor < content.length) out += content.slice(cursor)
  return out
}

/** True when the trailing section of `fragment` is inside `[Fonts]` or `[Graphics]`. */
export function endsInsideEmbeddedAssets(fragment: string): boolean {
  const ranges = getEmbeddedAssetRanges(fragment)
  return ranges.length > 0 && ranges[ranges.length - 1][1] === fragment.length
}

/**
 * Given a streaming chunk arriving while already inside `[Fonts]`/`[Graphics]`,
 * return the portion starting at the next known non-asset ASS section header, or
 * `null` if the entire chunk remains inside embedded asset data.
 */
export function stripLeadingEmbeddedAssetTail(fragment: string): string | null {
  KNOWN_SECTION_HEADER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = KNOWN_SECTION_HEADER_RE.exec(fragment)) !== null) {
    const start = skipLeadingNewline(fragment, match.index)
    const header = fragment.slice(start, match.index + match[0].length).trim().toLowerCase()
    if (header !== '[fonts]' && header !== '[graphics]') {
      return fragment.slice(start)
    }
  }
  return null
}

const ASCII_KNOWN_SECTION_PREFIXES = [
  'script info]',
  'v4 styles]',
  'v4+ styles]',
  'v4++ styles]',
  'v4 style]',
  'v4+ style]',
  'events]',
  'fonts]',
  'graphics]',
  'aegisub '
]

const matchKnownAsciiSection = (
  bytes: Uint8Array,
  bracketPos: number,
  lineEnd: number
): 'asset' | 'other' | null => {
  // Trim trailing spaces/tabs/CR before checking the closing bracket.
  let end = lineEnd
  while (end > bracketPos + 1 && (bytes[end - 1] === 0x20 || bytes[end - 1] === 0x09 || bytes[end - 1] === 0x0d)) {
    end--
  }
  if (end <= bracketPos + 2 || bytes[end - 1] !== 0x5d) return null

  const bodyStart = bracketPos + 1
  const bodyLen = end - bodyStart // includes trailing ']'
  for (const prefix of ASCII_KNOWN_SECTION_PREFIXES) {
    const pLen = prefix.length
    if (prefix.endsWith(']')) {
      if (bodyLen !== pLen) continue
    } else if (bodyLen <= pLen) {
      continue
    }
    let matched = true
    for (let i = 0; i < pLen; i++) {
      let b = bytes[bodyStart + i]
      if (b >= 0x41 && b <= 0x5a) b |= 0x20
      if (b !== prefix.charCodeAt(i)) {
        matched = false
        break
      }
    }
    if (matched) {
      return prefix === 'fonts]' || prefix === 'graphics]' ? 'asset' : 'other'
    }
  }
  return null
}

/**
 * Strip `[Fonts]` and `[Graphics]` blocks from raw UTF-8 ASS bytes without
 * decoding embedded UU-encoded font payloads to JS strings.
 */
export function stripEmbeddedAssetSectionsBytes(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength
  if (len < 7) return bytes

  const ranges: Array<readonly [number, number]> = []
  let lineStart = len >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
  let inAsset = false
  let assetStart = 0

  while (lineStart < len) {
    let p = lineStart
    while (p < len && (bytes[p] === 0x20 || bytes[p] === 0x09)) p++

    let nl = bytes.indexOf(0x0a, p)
    const lineEnd = nl === -1 ? len : nl

    if (p < lineEnd && bytes[p] === 0x5b) {
      const kind = matchKnownAsciiSection(bytes, p, lineEnd)
      if (!inAsset) {
        if (kind === 'asset') {
          inAsset = true
          assetStart = lineStart
        }
      } else if (kind === 'other') {
        ranges.push([assetStart, lineStart])
        inAsset = false
      }
    }

    if (nl === -1) break
    lineStart = nl + 1
  }

  if (inAsset) {
    ranges.push([assetStart, len])
  }

  if (ranges.length === 0) return bytes
  if (ranges.length === 1 && ranges[0][1] === len) {
    return bytes.subarray(0, ranges[0][0])
  }

  let total = 0
  let cursor = 0
  for (const [start, end] of ranges) {
    if (start > cursor) total += start - cursor
    cursor = end
  }
  if (cursor < len) total += len - cursor

  const out = new Uint8Array(total)
  let offset = 0
  cursor = 0
  for (const [start, end] of ranges) {
    if (start > cursor) {
      out.set(bytes.subarray(cursor, start), offset)
      offset += start - cursor
    }
    cursor = end
  }
  if (cursor < len) {
    out.set(bytes.subarray(cursor), offset)
  }
  return out
}

/** Locate `[Events]` section bounds `[start, end)` stopping at the next `[Section]` header. */
export function findEventsSectionBounds(content: string): { start: number; end: number } | null {
  EVENTS_SECTION_HEADER_RE.lastIndex = 0
  const match = EVENTS_SECTION_HEADER_RE.exec(content)
  if (!match) return null

  const start = skipLeadingNewline(content, match.index)
  const afterHeader = match.index + match[0].length
  ANY_SECTION_HEADER_RE.lastIndex = afterHeader
  const nextSection = ANY_SECTION_HEADER_RE.exec(content)
  const end = nextSection ? nextSection.index : content.length
  return { start, end }
}

/** Strip `\\blur` override tags from an ASS document while preserving `[Fonts]`/`[Graphics]` blocks. */
export function dropBlur(subContent: string): string {
  const assetRanges = getEmbeddedAssetRanges(subContent)
  if (assetRanges.length === 0) {
    return subContent.replace(blurRegex, '')
  }

  let out = ''
  let cursor = 0
  for (const [start, end] of assetRanges) {
    if (start > cursor) {
      out += subContent.slice(cursor, start).replace(blurRegex, '')
    }
    out += subContent.slice(start, end)
    cursor = end
  }
  if (cursor < subContent.length) {
    out += subContent.slice(cursor).replace(blurRegex, '')
  }
  return out
}

const PACKED_EVENTS_DECODER = new TextDecoder('utf-8')

/** Unpack bulk binary events emitted by the worker's `akarisub_pack_events` path. */
export function unpackEvents(count: number, ints: Int32Array, strBytes: Uint8Array): ASSEvent[] {
  const safeCount = Math.min(count, Math.floor(ints.length / 8))
  if (safeCount <= 0) return []

  const events = new Array<ASSEvent>(safeCount)
  const hasStrings = strBytes.byteLength > 0
  const allStrings = hasStrings ? PACKED_EVENTS_DECODER.decode(strBytes) : ''
  const styleStrings: string[] = []
  let pos = 0

  for (let i = 0; i < safeCount; i++) {
    const base = i * 8
    const styleIdx = ints[base + 4]
    let styleStr: string
    if (styleIdx >= 0 && styleIdx < 256) {
      styleStr = styleStrings[styleIdx]
      if (styleStr === undefined) {
        styleStr = String(styleIdx)
        styleStrings[styleIdx] = styleStr
      }
    } else {
      styleStr = String(styleIdx)
    }

    let name = ''
    let effect = ''
    let text = ''
    if (hasStrings) {
      let z = allStrings.indexOf('\0', pos)
      if (z === -1) z = allStrings.length
      if (z > pos) name = allStrings.slice(pos, z)
      pos = z + 1

      z = allStrings.indexOf('\0', pos)
      if (z === -1) z = allStrings.length
      if (z > pos) effect = allStrings.slice(pos, z)
      pos = z + 1

      z = allStrings.indexOf('\0', pos)
      if (z === -1) z = allStrings.length
      if (z > pos) text = allStrings.slice(pos, z)
      pos = z + 1
    }

    events[i] = {
      Start: ints[base],
      Duration: ints[base + 1],
      ReadOrder: ints[base + 2],
      Layer: ints[base + 3],
      Style: styleStr,
      MarginL: ints[base + 5],
      MarginR: ints[base + 6],
      MarginV: ints[base + 7],
      Name: name,
      Text: text,
      Effect: effect,
      _index: i
    }
  }

  return events
}

const commonResolutions = [
  { w: 7680, h: 4320 }, // 8K
  { w: 3840, h: 2160 }, // 4K UHD
  { w: 2560, h: 1440 }, // 1440p
  { w: 1920, h: 1080 }, // 1080p
  { w: 1280, h: 720 } // 720p
]

function detectSourceResolution(maxX: number, maxY: number): { w: number; h: number } {
  const sorted = [...commonResolutions].sort((a, b) => a.w - b.w)
  for (const res of sorted) {
    if (maxX <= res.w && maxY <= res.h) {
      return res
    }
  }
  return { w: Math.ceil(maxX / 100) * 100, h: Math.ceil(maxY / 100) * 100 }
}

function formatValue(value: number, original?: string): string | number {
  const hasDecimal = original && original.includes('.')
  return hasDecimal ? value.toFixed(2).replace(/\.?0+$/, '') : Math.round(value)
}

const DIALOGUE_LINE_RE = /^[\t ]*Dialogue:/i
const FORMAT_LINE_RE = /^[\t ]*Format:(.*)$/i
const DRAWING_MODE_TAG_RE = /\\p(\d*)(?=[\\}\s]|$)/g
const DRAWING_COORD_PAIR_RE =
  /(?<![\d.])(-?(?:\d{1,16}(?:\.\d{1,16})?|\.\d{1,16}))\s{1,16}(-?(?:\d{1,16}(?:\.\d{1,16})?|\.\d{1,16}))/g
const VECTOR_CLIP_SCALE_PREFIX_RE = /^(\s{0,16}\d{1,16}\s{0,16},\s{0,16})([\s\S]*)$/

function resolveDialogueTextStart(line: string, commasBeforeText: number): number {
  const colonIdx = line.indexOf(':')
  if (colonIdx === -1) return -1
  let pos = colonIdx + 1
  for (let c = 0; c < commasBeforeText; c++) {
    const comma = line.indexOf(',', pos)
    if (comma === -1) return colonIdx + 1
    pos = comma + 1
  }
  return pos
}

/**
 * Scale override tags and vector drawings in Events from detected source resolution to PlayRes.
 * Only scales tags within `{...}` override blocks and vector drawings inside `{\p1}`..`{\p0}` on `Dialogue:` lines.
 */
export function fixPlayRes(subContent: string): string {
  const eventsBounds = findEventsSectionBounds(subContent)
  if (!eventsBounds) return subContent

  const beforeEvents = stripEmbeddedAssetSections(subContent.slice(0, eventsBounds.start))
  const playResXRe = /^\uFEFF?[\t ]*PlayResX:\s*(-?\d+)/im
  const playResYRe = /^\uFEFF?[\t ]*PlayResY:\s*(-?\d+)/im
  let playResXMatch = beforeEvents.match(playResXRe)
  let playResYMatch = beforeEvents.match(playResYRe)

  if (!playResXMatch || !playResYMatch) {
    const afterEvents = stripEmbeddedAssetSections(subContent.slice(eventsBounds.end))
    if (!playResXMatch) playResXMatch = afterEvents.match(playResXRe)
    if (!playResYMatch) playResYMatch = afterEvents.match(playResYRe)
  }

  // Match libass `ass_lazy_track_init`: PlayResX/PlayResY <= 0 are treated as undefined
  // (defaulting to 384x288, or 4:3 / 1280x1024 when only one axis is positive).
  let playResX = playResXMatch ? parseInt(playResXMatch[1], 10) : 0
  let playResY = playResYMatch ? parseInt(playResYMatch[1], 10) : 0
  if (playResX <= 0 && playResY <= 0) {
    playResX = 384
    playResY = 288
  } else if (playResY <= 0) {
    playResY = playResX === 1280 ? 1024 : Math.max(1, playResX - 1 - Math.floor((playResX - 1) / 4))
  } else if (playResX <= 0) {
    playResX = playResY === 1024 ? 1280 : Math.max(1, playResY + Math.floor(playResY / 3))
  }

  const posRegex = /\\pos\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)/g
  const moveRegex =
    /\\move\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))/g
  const orgRegex = /\\org\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)/g
  const clipRectRegex =
    /\\i?clip\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)/g

  const eventsSection = subContent.slice(eventsBounds.start, eventsBounds.end)
  const parts = eventsSection.split(/(\r\n|\n|\r)/)

  let commasBeforeText = 9
  let maxX = 0
  let maxY = 0

  const scanBlockMax = (block: string, regex: RegExp, xIndices: number[], yIndices: number[]) => {
    regex.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = regex.exec(block)) !== null) {
      for (const i of xIndices) {
        if (match[i]) {
          const x = Math.abs(parseFloat(match[i]))
          if (x > maxX) maxX = x
        }
      }
      for (const i of yIndices) {
        if (match[i]) {
          const y = Math.abs(parseFloat(match[i]))
          if (y > maxY) maxY = y
        }
      }
    }
  }

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]
    const formatMatch = FORMAT_LINE_RE.exec(line)
    if (formatMatch) {
      const fields = formatMatch[1].split(',').map((f) => f.trim().toLowerCase())
      const textIdx = fields.indexOf('text')
      if (textIdx !== -1) commasBeforeText = textIdx
      continue
    }
    if (!DIALOGUE_LINE_RE.test(line)) continue

    const textStart = resolveDialogueTextStart(line, commasBeforeText)
    if (textStart === -1) continue

    let pos = textStart
    while (pos < line.length) {
      const open = line.indexOf('{', pos)
      if (open === -1) break
      const close = line.indexOf('}', open + 1)
      if (close === -1) break
      const block = line.slice(open, close + 1)
      scanBlockMax(block, posRegex, [1], [2])
      scanBlockMax(block, moveRegex, [1, 3], [2, 4])
      scanBlockMax(block, orgRegex, [1], [2])
      scanBlockMax(block, clipRectRegex, [1, 3], [2, 4])
      pos = close + 1
    }
  }

  if (maxX <= playResX && maxY <= playResY) return subContent

  const sourceRes = detectSourceResolution(maxX, maxY)
  const xnsize = playResX / sourceRes.w
  const ynsize = playResY / sourceRes.h

  const val = Math.min(xnsize, ynsize)
  const val1 = Math.max(xnsize, ynsize)

  const scaleDrawingCoords = (segment: string): string =>
    segment.replace(DRAWING_COORD_PAIR_RE, (_m, x, y) => {
      return `${formatValue(parseFloat(x) * xnsize, x)} ${formatValue(parseFloat(y) * ynsize, y)}`
    })

  const moveFullRegex =
    /\\move\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))(?:\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+)))?\s*\)/g
  const clipRectReplaceRegex =
    /\\(i?clip)\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)/g
  const vectorClipRegex = /\\(i?clip)\s{0,16}\(([^)]{1,16384})\)/g
  const minTagRegexes = ['fsp', 'bord', 'shad', 'be', 'blur'].map(
    (tag) => [tag, new RegExp(`\\\\${tag}(-?(?:\\d+\\.?\\d*|\\.\\d+))`, 'g')] as const
  )

  const scaleOverrideBlock = (block: string): string => {
    let out = block
    out = out.replace(
      posRegex,
      (_m, x, y) => `\\pos(${formatValue(parseFloat(x) * xnsize, x)},${formatValue(parseFloat(y) * ynsize, y)})`
    )
    out = out.replace(moveFullRegex, (_m, x1, y1, x2, y2, t1, t2) => {
      const res = `\\move(${formatValue(parseFloat(x1) * xnsize, x1)},${formatValue(parseFloat(y1) * ynsize, y1)},${formatValue(parseFloat(x2) * xnsize, x2)},${formatValue(parseFloat(y2) * ynsize, y2)}`
      return t1 ? `${res},${t1},${t2})` : `${res})`
    })
    out = out.replace(
      orgRegex,
      (_m, x, y) => `\\org(${formatValue(parseFloat(x) * xnsize, x)},${formatValue(parseFloat(y) * ynsize, y)})`
    )
    out = out.replace(
      clipRectReplaceRegex,
      (_m, type, x1, y1, x2, y2) =>
        `\\${type}(${formatValue(parseFloat(x1) * xnsize, x1)},${formatValue(parseFloat(y1) * ynsize, y1)},${formatValue(parseFloat(x2) * xnsize, x2)},${formatValue(parseFloat(y2) * ynsize, y2)})`
    )
    out = out.replace(
      /\\fs(\d+\.?\d*|\.\d+)/g,
      (_m, s) => `\\fs${formatValue(parseFloat(s) * val1, s)}`
    )
    out = out.replace(
      /\\xbord(\d+\.?\d*|\.\d+)/g,
      (_m, s) => `\\xbord${formatValue(parseFloat(s) * xnsize, s)}`
    )
    out = out.replace(
      /\\ybord(\d+\.?\d*|\.\d+)/g,
      (_m, s) => `\\ybord${formatValue(parseFloat(s) * ynsize, s)}`
    )
    out = out.replace(
      /\\xshad(-?(?:\d+\.?\d*|\.\d+))/g,
      (_m, s) => `\\xshad${formatValue(parseFloat(s) * xnsize, s)}`
    )
    out = out.replace(
      /\\yshad(-?(?:\d+\.?\d*|\.\d+))/g,
      (_m, s) => `\\yshad${formatValue(parseFloat(s) * ynsize, s)}`
    )
    for (const [tag, rgx] of minTagRegexes) {
      out = out.replace(rgx, (_m, s) => `\\${tag}${formatValue(parseFloat(s) * val, s)}`)
    }
    out = out.replace(vectorClipRegex, (match, type, inner: string) => {
      if (!/[mM]/.test(inner)) return match
      const scaledPrefix = VECTOR_CLIP_SCALE_PREFIX_RE.exec(inner)
      if (scaledPrefix) {
        return `\\${type}(${scaledPrefix[1]}${scaleDrawingCoords(scaledPrefix[2])})`
      }
      return `\\${type}(${scaleDrawingCoords(inner)})`
    })
    return out
  }

  commasBeforeText = 9
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]
    const formatMatch = FORMAT_LINE_RE.exec(line)
    if (formatMatch) {
      const fields = formatMatch[1].split(',').map((f) => f.trim().toLowerCase())
      const textIdx = fields.indexOf('text')
      if (textIdx !== -1) commasBeforeText = textIdx
      continue
    }
    if (!DIALOGUE_LINE_RE.test(line)) continue

    const textStart = resolveDialogueTextStart(line, commasBeforeText)
    if (textStart === -1) continue

    let out = line.slice(0, textStart)
    let pos = textStart
    let inDrawing = false
    while (pos < line.length) {
      const open = line.indexOf('{', pos)
      if (open === -1) {
        const tail = line.slice(pos)
        out += inDrawing ? scaleDrawingCoords(tail) : tail
        break
      }
      if (open > pos) {
        const plain = line.slice(pos, open)
        out += inDrawing ? scaleDrawingCoords(plain) : plain
      }
      const close = line.indexOf('}', open + 1)
      if (close === -1) {
        const tail = line.slice(open)
        out += inDrawing ? scaleDrawingCoords(tail) : tail
        break
      }
      const block = line.slice(open, close + 1)
      out += scaleOverrideBlock(block)
      DRAWING_MODE_TAG_RE.lastIndex = 0
      let pMatch: RegExpExecArray | null
      while ((pMatch = DRAWING_MODE_TAG_RE.exec(block)) !== null) {
        inDrawing = pMatch[1].length > 0 && parseInt(pMatch[1], 10) > 0
      }
      pos = close + 1
    }
    parts[i] = out
  }

  return subContent.slice(0, eventsBounds.start) + parts.join('') + subContent.slice(eventsBounds.end)
}

let _hasAlphaBug: boolean | null = null
let _hasBitmapBug: boolean | null = null

/** Probe canvas `ImageData` and `ImageBitmap` bugs used by the renderer workarounds. */
export async function testImageBugs(): Promise<{ hasAlphaBug: boolean; hasBitmapBug: boolean }> {
  if (_hasAlphaBug !== null && _hasBitmapBug !== null) {
    return { hasAlphaBug: _hasAlphaBug, hasBitmapBug: _hasBitmapBug }
  }

  const canvas1 = document.createElement('canvas')
  const ctx1 = canvas1.getContext('2d', { willReadFrequently: true })
  if (!ctx1) {
    canvas1.remove()
    throw new Error('Canvas rendering not supported')
  }

  const canvas2 = document.createElement('canvas')
  const ctx2 = canvas2.getContext('2d', { willReadFrequently: true })
  if (!ctx2) {
    canvas1.remove()
    canvas2.remove()
    throw new Error('Canvas rendering not supported')
  }

  try {
    let canConstructImageData = typeof ImageData === 'function'
    if (canConstructImageData) {
      try {
        new ImageData(new Uint8ClampedArray([0, 0, 0, 0]), 1, 1)
      } catch {
        canConstructImageData = false
        console.log('Detected that ImageData is not constructable despite browser saying so')
      }
    }

    const createProbeImageData = (pixels: Uint8ClampedArray<ArrayBuffer>, width: number, height: number): ImageData => {
      if (canConstructImageData) {
        return new ImageData(pixels, width, height)
      }
      const imageData = ctx1.createImageData(width, height)
      imageData.data.set(pixels)
      return imageData
    }

    canvas1.width = canvas2.width = 1
    canvas1.height = canvas2.height = 1
    ctx1.clearRect(0, 0, 1, 1)
    ctx2.clearRect(0, 0, 1, 1)

    const prePut = ctx2.getImageData(0, 0, 1, 1).data
    ctx1.putImageData(createProbeImageData(new Uint8ClampedArray([0, 255, 0, 0]), 1, 1), 0, 0)
    ctx2.drawImage(canvas1, 0, 0)
    const postPut = ctx2.getImageData(0, 0, 1, 1).data

    _hasAlphaBug = prePut[1] !== postPut[1]
    if (_hasAlphaBug) {
      console.log('Detected a browser having issue with transparent pixels, applying workaround')
    }

    if (typeof createImageBitmap !== 'undefined') {
      const subarray = new Uint8ClampedArray([255, 0, 255, 0, 255]).subarray(1, 5)
      ctx2.drawImage(await createImageBitmap(createProbeImageData(subarray, 1, 1)), 0, 0)
      const { data } = ctx2.getImageData(0, 0, 1, 1)
      _hasBitmapBug = false

      for (let i = 0; i < data.length; i++) {
        if (Math.abs(subarray[i] - data[i]) > 15) {
          _hasBitmapBug = true
          console.log('Detected a browser having issue with partial bitmaps, applying workaround')
          break
        }
      }
    } else {
      _hasBitmapBug = false
    }

    return { hasAlphaBug: _hasAlphaBug, hasBitmapBug: _hasBitmapBug }
  } finally {
    canvas1.remove()
    canvas2.remove()
  }
}

/** Run canvas feature tests. Currently the same as {@linkcode testImageBugs}. */
export async function runFeatureTests(): Promise<{
  hasAlphaBug: boolean
  hasBitmapBug: boolean
}> {
  return testImageBugs()
}

/** Last {@linkcode testImageBugs} alpha-bug result, or `null` before the first probe. */
export function getAlphaBug(): boolean | null {
  return _hasAlphaBug
}

/** Last {@linkcode testImageBugs} partial-bitmap-bug result, or `null` before the first probe. */
export function getBitmapBug(): boolean | null {
  return _hasBitmapBug
}
