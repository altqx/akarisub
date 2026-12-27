import type { StreamingTrackFormat, StreamingTrackOptions } from './types'

export const isSubtitleBytes = (value: unknown): value is string | Uint8Array | ArrayBuffer => {
  return typeof value === 'string' || value instanceof Uint8Array || value instanceof ArrayBuffer
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value != null && typeof value === 'object'
}

/** Normalize {@linkcode AkariSub.initStreamingTrack} arguments. */
export const parseStreamingTrackOptions = (input: unknown): StreamingTrackOptions => {
  if (input == null) return { format: 'ass' }
  if (isSubtitleBytes(input)) return { header: input, format: 'ass' }
  if (!isRecord(input) || Array.isArray(input)) throw new Error('Invalid streaming track options')

  let format: StreamingTrackFormat = 'ass'
  if (input.format !== undefined) {
    if (input.format !== 'ass' && input.format !== 'matroska') {
      throw new Error('Invalid streaming track options')
    }
    format = input.format
  }

  let header: StreamingTrackOptions['header']
  if (input.header !== undefined) {
    if (!isSubtitleBytes(input.header)) {
      throw new Error('Invalid streaming track options')
    }
    header = input.header
  }

  let pruneDelay: number | null | undefined
  if (input.pruneDelay === null) pruneDelay = null
  else if (input.pruneDelay !== undefined) {
    if (typeof input.pruneDelay !== 'number' || !Number.isFinite(input.pruneDelay)) {
      throw new Error('Invalid streaming track options')
    }
    pruneDelay = input.pruneDelay
  }

  let checkReadOrder: boolean | undefined
  if (input.checkReadOrder !== undefined) {
    if (typeof input.checkReadOrder !== 'boolean') {
      throw new Error('Invalid streaming track options')
    }
    checkReadOrder = input.checkReadOrder
  }

  return {
    header,
    format,
    pruneDelay,
    checkReadOrder
  }
}
