import { MAX_SUBTITLE_BYTES } from './asset-loader'
import type { EncryptedSubtitleContent } from './types'

/** Version byte of chunked payloads whose AAD binds key ID, chunk index and chunk count. */
export const ENCRYPTED_VERSION = 3
export const ENCRYPTED_KEY_ID_SIZE = 8
export const ENCRYPTED_NONCE_SIZE = 12
export const ENCRYPTED_TAG_SIZE = 16
export const ENCRYPTED_CHUNK_INDEX_SIZE = 4
export const ENCRYPTED_CHUNK_AAD_SIZE = 1 + ENCRYPTED_KEY_ID_SIZE + 2 * ENCRYPTED_CHUNK_INDEX_SIZE
export const ENCRYPTED_CHUNK_HEADER_SIZE = ENCRYPTED_CHUNK_AAD_SIZE + ENCRYPTED_NONCE_SIZE
export const ENCRYPTED_RESOURCE_DIGEST_SIZE = 32
export const MAX_ENCRYPTED_CHUNKS = 1024
export const maxEncryptedChunkBytes = (limit: number): number =>
  limit + ENCRYPTED_CHUNK_HEADER_SIZE + ENCRYPTED_TAG_SIZE
export const maxEncryptedTotalBytes = (limit: number): number =>
  limit + MAX_ENCRYPTED_CHUNKS * (ENCRYPTED_CHUNK_HEADER_SIZE + ENCRYPTED_TAG_SIZE)
export const DECRYPT_CONCURRENCY = 4

const tooLarge = (limit: number): Error => new Error(`Subtitle content exceeds the ${limit} byte limit`)

/** Validate a caller-supplied `maxSubtitleBytes`, defaulting to 32 MiB. */
export const resolveSubtitleLimit = (value: number | undefined): number => {
  if (value == null) return MAX_SUBTITLE_BYTES
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('maxSubtitleBytes must be a positive integer')
  return value
}

/** Encoded-byte length of caller-supplied subtitle content without allocating UTF-8 buffers. */
export const encodedLength = (
  content: string | Uint8Array | ArrayBuffer,
  limit: number = MAX_SUBTITLE_BYTES
): number => {
  if (typeof content !== 'string') return content.byteLength
  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte (surrogate pairs: 2 -> 4 bytes).
  if (content.length > limit) return content.length
  let bytes = 0
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < content.length) {
      const next = content.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
    if (bytes > limit) return bytes
  }
  return bytes
}

/** Reject over-budget subtitle bytes before any scan, copy, or native parse. */
export const assertSubtitleBudget = (
  content: string | Uint8Array | ArrayBuffer,
  limit: number = MAX_SUBTITLE_BYTES
): void => {
  // A UTF-16 code unit never takes more than 3 bytes, so most text needs no scan.
  if (typeof content === 'string' && content.length * 3 <= limit) return
  if (encodedLength(content, limit) > limit) throw tooLarge(limit)
}

/** Reject over-budget encrypted containers before any WebCrypto work. */
export const assertEncryptedBudget = (content: EncryptedSubtitleContent, limit: number = MAX_SUBTITLE_BYTES): void => {
  const chunkLimit = maxEncryptedChunkBytes(limit)
  const totalLimit = maxEncryptedTotalBytes(limit)
  const { encrypted, encryptedChunks, resourceDigest, chunkCount } = content
  if (encrypted && encryptedChunks) throw new Error('Provide either encrypted or encryptedChunks, not both')
  // isView rather than instanceof so arrays from another realm pass; DataView is not a byte array.
  if (
    !ArrayBuffer.isView(resourceDigest) ||
    resourceDigest instanceof DataView ||
    resourceDigest.byteLength !== ENCRYPTED_RESOURCE_DIGEST_SIZE
  ) {
    throw new Error('Encrypted subtitle resource digest must be 32 bytes')
  }
  if (chunkCount !== undefined) {
    if (!encryptedChunks) throw new Error('chunkCount requires encryptedChunks')
    if (
      !Number.isInteger(chunkCount) ||
      chunkCount < 1 ||
      chunkCount < encryptedChunks.length ||
      chunkCount > MAX_ENCRYPTED_CHUNKS
    ) {
      throw new Error('Invalid encrypted subtitle chunkCount')
    }
  }
  if (encrypted) {
    if (encrypted.byteLength === 0) throw new Error('Encrypted subtitle content is empty')
    if (encrypted.byteLength > chunkLimit) throw tooLarge(limit)
    return
  }
  if (!encryptedChunks || encryptedChunks.length === 0) {
    throw new Error('Encrypted subtitle content is empty')
  }
  if (encryptedChunks.length > MAX_ENCRYPTED_CHUNKS) throw new Error('Encrypted subtitle has too many chunks')
  let total = 0
  for (const chunk of encryptedChunks) {
    if (chunk.byteLength === 0) throw new Error('Encrypted subtitle content is empty')
    if (chunk.byteLength > chunkLimit) throw tooLarge(limit)
    total += chunk.byteLength
    if (total > totalLimit) throw tooLarge(limit)
  }
}

/** Live-track budgets. */
export const MAX_STREAM_PACKET_BYTES = 4 * 1024 * 1024
export const MAX_STREAM_EVENT_BATCH = 10_000
export const MAX_STREAM_EVENTS = 250_000
export const MAX_STREAM_PENDING_MESSAGES = 256
export const MAX_STREAM_PENDING_BYTES = 16 * 1024 * 1024
/** Seconds of already-ended cues kept when the caller does not choose a prune delay. */
export const DEFAULT_STREAM_PRUNE_SECONDS = 600

/** Approximate retained size of a message's payload, for backpressure accounting. */
export const streamingPayloadBytes = (content: string | Uint8Array | ArrayBuffer): number =>
  typeof content === 'string' ? content.length * 2 : content.byteLength

export const assertStreamingPacket = (content: string | Uint8Array | ArrayBuffer): void => {
  if (encodedLength(content, MAX_STREAM_PACKET_BYTES) > MAX_STREAM_PACKET_BYTES) {
    throw new Error(`Streaming packet exceeds the ${MAX_STREAM_PACKET_BYTES} byte limit`)
  }
}

export const assertStreamingEventBatch = (events: readonly unknown[]): void => {
  if (events.length > MAX_STREAM_EVENT_BATCH) {
    throw new Error(`Streaming event batch exceeds ${MAX_STREAM_EVENT_BATCH} events`)
  }
}
