/// <reference lib="webworker" />

import { TrackLifecycle } from './track-lifecycle'
import { decryptEncryptedContent } from './encrypted-payload'
import { Canvas2DDirtyRectTracker } from './canvas2d-dirty-rects'
import {
  RAW_ASS_ATLAS_HEADER_INTS,
  decodeAtlasHeader,
  type RawASSAtlasFrame,
  type RawASSAtlasHeader
} from './raw-ass-atlas'
import { RawASSImageWebGL2Renderer } from './raw-ass-webgl2'
import { RawASSImageWebGPURenderer, isWorkerWebGPUSupported } from './raw-ass-webgpu'
import {
  DEFAULT_STREAM_PRUNE_SECONDS,
  MAX_STREAM_EVENTS,
  assertStreamingEventBatch,
  assertStreamingPacket,
  assertSubtitleBudget
} from './subtitle-budget'
import { createFontReloadScheduler } from './font-reload'
import { admitAndPersistFontBytes, runPrewarmRender } from './font-admission'
import {
  DEFAULT_MAX_RUNTIME_FONT_BYTES,
  MAX_CONCURRENT_FONT_FETCHES,
  createFontAcquisition
} from './font-acquisition'
import { createStartupPrefetchPlan, type StartupFallbackFontInput, type StartupPrefetchPlan } from './startup-prefetch'

import type {
  ASSEvent,
  ASSStyle,
  AkariSubModule,
  CueEvent,
  EncryptedSubtitleContent,
  FontFamilySource,
  PreloadTrackSource,
  RawASSImage,
  StreamingTrackOptions,
  SubtitleColorSpace,
  WebYCbCrColorSpace,
  WorkerInboundMessage
} from './types'
import {
  dropBlur,
  fixPlayRes,
  libassYCbCrMap,
  stripEmbeddedAssetSections,
  stripEmbeddedAssetSectionsBytes,
  endsInsideEmbeddedAssets,
  stripLeadingEmbeddedAssetTail
} from './utils'
import {
  IDENTITY_COLOR_MATRIX,
  applyColorMatrixToRgba,
  canvas2dContextSettings,
  createSubtitleImageData,
  getColorMatrix3,
  isIdentityColorMatrix,
  normalizeVideoColorSpace,
  type CanvasColorSpace,
  type ColorMatrix3
} from './color-space'
import { glueUrlFromWasmUrl } from './wasm'
import { compensatedMediaTime, isStalePresentation, updateTimingCompensation } from './timing'
import { createRafFallback, createWorkerRenderScheduler } from './worker-scheduler'
import {
  AssStreamDecoder,
  LARGE_SUBTITLE_BYTES,
  MAX_SUBTITLE_BYTES,
  SUBTITLE_FETCH_TIMEOUT_MS,
  fetchBoundedAsset,
  hasRenderableAssPrefix
} from './asset-loader'
import { CueIntervalIndex, diffActiveCues, resolveCueTracking, toLibassTimestampMs } from './cue-events'
import {
  availableFontsHaveAsciiUnicodeRange,
  availableFontsHaveSubsets,
  extractAssFontFamilies,
  extractEventFontFamilies,
  matchFontSubsets,
  normalizeFontFamilySource,
  subsetIdentity
} from './font-subsets'
import { CodepointIndex } from './unicode-scripts'
import { parseStreamingTrackOptions } from './streaming'
import { bitmapFailureAction, collectSettledBitmaps } from './bitmap-settlements'
import { ScratchBuffer, TransferBufferPool } from './buffer-pool'

interface WorkerMetrics {
  framesRendered: number
  framesDropped: number
  totalRenderTime: number
  maxRenderTime: number
  minRenderTime: number
  lastRenderTime: number
  renderStartTime: number
  pendingRenders: number
  totalEvents: number
  currentEventIndex: number
  cacheHits: number
  cacheMisses: number
  lastImageCount: number
  lastImagePixels: number
}

declare const self: DedicatedWorkerGlobalScope & {
  width: number
  height: number
  HEAPU8: Uint8Array
  HEAPU8C: Uint8ClampedArray
  wasmMemory: WebAssembly.Memory
  [key: string]: any
}

let lastCurrentTime = 0
let lastRenderedRequestTime = Number.NaN
let lastRenderedRequestWidth = 0
let lastRenderedRequestHeight = 0
let lastRenderTarget: 'demand' | 'prepare' | null = null
let rate = 1
let nextIsRaf = false
const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())
let lastCurrentTimeReceivedAt = nowMs()
let targetFps = 24
let onDemandRenderMode = false
let frameTimelineMode = false
let adaptiveTiming = true
let configuredRenderAheadSeconds = 0
let fallbackTimingCompensationSeconds = 0
let rawAssImageGpuEnabled = false
// Worker WebGPU for the raw ASS_Image path (rawAssImageWebGPU), WebGL2 otherwise.
let rawAssImageWebGPUEnabled = false
// Frame atlas upload for the raw ASS_Image GPU paths (rawAssImageAtlas).
let rawAssAtlasEnabled = true
// Test-only page edge override that forces tiling and several atlas pages.
let rawAssAtlasMaxSizeOverride = 0
let useLocalFonts = false
let maxSubtitleBytes = MAX_SUBTITLE_BYTES
let useFontconfigProvider = true
let blendMode: 'js' | 'wasm' = 'wasm'
let availableFonts: Record<string, FontFamilySource> = {}
let hasSubsettedAvailableFonts = false
let hasAsciiUnicodeRangeSubsets = false
const fontMap_: Record<string, boolean> = {}
const loadedFontSubsets = new Set<string>()
const neededFontScripts = new Set<string>(['latn'])
let lazyFonts = true
let attachedFontId = 0 // For attached/preloaded fonts (higher priority)
let fallbackFontId = 0 // For fallback fonts (lower priority)
const MAX_FONT_BYTES = 32 * 1024 * 1024
const FONT_FETCH_TIMEOUT_MS = 30_000
const pendingFontFamilies = new Set<string>()
// Subtitle-driven font acquisition budgets.
const MAX_FONT_FAMILIES_PER_TRACK = 256
const MAX_LOCAL_FONT_REQUESTS_PER_TRACK = 32
const MAX_RUNTIME_FONT_BYTES = DEFAULT_MAX_RUNTIME_FONT_BYTES
const requestedFontFamilies = new Set<string>()
const requestedLocalFonts = new Set<string>()
const missingLocalFonts = new Set<string>()
let nativeFetch: typeof fetch | undefined
let activeStartupPrefetch: StartupPrefetchPlan | null = null
const workerLifecycleAbort = new AbortController()
const LOCAL_FONT_WAIT_MS = 5_000
const FONT_WAIT_TIMEOUT_MS = 30_000
let fontWaiters: Array<() => void> = []
const EMPTY_CUE_TIMES = new Int32Array(0)
let cueTracking = true
let cueTimes = EMPTY_CUE_TIMES
let cueTimeCount = 0
const cueIndex = new CueIntervalIndex()
let lastActiveCues = new Map<number, CueEvent>()
let lastReportedDroppedFrames = 0
let demandRenderTime: number | undefined
let demandRenderCached = false
let debug = false
let clampPos = false
let overrideStyleIndex = -1
let renderInFlight = false
let latestPresentationId = 0
interface QueuedRender {
  time: number
  force: 0 | 1
  requestId?: number
  renderEpoch?: number
  prepareId?: number
  presentationId?: number
}

const MAX_QUEUED_RENDERS = 3
const queuedRenders: QueuedRender[] = []

self.width = 0
self.height = 0

const metrics: WorkerMetrics = {
  framesRendered: 0,
  framesDropped: 0,
  totalRenderTime: 0,
  maxRenderTime: 0,
  minRenderTime: Infinity,
  lastRenderTime: 0,
  renderStartTime: 0,
  pendingRenders: 0,
  totalEvents: 0,
  currentEventIndex: 0,
  cacheHits: 0,
  cacheMisses: 0,
  lastImageCount: 0,
  lastImagePixels: 0
}

const resetMetrics = (): void => {
  metrics.framesRendered = 0
  metrics.framesDropped = 0
  metrics.totalRenderTime = 0
  metrics.maxRenderTime = 0
  metrics.minRenderTime = Infinity
  metrics.lastRenderTime = 0
  metrics.lastImageCount = 0
  metrics.lastImagePixels = 0
  metrics.cacheHits = 0
  metrics.cacheMisses = 0
  lastReportedDroppedFrames = 0
}

let asyncRender = false
let asyncRenderOptions = true
let offCanvas: OffscreenCanvas | null = null
let offCanvasCtx: OffscreenCanvasRenderingContext2D | null = null
let offscreenRender: boolean | 'hybrid' = false
let rawAssGpuRenderer: RawASSGpuRenderer | null = null
// Set while a worker WebGPU device is being acquired for the transferred
// canvas; frames are not painted until it resolves to a renderer.
let rawAssGpuAttach: Promise<void> | null = null
let rawAssGpuAttachGeneration = 0
let bufferCanvas: OffscreenCanvas | null = null
let bufferCtx: OffscreenCanvasRenderingContext2D | null = null
let preparedCanvas: OffscreenCanvas | null = null
let preparedCtx: OffscreenCanvasRenderingContext2D | null = null
let preparedCanvasClean = false
let preparedBufferCanvas: OffscreenCanvas | null = null
let preparedBufferCtx: OffscreenCanvasRenderingContext2D | null = null
const transferBufferPool = new TransferBufferPool()
const preparedScratch = new ScratchBuffer()
const sabScratch = new ScratchBuffer()
const offCanvasDirtyRects = new Canvas2DDirtyRectTracker()
const preparedDirtyRects = new Canvas2DDirtyRectTracker()
let akariSubHandle = 0
let subtitleColorSpace: SubtitleColorSpace = null
let videoColorSpace: WebYCbCrColorSpace | null = null
let applyColorMatrixInWorker = true
let activeColorMatrix: ColorMatrix3 | null = null
let canvasColorSpace: CanvasColorSpace = 'srgb'
let hdrCanvas = false
let rawAssColorMatrix: ColorMatrix3 = IDENTITY_COLOR_MATRIX
let wasmSimd = false
let wasmThreads = false
let dropAllBlur = false
let fullTrackWarmupEnabled = false
let hasBitmapBug = false
let _Module: AkariSubModule | null = null
let forceNextRender = false
let fullTrackWarmupGeneration = 0

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

const workerCanvas2dSettings = (willReadFrequently: boolean = false): CanvasRenderingContext2DSettings =>
  canvas2dContextSettings({
    colorSpace: canvasColorSpace,
    hdr: hdrCanvas,
    alpha: true,
    willReadFrequently
  })

const resetSoftwareCanvasContexts = (): void => {
  preparedCanvas = null
  preparedCtx = null
  preparedCanvasClean = false
  preparedBufferCanvas = null
  preparedBufferCtx = null
  preparedDirtyRects.invalidate()
  offCanvasDirtyRects.invalidate()
  rawAssGpuRenderer?.setCanvasColorSpace(canvasColorSpace, hdrCanvas)
  if (bufferCanvas) {
    const width = Math.max(1, bufferCanvas.width || self.width || 1)
    const height = Math.max(1, bufferCanvas.height || self.height || 1)
    bufferCanvas = new OffscreenCanvas(width, height)
    bufferCtx = bufferCanvas.getContext('2d', workerCanvas2dSettings(true))
  }
  if (offscreenRender === 'hybrid' && offCanvas) {
    offCanvas = new OffscreenCanvas(Math.max(1, offCanvas.width || self.width || 1), Math.max(1, offCanvas.height || self.height || 1))
    offCanvasCtx = offCanvas.getContext('2d', workerCanvas2dSettings())
  }
}

const applyCanvasColorSpace = (space?: CanvasColorSpace, hdr?: boolean): void => {
  let changed = false
  if (space && space !== canvasColorSpace) {
    canvasColorSpace = space
    changed = true
  }
  if (hdr != null && hdr !== hdrCanvas) {
    hdrCanvas = hdr
    changed = true
  }
  if (changed) {
    resetSoftwareCanvasContexts()
    markNextRenderForced()
  }
}

const updateActiveColorMatrix = (): boolean => {
  const candidate =
    applyColorMatrixInWorker && subtitleColorSpace && videoColorSpace && subtitleColorSpace !== videoColorSpace
      ? getColorMatrix3(subtitleColorSpace, videoColorSpace)
      : null
  const next = candidate && !isIdentityColorMatrix(candidate) ? candidate : null
  const changed = activeColorMatrix !== next
  activeColorMatrix = next
  return changed
}

const applyVideoColorConversion = (
  nextVideoColorSpace?: string | null,
  nextApplyInWorker?: boolean,
  triggerRender: boolean = false
): void => {
  if (nextVideoColorSpace !== undefined) {
    videoColorSpace = normalizeVideoColorSpace(nextVideoColorSpace)
  }
  if (nextApplyInWorker !== undefined) {
    applyColorMatrixInWorker = !!nextApplyInWorker
  }
  if (updateActiveColorMatrix()) {
    markNextRenderForced()
    if (triggerRender && akariSubHandle && !rawAssGpuRenderer && self.width > 0 && self.height > 0) {
      render(getRenderClockTime(), 1)
    }
  }
}

interface AkariSubApi {
  create: (width: number, height: number, fallbackFontPtr: number, debug: number) => number
  destroy: (handle: number) => void
  setLogLevel?: (handle: number, level: number) => void
  setDropAnimations: (handle: number, value: number) => void
  setAdaptiveBlendLayouts: (handle: number, value: number) => void
  createTrackMem: (handle: number, contentPtr: number) => void
  removeTrack: (handle: number) => void
  newTrack: (handle: number) => void
  processData: (handle: number, dataPtr: number, size: number) => void
  processCodecPrivate: (handle: number, dataPtr: number, size: number) => void
  processChunk: (handle: number, dataPtr: number, size: number, timecodeMs: number, durationMs: number) => void
  flushEvents: (handle: number) => void
  pruneEvents: (handle: number, deadlineMs: number) => void
  configurePrune: (handle: number, delayMs: number) => void
  setCheckReadOrder: (handle: number, check: number) => void
  resizeCanvas: (handle: number, width: number, height: number, videoWidth: number, videoHeight: number) => void
  addFont: (handle: number, namePtr: number, dataPtr: number, dataSize: number) => number
  addFontFile?: (
    handle: number,
    namePtr: number,
    dirPathPtr: number,
    dataPtr: number,
    dataSize: number,
    maxRetainedBytes: number
  ) => number
  reloadFonts: (handle: number) => void
  setDefaultFont: (handle: number, fontPtr: number) => void
  setFallbackFonts: (handle: number, fontsPtr: number) => void
  setUseFontconfigProvider: (handle: number, enabled: number) => void
  setMemoryLimits: (handle: number, glyphLimit: number, memoryLimit: number) => void
  getEventCount: (handle: number) => number
  allocEvent: (handle: number) => number
  removeEvent: (handle: number, index: number) => void
  getStyleCount: (handle: number) => number
  allocStyle: (handle: number) => number
  removeStyle: (handle: number, index: number) => void
  styleOverrideIndex: (handle: number, index: number) => void
  disableStyleOverride: (handle: number) => void
  getTrackColorSpace: (handle: number) => number
  eventGetInt: (handle: number, index: number, field: number) => number
  eventSetInt: (handle: number, index: number, field: number, value: number) => void
  eventGetStr: (handle: number, index: number, field: number) => number
  eventSetStr: (handle: number, index: number, field: number, valuePtr: number) => void
  packEvents?: (handle: number, redactStrings: number, outMetaPtr: number) => number
  styleGetNum: (handle: number, index: number, field: number) => number
  styleSetNum: (handle: number, index: number, field: number, value: number) => void
  styleGetStr: (handle: number, index: number, field: number) => number
  styleSetStr: (handle: number, index: number, field: number, valuePtr: number) => void
  getEventTimeRange: (handle: number, outPtr: number) => number
  getEmptyWindow: (handle: number, tm: number, outPtr: number) => number
  renderBlendCollect: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
  renderImageCollect: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
  renderRawCollect: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
  renderAtlasCollect?: (
    handle: number,
    time: number,
    force: number,
    outPtr: number,
    maxItems: number,
    atlasOutPtr: number,
    maxSize: number,
    maxPages: number
  ) => number
  atlasReset?: (handle: number) => void
  setBlendThreads?: (handle: number, threads: number) => void
  getBlendThreads?: (handle: number) => number
}

let akariSubApi: AkariSubApi | null = null

const MAX_POOLED_IMAGES = 128
const RENDER_COLLECT_MAX_IMAGES = Math.max(MAX_POOLED_IMAGES, 4096)
const PREWARM_MAX_IMAGES = RENDER_COLLECT_MAX_IMAGES
const WARMUP_AHEAD_SECONDS = 30
const WARMUP_STEP_SECONDS = 0.5
const WARMUP_TICK_MS = 40
const ENABLE_RUNTIME_WARMUP = false
const FULL_WARMUP_CAP_SECONDS = 30
const FULL_WARMUP_STEP_SECONDS = 1
const FULL_WARMUP_YIELD_EVERY = 24
const ASS_TIME_SCALE = 1000
const imagePool: RenderResultItem[] = []
let poolInitialized = false
// Batch render-collect buffer: 3 header ints (changed, count, time) + metadata per image.
// RGBA paths use 5 ints per image (x, y, w, h, image_ptr); raw ASS_Image
// GPU path uses 8 ints (dst_x, dst_y, w, h, bitmap_ptr, color, stride, type).
const RRC_HEADER_INTS = 3
const RRC_IMG_STRIDE = 5
const RAW_RRC_IMG_STRIDE = 8
let rrcBufPtr = 0
let rrcBufCapacity = 0
// Cached views over the render-collect buffer; refreshed when the wasm memory
// grows (buffer identity changes) or the buffer is reallocated/resized.
let rrcHeaderView: Int32Array | null = null
let rrcMetaView: Int32Array | null = null
let rrcViewsBuffer: ArrayBufferLike | null = null
let rrcViewsPtr = 0
let rrcViewsCapacity = 0
const frameImages: RenderResultItem[] = []
const frameRawAssImages: RawASSImage[] = []
const frameArrayBuffers: ArrayBuffer[] = []
const frameBitmapPromises: Promise<ImageBitmap>[] = []
let warmupTimer: ReturnType<typeof setTimeout> | null = null
let warmupCursorTime = 0
let warmupEndTime = 0
let warmupEnabled = false
let fullTrackWarmupPromise: Promise<void> | null = null
let fullTrackWarmupStarted = false
let blockingFullTrackWarmup = false
let fullTrackWarmupStepSeconds = FULL_WARMUP_STEP_SECONDS
let protectedTrackContent = false

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface RenderResultItem {
  w: number
  h: number
  x: number
  y: number
  image: number | ImageBitmap | Uint8ClampedArray
}

/** Worker compositor of the raw ASS_Image path; both draw the libass atlas. */
type RawASSGpuRenderer = RawASSImageWebGL2Renderer | RawASSImageWebGPURenderer

const initPool = (): void => {
  if (poolInitialized) return
  for (let i = 0; i < MAX_POOLED_IMAGES; i++) {
    imagePool[i] = { w: 0, h: 0, x: 0, y: 0, image: 0 }
  }
  poolInitialized = true
}

const getPooledItem = (index: number): RenderResultItem => {
  let item = imagePool[index]
  if (!item) {
    item = { w: 0, h: 0, x: 0, y: 0, image: 0 }
    imagePool[index] = item
  }
  return item
}

/**
 * Ensure the batch render-collect buffer is large enough.
 * Layout: [changed, count, time, (x, y, w, h, image_ptr) * N]
 * = 3 + 5*N ints
 */
const ensureRenderCollectBuffer = (maxImages: number, imageStride: number = RRC_IMG_STRIDE): void => {
  if (!_Module || maxImages <= 0) return
  const totalInts = RRC_HEADER_INTS + imageStride * maxImages
  if (rrcBufCapacity >= totalInts && rrcBufPtr) return

  const nextCapacity = Math.max(totalInts, (rrcBufCapacity || 64) * 2)
  const nextSizeBytes = nextCapacity * Int32Array.BYTES_PER_ELEMENT

  if (rrcBufPtr) {
    _Module._free(rrcBufPtr)
    rrcBufPtr = 0
    rrcBufCapacity = 0
  }

  rrcBufPtr = _Module._malloc(nextSizeBytes)
  if (!rrcBufPtr) {
    rrcBufCapacity = 0
    throw new Error('Failed to allocate render-collect buffer')
  }

  rrcBufCapacity = nextCapacity
}

const refreshRrcViews = (): void => {
  const buffer = self.wasmMemory.buffer
  if (rrcHeaderView && rrcViewsBuffer === buffer && rrcViewsPtr === rrcBufPtr && rrcViewsCapacity === rrcBufCapacity) {
    return
  }
  rrcHeaderView = new Int32Array(buffer, rrcBufPtr, RRC_HEADER_INTS)
  rrcMetaView = new Int32Array(
    buffer,
    rrcBufPtr + RRC_HEADER_INTS * Int32Array.BYTES_PER_ELEMENT,
    rrcBufCapacity - RRC_HEADER_INTS
  )
  rrcViewsBuffer = buffer
  rrcViewsPtr = rrcBufPtr
  rrcViewsCapacity = rrcBufCapacity
}

// akarisub_render_atlas_collect writes its atlas header here; allocated once,
// before any render, so the allocation cannot detach views mid-frame.
let atlasHeaderPtr = 0
// Last atlas header seen by render(), for the rawAssDebug test hook.
let rawAssLastAtlas: RawASSAtlasHeader | null = null
// Path that painted the last raw ASS_Image frame, for the rawAssDebug hook.
let rawAssLastPaint: 'atlas' | 'images' | null = null

const ensureAtlasHeaderBuffer = (): number => {
  if (!atlasHeaderPtr && _Module) {
    atlasHeaderPtr = _Module._malloc(RAW_ASS_ATLAS_HEADER_INTS * Int32Array.BYTES_PER_ELEMENT)
  }
  return atlasHeaderPtr
}

/** Decodes the atlas header; the view is taken after the WASM call returned. */
const readAtlasHeader = (): RawASSAtlasHeader =>
  decodeAtlasHeader(new Int32Array(self.wasmMemory.buffer, atlasHeaderPtr, RAW_ASS_ATLAS_HEADER_INTS))

let cachedHeapU8: Uint8Array | null = null
let cachedHeapU8C: Uint8ClampedArray | null = null
const currentHeapBuffer = (): ArrayBufferLike => self.wasmMemory?.buffer ?? self.HEAPU8.buffer
/**
 * Byte views of the whole WASM heap as it is now.
 * self.HEAPU8 / self.HEAPU8C are only re-synced when memory grows on this
 * thread; in the -mt build a blend or libass pthread can grow it too, and
 * only wasmMemory.buffer is current then.
 */
const currentHeapU8 = (): Uint8Array => {
  const buffer = currentHeapBuffer()
  let view = cachedHeapU8
  if (!view || view.buffer !== buffer) view = cachedHeapU8 = new Uint8Array(buffer)
  return view
}

const currentHeapU8C = (): Uint8ClampedArray => {
  const buffer = currentHeapBuffer()
  let view = cachedHeapU8C
  if (!view || view.buffer !== buffer) view = cachedHeapU8C = new Uint8ClampedArray(buffer)
  return view
}

const prewarmRenderer = (time: number, generation: number = trackLifecycle.generation): void => {
  if (!akariSubHandle || generation !== trackLifecycle.generation) return

  const api = requireApi()
  const handle = requireHandle()
  ensureRenderCollectBuffer(PREWARM_MAX_IMAGES)

  runPrewarmRender(api, handle, time, blendMode, rrcBufPtr, rrcBufCapacity, RRC_HEADER_INTS)

  // Prewarming uses the visible libass renderer and can advance libass'
  // internal changed-frame baseline without painting the result. Force the next
  // visible render so a changed=0 response cannot leave stale/blank output.
  markNextRenderForced()
}

const syncTotalEventsMetric = (): void => {
  metrics.totalEvents = akariSubHandle ? requireApi().getEventCount(akariSubHandle) : 0
}

const getTrackEventTimeRange = (): { start: number; end: number } | null => {
  if (!akariSubHandle || !_Module) return null

  const api = requireApi()
  const handle = requireHandle()
  const outPtr = _Module._malloc(2 * Int32Array.BYTES_PER_ELEMENT)
  if (!outPtr) return null

  try {
    if (!api.getEventTimeRange(handle, outPtr)) return null

    const view = new Int32Array(self.wasmMemory.buffer, outPtr, 2)
    const start = Math.max(0, view[0] / ASS_TIME_SCALE)
    const end = Math.max(start, view[1] / ASS_TIME_SCALE)
    return { start, end }
  } finally {
    _Module._free(outPtr)
  }
}

let emptyWindowValid = false
let emptyWindowFromMs = 0
let emptyWindowUntilMs = 0
let lastFrameWasEmpty = false

const invalidateEmptyWindow = (): void => {
  emptyWindowValid = false
  emptyWindowFromMs = 0
  emptyWindowUntilMs = 0
  lastFrameWasEmpty = false
  lastRenderedRequestTime = Number.NaN
  lastRenderTarget = null
}

const markNextRenderForced = (): void => {
  forceNextRender = true
  invalidateEmptyWindow()
}

const consumeNextRenderForce = (): 0 | 1 => {
  if (!forceNextRender) return 0
  forceNextRender = false
  return 1
}

const computeEmptyWindow = (time: number, nowMs: number): boolean => {
  if (!akariSubHandle) return false

  if (cueTracking) {
    const window = cueIndex.findEmptyWindow(nowMs)
    if (!window) return false
    emptyWindowValid = true
    emptyWindowFromMs = window.fromMs
    emptyWindowUntilMs = window.untilMs
    return false
  }

  if (!_Module) return false
  const outPtr = _Module._malloc(Int32Array.BYTES_PER_ELEMENT)
  if (!outPtr) return false

  try {
    if (!requireApi().getEmptyWindow(requireHandle(), time, outPtr)) return false

    const nextStart = new Int32Array(self.wasmMemory.buffer, outPtr, 1)[0]
    emptyWindowValid = true
    emptyWindowFromMs = nowMs
    emptyWindowUntilMs = nextStart < 0 ? Number.POSITIVE_INFINITY : nextStart
    return true
  } finally {
    _Module._free(outPtr)
  }
}

const prewarmEntireTrack = async (generation: number): Promise<void> => {
  if (!akariSubHandle || generation !== trackLifecycle.generation) return

  const range = getTrackEventTimeRange()
  if (!range || generation !== trackLifecycle.generation) return

  const cappedEnd = Math.min(range.end, range.start + FULL_WARMUP_CAP_SECONDS)

  let ticks = 0

  for (let time = range.start; time <= cappedEnd; time += fullTrackWarmupStepSeconds) {
    if (!akariSubHandle || generation !== trackLifecycle.generation) return

    if (onDemandRenderMode && (renderInFlight || queuedRenders.length > 0 || metrics.pendingRenders > 0)) {
      await sleep(0)
      if (generation !== trackLifecycle.generation) return
      continue
    }

    prewarmRenderer(time, generation)
    ticks++

    if (onDemandRenderMode || ticks % FULL_WARMUP_YIELD_EVERY === 0) {
      await sleep(0)
      if (generation !== trackLifecycle.generation) return
    }
  }

  prewarmRenderer(cappedEnd, generation)
}

const stopWarmup = (): void => {
  warmupEnabled = false
  if (warmupTimer) {
    clearTimeout(warmupTimer)
    warmupTimer = null
  }
}

const scheduleFullTrackWarmup = (): void => {
  if (
    frameTimelineMode ||
    !fullTrackWarmupEnabled ||
    fullTrackWarmupStarted ||
    fullTrackWarmupPromise ||
    !akariSubHandle
  ) {
    return
  }
  fullTrackWarmupStarted = true
  const generation = trackLifecycle.generation
  fullTrackWarmupGeneration = generation

  fullTrackWarmupPromise = (async () => {
    await sleep(0)
    if (generation !== trackLifecycle.generation) return

    try {
      await prewarmEntireTrack(generation)
    } catch (e) {
      if (debug) console.warn('[AkariSub] Full track warmup failed, continuing:', e)
    }

    try {
      if (akariSubHandle && generation === trackLifecycle.generation) {
        prewarmRenderer(getCurrentTime(), generation)
      }
    } catch (e) {
      if (debug) console.warn('[AkariSub] Post-warmup re-prime failed, continuing:', e)
    }
  })().finally(() => {
    if (fullTrackWarmupGeneration === generation) {
      fullTrackWarmupPromise = null
    }
  })
}

const scheduleWarmupTick = (): void => {
  if (!warmupEnabled || warmupTimer) return
  warmupTimer = setTimeout(runWarmupTick, WARMUP_TICK_MS)
}

const startWarmupWindow = (fromTime: number): void => {
  if (!ENABLE_RUNTIME_WARMUP) return
  if (!akariSubHandle || !Number.isFinite(fromTime)) return
  warmupCursorTime = fromTime
  warmupEndTime = fromTime + WARMUP_AHEAD_SECONDS
  warmupEnabled = true
  scheduleWarmupTick()
}

const runWarmupTick = (): void => {
  warmupTimer = null

  if (!warmupEnabled || !akariSubHandle) {
    warmupEnabled = false
    return
  }

  if (warmupCursorTime >= warmupEndTime) {
    warmupEnabled = false
    return
  }

  if (renderInFlight || queuedRenders.length > 0 || metrics.pendingRenders > 0) {
    scheduleWarmupTick()
    return
  }

  try {
    const now = getCurrentTime()
    if (warmupCursorTime < now) {
      warmupCursorTime = now
    }

    prewarmRenderer(warmupCursorTime)
    warmupCursorTime += WARMUP_STEP_SECONDS
  } catch (e) {
    if (debug) console.warn('[AkariSub] Warmup tick failed, continuing:', e)
    warmupCursorTime += WARMUP_STEP_SECONDS
  }

  scheduleWarmupTick()
}

const EVENT_INT_FIELDS: Record<string, number> = {
  Start: 0,
  Duration: 1,
  ReadOrder: 2,
  Layer: 3,
  Style: 4,
  MarginL: 5,
  MarginR: 6,
  MarginV: 7
}

const EVENT_STR_FIELDS: Record<string, number> = {
  Name: 0,
  Effect: 1,
  Text: 2
}

const STYLE_NUM_FIELDS: Record<string, number> = {
  FontSize: 0,
  PrimaryColour: 1,
  SecondaryColour: 2,
  OutlineColour: 3,
  BackColour: 4,
  Bold: 5,
  Italic: 6,
  Underline: 7,
  StrikeOut: 8,
  ScaleX: 9,
  ScaleY: 10,
  Spacing: 11,
  Angle: 12,
  BorderStyle: 13,
  Outline: 14,
  Shadow: 15,
  Alignment: 16,
  MarginL: 17,
  MarginR: 18,
  MarginV: 19,
  Encoding: 20,
  treat_fontname_as_pattern: 21,
  Blur: 22,
  Justify: 23
}

const STYLE_STR_FIELDS: Record<string, number> = {
  Name: 0,
  FontName: 1
}

const encodeString = (input: string): Uint8Array => {
  return TEXT_ENCODER.encode(input)
}

const allocString = (input: string): number => {
  if (!_Module) return 0
  const len = input.length
  if (len === 0) {
    const ptr = _Module._malloc(1)
    if (!ptr) return 0
    currentHeapU8()[ptr] = 0
    return ptr
  }

  // TextEncoder.encodeInto rejects SharedArrayBuffer-backed views (pthread builds).
  const isSharedHeap = typeof SharedArrayBuffer !== 'undefined' && currentHeapBuffer() instanceof SharedArrayBuffer
  if (isSharedHeap || typeof TEXT_ENCODER.encodeInto !== 'function') {
    const bytes = encodeString(input)
    const ptr = _Module._malloc(bytes.length + 1)
    if (!ptr) return 0
    const heap = currentHeapU8()
    heap.set(bytes, ptr)
    heap[ptr + bytes.length] = 0
    return ptr
  }

  // For small strings, 3x UTF-16 length always fits in one pass; for large
  // strings (e.g. multi-MiB ASS files), size tightly to avoid permanently
  // growing WASM linear memory by 3x and grow only if non-ASCII overflows.
  const initialCap = len <= 65536 ? len * 3 : len + Math.min(len >>> 3, 2 * 1024 * 1024) + 16
  const ptr = _Module._malloc(initialCap + 1)
  if (!ptr) return 0

  let heap = currentHeapU8()
  const first = TEXT_ENCODER.encodeInto(input, heap.subarray(ptr, ptr + initialCap))
  if (first.read === len) {
    heap[ptr + first.written] = 0
    return ptr
  }

  const remainingMax = (len - first.read) * 3
  const finalCap = first.written + remainingMax
  const grownPtr = _Module._malloc(finalCap + 1)
  if (!grownPtr) {
    _Module._free(ptr)
    return 0
  }

  heap = currentHeapU8()
  heap.copyWithin(grownPtr, ptr, ptr + first.written)
  _Module._free(ptr)
  const rest = TEXT_ENCODER.encodeInto(
    input.slice(first.read),
    heap.subarray(grownPtr + first.written, grownPtr + finalCap)
  )
  heap[grownPtr + first.written + rest.written] = 0
  return grownPtr
}

const readCString = (ptr: number): string => {
  if (!ptr) return ''
  const heap = currentHeapU8()
  const start = ptr >>> 0
  if (start >= heap.length) return ''
  let end = start
  while (end < heap.length && heap[end] !== 0) end++
  const bytes = heap.subarray(start, end)
  // TextDecoder rejects SharedArrayBuffer-backed views in browsers.
  const decodable =
    typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer
      ? Uint8Array.from(bytes)
      : bytes
  return TEXT_DECODER.decode(decodable)
}

const withCString = <T>(input: string, callback: (ptr: number) => T): T => {
  const ptr = allocString(input)
  try {
    return callback(ptr)
  } finally {
    if (ptr && _Module) _Module._free(ptr)
  }
}

const toUint8Array = (content: Uint8Array | ArrayBuffer): Uint8Array => {
  return content instanceof Uint8Array ? content : new Uint8Array(content)
}

const isBinaryContent = (content: string | Uint8Array | ArrayBuffer): content is Uint8Array | ArrayBuffer => {
  return content instanceof Uint8Array || content instanceof ArrayBuffer
}

const withCBytes = <T>(input: Uint8Array, callback: (ptr: number) => T, sensitive: boolean = false): T => {
  if (!_Module) throw new Error('AkariSub module is not initialized')

  const ptr = _Module._malloc(input.length + 1)
  if (!ptr) throw new Error('Failed to allocate subtitle content')

  try {
    const heap = currentHeapU8()
    heap.set(input, ptr)
    heap[ptr + input.length] = 0
    return callback(ptr)
  } finally {
    if (sensitive) currentHeapU8().fill(0, ptr, ptr + input.length + 1)
    _Module._free(ptr)
  }
}

const withProcessBytes = (
  content: string | Uint8Array | ArrayBuffer,
  callback: (ptr: number, size: number) => void
): void => {
  const bytes = typeof content === 'string' ? TEXT_ENCODER.encode(content) : toUint8Array(content)
  if (bytes.byteLength === 0) return
  withCBytes(bytes, (ptr) => {
    callback(ptr, bytes.byteLength)
  })
}

const decryptSubtitleContent = (content: EncryptedSubtitleContent): Promise<Uint8Array> =>
  decryptEncryptedContent(content, maxSubtitleBytes)

const createTrackFromBytes = (content: Uint8Array, sensitive: boolean = false): void => {
  const api = requireApi()
  const handle = requireHandle()
  overrideStyleIndex = -1
  withCBytes(
    content,
    (contentPtr) => {
      api.createTrackMem(handle, contentPtr)
    },
    sensitive
  )
}

const createTrackFromString = (content: string): void => {
  const api = requireApi()
  const handle = requireHandle()
  overrideStyleIndex = -1
  withCString(content, (contentPtr) => {
    api.createTrackMem(handle, contentPtr)
  })
}

const requireApi = (): AkariSubApi => {
  if (!akariSubApi) throw new Error('AkariSub API is not initialized')
  return akariSubApi
}

const requireHandle = (): number => {
  if (!akariSubHandle) throw new Error('AkariSub instance is not initialized')
  return akariSubHandle
}

// Fonts added via addFont are explicitly requested, so they should be attached (high priority).
// A correlated acknowledgement prevents callers from treating rejected bytes as loaded.
const readBoundedFontUrl = (url: string, signal?: AbortSignal): Promise<Uint8Array> =>
  fetchBoundedAsset(url, {
    maxBytes: MAX_FONT_BYTES,
    timeoutMs: FONT_FETCH_TIMEOUT_MS,
    signal,
    label: 'Font',
    fetchImpl: nativeFetch
  })

self.addFont = async ({ font, requestId }: { font: string | Uint8Array; requestId: number }): Promise<void> => {
  const respond = (bytes: Uint8Array): void => {
    if (bytes.byteLength > MAX_FONT_BYTES) {
      postMessage({ target: 'addFont', requestId, success: false, error: 'Font files are limited to 32 MiB' })
      return
    }
    const remainingBudget = fontAcquisition.remainingBytes
    if (remainingBudget <= 0 || bytes.byteLength > remainingBudget) {
      postMessage({ target: 'addFont', requestId, success: false, error: 'Font budget exceeded' })
      return
    }
    const retainedBytes = writeFontToFS(bytes, false, remainingBudget)
    const success = retainedBytes > 0
    if (success) {
      fontAcquisition.chargeBytes(retainedBytes)
      if (typeof font === 'string') fontAcquisition.markLoadedUrl(font, true)
    }
    postMessage({
      target: 'addFont',
      requestId,
      success,
      error: success ? undefined : 'The renderer rejected the font bytes'
    })
  }
  try {
    respond(typeof font === 'string' ? await readBoundedFontUrl(font, workerLifecycleAbort.signal) : font)
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : 'The font could not be read'
    postMessage({ target: 'addFont', requestId, success: false, error })
  }
}

const notifyFontsSettled = (): void => {
  if (pendingFontFamilies.size > 0) return
  fontReload.onBatchIdle()
  const waiters = fontWaiters
  fontWaiters = []
  for (const resolve of waiters) resolve()
}

const markFontFamilySettled = (font: string): void => {
  if (!pendingFontFamilies.delete(font)) return
  notifyFontsSettled()
}

const waitForPendingFonts = (timeoutMs: number = FONT_WAIT_TIMEOUT_MS): Promise<void> => {
  if (pendingFontFamilies.size === 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingFontFamilies.clear()
      notifyFontsSettled()
      resolve()
    }, timeoutMs)
    fontWaiters.push(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const requireStreamingApi = (): AkariSubApi => {
  const api = requireApi()
  if (!api.processData || !api.newTrack || !api.processChunk) {
    throw new Error('This WASM build does not support streaming subtitles. Rebuild with bun run build:wasm.')
  }
  return api
}

const contentToText = (content: string | Uint8Array | ArrayBuffer): string => {
  return typeof content === 'string' ? content : TEXT_DECODER.decode(toUint8Array(content))
}

const allAvailableFontsLoaded = (): boolean => {
  if (!availableFonts) return true
  for (const family in availableFonts) {
    if (!Object.prototype.hasOwnProperty.call(availableFonts, family)) continue
    const subsets = normalizeFontFamilySource(availableFonts[family])
    for (let i = 0; i < subsets.length; i++) {
      if (!loadedFontSubsets.has(subsetIdentity(family, i, subsets[i]))) return false
    }
  }
  return true
}

const needsSubtitleFontScan = (): boolean => {
  return useLocalFonts || !allAvailableFontsLoaded()
}

const ingestSubtitleText = (
  content: string,
  options?: { isFragment?: boolean; scanStyles?: boolean; scanFn?: boolean; scanCodepoints?: boolean }
): void => {
  if (!content) return
  if (!needsSubtitleFontScan()) return
  const scanText = stripEmbeddedAssetSections(content)
  if (!scanText) return
  let codepoints: CodepointIndex | undefined
  if (hasSubsettedAvailableFonts && lazyFonts && options?.scanCodepoints !== false) {
    const recordAscii = hasAsciiUnicodeRangeSubsets || !neededFontScripts.has('latn')
    codepoints = CodepointIndex.fromAss(scanText, neededFontScripts, recordAscii)
  }
  processAvailableFonts(scanText, options, codepoints)
  if (hasSubsettedAvailableFonts && lazyFonts && options?.scanCodepoints !== false) {
    loadMatchingFontSubsets(codepoints)
  }
}

const ingestEventTexts = (texts: readonly string[]): void => {
  if (texts.length === 0) return
  if (!useLocalFonts && allAvailableFontsLoaded()) return
  let codepoints: CodepointIndex | undefined
  if (hasSubsettedAvailableFonts && lazyFonts) {
    const recordAscii = hasAsciiUnicodeRangeSubsets || !neededFontScripts.has('latn')
    codepoints = new CodepointIndex()
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i]
      if (text) codepoints.addAssText(text, neededFontScripts, recordAscii)
    }
  }
  const families = extractEventFontFamilies(texts)
  for (const family of families) {
    findAvailableFonts(family, codepoints)
  }
  if (hasSubsettedAvailableFonts && lazyFonts) {
    loadMatchingFontSubsets(codepoints)
  }
}

const loadMatchingFontSubsets = (codepoints?: CodepointIndex): void => {
  if (!availableFonts) return
  for (const [family, source] of Object.entries(availableFonts)) {
    if (!fontMap_[family]) continue
    const subsets = lazyFonts
      ? matchFontSubsets(family, source, neededFontScripts, codepoints, loadedFontSubsets)
      : normalizeFontFamilySource(source)
          .map((subset, index) => ({
            family,
            index,
            subset,
            identity: subsetIdentity(family, index, subset)
          }))
          .filter((match) => !loadedFontSubsets.has(match.identity))
    for (const match of subsets) {
      loadFontSubset(match.family, match.identity, match.subset.src)
    }
  }
}

const loadFontSubset = (family: string, identity: string, src: string | Uint8Array): void => {
  if (loadedFontSubsets.has(identity)) return
  loadedFontSubsets.add(identity)
  fontMap_[family] = true
  if (pendingFontFamilies.has(identity)) return
  pendingFontFamilies.add(identity)
  asyncWrite(src, true, (success) => {
    pendingFontFamilies.delete(identity)
    if (!success) loadedFontSubsets.delete(identity)
    else fontMap_[family] = true
    notifyFontsSettled()
  })
}

self.localFontResult = ({ font, success }: { font: string; success: boolean }): void => {
  markFontFamilySettled(font)
  if (success) fontMap_[font] = true
  else missingLocalFonts.add(font)
}

const fontAcquisition = createFontAcquisition({
  fetchFont: readBoundedFontUrl,
  admitFont: (bytes, isFallback) => writeFontToFS(bytes, isFallback) > 0,
  admitFontBytes: (bytes, isFallback, remainingBudget) => writeFontToFS(bytes, isFallback, remainingBudget),
  onBatchIdle: () => fontReload.onBatchIdle(),
  maxConcurrent: MAX_CONCURRENT_FONT_FETCHES,
  maxRuntimeBytes: MAX_RUNTIME_FONT_BYTES
})

/** Start a new font-acquisition generation: abort in-flight fetches, drop queued ones, and reset per-track budgets. */
const resetFontAcquisition = (): void => {
  requestedFontFamilies.clear()
  requestedLocalFonts.clear()
  fontAcquisition.reset()
}

const findAvailableFonts = (font: string, codepoints?: CodepointIndex): void => {
  font = font.trim().toLowerCase()
  if (font.startsWith('@')) font = font.substring(1)
  if (!font) return

  if (!requestedFontFamilies.has(font)) {
    if (requestedFontFamilies.size >= MAX_FONT_FAMILIES_PER_TRACK) return
    requestedFontFamilies.add(font)
  }

  const source = availableFonts?.[font]
  if (!source) {
    if (fontMap_[font]) return
    if (
      useLocalFonts &&
      !pendingFontFamilies.has(font) &&
      !missingLocalFonts.has(font) &&
      requestedLocalFonts.size < MAX_LOCAL_FONT_REQUESTS_PER_TRACK
    ) {
      requestedLocalFonts.add(font)
      pendingFontFamilies.add(font)
      postMessage({ target: 'getLocalFont', font })
      setTimeout(() => {
        if (pendingFontFamilies.has(font)) missingLocalFonts.add(font)
        markFontFamilySettled(font)
      }, LOCAL_FONT_WAIT_MS)
    }
    return
  }

  const matches = lazyFonts
    ? matchFontSubsets(font, source, neededFontScripts, codepoints, loadedFontSubsets)
    : normalizeFontFamilySource(source)
        .map((subset, index) => ({
          family: font,
          index,
          subset,
          identity: subsetIdentity(font, index, subset)
        }))
        .filter((match) => !loadedFontSubsets.has(match.identity))

  if (matches.length === 0) {
    if (hasSubsettedAvailableFonts) fontMap_[font] = true
    return
  }

  for (const match of matches) {
    loadFontSubset(match.family, match.identity, match.subset.src)
  }
}

const asyncWrite = (
  font: string | Uint8Array,
  isFallback: boolean = true,
  settled?: (success: boolean) => void
): void => {
  if (typeof font === 'string') {
    fontAcquisition.fetch(font, isFallback, settled)
  } else {
    const remainingBudget = fontAcquisition.remainingBytes
    const retainedBytes =
      remainingBudget > 0 && font.byteLength <= remainingBudget ? writeFontToFS(font, isFallback, remainingBudget) : 0
    if (retainedBytes > 0) fontAcquisition.chargeBytes(retainedBytes)
    settled?.(retainedBytes > 0)
  }
}

const isFontBatchActive = (): boolean =>
  fontAcquisition.activeFetches > 0 || fontAcquisition.queuedFetches > 0 || pendingFontFamilies.size > 0

const fontReload = createFontReloadScheduler(
  () => {
    if (akariSubHandle) {
      requireApi().reloadFonts(akariSubHandle)
      markNextRenderForced()
    }
  },
  {
    delayMs: 16,
    batchDelayMs: 250,
    isBatchActive: isFontBatchActive
  }
)
const scheduleReloadFonts = fontReload.schedule
// Every runtime font write schedules a reload, so flushing only reloads when one is pending.
const flushFontReload = fontReload.flush

const allocateFontSlot = (isFallback: boolean): { parentDir: string; subDir: string; fontName: string } => {
  if (isFallback) {
    const id = fallbackFontId++
    return { parentDir: '/fonts/fallback', subDir: `f-${id}`, fontName: `fallback-${id}` }
  }
  const id = attachedFontId++
  return { parentDir: '/fonts/attached', subDir: `a-${id}`, fontName: `attached-${id}` }
}

/**
 * Admit a font through FreeType/libass before retaining a MEMFS copy.
 * Returns the exact retained byte count (> 0 on success, 0 on rejection) so
 * callers charge `runtimeFontBytes` accurately even when WOFF2 fonts are
 * retained as decompressed SFNT.
 */
const admitAndPersistFont = (
  uint8: Uint8Array,
  parentDir: string,
  subDir: string,
  fontName: string,
  maxRetainedBytes: number = 0
): number => {
  if (!_Module || !akariSubHandle) {
    if (debug) console.warn('[AkariSub] Cannot add embedded font, module or AkariSub not ready:', fontName)
    return 0
  }
  const result = admitAndPersistFontBytes(
    {
      api: requireApi(),
      handle: akariSubHandle,
      malloc: _Module._malloc,
      free: _Module._free,
      writeBytes: (bytes, ptr) => currentHeapU8().set(bytes, ptr),
      withCString,
      createPath: _Module.FS_createPath,
      createDataFile: _Module.FS_createDataFile
    },
    uint8,
    parentDir,
    subDir,
    fontName,
    MAX_FONT_BYTES,
    maxRetainedBytes,
    (message, cause) => {
      if (cause !== undefined) console.warn(`[AkariSub] ${message}`, cause)
      else console.warn(`[AkariSub] ${message}`)
    }
  )
  if (!result.accepted) {
    if (debug) console.warn('[AkariSub] Rejected embedded font:', fontName)
    return 0
  }
  if (debug) console.log('[AkariSub] Added embedded font:', fontName, 'retained:', result.retainedBytes)
  return result.retainedBytes
}

/**
 * Write an admitted font to the virtual filesystem so fontconfig can index it.
 * Fonts are written to separate directories based on priority:
 * - /fonts/attached/a-<id>/font: For attached/preloaded fonts (highest priority)
 * - /fonts/fallback/f-<id>/font: For fallback fonts
 * Returns the exact retained byte count (0 if rejected).
 */
const writeFontToFS = (uint8: Uint8Array, isFallback: boolean = true, maxRetainedBytes: number = 0): number => {
  const { parentDir, subDir, fontName } = allocateFontSlot(isFallback)

  const retainedBytes = admitAndPersistFont(uint8, parentDir, subDir, fontName, maxRetainedBytes)
  if (retainedBytes <= 0) return 0
  scheduleReloadFonts()
  return retainedBytes
}

/**
 * Immediate admitted-font write without debounced reload (for synchronous loading).
 */
const writeFontToFSImmediate = (uint8: Uint8Array, isFallback: boolean = true): boolean => {
  const remainingBudget = fontAcquisition.remainingBytes
  if (remainingBudget <= 0 || uint8.byteLength > remainingBudget) return false

  const { parentDir, subDir, fontName } = allocateFontSlot(isFallback)

  const retainedBytes = admitAndPersistFont(uint8, parentDir, subDir, fontName, remainingBudget)
  if (retainedBytes <= 0) return false
  fontAcquisition.chargeBytes(retainedBytes)
  if (debug)
    console.log(
      '[AkariSub] Wrote admitted font to FS:',
      `${parentDir}/${subDir}/font`,
      'retained:',
      retainedBytes
    )
  return true
}

const processAvailableFonts = (
  content: string,
  options?: { isFragment?: boolean; scanStyles?: boolean; scanFn?: boolean },
  codepoints?: CodepointIndex
): void => {
  if (!availableFonts && !useLocalFonts) return
  const families = extractAssFontFamilies(content, options)
  for (const family of families) {
    findAvailableFonts(family, codepoints)
  }
}

const read_ = (url: string, ab?: boolean): string | ArrayBuffer => {
  const xhr = new XMLHttpRequest()
  xhr.open('GET', url, false)
  xhr.responseType = ab ? 'arraybuffer' : 'text'
  xhr.send(null)
  return xhr.response
}

const publishPartialTrack = (text: string): boolean => {
  if (!hasRenderableAssPrefix(text)) return false

  resetCueState(lastCurrentTime)

  let content = text
  if (clampPos) content = fixPlayRes(content)
  if (dropAllBlur) content = dropBlur(content)
  createTrackFromString(content)
  syncTotalEventsMetric()
  rebuildCueTimes()
  subtitleColorSpace = libassYCbCrMap[requireApi().getTrackColorSpace(requireHandle())]
  updateActiveColorMatrix()
  markNextRenderForced()
  postMessage({ target: 'verifyColorSpace', subtitleColorSpace })
  return true
}

const scanAssFonts = (
  fragment: string,
  options?: { isFragment?: boolean; scanStyles?: boolean; scanFn?: boolean; scanCodepoints?: boolean }
): void => {
  if (!fragment) return
  ingestSubtitleText(fragment, options)
}

const rebuildCueTimes = (): void => {
  if (!cueTracking || !akariSubHandle) {
    cueTimes = EMPTY_CUE_TIMES
    cueTimeCount = 0
    cueIndex.clear()
    return
  }

  const api = requireApi()
  const handle = requireHandle()
  const count = api.getEventCount(handle)
  const next = new Int32Array(count * 2)
  for (let i = 0; i < count; i++) {
    next[i * 2] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Start)
    next[i * 2 + 1] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Duration)
  }
  cueTimes = next
  cueTimeCount = count
  cueIndex.setSource(cueTimes, count)
}

/**
 * Index only events added since the last build. Falls back to a full rebuild
 * when events shrank or the last indexed event no longer matches (pruning,
 * removal, or reordering).
 */
const extendCueTimes = (): void => {
  if (!cueTracking || !akariSubHandle) return rebuildCueTimes()
  const api = requireApi()
  const handle = requireHandle()
  const count = api.getEventCount(handle)
  const known = cueTimeCount
  if (count < known) return rebuildCueTimes()
  if (known > 0) {
    const last = known - 1
    if (
      api.eventGetInt(handle, last, EVENT_INT_FIELDS.Start) !== cueTimes[last * 2] ||
      api.eventGetInt(handle, last, EVENT_INT_FIELDS.Duration) !== cueTimes[last * 2 + 1] ||
      (known > 1 &&
        (api.eventGetInt(handle, 0, EVENT_INT_FIELDS.Start) !== cueTimes[0] ||
          api.eventGetInt(handle, 0, EVENT_INT_FIELDS.Duration) !== cueTimes[1]))
    ) {
      return rebuildCueTimes()
    }
  }
  if (count === known) return
  if (count * 2 > cueTimes.length) {
    const grown = new Int32Array(Math.max(count * 2, cueTimes.length * 2, 32))
    grown.set(cueTimes.subarray(0, known * 2))
    cueTimes = grown
  }
  for (let i = known; i < count; i++) {
    cueTimes[i * 2] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Start)
    cueTimes[i * 2 + 1] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Duration)
  }
  cueTimeCount = count
  cueIndex.appendFromSource(cueTimes, count)
}

const updateCueTime = (index: number): void => {
  if (!cueTracking || !akariSubHandle) return
  if (index < 0 || index >= cueTimeCount) {
    rebuildCueTimes()
    return
  }
  const api = requireApi()
  const handle = requireHandle()
  cueTimes[index * 2] = api.eventGetInt(handle, index, EVENT_INT_FIELDS.Start)
  cueTimes[index * 2 + 1] = api.eventGetInt(handle, index, EVENT_INT_FIELDS.Duration)
  cueIndex.invalidate()
}

const readCueEvent = (index: number): CueEvent => {
  const api = requireApi()
  const handle = requireHandle()
  const startMs = api.eventGetInt(handle, index, EVENT_INT_FIELDS.Start)
  const durationMs = api.eventGetInt(handle, index, EVENT_INT_FIELDS.Duration)
  const styleIndex = api.eventGetInt(handle, index, EVENT_INT_FIELDS.Style)
  const styleCount = api.getStyleCount(handle)
  const styleName =
    styleIndex >= 0 && styleIndex < styleCount
      ? readCString(api.styleGetStr(handle, styleIndex, STYLE_STR_FIELDS.Name))
      : String(styleIndex)

  return {
    index,
    start: startMs / ASS_TIME_SCALE,
    duration: durationMs / ASS_TIME_SCALE,
    style: styleName,
    name: protectedTrackContent ? '' : readCString(api.eventGetStr(handle, index, EVENT_STR_FIELDS.Name)),
    text: protectedTrackContent ? '' : readCString(api.eventGetStr(handle, index, EVENT_STR_FIELDS.Text)),
    layer: api.eventGetInt(handle, index, EVENT_INT_FIELDS.Layer)
  }
}

const emitCueChanges = (time: number): void => {
  if (!cueTracking) return
  const nowMs = toLibassTimestampMs(time)
  if (cueIndex.isActiveWindowHit(nowMs)) return

  const activeIndices = cueIndex.queryActive(nowMs)
  if (activeIndices.length === 0) {
    if (lastActiveCues.size === 0) return
    const exited = [...lastActiveCues.values()]
    lastActiveCues.clear()
    postMessage({ target: 'cues', time, entered: [], exited })
    return
  }

  const next = new Map<number, CueEvent>()
  for (let i = 0; i < activeIndices.length; i++) {
    const index = activeIndices[i]
    next.set(index, lastActiveCues.get(index) ?? readCueEvent(index))
  }

  const { entered, exited } = diffActiveCues(lastActiveCues, next)
  lastActiveCues = next
  if (entered.length === 0 && exited.length === 0) return
  postMessage({ target: 'cues', time, entered, exited })
}

const resetCueState = (time: number): void => {
  if (!cueTracking) {
    lastActiveCues.clear()
    cueTimes = EMPTY_CUE_TIMES
    cueTimeCount = 0
    cueIndex.clear()
    return
  }
  if (lastActiveCues.size > 0) {
    postMessage({
      target: 'cues',
      time,
      entered: [],
      exited: [...lastActiveCues.values()]
    })
  }
  lastActiveCues = new Map()
  cueTimes = EMPTY_CUE_TIMES
  cueTimeCount = 0
  cueIndex.clear()
}

const loadSubtitleUrl = async (
  url: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  onPartialTrack?: (text: string) => void,
  announcePartial = true
): Promise<{ content: string | Uint8Array; emittedPartialReady: boolean; fontsScanned: boolean }> => {
  const needsTextOutput = clampPos || dropAllBlur
  const needsFontScan = needsSubtitleFontScan()
  const needsStreamingDecode = needsTextOutput || needsFontScan || (announcePartial && !!onPartialTrack)
  const decoder = needsStreamingDecode ? new AssStreamDecoder() : null
  let emittedPartialReady = false
  let seenBytes = 0
  let inEmbeddedAssets = false

  const emitPartialReady = (): void => {
    if (emittedPartialReady) return
    emittedPartialReady = true
    postMessage({ target: 'partial_ready' })
    if (debug) console.log('[AkariSub] Emitting partial_ready while the subtitle asset is still loading')
  }

  let scannedAllChunks = true
  const bytes = await fetchBoundedAsset(url, {
    maxBytes: maxSubtitleBytes,
    timeoutMs: SUBTITLE_FETCH_TIMEOUT_MS,
    signal,
    label: 'Subtitle',
    fetchImpl: nativeFetch,
    collectBytes: !needsTextOutput,
    onChunk: (chunk, info) => {
      if (!isCurrent()) return
      seenBytes = Math.max(seenBytes, info.offset + chunk.byteLength)
      const moreComing = info.total != null && seenBytes < info.total

      if (decoder && (needsTextOutput || needsFontScan || (announcePartial && !emittedPartialReady && !!onPartialTrack))) {
        const { newComplete } = decoder.push(chunk)
        // Defer font scanning and partial_ready until WASM/libass is ready so
        // startup prefetch matches main's event ordering and never emits
        // partial_ready if WASM loading fails.
        if (!akariSubHandle) {
          scannedAllChunks = false
          return
        }
        if (needsFontScan && scannedAllChunks && newComplete) {
          const scanOpts = {
            isFragment: true,
            scanStyles: true,
            scanFn: decoder.seenEvents,
            scanCodepoints: decoder.seenEvents
          }
          if (inEmbeddedAssets) {
            const resumed = stripLeadingEmbeddedAssetTail(newComplete)
            if (resumed !== null) {
              inEmbeddedAssets = false
              if (resumed) scanAssFonts(resumed, scanOpts)
              if (endsInsideEmbeddedAssets(resumed)) inEmbeddedAssets = true
            }
          } else {
            scanAssFonts(newComplete, scanOpts)
            if (endsInsideEmbeddedAssets(newComplete)) inEmbeddedAssets = true
          }
        }
        if (moreComing && !emittedPartialReady && announcePartial) {
          if (onPartialTrack && decoder.hasRenderablePrefix) {
            onPartialTrack(decoder.getCompleteText())
            emitPartialReady()
          } else if ((info.total ?? 0) > LARGE_SUBTITLE_BYTES) {
            emitPartialReady()
          }
        }
      } else if (moreComing && !emittedPartialReady && announcePartial && (info.total ?? 0) > LARGE_SUBTITLE_BYTES) {
        if (!akariSubHandle) return
        emitPartialReady()
      }
    }
  })

  if (!isCurrent()) {
    throw new DOMException('The operation was aborted.', 'AbortError')
  }

  if (decoder) {
    const { content, tail } = decoder.finishWithTail()
    if (needsFontScan && scannedAllChunks && akariSubHandle && tail) {
      const scanOpts = {
        isFragment: true,
        scanStyles: true,
        scanFn: decoder.seenEvents,
        scanCodepoints: decoder.seenEvents
      }
      if (inEmbeddedAssets) {
        const resumed = stripLeadingEmbeddedAssetTail(tail)
        if (resumed) scanAssFonts(resumed, scanOpts)
      } else {
        scanAssFonts(tail, scanOpts)
      }
    }
    if (needsTextOutput) {
      return { content, emittedPartialReady, fontsScanned: !needsFontScan || (scannedAllChunks && akariSubHandle !== 0) }
    }
    return { content: bytes, emittedPartialReady, fontsScanned: !needsFontScan || (scannedAllChunks && akariSubHandle !== 0) }
  }

  return { content: bytes, emittedPartialReady, fontsScanned: !needsFontScan }
}

const finishTrackLoad = (requestId?: number): void => {
  const api = requireApi()
  const handle = requireHandle()
  syncTotalEventsMetric()
  rebuildCueTimes()
  subtitleColorSpace = libassYCbCrMap[api.getTrackColorSpace(handle)]
  updateActiveColorMatrix()
  markNextRenderForced()
  postMessage({ target: 'verifyColorSpace', subtitleColorSpace })
  postMessage({ target: 'trackReady', requestId })
}

self.setTrack = ({ content }: { content: string | Uint8Array | ArrayBuffer }): void => trackLifecycle.set(content)

self.setEncryptedTrack = ({ content }: { content: EncryptedSubtitleContent }): Promise<void> =>
  trackLifecycle.setEncrypted(content)

self.getColorSpace = (data?: {
  videoColorSpace?: string | null
  applyColorMatrixInWorker?: boolean
}): void => {
  applyVideoColorConversion(data?.videoColorSpace, data?.applyColorMatrixInWorker, true)
  postMessage({ target: 'verifyColorSpace', subtitleColorSpace })
}

self.freeTrack = (): void => {
  stopWarmup()
  renderScheduler.cancelPausedRender()
  renderScheduler.resetThrottle()
  trackLifecycle.invalidate()
  transferBufferPool.clear()
  preparedScratch.clear()
  sabScratch.clear()
  protectedTrackContent = false
  overrideStyleIndex = -1
  subtitleColorSpace = null
  updateActiveColorMatrix()
  const api = requireApi()
  const handle = requireHandle()
  api.removeTrack(handle)
  syncTotalEventsMetric()
  resetCueState(lastCurrentTime)
  markNextRenderForced()
}

const applyStreamingPrune = (parsed: StreamingTrackOptions): void => {
  const api = requireStreamingApi()
  const handle = requireHandle()
  if (parsed.checkReadOrder != null) api.setCheckReadOrder(handle, parsed.checkReadOrder ? 1 : 0)
  if (parsed.pruneDelay === null) api.configurePrune(handle, -1)
  else {
    const delay = parsed.pruneDelay ?? DEFAULT_STREAM_PRUNE_SECONDS
    api.configurePrune(handle, delay < 0 ? -1 : delay * 1000)
  }
}

const assertStreamingCapacity = (incoming = 1): void => {
  if (requireApi().getEventCount(requireHandle()) + incoming > MAX_STREAM_EVENTS) {
    throw new Error(`Streaming track exceeds ${MAX_STREAM_EVENTS} retained events; prune or flush events`)
  }
}

const afterStreamingMutation = (incremental = false): void => {
  syncTotalEventsMetric()
  if (incremental) extendCueTimes()
  else rebuildCueTimes()
  markNextRenderForced()
}

self.initStreamingTrack = ({ options }: { options: StreamingTrackOptions }): void => {
  resetFontAcquisition()
  stopWarmup()
  renderScheduler.cancelPausedRender()
  renderScheduler.resetThrottle()
  trackLifecycle.invalidate()
  protectedTrackContent = false
  resetCueState(lastCurrentTime)

  const parsed = parseStreamingTrackOptions(options)
  const api = requireStreamingApi()
  const handle = requireHandle()
  overrideStyleIndex = -1
  api.newTrack(handle)
  applyStreamingPrune(parsed)

  if (parsed.header != null) {
    assertSubtitleBudget(parsed.header, maxSubtitleBytes)
    ingestSubtitleText(contentToText(parsed.header))
    withProcessBytes(parsed.header, (ptr, size) => {
      if (parsed.format === 'matroska') api.processCodecPrivate(handle, ptr, size)
      else api.processData(handle, ptr, size)
    })
  }

  finishTrackLoad()
}

self.appendSubtitleData = ({ content }: { content: string | Uint8Array | ArrayBuffer }): void => {
  const api = requireStreamingApi()
  assertStreamingPacket(content)
  assertStreamingCapacity()
  ingestSubtitleText(contentToText(content), { isFragment: true })
  withProcessBytes(content, (ptr, size) => {
    api.processData(requireHandle(), ptr, size)
  })
  afterStreamingMutation(true)
}

self.appendSubtitleChunk = ({
  content,
  start,
  duration
}: {
  content: string | Uint8Array | ArrayBuffer
  start: number
  duration: number
}): void => {
  const api = requireStreamingApi()
  assertStreamingPacket(content)
  assertStreamingCapacity()
  ingestSubtitleText(contentToText(content), { isFragment: true })
  const startMs = toLibassTimestampMs(start)
  const durationMs = toLibassTimestampMs(duration)
  withProcessBytes(content, (ptr, size) => {
    api.processChunk(requireHandle(), ptr, size, startMs, durationMs)
  })
  afterStreamingMutation(true)
}

self.appendEvents = ({ events }: { events: Partial<ASSEvent>[] }): void => {
  const api = requireApi()
  const handle = requireHandle()
  assertStreamingEventBatch(events)
  assertStreamingCapacity(events.length)
  const texts: string[] = []
  for (const event of events) {
    if (event.Text) texts.push(event.Text)
    const index = api.allocEvent(handle)
    if (index >= 0) applyEventFields(index, event)
  }
  if (texts.length > 0) ingestEventTexts(texts)
  afterStreamingMutation(true)
}

self.flushEvents = (): void => {
  requireStreamingApi().flushEvents(requireHandle())
  resetCueState(lastCurrentTime)
  afterStreamingMutation()
}

self.pruneEvents = ({ before }: { before: number }): void => {
  requireStreamingApi().pruneEvents(requireHandle(), toLibassTimestampMs(before))
  resetCueState(lastCurrentTime)
  afterStreamingMutation()
}

self.configurePrune = ({ delay }: { delay: number }): void => {
  requireStreamingApi().configurePrune(requireHandle(), delay < 0 ? -1 : delay * 1000)
}

self.setTrackByUrl = ({ url }: { url: string }): Promise<void> => trackLifecycle.setUrl(url)

const scanTrackFonts = (content: string | Uint8Array): void => {
  if (!needsSubtitleFontScan()) return
  if (typeof content === 'string') {
    ingestSubtitleText(content)
    return
  }
  const cleanBytes = stripEmbeddedAssetSectionsBytes(content)
  if (cleanBytes.byteLength > 0) {
    ingestSubtitleText(contentToText(cleanBytes))
  }
}

const prepareStoredTrackContent = (
  content: string | Uint8Array | ArrayBuffer
): string | Uint8Array => {
  assertSubtitleBudget(content, maxSubtitleBytes)
  if (isBinaryContent(content)) {
    const bytes = toUint8Array(content)
    if (!clampPos && !dropAllBlur) return bytes
    let text = contentToText(bytes)
    if (clampPos) text = fixPlayRes(text)
    if (dropAllBlur) text = dropBlur(text)
    return text
  }

  let text = content
  if (clampPos) text = fixPlayRes(text)
  if (dropAllBlur) text = dropBlur(text)
  return text
}

const applyStoredTrack = (content: string | Uint8Array, encrypted: boolean, requestId?: number): void => {
  resetCueState(lastCurrentTime)
  protectedTrackContent = encrypted
  if (typeof content === 'string') createTrackFromString(content)
  else createTrackFromBytes(content, encrypted)
  finishTrackLoad(requestId)
}

const trackLifecycle = new TrackLifecycle({
  load: loadSubtitleUrl,
  decrypt: decryptSubtitleContent,
  prepare: prepareStoredTrackContent,
  scanFonts: scanTrackFonts,
  waitFonts: waitForPendingFonts,
  flushFonts: flushFontReload,
  changed: generation => {
    resetFontAcquisition()
    stopWarmup()
    renderScheduler.cancelPausedRender()
    renderScheduler.resetThrottle()
    fullTrackWarmupGeneration = generation
    fullTrackWarmupPromise = null
    fullTrackWarmupStarted = false
    markNextRenderForced()
  },
  protect: encrypted => {
    protectedTrackContent = encrypted
    if (encrypted) resetCueState(lastCurrentTime)
  },
  install: applyStoredTrack,
  partial: publishPartialTrack,
  removePartial: () => {
    requireApi().removeTrack(requireHandle())
    syncTotalEventsMetric()
    resetCueState(lastCurrentTime)
    markNextRenderForced()
  }
})

self.preloadTrack = async ({ requestId, source }: { requestId: number; source: PreloadTrackSource }): Promise<void> => {
  try {
    const id = await trackLifecycle.preload(source)
    postMessage({ target: 'preloadTrack', requestId, success: true, id })
  } catch (error) {
    postMessage({ target: 'preloadTrack', requestId, success: false, error: error instanceof Error ? error.message : String(error) })
  }
}

self.activatePreloadedTrack = ({ requestId, id }: { requestId: number; id?: number }): void => {
  try {
    const activatedId = trackLifecycle.activate(id, requestId)
    postMessage({ target: 'activatePreloadedTrack', requestId, success: true, id: activatedId })
  } catch (error) {
    postMessage({ target: 'activatePreloadedTrack', requestId, success: false, error: error instanceof Error ? error.message : String(error) })
  }
}

let _isPaused = true

const projectedCurrentTime = (): number => {
  if (_isPaused) return lastCurrentTime
  return lastCurrentTime + ((nowMs() - lastCurrentTimeReceivedAt) / 1000) * rate
}

const freezeClockAtProjectedTime = (): void => {
  lastCurrentTime = projectedCurrentTime()
  lastCurrentTimeReceivedAt = nowMs()
}

const setPlaybackRate = (newRate: number): void => {
  if (!Number.isFinite(newRate)) return

  if (!_isPaused) freezeClockAtProjectedTime()
  rate = newRate
}

const getCurrentTime = (): number => {
  const diff = (nowMs() - lastCurrentTimeReceivedAt) / 1000
  if (_isPaused) {
    return lastCurrentTime
  } else {
    if (diff > 5) {
      console.error("Didn't receive currentTime > 5 seconds. Assuming video was paused.")
      freezeClockAtProjectedTime()
      setIsPaused(true)
      return lastCurrentTime
    }
    return lastCurrentTime + diff * rate
  }
}

const getRenderClockTime = (): number =>
  compensatedMediaTime(
    getCurrentTime(),
    rate,
    configuredRenderAheadSeconds,
    adaptiveTiming ? fallbackTimingCompensationSeconds : 0,
    _isPaused
  )

const setCurrentTime = (currentTime: number): void => {
  if (!Number.isFinite(currentTime)) return

  const previousTime = projectedCurrentTime()
  lastCurrentTime = currentTime
  lastCurrentTimeReceivedAt = nowMs()

  if (onDemandRenderMode) {
    return
  }

  if (!_isPaused && Math.abs(currentTime - previousTime) > 0.25) {
    renderScheduler.resetThrottle()
  }

  if (!renderScheduler.hasActiveRaf) {
    if (_isPaused) {
      renderScheduler.schedulePausedRender()
      return
    }

    if (nextIsRaf) {
      renderScheduler.scheduleRaf()
    } else {
      renderScheduler.resetThrottle()
      renderScheduler.renderLoop(false)
      nextIsRaf = true
      setTimeout(() => {
        nextIsRaf = false
      }, 20)
    }
  }
}

const setIsPaused = (isPaused: boolean): void => {
  if (isPaused === _isPaused) return

  if (isPaused) {
    freezeClockAtProjectedTime()
  }

  if (onDemandRenderMode) {
    _isPaused = isPaused
    if (!isPaused) lastCurrentTimeReceivedAt = nowMs()
    renderScheduler.destroy()
    return
  }

  _isPaused = isPaused
  if (isPaused) {
    renderScheduler.cancelRaf()
  } else {
    renderScheduler.cancelPausedRender()
    renderScheduler.resetThrottle()
    lastCurrentTimeReceivedAt = nowMs()
    renderScheduler.scheduleRaf()
  }
}

interface RenderTimes {
  WASMRenderTime?: number
  WASMBitmapDecodeTime?: number
  JSRenderTime?: number
  JSBitmapGenerationTime?: number
  bitmaps?: number
}

const discardQueuedRender = (item: QueuedRender): void => {
  metrics.framesDropped++
  if (item.prepareId != null) {
    postMessage({
      target: 'preparedFrame',
      prepareId: item.prepareId,
      renderEpoch: item.renderEpoch,
      time: item.time,
      failed: true
    })
  }
}

const clearQueuedRenders = (keepLast: boolean = false): void => {
  const dropCount = keepLast ? Math.max(0, queuedRenders.length - 1) : queuedRenders.length
  if (dropCount === 0) return
  const dropped = queuedRenders.splice(0, dropCount)
  for (let i = 0; i < dropped.length; i++) {
    discardQueuedRender(dropped[i])
  }
}

const flushQueuedRender = (): void => {
  if (renderInFlight || queuedRenders.length === 0 || !akariSubHandle) return

  if (queuedRenders.length > 1) {
    const latest = queuedRenders[queuedRenders.length - 1]
    latest.force = queuedRenders.some((item) => item.force) ? 1 : latest.force
    clearQueuedRenders(true)
  }

  const next = queuedRenders.shift()
  if (!next) return
  render(next.time, next.force, next.requestId, next.renderEpoch, next.prepareId, next.presentationId)
}

const postRenderInfo = (time: number, cached: boolean): void => {
  emitCueChanges(time)
  const droppedDelta = metrics.framesDropped - lastReportedDroppedFrames
  lastReportedDroppedFrames = metrics.framesDropped
  postMessage({
    target: 'renderInfo',
    time,
    cached,
    renderTimeMs: cached ? 0 : metrics.lastRenderTime,
    imageCount: metrics.lastImageCount,
    framesDropped: droppedDelta,
    pendingRenders: Math.max(0, metrics.pendingRenders)
  })
}

const completeRenderCycle = (painted: boolean = false): void => {
  if (painted && !onDemandRenderMode && !_isPaused && metrics.renderStartTime > 0 && adaptiveTiming) {
    fallbackTimingCompensationSeconds = updateTimingCompensation(
      fallbackTimingCompensationSeconds,
      performance.now(),
      metrics.renderStartTime
    )
  }
  metrics.renderStartTime = 0
  renderInFlight = false
  if (demandRenderTime != null) {
    postRenderInfo(demandRenderTime, demandRenderCached)
    demandRenderTime = undefined
    demandRenderCached = false
  }
  const hadQueuedRender = queuedRenders.length > 0
  flushQueuedRender()
  if (!hadQueuedRender && !renderInFlight) scheduleFullTrackWarmup()
}

const render = (
  time: number,
  force?: boolean | number,
  requestId?: number,
  renderEpoch?: number,
  prepareId?: number,
  presentationId?: number
): void => {
  if (renderInFlight) {
    const queuedItem: QueuedRender = { time, force: force ? 1 : 0, requestId, renderEpoch, prepareId, presentationId }

    if (queuedItem.force) {
      clearQueuedRenders()
    } else {
      const lastQueued = queuedRenders[queuedRenders.length - 1]
      if (lastQueued && Math.abs(lastQueued.time - queuedItem.time) > 0.25) {
        queuedItem.force = queuedRenders.some((item) => item.force) ? 1 : queuedItem.force
        clearQueuedRenders()
      }
    }

    if (queuedRenders.length >= MAX_QUEUED_RENDERS) {
      const dropped = queuedRenders.shift()
      if (dropped) {
        if (dropped.force) queuedItem.force = 1
        discardQueuedRender(dropped)
      }
    }
    queuedRenders.push(queuedItem)
    return
  }

  if (rawAssGpuAttach && prepareId == null) {
    // No context is bound to the canvas until the WebGPU device resolves;
    // the attach renders the current frame with force once it does.
    postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted: false })
    return
  }

  if (prepareId == null && offscreenRender === true && rawAssGpuRenderer?.contextLost) {
    // Nothing can be drawn until the context or device is back; the restore
    // renders the current frame with force. A WebGPU renderer that gave up
    // stays here until the page hands over a new canvas.
    postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted: false })
    return
  }

  const targetKind: 'demand' | 'prepare' = prepareId == null ? 'demand' : 'prepare'
  if (lastRenderTarget !== null && lastRenderTarget !== targetKind) {
    force = 1
  }
  // postPreparedSnapshot() calls transferToImageBitmap(), which resets
  // preparedCanvas to transparent black. When the previous frame had visible
  // subtitles (or preparedCanvas is not known clean), a non-forced prepare
  // cannot reuse the emptied canvas and must force WASM to re-emit the frame.
  if (prepareId != null && (!lastFrameWasEmpty || !preparedCanvasClean)) {
    force = 1
  }

  if (prepareId == null) {
    demandRenderTime = time
    demandRenderCached = false
  }

  // Repeated manual renders at the exact same media time and canvas size are
  // deterministic. Skip the WASM call and reuse the existing canvas contents;
  // this matches players/benchmark harnesses that repaint paused frames.
  if (
    !force &&
    time === lastRenderedRequestTime &&
    self.width === lastRenderedRequestWidth &&
    self.height === lastRenderedRequestHeight
  ) {
    metrics.cacheHits++
    if (prepareId == null) {
      demandRenderCached = true
      postRenderInfo(time, true)
      demandRenderTime = undefined
      postMessage({ target: 'unbusy', requestId, renderEpoch })
    } else {
      postPreparedSnapshot(prepareId, renderEpoch, time)
    }
    return
  }

  lastRenderedRequestTime = time
  lastRenderedRequestWidth = self.width
  lastRenderedRequestHeight = self.height
  lastRenderTarget = targetKind

  const nowMs = toLibassTimestampMs(time)

  // Inside a known-empty window the output cannot change: skip the WASM call
  if (!force && lastFrameWasEmpty && emptyWindowValid && nowMs >= emptyWindowFromMs && nowMs < emptyWindowUntilMs) {
    metrics.cacheHits++
    if (prepareId == null) {
      demandRenderCached = true
      postRenderInfo(time, true)
      demandRenderTime = undefined
      postMessage({ target: 'unbusy', requestId, renderEpoch })
    } else {
      postPreparedSnapshot(prepareId, renderEpoch, time)
    }
    return
  }

  renderInFlight = true
  initPool() // Ensure pool is ready

  const times: RenderTimes = {}
  const renderStartTime = performance.now()
  metrics.renderStartTime = renderStartTime
  metrics.pendingRenders++

  const api = requireApi()
  const handle = requireHandle()
  const forceInt = force ? 1 : 0

  const useRawAssImagePath = prepareId == null && !!rawAssGpuRenderer && offscreenRender === true
  const imageStride = useRawAssImagePath ? RAW_RRC_IMG_STRIDE : RRC_IMG_STRIDE
  ensureRenderCollectBuffer(RENDER_COLLECT_MAX_IMAGES, imageStride)
  // The atlas is the default raw path; the per-image upload stays as the
  // fallback for builds without the export and for frames that do not pack.
  const atlasOutPtr =
    useRawAssImagePath && rawAssAtlasEnabled && api.renderAtlasCollect && rawAssGpuRenderer!.atlasAvailable
      ? ensureAtlasHeaderBuffer()
      : 0

  let written: number
  if (atlasOutPtr) {
    // Packed every frame, unchanged ones too: re-packing the same image list
    // is a pointer compare that reports nothing changed.
    const { maxSize, maxPages } = rawAssGpuRenderer!.atlasLimits(rawAssAtlasMaxSizeOverride)
    written = api.renderAtlasCollect!(handle, time, forceInt, rrcBufPtr, rrcBufCapacity, atlasOutPtr, maxSize, maxPages)
  } else {
    written = useRawAssImagePath
      ? api.renderRawCollect(handle, time, forceInt, rrcBufPtr, rrcBufCapacity)
      : blendMode === 'wasm'
        ? api.renderBlendCollect(handle, time, forceInt, rrcBufPtr, rrcBufCapacity)
        : api.renderImageCollect(handle, time, forceInt, rrcBufPtr, rrcBufCapacity)
  }

  // Refresh after the WASM call: rendering may have grown the memory
  refreshRrcViews()
  const atlas = atlasOutPtr ? readAtlasHeader() : null
  rawAssLastAtlas = atlas
  let headerView = rrcHeaderView!
  const changed = headerView[0]

  if (changed !== 0 || force) {
    lastFrameWasEmpty = headerView[1] === 0
    if (!lastFrameWasEmpty) {
      emptyWindowValid = false
    }
  }

  // Frame produced no images: ask how long renders can be skipped.
  // When changed === 0 && !force, WASM render*Collect returns early with
  // headerView[1] === 0 ("unchanged, skipped collect"), not "empty frame".
  if (
    (changed !== 0 || force || lastFrameWasEmpty) &&
    headerView[1] === 0 &&
    (!emptyWindowValid || nowMs < emptyWindowFromMs || nowMs >= emptyWindowUntilMs)
  ) {
    if (computeEmptyWindow(time, nowMs)) {
      // The WASM fallback allocates, which can grow (and detach) the memory.
      refreshRrcViews()
      headerView = rrcHeaderView!
    }
  }

  if (atlas && atlas.status !== 1) {
    // The frame took the per-image fallback; libass reports the next pack as
    // fully changed anyway, keep the GPU state in step.
    rawAssGpuRenderer!.invalidateAtlas()
    if (atlas.status === 0) {
      rawAssAtlasEnabled = false
      if (debug) console.warn('[AkariSub] libass has no frame atlas; using per-image raw uploads')
    }
  }

  const renderEndTime = performance.now()
  const renderDuration = renderEndTime - renderStartTime
  metrics.lastRenderTime = renderDuration

  if (changed !== 0 || force) {
    metrics.totalRenderTime += renderDuration
    metrics.maxRenderTime = Math.max(metrics.maxRenderTime, renderDuration)
    if (renderDuration > 0) {
      metrics.minRenderTime = Math.min(metrics.minRenderTime, renderDuration)
    }
    metrics.framesRendered++
    metrics.cacheMisses++
  } else {
    metrics.lastImageCount = 0
    metrics.lastImagePixels = 0
    metrics.cacheHits++
  }

  if (debug) {
    const decodeEndTime = performance.now()
    const renderEndTimeWasm = headerView[2]
    times.WASMRenderTime = renderEndTimeWasm - renderStartTime
    times.WASMBitmapDecodeTime = decodeEndTime - renderEndTimeWasm
    times.JSRenderTime = Date.now()
  }

  if (changed !== 0 || force) {
    const images = frameImages
    const buffers = frameArrayBuffers
    images.length = 0
    buffers.length = 0

    const meta = rrcMetaView!
    metrics.lastImageCount = written
    metrics.lastImagePixels = 0

    if (atlas?.status === 1) {
      // No image rows were written; paintRawAssAtlas counts the pixels.
      return paintRawAssAtlas({ frame: atlas.frame, times, requestId, renderEpoch, presentationId })
    }

    const stride = useRawAssImagePath ? RAW_RRC_IMG_STRIDE : RRC_IMG_STRIDE
    for (let i = 0; i < written; ++i) {
      const metaOffset = i * stride
      metrics.lastImagePixels += Math.max(0, meta[metaOffset + 2]) * Math.max(0, meta[metaOffset + 3])
    }

    if (useRawAssImagePath) {
      return paintRawAssImages({ meta, count: written, times, requestId, renderEpoch, presentationId })
    }

    if (written === 0) {
      return paintImages({ images, buffers, times, requestId, renderEpoch, prepareId, time, presentationId })
    }

    const bypassAsyncBitmapForDirectPut =
      offscreenRender === true && !!offCanvasCtx && blendMode === 'wasm' && written <= 4
    const useAsyncBitmapPath = asyncRender && prepareId == null && !bypassAsyncBitmapForDirectPut
    const colorMatrix = activeColorMatrix

    if (useAsyncBitmapPath) {
      const promises = frameBitmapPromises
      promises.length = written
      const bitmapOptionsEnabled = asyncRenderOptions
      const colorConverted = colorMatrix != null
      const isSharedMemory =
        typeof SharedArrayBuffer !== 'undefined' && self.wasmMemory.buffer instanceof SharedArrayBuffer
      let frameSabScratch: Uint8ClampedArray<ArrayBuffer> | null = null
      let sabOffset = 0
      if (isSharedMemory && !hasBitmapBug) {
        let totalBytes = 0
        for (let i = 0; i < written; ++i) {
          const metaOffset = i * RRC_IMG_STRIDE
          totalBytes += meta[metaOffset + 2] * meta[metaOffset + 3] * 4
        }
        frameSabScratch = sabScratch.acquire(totalBytes)
      }

      for (let i = 0; i < written; ++i) {
        const metaOffset = i * RRC_IMG_STRIDE
        const item = getPooledItem(i)
        item.x = meta[metaOffset]
        item.y = meta[metaOffset + 1]
        item.w = meta[metaOffset + 2]
        item.h = meta[metaOffset + 3]
        item.image = 0

        const pointer = meta[metaOffset + 4] >>> 0
        const byteLength = item.w * item.h * 4
        let rawData = new Uint8ClampedArray(self.wasmMemory.buffer, pointer, byteLength)
        let scratchSlice: Uint8ClampedArray<ArrayBuffer> | undefined
        if (hasBitmapBug) {
          // Browsers with the partial-bitmap bug mis-render ImageData backed
          // by a view into a larger buffer; give them a standalone copy.
          rawData = rawData.slice()
        } else if (frameSabScratch) {
          scratchSlice = frameSabScratch.subarray(sabOffset, sabOffset + byteLength)
          sabOffset += byteLength
        }
        if (colorMatrix) {
          applyColorMatrixToRgba(rawData, colorMatrix)
        }

        const imageData = createSubtitleImageData(rawData, item.w, item.h, scratchSlice)

        promises[i] = bitmapOptionsEnabled
          ? createImageBitmap(imageData, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
          : createImageBitmap(imageData)
        images[i] = item
      }

      Promise.allSettled(promises).then((results) => {
        const bitmaps = collectSettledBitmaps(results)
        if (bitmaps) {
          for (let i = 0; i < written; i++) {
            images[i].image = bitmaps[i]
          }
          if (debug) times.JSBitmapGenerationTime = Date.now() - (times.JSRenderTime || 0)
          paintImages({
            images,
            buffers: bitmaps,
            times,
            requestId,
            renderEpoch,
            prepareId,
            time,
            presentationId,
            colorConverted
          })
          return
        }

        const failureAction = bitmapFailureAction(bitmapOptionsEnabled, prepareId)
        if (failureAction.kind === 'retryWithoutOptions') {
          asyncRenderOptions = false
          console.warn('[AkariSub] createImageBitmap options not supported, disabling')
          metrics.pendingRenders--
          completeRenderCycle()
          render(time, force, requestId, renderEpoch, prepareId, presentationId)
        } else {
          metrics.pendingRenders--
          if (failureAction.kind === 'finishDemand') {
            postMessage({ target: 'unbusy', requestId, renderEpoch })
          } else {
            postMessage({
              target: 'preparedFrame',
              prepareId: failureAction.prepareId,
              renderEpoch,
              time,
              failed: true
            })
          }
          completeRenderCycle()
        }
      })
    } else {
      // When posting to the main thread, copy all image pixels into one
      // transferable buffer instead of allocating/transferring one per image.
      let copyTarget: Uint8ClampedArray<ArrayBuffer> | null = null
      let copyOffset = 0
      let recyclableBuffer = false
      // Both main-thread presentation and prepared snapshots need standalone
      // storage. In particular, Chromium cannot reliably snapshot a canvas
      // after ImageData uploads backed by the reusable WASM memory buffer.
      if (prepareId != null) {
        let totalBytes = 0
        for (let i = 0; i < written; ++i) {
          const metaOffset = i * RRC_IMG_STRIDE
          totalBytes += meta[metaOffset + 2] * meta[metaOffset + 3] * 4
        }
        copyTarget = preparedScratch.acquire(totalBytes)
      } else if (!offCanvasCtx) {
        let totalBytes = 0
        for (let i = 0; i < written; ++i) {
          const metaOffset = i * RRC_IMG_STRIDE
          totalBytes += meta[metaOffset + 2] * meta[metaOffset + 3] * 4
        }
        copyTarget = transferBufferPool.acquire(totalBytes)
        if (totalBytes > 0) {
          buffers.push(copyTarget.buffer)
          recyclableBuffer = true
        }
      }

      const heapU8C = copyTarget ? currentHeapU8C() : null
      for (let i = 0; i < written; ++i) {
        const metaOffset = i * RRC_IMG_STRIDE
        const item = getPooledItem(i)
        item.x = meta[metaOffset]
        item.y = meta[metaOffset + 1]
        item.w = meta[metaOffset + 2]
        item.h = meta[metaOffset + 3]
        item.image = meta[metaOffset + 4]

        if (copyTarget) {
          const imagePtr = (item.image as number) >>> 0
          const byteLength = item.w * item.h * 4
          const copiedData = copyTarget.subarray(copyOffset, copyOffset + byteLength)
          copiedData.set(heapU8C!.subarray(imagePtr, imagePtr + byteLength))
          if (colorMatrix) {
            applyColorMatrixToRgba(copiedData, colorMatrix)
          }
          item.image = copiedData
          copyOffset += byteLength
        }
        images[i] = item
      }
      paintImages({
        images,
        buffers,
        times,
        requestId,
        renderEpoch,
        prepareId,
        time,
        presentationId,
        recyclableBuffer,
        colorConverted: copyTarget != null && colorMatrix != null
      })
    }
  } else {
    // Not drawn, but the pack result is current: upload it with the next draw.
    if (atlas?.status === 1) rawAssGpuRenderer!.noteUndrawnAtlas(atlas.frame)
    metrics.pendingRenders--
    if (prepareId == null) {
      postMessage({ target: 'unbusy', requestId, renderEpoch })
      completeRenderCycle()
    } else {
      void postPreparedSnapshot(prepareId, renderEpoch, time).finally(() => completeRenderCycle())
    }
  }
}

self.demand = ({
  time,
  force: demandForce,
  requestId,
  renderEpoch,
  presentationId
}: {
  time: number
  force?: boolean
  requestId?: number
  renderEpoch?: number
  presentationId?: number
}): void => {
  renderScheduler.cancelPausedRender()
  lastCurrentTime = time
  lastCurrentTimeReceivedAt = nowMs()
  if (presentationId != null) latestPresentationId = Math.max(latestPresentationId, presentationId)
  const force = demandForce ? 1 : consumeNextRenderForce()
  render(time, force, requestId, renderEpoch, undefined, presentationId)
}

self.prepare = ({
  time,
  prepareId,
  renderEpoch,
  force
}: {
  time: number
  prepareId: number
  renderEpoch: number
  force?: boolean
}): void => {
  renderScheduler.cancelPausedRender()
  render(time, force ? 1 : 0, undefined, renderEpoch, prepareId)
}

// Worker RAF + paused-seek scheduler is instantiated right after the RAF helpers below.

const paintRawAssImages = ({
  times,
  meta,
  count,
  requestId,
  renderEpoch,
  presentationId
}: {
  times: RenderTimes
  meta: Int32Array
  count: number
  requestId?: number
  renderEpoch?: number
  presentationId?: number
}): void => {
  metrics.pendingRenders--
  if (isStalePresentation(presentationId, latestPresentationId)) {
    postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted: false })
    completeRenderCycle()
    return
  }
  const width = self.width
  const height = self.height
  const renderStart = performance.now()
  let painted = true
  try {
    const pixels = rawAssGpuRenderer!.renderRawAssMetadata(meta, count, currentHeapU8(), width, height)
    rawAssLastPaint = 'images'
    if (debug) {
      times.JSRenderTime = performance.now() - renderStart
      times.bitmaps = count
      ;(times as RenderTimes & { rawPixels?: number }).rawPixels = pixels
      let total = 0
      for (const key in times) {
        if (key !== 'bitmaps' && key !== 'rawPixels') total += (times as any)[key] || 0
      }
      const label = rawAssGpuRenderer!.kind === 'webgpu' ? 'WEBGPU' : 'WEBGL2'
      console.log(`[${label}-RAW-ASS] Bitmaps: ${count} Pixels: ${pixels} Total: ${total | 0}ms`, times)
    }
  } catch (error) {
    painted = false
    console.error(`[AkariSub] Raw ASS_Image ${rawAssGpuRenderer?.kind ?? 'GPU'} render failed:`, error)
  }
  postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted })
  completeRenderCycle(painted)
}

const paintRawAssAtlas = ({
  times,
  frame,
  requestId,
  renderEpoch,
  presentationId
}: {
  times: RenderTimes
  frame: RawASSAtlasFrame
  requestId?: number
  renderEpoch?: number
  presentationId?: number
}): void => {
  metrics.pendingRenders--
  const renderer = rawAssGpuRenderer!
  if (isStalePresentation(presentationId, latestPresentationId)) {
    renderer.noteUndrawnAtlas(frame)
    postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted: false })
    completeRenderCycle()
    return
  }
  const width = self.width
  const height = self.height
  const renderStart = performance.now()
  let painted = true
  try {
    const pixels = renderer.renderAtlas(frame, currentHeapU8(), width, height)
    metrics.lastImagePixels = pixels
    rawAssLastPaint = 'atlas'
    if (debug) {
      times.JSRenderTime = performance.now() - renderStart
      times.bitmaps = frame.instanceCount
      ;(times as RenderTimes & { rawPixels?: number }).rawPixels = pixels
      let total = 0
      for (const key in times) {
        if (key !== 'bitmaps' && key !== 'rawPixels') total += (times as any)[key] || 0
      }
      console.log(
        `[${renderer.kind === 'webgpu' ? 'WEBGPU' : 'WEBGL2'}-RAW-ASS-ATLAS] Instances: ${frame.instanceCount} Pages: ${frame.pages} ` +
          `(${frame.pageWidth}x${frame.pageHeight}) Uploads: pixels=${frame.pixelsChanged} ` +
          `instances=${frame.instancesChanged} Pixels: ${pixels} Total: ${total | 0}ms`,
        times
      )
    }
  } catch (error) {
    painted = false
    renderer.noteUndrawnAtlas(frame)
    console.error(`[AkariSub] Raw ASS_Image ${renderer.kind} atlas render failed:`, error)
  }
  postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted })
  completeRenderCycle(painted)
}

const ensurePreparedCanvas = (): OffscreenCanvasRenderingContext2D => {
  const width = self.width
  const height = self.height
  if (!preparedCanvas) {
    preparedCanvas = new OffscreenCanvas(width, height)
    preparedCanvasClean = true
    preparedDirtyRects.invalidate()
  }
  if (preparedCanvas.width !== width || preparedCanvas.height !== height) {
    preparedCanvas.width = width
    preparedCanvas.height = height
    preparedCtx = null
    preparedCanvasClean = true
    preparedDirtyRects.invalidate()
  }
  preparedCtx ??= preparedCanvas.getContext('2d', workerCanvas2dSettings())
  if (!preparedCtx) throw new Error('Prepared-frame canvas is unavailable')
  return preparedCtx
}

const postPreparedSnapshot = async (
  prepareId: number,
  renderEpoch: number | undefined,
  time: number
): Promise<void> => {
  if (self.width <= 0 || self.height <= 0) {
    postMessage({ target: 'preparedFrame', prepareId, renderEpoch, time, failed: true })
    return
  }

  try {
    const context = ensurePreparedCanvas()
    const bitmap = context.canvas.transferToImageBitmap()
    // transferToImageBitmap() resets the OffscreenCanvas backing store to
    // transparent black per the HTML spec, so the next paint can skip clearRect.
    preparedCanvasClean = true
    postMessage(
      { target: 'preparedFrame', prepareId, renderEpoch, time, width: self.width, height: self.height, bitmap },
      [bitmap]
    )
  } catch (error) {
    if (debug) console.warn('[AkariSub] Failed to copy prepared exact frame:', error)
    postMessage({ target: 'preparedFrame', prepareId, renderEpoch, time, failed: true })
  }
}

const paintPreparedImages = (
  images: RenderResultItem[],
  prepareId: number,
  renderEpoch: number | undefined,
  time: number
): void => {
  const width = self.width
  const height = self.height

  if (width <= 0 || height <= 0) {
    for (const image of images) {
      if (image.image instanceof ImageBitmap) image.image.close()
    }
    postMessage({ target: 'preparedFrame', prepareId, renderEpoch, time, failed: true })
    completeRenderCycle()
    return
  }

  try {
    preparedCtx = ensurePreparedCanvas()

    if (!preparedCanvasClean) {
      const firstPreparedImage = images.length > 0 ? images[0].image : null
      const hasPreparedBitmapInputs = typeof ImageBitmap !== 'undefined' && firstPreparedImage instanceof ImageBitmap
      const useDirtyRects = blendMode === 'wasm' && !hasPreparedBitmapInputs
      preparedDirtyRects.clear(preparedCtx, width, height, useDirtyRects)
      preparedCanvasClean = true
    } else {
      preparedDirtyRects.invalidate()
    }
    for (const image of images) {
      if (!image.image) continue
      preparedCanvasClean = false

      if (image.image instanceof ImageBitmap) {
        preparedCtx.drawImage(image.image, image.x, image.y)
        image.image.close()
        continue
      }

      const byteLength = image.w * image.h * 4
      const pointer = typeof image.image === 'number' ? image.image >>> 0 : 0
      const pixels =
        image.image instanceof Uint8ClampedArray
          ? image.image
          : currentHeapU8C().subarray(pointer, pointer + byteLength)
      const scratch =
        typeof SharedArrayBuffer !== 'undefined' && pixels.buffer instanceof SharedArrayBuffer
          ? sabScratch.acquire(byteLength)
          : undefined

      if (blendMode === 'wasm') {
        // renderBlendCollect returns fully composited, mutually disjoint
        // rectangles. Writing them directly is output-equivalent and avoids a
        // second canvas upload plus draw for every prepared plane.
        preparedCtx.putImageData(createSubtitleImageData(pixels, image.w, image.h, scratch), image.x, image.y)
        preparedDirtyRects.record(image.x, image.y, image.w, image.h)
        continue
      }

      if (!preparedBufferCanvas) {
        preparedBufferCanvas = new OffscreenCanvas(image.w, image.h)
        preparedBufferCtx = preparedBufferCanvas.getContext('2d', workerCanvas2dSettings(true))
      } else {
        if (preparedBufferCanvas.width !== image.w || preparedBufferCanvas.height !== image.h) {
          preparedBufferCanvas.width = image.w
          preparedBufferCanvas.height = image.h
        }
        preparedBufferCtx ??= preparedBufferCanvas.getContext('2d', workerCanvas2dSettings(true))
      }
      if (!preparedBufferCtx) throw new Error('Prepared-frame buffer canvas is unavailable')

      preparedBufferCtx.putImageData(createSubtitleImageData(pixels, image.w, image.h, scratch), 0, 0)
      preparedCtx.drawImage(preparedBufferCanvas, image.x, image.y)
    }

    void postPreparedSnapshot(prepareId, renderEpoch, time).finally(() => completeRenderCycle())
  } catch (error) {
    preparedCanvasClean = false
    preparedDirtyRects.invalidate()
    for (const image of images) {
      if (image.image instanceof ImageBitmap) image.image.close()
    }
    if (debug) console.warn('[AkariSub] Failed to prepare exact frame:', error)
    postMessage({ target: 'preparedFrame', prepareId, renderEpoch, time, failed: true })
    completeRenderCycle()
  }
}

const paintImages = ({
  times,
  images,
  buffers,
  requestId,
  renderEpoch,
  prepareId,
  time,
  presentationId,
  recyclableBuffer,
  colorConverted = false
}: {
  times: RenderTimes
  images: RenderResultItem[]
  buffers: (ArrayBuffer | ImageBitmap)[]
  requestId?: number
  renderEpoch?: number
  prepareId?: number
  time?: number
  presentationId?: number
  recyclableBuffer?: boolean
  colorConverted?: boolean
}): void => {
  metrics.pendingRenders--

  if (prepareId != null) {
    paintPreparedImages(images, prepareId, renderEpoch, time ?? 0)
    return
  }

  if (isStalePresentation(presentationId, latestPresentationId)) {
    for (const image of images) {
      if (image.image instanceof ImageBitmap) image.image.close()
    }
    if (recyclableBuffer) {
      for (const buffer of buffers) {
        if (buffer instanceof ArrayBuffer) transferBufferPool.release(buffer)
      }
    }
    postMessage({ target: 'unbusy', requestId, renderEpoch, presentationId, painted: false })
    completeRenderCycle()
    return
  }

  const width = self.width
  const height = self.height
  const imageCount = images.length

  const resultObject = {
    target: 'render',
    asyncRender,
    preblended: blendMode === 'wasm',
    recyclableBuffer: recyclableBuffer === true && !offscreenRender,
    colorConverted,
    images,
    times,
    width,
    height,
    colorSpace: subtitleColorSpace,
    requestId,
    renderEpoch,
    presentationId
  }

  if (offscreenRender) {
    if (offCanvas!.height !== height || offCanvas!.width !== width) {
      offCanvas!.width = width
      offCanvas!.height = height
      offCanvasDirtyRects.invalidate()
    }

    const firstImage = imageCount > 0 ? images[0].image : null
    const hasImageBitmapInputs = typeof ImageBitmap !== 'undefined' && firstImage instanceof ImageBitmap
    const useDirtyRects = !hasImageBitmapInputs && !asyncRender && blendMode === 'wasm'
    offCanvasDirtyRects.clear(offCanvasCtx!, width, height, useDirtyRects)

    if (hasImageBitmapInputs) {
      // Batch draw all ImageBitmaps. This is much faster than rebuilding ImageData
      // from WASM-backed RGBA pointers and works for both plain offscreenRender=true
      // and hybrid offscreen rendering.
      for (let i = 0; i < imageCount; i++) {
        const img = images[i]
        if (img.image) {
          offCanvasCtx!.drawImage(img.image as ImageBitmap, img.x, img.y)
          ;(img.image as ImageBitmap).close()
        }
      }
    } else {
      const heapU8C = currentHeapU8C()
      const isSharedHeap = typeof SharedArrayBuffer !== 'undefined' && heapU8C.buffer instanceof SharedArrayBuffer
      const colorMatrix = activeColorMatrix
      for (let i = 0; i < imageCount; i++) {
        const img = images[i]
        if (img.image) {
          const imgW = img.w
          const imgH = img.h

          const pointer = (img.image as number) >>> 0
          const byteLength = imgW * imgH * 4
          const rawData = heapU8C.subarray(pointer, pointer + byteLength)
          if (colorMatrix) {
            applyColorMatrixToRgba(rawData, colorMatrix)
          }
          const scratch = isSharedHeap ? sabScratch.acquire(byteLength) : undefined

          if (blendMode === 'wasm') {
            // WASM blend planes are flattened and disjoint, so direct writes
            // preserve their pixels without an intermediate upload/draw.
            offCanvasCtx!.putImageData(createSubtitleImageData(rawData, imgW, imgH, scratch), img.x, img.y)
            offCanvasDirtyRects.record(img.x, img.y, imgW, imgH)
            continue
          }

          if (!bufferCanvas) {
            bufferCanvas = new OffscreenCanvas(imgW, imgH)
            bufferCtx = bufferCanvas.getContext('2d', workerCanvas2dSettings(true))
          } else {
            if (bufferCanvas.width !== imgW || bufferCanvas.height !== imgH) {
              bufferCanvas.width = imgW
              bufferCanvas.height = imgH
            }
            bufferCtx ??= bufferCanvas.getContext('2d', workerCanvas2dSettings(true))
          }

          bufferCtx!.putImageData(createSubtitleImageData(rawData, imgW, imgH, scratch), 0, 0)
          offCanvasCtx!.drawImage(bufferCanvas!, img.x, img.y)
        }
      }
    }

    if (offscreenRender === 'hybrid') {
      if (!imageCount) {
        postMessage(resultObject)
        completeRenderCycle(true)
        return
      }
      if (debug) times.bitmaps = imageCount
      try {
        const bitmap = offCanvas!.transferToImageBitmap()
        const result = {
          ...resultObject,
          images: [{ image: bitmap, x: 0, y: 0 }],
          asyncRender: true
        }
        postMessage(result, [bitmap])
        completeRenderCycle(true)
      } catch {
        postMessage({ target: 'unbusy', requestId, renderEpoch })
        completeRenderCycle()
      }
    } else {
      if (debug) {
        times.JSRenderTime = Date.now() - (times.JSRenderTime || 0) - (times.JSBitmapGenerationTime || 0)
        let total = 0
        for (const key in times) total += (times as any)[key] || 0
        console.log('Bitmaps: ' + imageCount + ' Total: ' + (total | 0) + 'ms', times)
      }
      postMessage({ target: 'unbusy', requestId, renderEpoch, painted: true })
      completeRenderCycle(true)
    }
  } else {
    postMessage(resultObject, buffers as Transferable[])
    completeRenderCycle(true)
  }
}

const usingNativeRaf = typeof self.requestAnimationFrame === 'function'

const requestAnimationFrame = usingNativeRaf
  ? self.requestAnimationFrame.bind(self)
  : createRafFallback(nowMs, () => targetFps)

const cancelAnimationFrame = self.cancelAnimationFrame ? self.cancelAnimationFrame.bind(self) : clearTimeout

const renderScheduler = createWorkerRenderScheduler({
  usingNativeRaf,
  requestAnimationFrame,
  cancelAnimationFrame,
  nowMs,
  getTargetFps: () => targetFps,
  isPaused: () => _isPaused,
  isOnDemand: () => onDemandRenderMode,
  hasForcedRender: () => forceNextRender,
  canRenderPaused: () => akariSubHandle !== 0,
  onRender: (force) => render(getRenderClockTime(), force || consumeNextRenderForce())
})

self.init = async (data: any): Promise<void> => {
  hasBitmapBug = data.hasBitmapBug
  cueTracking = resolveCueTracking(data.cueTracking)
  applyCanvasColorSpace(data.canvasColorSpace, data.hdr)
  if (data.videoColorSpace !== undefined) {
    videoColorSpace = normalizeVideoColorSpace(data.videoColorSpace)
  }
  if (data.applyColorMatrixInWorker !== undefined) {
    applyColorMatrixInWorker = !!data.applyColorMatrixInWorker
  }
  wasmSimd = !!data.wasmSimd
  wasmThreads = !!data.wasmThreads
  fullTrackWarmupEnabled = !!data.fullTrackWarmup
  frameTimelineMode = !!data.frameTimelineMode
  adaptiveTiming = data.adaptiveTiming ?? true
  configuredRenderAheadSeconds = Number.isFinite(data.renderAhead) ? data.renderAhead : 0
  _isPaused = data.initialIsPaused ?? true
  if (typeof data.initialPlaybackRate === 'number' && Number.isFinite(data.initialPlaybackRate)) {
    rate = data.initialPlaybackRate
  }

  if (typeof data.initialTime === 'number' && Number.isFinite(data.initialTime)) {
    lastCurrentTime = data.initialTime
    if (
      !_isPaused &&
      typeof data.initialTimeSnapshotAtMs === 'number' &&
      Number.isFinite(data.initialTimeSnapshotAtMs)
    ) {
      lastCurrentTimeReceivedAt = nowMs() - Math.max(0, Date.now() - data.initialTimeSnapshotAtMs)
    } else {
      lastCurrentTimeReceivedAt = nowMs()
    }
  }

  const _fetch = self.fetch.bind(self)
  nativeFetch = _fetch

  // Prepare startup asset configuration before launching WASM so glue, WASM,
  // fallback fonts, subtitle URL, and attached fonts all download concurrently
  // in 1 RTT instead of a 5-6 RTT serial waterfall.
  availableFonts = data.availableFonts
  lazyFonts = data.lazyFonts !== false
  debug = data.debug
  maxSubtitleBytes = data.maxSubtitleBytes ?? MAX_SUBTITLE_BYTES

  const fallbackFonts: string[] = []
  const fallbackFontKeys = new Set<string>()
  if (data.fallbackFonts && data.fallbackFonts.length > 0) {
    for (const font of data.fallbackFonts) {
      const originalFont = font.trim()
      const key = originalFont.toLowerCase()
      if (key && !fallbackFontKeys.has(key)) {
        fallbackFontKeys.add(key)
        fallbackFonts.push(originalFont)
      }
    }
  }

  activeStartupPrefetch?.abort()
  const fallbackFontInputs: StartupFallbackFontInput[] = []
  for (const font of fallbackFonts) {
    const fontLower = font.trim().toLowerCase()
    const fontKey = fontLower.startsWith('@') ? fontLower.substring(1) : fontLower
    const source = availableFonts?.[fontKey]
    if (!source) continue
    const matches = lazyFonts
      ? matchFontSubsets(fontKey, source, neededFontScripts)
      : normalizeFontFamilySource(source).map((subset, index) => ({
          family: fontKey,
          index,
          subset,
          identity: subsetIdentity(fontKey, index, subset)
        }))
    for (const match of matches) {
      if (loadedFontSubsets.has(match.identity)) continue
      fallbackFontInputs.push({
        fontKey,
        identity: match.identity,
        src: match.subset.src
      })
    }
  }

  const startupPrefetch = createStartupPrefetchPlan({
    fallbackFonts: fallbackFontInputs,
    attachedFonts: data.fonts || [],
    subUrl: typeof data.subUrl === 'string' ? data.subUrl : null,
    hasInlineSubContent: Boolean(data.subContent),
    hasEncryptedSubContent: Boolean(data.encryptedSubContent),
    fetchFont: readBoundedFontUrl,
    fetchSubtitleUrl: (url) => trackLifecycle.initialUrl(url),
    abortSubtitleUrl: () => {
      try {
        trackLifecycle.invalidate()
      } catch {
        // TrackLifecycle may already be destroyed.
      }
    }
  })
  activeStartupPrefetch = startupPrefetch

  const restoreFetch = (): void => {
    self.fetch = _fetch
  }

  const loadWasm = async (wasmUrl: string, glueUrl?: string): Promise<AkariSubModule> => {
    const jsGlueUrl = glueUrl || glueUrlFromWasmUrl(wasmUrl)
    const streamingSupported = !!(WebAssembly as any).instantiateStreaming
    // Fetch the WASM binary concurrently with the JS glue module import,
    // bound to startupPrefetch.signal so destroy() aborts it cleanly.
    const prefetchedWasm: Promise<Response> | null = streamingSupported
      ? _fetch(wasmUrl, { signal: startupPrefetch.signal })
      : null
    prefetchedWasm?.catch(() => {})
    let wasmConsumed = false

    let glue: { default: (opts?: Record<string, unknown>) => Promise<AkariSubModule> }
    try {
      glue = (await import(/* @vite-ignore */ jsGlueUrl)) as {
        default: (opts?: Record<string, unknown>) => Promise<AkariSubModule>
      }
    } catch (error) {
      if (prefetchedWasm && !wasmConsumed) {
        void prefetchedWasm
          .then((res) => res.body?.cancel().catch(() => {}))
          .catch(() => {})
      }
      throw error
    }

    const WASM = glue.default
    if (streamingSupported) {
      self.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (reqUrl === wasmUrl || reqUrl.endsWith('.wasm') || reqUrl.includes('.wasm?')) {
          if (prefetchedWasm && !wasmConsumed) {
            wasmConsumed = true
            return prefetchedWasm
          }
          return _fetch(wasmUrl)
        }
        return _fetch(input, init)
      }
    }
    try {
      return await WASM({
        mainScriptUrlOrBlob: jsGlueUrl,
        locateFile: (path: string) => {
          if (path.endsWith('.wasm')) return wasmUrl
          if (path.endsWith('.worker.js')) {
            const workerUrl = new URL(jsGlueUrl, self.location.href)
            workerUrl.pathname = workerUrl.pathname.replace(/\.js$/, '.worker.js')
            return workerUrl.href
          }
          return path
        },
        wasm: !streamingSupported ? (read_(wasmUrl, true) as ArrayBuffer) : undefined
      })
    } finally {
      restoreFetch()
      if (prefetchedWasm && !wasmConsumed) {
        void prefetchedWasm
          .then((res) => res.body?.cancel().catch(() => {}))
          .catch(() => {})
      }
    }
  }

  const onWasmLoaded = async (Module: AkariSubModule): Promise<void> => {
    if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) return
    _Module = Module // Store module reference for FS access

    akariSubApi = {
      create: Module._akarisub_create,
      destroy: Module._akarisub_destroy,
      setLogLevel: Module._akarisub_set_log_level,
      setDropAnimations: Module._akarisub_set_drop_animations,
      setAdaptiveBlendLayouts: Module._akarisub_set_adaptive_blend_layouts,
      createTrackMem: Module._akarisub_create_track_mem,
      removeTrack: Module._akarisub_remove_track,
      newTrack: Module._akarisub_new_track,
      processData: Module._akarisub_process_data,
      processCodecPrivate: Module._akarisub_process_codec_private,
      processChunk: Module._akarisub_process_chunk,
      flushEvents: Module._akarisub_flush_events,
      pruneEvents: Module._akarisub_prune_events,
      configurePrune: Module._akarisub_configure_prune,
      setCheckReadOrder: Module._akarisub_set_check_readorder,
      resizeCanvas: Module._akarisub_resize_canvas,
      addFont: Module._akarisub_add_font,
      addFontFile: Module._akarisub_add_font_file,
      reloadFonts: Module._akarisub_reload_fonts,
      setDefaultFont: Module._akarisub_set_default_font,
      setFallbackFonts: Module._akarisub_set_fallback_fonts,
      setUseFontconfigProvider: Module._akarisub_set_use_fontconfig_provider,
      setMemoryLimits: Module._akarisub_set_memory_limits,
      getEventCount: Module._akarisub_get_event_count,
      allocEvent: Module._akarisub_alloc_event,
      removeEvent: Module._akarisub_remove_event,
      getStyleCount: Module._akarisub_get_style_count,
      allocStyle: Module._akarisub_alloc_style,
      removeStyle: Module._akarisub_remove_style,
      styleOverrideIndex: Module._akarisub_style_override_index,
      disableStyleOverride: Module._akarisub_disable_style_override,
      getTrackColorSpace: Module._akarisub_get_track_color_space,
      eventGetInt: Module._akarisub_event_get_int,
      eventSetInt: Module._akarisub_event_set_int,
      eventGetStr: Module._akarisub_event_get_str,
      eventSetStr: Module._akarisub_event_set_str,
      packEvents: Module._akarisub_pack_events,
      styleGetNum: Module._akarisub_style_get_num,
      styleSetNum: Module._akarisub_style_set_num,
      styleGetStr: Module._akarisub_style_get_str,
      styleSetStr: Module._akarisub_style_set_str,
      getEventTimeRange: Module._akarisub_get_event_time_range,
      getEmptyWindow: Module._akarisub_get_empty_window,
      renderBlendCollect: Module._akarisub_render_blend_collect,
      renderImageCollect: Module._akarisub_render_image_collect,
      renderRawCollect: Module._akarisub_render_raw_collect,
      renderAtlasCollect: Module._akarisub_render_atlas_collect,
      atlasReset: Module._akarisub_atlas_reset,
      setBlendThreads: Module._akarisub_set_blend_threads,
      getBlendThreads: Module._akarisub_get_blend_threads
    }

    try {
      Module.FS_createPath('/', 'fonts', true, true)
      Module.FS_createPath('/fonts', 'attached', true, true)
      Module.FS_createPath('/fonts', 'fallback', true, true)
      Module.FS_createPath('/', 'fontconfig', true, true)
      Module.FS_createPath('/', 'assets', true, true)
      Module.FS_createPath('/', 'etc', true, true)
      Module.FS_createPath('/etc', 'fonts', true, true)

      const fontsConf = `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
        <!-- Font directories listed in priority order -->
        <dir>/fonts/attached</dir>
        <dir>/fonts</dir>
        <dir>/fonts/fallback</dir>
        <match target="pattern">
                <test qual="any" name="family">
                        <string>mono</string>
                </test>
                <edit name="family" mode="assign" binding="same">
                        <string>monospace</string>
                </edit>
        </match>
        <match target="pattern">
                <test qual="any" name="family">
                        <string>sans serif</string>
                </test>
                <edit name="family" mode="assign" binding="same">
                        <string>sans-serif</string>
                </edit>
        </match>
        <match target="pattern">
                <test qual="any" name="family">
                        <string>sans</string>
                </test>
                <edit name="family" mode="assign" binding="same">
                        <string>sans-serif</string>
                </edit>
        </match>
        <cachedir>/fontconfig</cachedir>
        <config>
                <rescan>
                        <int>0</int>
                </rescan>
        </config>
</fontconfig>
`
      const fontsConfData = TEXT_ENCODER.encode(fontsConf)
      Module.FS_createDataFile('/assets', 'fonts.conf', fontsConfData, true, false, false)
      Module.FS_createDataFile('/etc/fonts', 'fonts.conf', fontsConfData, true, false, false)
    } catch (e) {
      console.warn('Failed to create font directories or fonts.conf:', e)
    }

    self.width = data.width
    self.height = data.height
    onDemandRenderMode = !!data.onDemandRender
    rawAssImageGpuEnabled = !!data.rawAssImageGpu
    rawAssImageWebGPUEnabled = !!data.rawAssImageWebGPU
    rawAssAtlasEnabled = data.rawAssImageAtlas !== false
    blendMode = data.blendMode
    asyncRender = data.asyncRender

    if (asyncRender && typeof createImageBitmap === 'undefined') {
      asyncRender = false
      console.error("'createImageBitmap' needed for 'asyncRender' unsupported!")
    }

    if (asyncRender) {
      try {
        const testCanvas = new OffscreenCanvas(1, 1)
        const testCtx = testCanvas.getContext('2d')
        if (testCtx) {
          const testData = testCtx.getImageData(0, 0, 1, 1)
          const probeBitmap = await createImageBitmap(testData, {
            premultiplyAlpha: 'none',
            colorSpaceConversion: 'none'
          }).catch(() => {
            asyncRenderOptions = false
            console.warn('[AkariSub] createImageBitmap options not supported (Safari?), rendering without options')
            return null
          })
          probeBitmap?.close()
        }
      } catch {
        asyncRenderOptions = false
      }
    }

    availableFonts = data.availableFonts
    hasSubsettedAvailableFonts = availableFontsHaveSubsets(availableFonts)
    hasAsciiUnicodeRangeSubsets = hasSubsettedAvailableFonts && availableFontsHaveAsciiUnicodeRange(availableFonts)
    lazyFonts = data.lazyFonts !== false
    debug = data.debug
    targetFps = data.targetFps || targetFps
    useLocalFonts = data.useLocalFonts
    maxSubtitleBytes = data.maxSubtitleBytes ?? MAX_SUBTITLE_BYTES
    useFontconfigProvider = data.useFontconfigProvider
    dropAllBlur = data.dropAllBlur
    clampPos = data.clampPos

    // Admit prefetched fallback fonts asynchronously in original order now that
    // the live libass handle exists.
    const loadFallbackFontsAsync = async (): Promise<void> => {
      const fontPromises: Promise<void>[] = []

      for (const item of startupPrefetch.fallbackFonts) {
        if (loadedFontSubsets.has(item.identity)) continue
        if (typeof item.src === 'string' && item.fetchPromise) {
          const srcUrl = item.src
          const promise = item.fetchPromise.then((result) => {
            if (startupPrefetch.signal.aborted) return
            if (!result.ok) {
              console.error('Failed to load fallback font:', item.fontKey, result.error)
              return
            }
            if (fontAcquisition.hasLoadedUrl(srcUrl, true)) {
              loadedFontSubsets.add(item.identity)
              fontMap_[item.fontKey] = true
              return
            }
            const accepted = writeFontToFSImmediate(result.value, true)
            if (accepted) {
              fontAcquisition.markLoadedUrl(srcUrl, false)
              loadedFontSubsets.add(item.identity)
              fontMap_[item.fontKey] = true
              if (debug) console.log('[AkariSub] Loaded fallback font async:', item.fontKey)
            }
          })
          fontPromises.push(promise)
        } else if (typeof item.src !== 'string' && writeFontToFSImmediate(item.src, true)) {
          loadedFontSubsets.add(item.identity)
          fontMap_[item.fontKey] = true
        }
      }

      if (fontPromises.length > 0) {
        let timeoutId: ReturnType<typeof setTimeout> | null = null
        let timedOut = false
        const timeoutPromise = new Promise<void>((resolve) => {
          timeoutId = setTimeout(() => {
            timedOut = true
            console.warn('[AkariSub] Fallback font loading timeout, continuing with available fonts')
            resolve()
          }, 30000)
        })
        await Promise.race([
          Promise.all(fontPromises).then(() => {
            if (timeoutId !== null) clearTimeout(timeoutId)
          }),
          timeoutPromise
        ])
        if (!timedOut && debug) {
          console.log('[AkariSub] All fallback fonts loaded successfully')
        }
      }
    }

    const primaryFallback = fallbackFonts.length > 0 ? fallbackFonts[0] : null
    akariSubHandle = withCString(primaryFallback || '', (fontPtr) => {
      return requireApi().create(self.width, self.height, fontPtr, debug ? 1 : 0)
    })
    requireApi().setLogLevel?.(akariSubHandle, debug ? 3 : 1)
    if (wasmThreads) {
      requireApi().setBlendThreads?.(akariSubHandle, 4)
    }

    // Configure fallback list before any fonts are admitted (while Fontconfig is
    // still off and embedded fontdata is empty) so startup runs a single full
    // font reload after both fallback and attached fonts are written to MEMFS.
    if (fallbackFonts.length > 0) {
      withCString(fallbackFonts.join(','), (fontsPtr) => {
        requireApi().setFallbackFonts(requireHandle(), fontsPtr)
      })
    }

    // Admission requires a live libass handle. Admit prefetched fallback bytes only
    // after creation so rejected files are never retained in MEMFS or fontMap_.
    await loadFallbackFontsAsync()
    if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) return

    let subContent = data.subContent
    let decryptedSubContent: Uint8Array | null = null
    let emittedPartialReady = false
    let fontsAlreadyScanned = false

    if (data.encryptedSubContent) {
      protectedTrackContent = true
      decryptedSubContent = await decryptSubtitleContent(data.encryptedSubContent)
      subContent = decryptedSubContent
    } else {
      protectedTrackContent = false
      if (subContent) assertSubtitleBudget(subContent, maxSubtitleBytes)
      if (!subContent && startupPrefetch.subUrl) {
        const subResult = await startupPrefetch.subUrl
        if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) return
        if (!subResult.ok) throw subResult.error
        subContent = subResult.value.content
        emittedPartialReady = subResult.value.emittedPartialReady
        fontsAlreadyScanned = !!subResult.value.fontsScanned
      }
    }
    if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) {
      decryptedSubContent?.fill(0)
      return
    }

    const isLargeSubtitle =
      typeof subContent === 'string'
        ? subContent.length > LARGE_SUBTITLE_BYTES
        : toUint8Array(subContent).byteLength > LARGE_SUBTITLE_BYTES
    if (isLargeSubtitle && !emittedPartialReady) {
      postMessage({ target: 'partial_ready' })
      if (debug) console.log('[AkariSub] Large subtitle detected, emitting partial_ready early')
    }

    if (typeof subContent === 'string') {
      if (!fontsAlreadyScanned) ingestSubtitleText(subContent)
      if (clampPos) subContent = fixPlayRes(subContent)
      if (dropAllBlur) subContent = dropBlur(subContent)
    } else if (subContent && !protectedTrackContent) {
      const bytes = toUint8Array(subContent)
      if (needsSubtitleFontScan()) {
        const cleanBytes = stripEmbeddedAssetSectionsBytes(bytes)
        if (cleanBytes.byteLength > 0) {
          ingestSubtitleText(contentToText(cleanBytes))
        }
      }
      if (clampPos || dropAllBlur) {
        let text = contentToText(bytes)
        if (clampPos) text = fixPlayRes(text)
        if (dropAllBlur) text = dropBlur(text)
        subContent = text
      } else {
        subContent = bytes
      }
    } else if (debug && (clampPos || dropAllBlur)) {
      console.warn('[AkariSub] Text rewrite options are skipped for protected binary subtitle content')
    }

    // Admit prefetched attached/preloaded fonts before ready to avoid runtime font churn during first playback.
    let hasAttachedFonts = false
    const attachedFontPromises: Promise<void>[] = []

    for (const item of startupPrefetch.attachedFonts) {
      if (typeof item.font === 'string' && item.fetchPromise) {
        const fontUrl = item.font
        const promise = item.fetchPromise.then((result) => {
          if (startupPrefetch.signal.aborted) return
          if (!result.ok) {
            console.error('Failed to load attached font:', fontUrl, result.error)
            return
          }
          if (fontAcquisition.hasLoadedUrl(fontUrl, false)) return
          const accepted = writeFontToFSImmediate(result.value, false)
          if (accepted) {
            fontAcquisition.markLoadedUrl(fontUrl, true)
            hasAttachedFonts = true
            if (debug) console.log('[AkariSub] Loaded attached font async:', fontUrl)
          }
        })
        attachedFontPromises.push(promise)
      } else if (typeof item.font !== 'string') {
        if (writeFontToFSImmediate(item.font, false)) hasAttachedFonts = true
      }
    }

    if (attachedFontPromises.length > 0) {
      let attachedTimeoutId: ReturnType<typeof setTimeout> | null = null
      let attachedTimedOut = false
      const attachedTimeoutPromise = new Promise<void>((resolve) => {
        attachedTimeoutId = setTimeout(() => {
          attachedTimedOut = true
          console.warn('[AkariSub] Attached font loading timeout, continuing with available fonts')
          resolve()
        }, 30000)
      })

      await Promise.race([
        Promise.all(attachedFontPromises).then(() => {
          if (attachedTimeoutId !== null) clearTimeout(attachedTimeoutId)
        }),
        attachedTimeoutPromise
      ])

      if (!attachedTimedOut && debug) {
        console.log('[AkariSub] Attached font loading complete')
      }
    }

    if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) {
      decryptedSubContent?.fill(0)
      return
    }

    // Consolidate startup font loading into a single reload once fallback and
    // attached fonts are admitted and Fontconfig provider mode is configured.
    // Cancel any debounced reload queued by ingestSubtitleText so it does not
    // immediately trigger a redundant second rebuild.
    fontReload.cancel()
    if (useFontconfigProvider) {
      if (debug) console.log('[AkariSub] Enabling fontconfig provider and reloading startup fonts')
      requireApi().setUseFontconfigProvider(requireHandle(), 1)
    } else if (hasAttachedFonts || fallbackFontId > 0 || attachedFontId > 0) {
      if (debug) console.log('[AkariSub] Reloading startup fonts (embedded provider)')
      requireApi().reloadFonts(requireHandle())
    }
    if (debug) console.log('[AkariSub] Startup font reload complete')

    if (typeof subContent === 'string') {
      createTrackFromString(subContent)
    } else {
      try {
        createTrackFromBytes(toUint8Array(subContent), protectedTrackContent)
      } finally {
        decryptedSubContent?.fill(0)
      }
    }
    syncTotalEventsMetric()
    rebuildCueTimes()
    subtitleColorSpace = libassYCbCrMap[requireApi().getTrackColorSpace(requireHandle())]
    updateActiveColorMatrix()
    requireApi().setDropAnimations(requireHandle(), data.dropAllAnimations || 0)
    requireApi().setAdaptiveBlendLayouts(requireHandle(), data.adaptiveBlendLayouts ? 1 : 0)
    blockingFullTrackWarmup = data.blockingFullTrackWarmup
    fullTrackWarmupStepSeconds = data.fullTrackWarmupStep > 0 ? data.fullTrackWarmupStep : FULL_WARMUP_STEP_SECONDS

    if (data.libassMemoryLimit > 0 || data.libassGlyphLimit > 0) {
      requireApi().setMemoryLimits(requireHandle(), data.libassGlyphLimit || 0, data.libassMemoryLimit || 0)
    }

    initPool()
    ensureRenderCollectBuffer(PREWARM_MAX_IMAGES)

    try {
      prewarmRenderer(getCurrentTime())
    } catch (e) {
      if (debug) console.warn('[AkariSub] Prewarm render failed, continuing:', e)
    }

    if (blockingFullTrackWarmup && fullTrackWarmupEnabled && !fullTrackWarmupStarted) {
      fullTrackWarmupStarted = true
      const generation = trackLifecycle.generation
      fullTrackWarmupGeneration = generation
      try {
        await prewarmEntireTrack(generation)
      } catch (e) {
        if (debug) console.warn('[AkariSub] Full track warmup failed, continuing:', e)
      }
      try {
        prewarmRenderer(getCurrentTime(), generation)
      } catch (e) {
        if (debug) console.warn('[AkariSub] Post-warmup re-prime failed, continuing:', e)
      }
    }

    // Let a pending worker WebGPU attach settle so the first frames are
    // painted by the final compositor.
    if (rawAssGpuAttach) await rawAssGpuAttach

    if (startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) {
      decryptedSubContent?.fill(0)
      return
    }
    if (activeStartupPrefetch === startupPrefetch) activeStartupPrefetch = null

    markNextRenderForced()

    postMessage({ target: 'ready' })
    postMessage({ target: 'verifyColorSpace', subtitleColorSpace })
  }

  const fallbackWasmUrl = typeof data.fallbackWasmUrl === 'string' ? data.fallbackWasmUrl : null
  const fallbackGlueUrl = typeof data.fallbackGlueUrl === 'string' ? data.fallbackGlueUrl : undefined

  loadWasm(data.wasmUrl, data.glueUrl)
    .catch((e) => {
      if (!fallbackWasmUrl || startupPrefetch.signal.aborted || workerLifecycleAbort.signal.aborted) throw e
      console.warn('[AkariSub] Threaded WASM failed, falling back to single-thread:', e)
      wasmThreads = false
      return loadWasm(fallbackWasmUrl, fallbackGlueUrl)
    })
    .then(onWasmLoaded)
    .catch((e) => {
      startupPrefetch.abort()
      if (activeStartupPrefetch === startupPrefetch) activeStartupPrefetch = null
      if (workerLifecycleAbort.signal.aborted) return
      console.error('[AkariSub] WASM loading failed:', e)
      postMessage({ target: 'error', error: 'WASM loading failed: ' + (e && e.message ? e.message : String(e)) })
    })
}

/**
 * Binds the raw ASS_Image WebGL2 compositor, or the 2D canvas path when it
 * is not wanted or not available.
 */
const attachWebGL2OrCanvas2d = (canvas: OffscreenCanvas, useRawAssImageGpu: boolean): void => {
  if (useRawAssImageGpu) {
    const renderer = new RawASSImageWebGL2Renderer()
    try {
      if (renderer.init(canvas, self.width, self.height, canvasColorSpace)) {
        bindRawAssGpuRenderer(renderer)
        if (debug) console.log('[AkariSub] Using worker WebGL2 raw ASS_Image renderer')
        return
      }
      renderer.destroy()
    } catch (error) {
      renderer.destroy()
      rawAssGpuRenderer = null
      if (debug) console.warn('[AkariSub] Worker WebGL2 raw ASS_Image renderer unavailable:', error)
    }
  }

  offCanvasCtx = canvas.getContext('2d', workerCanvas2dSettings()) ?? canvas.getContext('2d')
  offCanvasDirtyRects.invalidate()
  if (!offCanvasCtx) {
    offCanvas = null
    bufferCanvas = null
    bufferCtx = null
    offscreenRender = false
    if (useRawAssImageGpu) {
      rawAssImageGpuEnabled = false
      postMessage({ target: 'rawAssGpuFailed' })
    }
    if (debug) console.warn('[AkariSub] Worker OffscreenCanvas 2D context unavailable')
    return
  }
  // Plain offscreen rendering draws raw WASM image pointers through a reusable
  // buffer canvas. Create it regardless of asyncRender because the render path
  // deliberately disables per-image ImageBitmap creation for offscreenRender=true.
  bufferCanvas = new OffscreenCanvas(1, 1)
  bufferCtx = bufferCanvas.getContext('2d', workerCanvas2dSettings(true))
  offscreenRender = true
  postMessage({ target: 'workerRenderer', renderer: 'canvas2d' })
}

const bindRawAssGpuRenderer = (renderer: RawASSGpuRenderer): void => {
  renderer.onContextLost = () => {
    // The GPU atlas copy is gone: drop libass' atlas too, so the next
    // pack reports every page changed and its memory is released.
    if (akariSubHandle) akariSubApi?.atlasReset?.(akariSubHandle)
  }
  renderer.onContextRestored = () => {
    if (rawAssGpuRenderer !== renderer || !akariSubHandle) return
    render(getRenderClockTime(), true)
  }
  if (renderer.kind === 'webgpu') {
    renderer.onFailed = () => {
      if (rawAssGpuRenderer !== renderer) return
      // The canvas holds a WebGPU context for good, so WebGL2 and 2D cannot
      // take it over. Later canvases use WebGL2; the page replaces its own
      // overlay canvas when it owns one.
      rawAssImageWebGPUEnabled = false
      postMessage({ target: 'rawAssGpuFailed' })
    }
  }
  // The color space or YCbCr matrix may have changed while a WebGPU device was pending.
  renderer.setCanvasColorSpace(canvasColorSpace, hdrCanvas)
  renderer.setColorMatrix(rawAssColorMatrix)
  rawAssGpuRenderer = renderer
  offCanvasCtx = null
  bufferCanvas = null
  bufferCtx = null
  offscreenRender = true
  postMessage({ target: 'workerRenderer', renderer: renderer.kind })
}

/**
 * Acquires a worker WebGPU device for the raw ASS_Image path. The canvas
 * gets no context until a device exists, so when WebGPU is missing or fails
 * it is still free for the WebGL2 raw path and then the 2D path.
 */
const attachRawAssWebGPU = (canvas: OffscreenCanvas): void => {
  const generation = ++rawAssGpuAttachGeneration
  const renderer = new RawASSImageWebGPURenderer()
  offCanvasCtx = null
  bufferCanvas = null
  bufferCtx = null
  offscreenRender = true
  const attach = renderer
    .init(canvas, self.width, self.height, canvasColorSpace, hdrCanvas)
    .catch((error) => {
      console.warn('[AkariSub] Worker WebGPU raw ASS_Image renderer failed to initialize:', error)
      return false
    })
    .then((ok) => {
      if (generation !== rawAssGpuAttachGeneration || offCanvas !== canvas) {
        renderer.destroy()
        return
      }
      rawAssGpuAttach = null
      if (ok) {
        bindRawAssGpuRenderer(renderer)
        if (debug) console.log('[AkariSub] Using worker WebGPU raw ASS_Image renderer')
      } else {
        renderer.destroy()
        if (debug) console.warn('[AkariSub] Worker WebGPU unavailable; using the WebGL2 raw ASS_Image renderer')
        attachWebGL2OrCanvas2d(canvas, true)
      }
      if (akariSubHandle) {
        markNextRenderForced()
        render(getRenderClockTime(), true)
      }
    })
  rawAssGpuAttach = attach
}

const releaseRawAssGpuRenderer = (): void => {
  rawAssGpuAttachGeneration++
  rawAssGpuAttach = null
  rawAssLoseContext = null
  if (rawAssGpuRenderer) {
    rawAssGpuRenderer.destroy()
    rawAssGpuRenderer = null
    // Free libass' last pack (its pages and the frame it pins); a later
    // renderer starts from a full upload anyway.
    if (akariSubHandle) akariSubApi?.atlasReset?.(akariSubHandle)
  }
}

self.offscreenCanvas = ({
  transferable,
  rawAssImageGpu,
  rawAssImageWebGPU,
  canvasColorSpace: nextColorSpace,
  hdr
}: {
  transferable: [OffscreenCanvas]
  rawAssImageGpu?: boolean
  rawAssImageWebGPU?: boolean
  canvasColorSpace?: CanvasColorSpace
  hdr?: boolean
}): void => {
  applyCanvasColorSpace(nextColorSpace, hdr)
  releaseRawAssGpuRenderer()
  offCanvas = transferable[0]

  const useRawAssImageGpu = rawAssImageGpu ?? rawAssImageGpuEnabled
  const useWebGPU = useRawAssImageGpu && (rawAssImageWebGPU ?? rawAssImageWebGPUEnabled)
  if (useWebGPU && isWorkerWebGPUSupported()) {
    attachRawAssWebGPU(offCanvas)
    return
  }
  if (useWebGPU && debug) console.warn('[AkariSub] No WebGPU in this worker; using the WebGL2 raw ASS_Image renderer')
  attachWebGL2OrCanvas2d(offCanvas, useRawAssImageGpu)
}

self.detachOffscreen = (): void => {
  releaseRawAssGpuRenderer()
  offCanvas = new OffscreenCanvas(self.width, self.height)
  offCanvasCtx = offCanvas.getContext('2d', workerCanvas2dSettings())
  offCanvasDirtyRects.invalidate()
  offscreenRender = 'hybrid'
  postMessage({ target: 'workerRenderer', renderer: 'canvas2d' })
}

const colorMatricesEqual = (a: ColorMatrix3, b: ColorMatrix3): boolean => {
  for (let i = 0; i < 9; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

self.colorMatrix = ({ matrix }: { matrix: ColorMatrix3 | null }): void => {
  const next = matrix ?? IDENTITY_COLOR_MATRIX
  if (colorMatricesEqual(rawAssColorMatrix, next)) return
  rawAssColorMatrix = next
  if (rawAssGpuRenderer) {
    rawAssGpuRenderer.setColorMatrix(rawAssColorMatrix)
    markNextRenderForced()
    if (akariSubHandle && self.width > 0 && self.height > 0 && !rawAssGpuAttach && !rawAssGpuRenderer.contextLost) {
      render(getRenderClockTime(), true)
    }
  }
}

self.presentFrame = ({
  bitmap,
  presentationId,
  renderEpoch,
  frameIndex
}: {
  bitmap: ImageBitmap
  presentationId: number
  renderEpoch?: number
  frameIndex?: number
}): void => {
  let painted = false
  try {
    if (isStalePresentation(presentationId, latestPresentationId)) return
    latestPresentationId = Math.max(latestPresentationId, presentationId)
    if (!offCanvasCtx || !offCanvas) return
    offCanvasDirtyRects.invalidate()
    offCanvasCtx.clearRect(0, 0, offCanvas.width, offCanvas.height)
    offCanvasCtx.drawImage(bitmap, 0, 0)
    painted = true
    lastRenderedRequestTime = Number.NaN
    lastRenderTarget = 'prepare'
  } finally {
    bitmap.close()
    if (painted) postMessage({ target: 'presentedFrame', presentationId, renderEpoch, frameIndex })
  }
}

self.presentation = ({ presentationId, time }: { presentationId: number; time?: number }): void => {
  if (Number.isSafeInteger(presentationId)) {
    latestPresentationId = Math.max(latestPresentationId, presentationId)
  }
  if (typeof time === 'number' && Number.isFinite(time)) emitCueChanges(time)
}

self.frameTimelineMode = ({ enabled }: { enabled: boolean }): void => {
  frameTimelineMode = enabled
  if (enabled) stopWarmup()
}

self.recycleBuffer = ({ buffer, buffers }: { buffer?: ArrayBuffer; buffers?: ArrayBuffer[] }): void => {
  if (buffer) transferBufferPool.release(buffer)
  if (buffers) {
    for (let i = 0; i < buffers.length; i++) {
      transferBufferPool.release(buffers[i])
    }
  }
}

self.canvas = ({
  width,
  height,
  videoWidth,
  videoHeight,
  force
}: {
  width: number
  height: number
  videoWidth: number
  videoHeight: number
  force?: boolean
}): void => {
  if (width == null) throw new Error('Invalid canvas size specified')
  if (self.width !== width || self.height !== height) {
    transferBufferPool.clear()
    preparedScratch.clear()
    sabScratch.clear()
  }
  self.width = width
  self.height = height
  renderScheduler.resetThrottle()
  if (akariSubHandle) requireApi().resizeCanvas(akariSubHandle, width, height, videoWidth, videoHeight)
  if (force) {
    renderScheduler.cancelPausedRender()
    render(getRenderClockTime(), true)
  }
}

self.video = ({
  currentTime,
  isPaused,
  rate: newRate,
  renderAhead,
  colorSpace,
  canvasColorSpace: nextColorSpace,
  hdr
}: {
  currentTime?: number
  isPaused?: boolean
  rate?: number
  renderAhead?: number
  colorSpace?: string | null
  canvasColorSpace?: CanvasColorSpace
  hdr?: boolean
}): void => {
  applyCanvasColorSpace(nextColorSpace, hdr)
  if (colorSpace !== undefined) {
    applyVideoColorConversion(colorSpace, undefined, false)
  }
  if (renderAhead != null && Number.isFinite(renderAhead)) configuredRenderAheadSeconds = renderAhead
  if (isPaused != null) setIsPaused(isPaused)
  if (currentTime != null) setCurrentTime(currentTime)
  if (newRate != null) setPlaybackRate(newRate)
}

let rawAssLoseContext: WEBGL_lose_context | null = null

/**
 * @internal Test hook for the raw ASS_Image GPU paths (WebGL2 and WebGPU),
 * driven by tests/browser-libass-atlas.html; not part of the public API.
 * Replies with a `rawAssDebug` message carrying the same requestId.
 * - configure: { atlas?: boolean, atlasMaxSize?: number, forceStaging?: boolean }
 *   toggles the atlas path, overrides the page edge (0 = default) to force
 *   several pages, and (WebGPU) copies shared WASM memory through the
 *   staging buffer even where the browser accepts it directly.
 * - capture: { time } renders synchronously with force and reads the canvas
 *   back (RGBA, bottom row first) from the same task.
 * - render: { time, force?, stalePresentation? } renders synchronously
 *   without reading back; stalePresentation tags the frame with a
 *   presentation id older than the latest one, so it is packed but not drawn.
 * - loseContext / restoreContext: WEBGL_lose_context on the worker context;
 *   on WebGPU loseContext destroys the device and recovery is automatic.
 * - stats: atlas upload counters and context state.
 */
self.rawAssDebug = async ({
  action,
  requestId,
  atlas,
  atlasMaxSize,
  forceStaging,
  time,
  force,
  stalePresentation
}: {
  action: 'configure' | 'capture' | 'render' | 'loseContext' | 'restoreContext' | 'stats'
  requestId?: number
  atlas?: boolean
  atlasMaxSize?: number
  forceStaging?: boolean
  time?: number
  force?: boolean
  stalePresentation?: boolean
}): Promise<void> => {
  const reply = (data: Record<string, unknown>, transfer: Transferable[] = []): void =>
    postMessage({ target: 'rawAssDebug', requestId, ...data }, transfer)
  if (rawAssGpuAttach) await rawAssGpuAttach
  const renderer = rawAssGpuRenderer
  if (!renderer) {
    reply({ error: 'raw ASS_Image GPU renderer is not active' })
    return
  }
  const state = () => ({
    renderer: renderer.kind,
    stats: { ...renderer.atlasStats },
    uploads:
      renderer.kind === 'webgpu'
        ? {
            staged: renderer.uploads.stagedUploads,
            shared: renderer.uploads.sharedUploads,
            sharedRejected: renderer.uploads.sharedRejected,
            sharedMemory:
              typeof SharedArrayBuffer !== 'undefined' && self.wasmMemory.buffer instanceof SharedArrayBuffer
          }
        : null,
    contextLost: renderer.contextLost,
    failed: renderer.kind === 'webgpu' && renderer.failed,
    atlasAvailable: renderer.atlasAvailable,
    atlasEnabled: rawAssAtlasEnabled,
    // Header of the last atlas collect by any render, e.g. the forced
    // re-render after a context restore.
    lastAtlas: rawAssLastAtlas
  })
  switch (action) {
    case 'configure':
      if (atlas != null) {
        rawAssAtlasEnabled = !!atlas
        if (!rawAssAtlasEnabled && akariSubHandle) akariSubApi?.atlasReset?.(akariSubHandle)
      }
      if (atlasMaxSize != null) rawAssAtlasMaxSizeOverride = Math.max(0, Math.floor(atlasMaxSize))
      if (renderer.kind === 'webgpu') {
        if (forceStaging != null) renderer.uploads.forceStaging = !!forceStaging
        renderer.enableReadback()
      }
      markNextRenderForced()
      reply({ ok: true, ...state() })
      return
    case 'capture': {
      renderScheduler.cancelPausedRender()
      rawAssLastPaint = null
      rawAssLastAtlas = null
      render(typeof time === 'number' ? time : getRenderClockTime(), true)
      const path = rawAssLastPaint
      const header = rawAssLastAtlas
      // WebGL2 reads synchronously; WebGPU copies the canvas texture in this
      // task and maps the copy asynchronously.
      const pixels = await renderer.readPixels()
      reply(
        {
          path,
          atlas: header,
          width: self.width,
          height: self.height,
          pixels: pixels?.buffer ?? null,
          ...state()
        },
        pixels ? [pixels.buffer] : []
      )
      return
    }
    case 'render': {
      rawAssLastPaint = null
      rawAssLastAtlas = null
      let presentationId: number | undefined
      if (stalePresentation) {
        latestPresentationId = Math.max(latestPresentationId, 1)
        presentationId = latestPresentationId - 1
      }
      render(typeof time === 'number' ? time : getRenderClockTime(), force ? 1 : 0, undefined, undefined, undefined, presentationId)
      reply({ path: rawAssLastPaint, atlas: rawAssLastAtlas, ...state() })
      return
    }
    case 'loseContext':
      if (renderer.kind === 'webgpu') {
        reply({ ok: renderer.loseDevice(), ...state() })
        return
      }
      rawAssLoseContext = renderer.loseContextExtension()
      rawAssLoseContext?.loseContext()
      reply({ ok: !!rawAssLoseContext, ...state() })
      return
    case 'restoreContext':
      if (renderer.kind === 'webgpu') {
        reply({ ok: true, ...state() })
        return
      }
      rawAssLoseContext?.restoreContext()
      reply({ ok: !!rawAssLoseContext, ...state() })
      return
    case 'stats':
      renderScheduler.flushPausedRender()
      reply({ ok: true, ...state() })
      return
  }
}

self.destroy = (): void => {
  workerLifecycleAbort.abort()
  activeStartupPrefetch?.abort()
  activeStartupPrefetch = null
  fontReload.cancel()
  queuedRenders.length = 0
  stopWarmup()
  renderScheduler.destroy()
  trackLifecycle.destroy()
  fontReload.cancel()
  resetCueState(lastCurrentTime)

  rawAssLoseContext = null
  releaseRawAssGpuRenderer()
  transferBufferPool.clear()
  preparedScratch.clear()
  sabScratch.clear()
  preparedCanvas = null
  preparedCtx = null
  preparedCanvasClean = false
  preparedBufferCanvas = null
  preparedBufferCtx = null
  offCanvasDirtyRects.invalidate()
  preparedDirtyRects.invalidate()

  if (_Module) {
    if (rrcBufPtr) {
      _Module._free(rrcBufPtr)
      rrcBufPtr = 0
      rrcBufCapacity = 0
      rrcHeaderView = null
      rrcMetaView = null
      rrcViewsBuffer = null
      rrcViewsPtr = 0
      rrcViewsCapacity = 0
    }
    if (atlasHeaderPtr) {
      _Module._free(atlasHeaderPtr)
      atlasHeaderPtr = 0
    }
  }
  if (akariSubHandle) {
    requireApi().destroy(akariSubHandle)
    akariSubHandle = 0
  }
  overrideStyleIndex = -1
  metrics.totalEvents = 0
}

self.setDebug = ({ debug: enabled }: { debug: boolean }): void => {
  debug = !!enabled
  if (akariSubHandle) {
    requireApi().setLogLevel?.(akariSubHandle, debug ? 3 : 1)
  }
}

self.setAsyncRender = ({ value }: { value: boolean }): void => {
  asyncRender = value && typeof createImageBitmap !== 'undefined'
}

const applyEventFields = (index: number, event: Partial<ASSEvent>): void => {
  const api = requireApi()
  const handle = requireHandle()
  for (const key of Object.keys(event) as (keyof ASSEvent)[]) {
    const value = event[key]
    if (value == null || key === '_index') continue

    if (key in EVENT_INT_FIELDS) {
      api.eventSetInt(handle, index, EVENT_INT_FIELDS[key as string], Number(value))
      continue
    }

    if (key in EVENT_STR_FIELDS) {
      withCString(String(value), (ptr) => {
        api.eventSetStr(handle, index, EVENT_STR_FIELDS[key as string], ptr)
      })
    }
  }
}

const readEvent = (index: number): ASSEvent => {
  const api = requireApi()
  const handle = requireHandle()
  return {
    Start: api.eventGetInt(handle, index, EVENT_INT_FIELDS.Start),
    Duration: api.eventGetInt(handle, index, EVENT_INT_FIELDS.Duration),
    ReadOrder: api.eventGetInt(handle, index, EVENT_INT_FIELDS.ReadOrder),
    Layer: api.eventGetInt(handle, index, EVENT_INT_FIELDS.Layer),
    Style: String(api.eventGetInt(handle, index, EVENT_INT_FIELDS.Style)),
    MarginL: api.eventGetInt(handle, index, EVENT_INT_FIELDS.MarginL),
    MarginR: api.eventGetInt(handle, index, EVENT_INT_FIELDS.MarginR),
    MarginV: api.eventGetInt(handle, index, EVENT_INT_FIELDS.MarginV),
    Name: readCString(api.eventGetStr(handle, index, EVENT_STR_FIELDS.Name)),
    Text: readCString(api.eventGetStr(handle, index, EVENT_STR_FIELDS.Text)),
    Effect: readCString(api.eventGetStr(handle, index, EVENT_STR_FIELDS.Effect))
  }
}

const applyStyleFields = (index: number, style: Partial<ASSStyle>): void => {
  const api = requireApi()
  const handle = requireHandle()
  for (const key of Object.keys(style) as (keyof ASSStyle)[]) {
    const value = style[key]
    if (value == null) continue

    if (key in STYLE_NUM_FIELDS) {
      api.styleSetNum(handle, index, STYLE_NUM_FIELDS[key as string], Number(value))
      continue
    }

    if (key in STYLE_STR_FIELDS) {
      withCString(String(value), (ptr) => {
        api.styleSetStr(handle, index, STYLE_STR_FIELDS[key as string], ptr)
      })
    }
  }
}

const readStyle = (index: number): ASSStyle => {
  const api = requireApi()
  const handle = requireHandle()
  return {
    Name: readCString(api.styleGetStr(handle, index, STYLE_STR_FIELDS.Name)),
    FontName: readCString(api.styleGetStr(handle, index, STYLE_STR_FIELDS.FontName)),
    FontSize: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.FontSize),
    PrimaryColour: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.PrimaryColour),
    SecondaryColour: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.SecondaryColour),
    OutlineColour: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.OutlineColour),
    BackColour: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.BackColour),
    Bold: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Bold),
    Italic: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Italic),
    Underline: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Underline),
    StrikeOut: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.StrikeOut),
    ScaleX: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.ScaleX),
    ScaleY: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.ScaleY),
    Spacing: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Spacing),
    Angle: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Angle),
    BorderStyle: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.BorderStyle),
    Outline: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Outline),
    Shadow: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Shadow),
    Alignment: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Alignment),
    MarginL: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.MarginL),
    MarginR: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.MarginR),
    MarginV: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.MarginV),
    Encoding: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Encoding),
    treat_fontname_as_pattern: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.treat_fontname_as_pattern),
    Blur: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Blur),
    Justify: api.styleGetNum(handle, index, STYLE_NUM_FIELDS.Justify)
  }
}

self.createEvent = ({ event }: { event: Partial<ASSEvent> }): void => {
  if (event.Text) ingestEventTexts([event.Text])
  const index = requireApi().allocEvent(requireHandle())
  if (index >= 0) applyEventFields(index, event)
  syncTotalEventsMetric()
  extendCueTimes()
  markNextRenderForced()
}

self.getEvents = (): void => {
  const api = requireApi()
  const handle = requireHandle()
  const count = api.getEventCount(handle)
  if (count <= 0) {
    postMessage({ target: 'getEvents', events: [] })
    return
  }

  if (api.packEvents && _Module) {
    const metaPtr = _Module._malloc(16)
    if (metaPtr) {
      let intsPtr = 0
      let strsPtr = 0
      try {
        const ok = api.packEvents(handle, protectedTrackContent ? 1 : 0, metaPtr)
        if (ok === 1) {
          const heapU8 = currentHeapU8()
          const meta = new Int32Array(heapU8.buffer, metaPtr, 4)
          const packedCount = meta[0]
          intsPtr = meta[1] >>> 0
          strsPtr = meta[2] >>> 0
          const strsLen = meta[3] >>> 0

          if (packedCount <= 0) {
            postMessage({ target: 'getEvents', events: [] })
            return
          }

          const ints = new Int32Array(packedCount * 8)
          if (intsPtr) {
            ints.set(new Int32Array(heapU8.buffer, intsPtr, packedCount * 8))
          }
          const strBytes = new Uint8Array(strsLen)
          if (strsPtr && strsLen > 0) {
            strBytes.set(heapU8.subarray(strsPtr, strsPtr + strsLen))
          }

          postMessage(
            { target: 'getEvents', packed: true, count: packedCount, ints, strBytes },
            [ints.buffer, strBytes.buffer]
          )
          return
        }
      } finally {
        if (strsPtr) _Module._free(strsPtr)
        if (intsPtr) _Module._free(intsPtr)
        _Module._free(metaPtr)
      }
    }
  }

  const events: ASSEvent[] = []
  for (let i = 0; i < count; i++) {
    const event = { ...readEvent(i), _index: i }
    if (protectedTrackContent) {
      event.Name = ''
      event.Effect = ''
      event.Text = ''
    }
    events.push(event)
  }
  postMessage({ target: 'getEvents', events })
}

self.setEvent = ({ event, index }: { event: Partial<ASSEvent>; index: number }): void => {
  if (event.Text) ingestEventTexts([event.Text])
  applyEventFields(index, event)
  if (event.Start != null || event.Duration != null) {
    updateCueTime(index)
  }
  if (lastActiveCues.has(index)) lastActiveCues.set(index, readCueEvent(index))
  markNextRenderForced()
}

self.removeEvent = ({ index }: { index: number }): void => {
  resetCueState(lastCurrentTime)
  requireApi().removeEvent(requireHandle(), index)
  syncTotalEventsMetric()
  rebuildCueTimes()
  markNextRenderForced()
}

self.createStyle = ({ style }: { style: Partial<ASSStyle> }): any => {
  const index = requireApi().allocStyle(requireHandle())
  if (index >= 0) applyStyleFields(index, style)
  markNextRenderForced()
  return index
}

self.getStyles = (): void => {
  const styles: ASSStyle[] = []
  const api = requireApi()
  const count = api.getStyleCount(requireHandle())
  for (let i = 0; i < count; i++) {
    styles.push(readStyle(i))
  }
  postMessage({ target: 'getStyles', time: Date.now(), styles })
}

self.setStyle = ({ style, index }: { style: Partial<ASSStyle>; index: number }): void => {
  applyStyleFields(index, style)
  markNextRenderForced()
}

self.removeStyle = ({ index }: { index: number }): void => {
  if (index === overrideStyleIndex) overrideStyleIndex = -1
  else if (index >= 0 && index < overrideStyleIndex) overrideStyleIndex--
  requireApi().removeStyle(requireHandle(), index)
  markNextRenderForced()
}

const resetStyleSlot = (index: number): void => {
  const api = requireApi()
  const handle = requireHandle()
  for (const field of Object.values(STYLE_NUM_FIELDS)) {
    api.styleSetNum(handle, index, field, 0)
  }
  withCString('', (emptyPtr) => {
    for (const field of Object.values(STYLE_STR_FIELDS)) {
      api.styleSetStr(handle, index, field, emptyPtr)
    }
  })
}

self.styleOverride = (data: { style: Partial<ASSStyle> }): void => {
  const api = requireApi()
  const handle = requireHandle()
  const styleCount = api.getStyleCount(handle)
  if (overrideStyleIndex >= 0 && overrideStyleIndex < styleCount) {
    resetStyleSlot(overrideStyleIndex)
    applyStyleFields(overrideStyleIndex, data.style)
  } else {
    const index = api.allocStyle(handle)
    if (index >= 0) {
      overrideStyleIndex = index
      applyStyleFields(index, data.style)
    }
  }
  if (overrideStyleIndex >= 0) {
    api.styleOverrideIndex(handle, overrideStyleIndex)
  }
  markNextRenderForced()
}

self.disableStyleOverride = (): void => {
  requireApi().disableStyleOverride(requireHandle())
  markNextRenderForced()
}

self.defaultFont = ({ font }: { font: string }): void => {
  withCString(font, (fontPtr) => {
    requireApi().setDefaultFont(requireHandle(), fontPtr)
  })
  markNextRenderForced()
}

self.getStats = (): void => {
  renderScheduler.flushPausedRender()
  const avgRenderTime = metrics.framesRendered > 0 ? metrics.totalRenderTime / metrics.framesRendered : 0

  postMessage({
    target: 'getStats',
    stats: {
      framesRendered: metrics.framesRendered,
      framesDropped: metrics.framesDropped,
      avgRenderTime: Math.round(avgRenderTime * 100) / 100,
      maxRenderTime: Math.round(metrics.maxRenderTime * 100) / 100,
      minRenderTime: metrics.minRenderTime === Infinity ? 0 : Math.round(metrics.minRenderTime * 100) / 100,
      lastRenderTime: Math.round(metrics.lastRenderTime * 100) / 100,
      timingCompensationMs: Math.round(fallbackTimingCompensationSeconds * 100_000) / 100,
      lastImageCount: metrics.lastImageCount,
      lastImagePixels: metrics.lastImagePixels,
      pendingRenders: Math.max(0, metrics.pendingRenders),
      totalEvents: metrics.totalEvents,
      usingWorker: true,
      offscreenRender: !!offscreenRender,
      rawAssImageGpu: !!rawAssGpuRenderer,
      workerRendererLost: !!rawAssGpuRenderer?.contextLost,
      workerRenderer: rawAssGpuRenderer
        ? rawAssGpuRenderer.kind === 'webgpu'
          ? 'webgpu-raw-ass'
          : 'webgl2-raw-ass'
        : offscreenRender === 'hybrid'
          ? 'hybrid'
          : offscreenRender
            ? 'canvas2d'
            : 'main-thread',
      onDemandRender: onDemandRenderMode,
      cacheHits: metrics.cacheHits,
      cacheMisses: metrics.cacheMisses,
      wasmSimd,
      wasmThreads,
      canvasColorSpace
    }
  })
}

self.resetStats = (): void => {
  resetMetrics()
  postMessage({ target: 'resetStats', success: true })
}

self.getEventCount = (): void => {
  const count = akariSubHandle ? requireApi().getEventCount(akariSubHandle) : 0
  postMessage({ target: 'getEventCount', count })
}

self.getStyleCount = (): void => {
  const count = akariSubHandle ? requireApi().getStyleCount(akariSubHandle) : 0
  postMessage({ target: 'getStyleCount', count })
}

const STREAMING_APPEND_TARGETS = new Set(['appendSubtitleData', 'appendSubtitleChunk', 'appendEvents'])

const RENDER_SAFE_TARGETS = new Set([
  'demand',
  'prepare',
  'presentation',
  'presentFrame',
  'frameTimelineMode',
  'recycleBuffer',
  'video',
  'getEvents',
  'getStyles',
  'getStats',
  'resetStats',
  'getEventCount',
  'getStyleCount',
  'getColorSpace',
  'colorMatrix',
  'preloadTrack',
  'setDebug'
])

onmessage = ({ data }: MessageEvent): void => {
  if (!self[data.target]) {
    throw new Error('Unknown event target ' + data.target)
  }

  if (!RENDER_SAFE_TARGETS.has(data.target)) {
    invalidateEmptyWindow()
  }

  const acknowledge = STREAMING_APPEND_TARGETS.has(data.target)
    ? () => postMessage({ target: 'streamingAck' })
    : () => {}
  Promise.resolve()
    .then(() => self[data.target](data))
    .finally(acknowledge)
    .catch((error) => {
      postMessage({
        target: 'error',
        error: error instanceof Error ? error.message : String(error)
      })
    })
}
