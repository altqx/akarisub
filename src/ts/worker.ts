/// <reference lib="webworker" />

import { TrackLifecycle } from './track-lifecycle'
import { decryptEncryptedContent } from './encrypted-payload'
import { MAX_GPU_TEXTURE_ARRAY_BYTES, textureArrayLayerCap } from './gpu-budget'
import { Canvas2DDirtyRectTracker } from './canvas2d-dirty-rects'
import {
  RAW_ASS_ATLAS_HEADER_INTS,
  RAW_ASS_ATLAS_INSTANCE_BYTES,
  RAW_ASS_ATLAS_INSTANCE_INTS,
  assertAtlasInHeap,
  atlasInstancePixels,
  atlasLayerLimit,
  atlasPackLimits,
  decodeAtlasHeader,
  growAtlasTexture,
  growInstanceCapacity,
  rawAssByteUnitTable,
  type RawASSAtlasFrame,
  type RawASSAtlasHeader,
  type RawASSAtlasStats
} from './raw-ass-atlas'
import { RawASSImageWebGPURenderer, isWorkerWebGPUSupported } from './raw-ass-webgpu'
import {
  DEFAULT_STREAM_PRUNE_SECONDS,
  MAX_STREAM_EVENTS,
  assertStreamingEventBatch,
  assertStreamingPacket,
  assertSubtitleBudget
} from './subtitle-budget'
import { createFontReloadScheduler } from './font-reload'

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
import { dropBlur, fixPlayRes, libassYCbCrMap } from './utils'
import {
  applyColorMatrixToRgba,
  applyWebGL2ColorSpace,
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
import {
  AssStreamDecoder,
  LARGE_SUBTITLE_BYTES,
  MAX_SUBTITLE_BYTES,
  SUBTITLE_FETCH_TIMEOUT_MS,
  fetchBoundedAsset,
  hasRenderableAssPrefix
} from './asset-loader'
import { diffActiveCues, isCueActiveAt, resolveCueTracking, toLibassTimestampMs } from './cue-events'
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
let rate = 1
let rafId: number | null = null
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
const MAX_RUNTIME_FONT_BYTES = 256 * 1024 * 1024
const MAX_CONCURRENT_FONT_FETCHES = 4
const requestedFontFamilies = new Set<string>()
const requestedLocalFonts = new Set<string>()
const missingLocalFonts = new Set<string>()
let runtimeFontBytes = 0
let fontGeneration = 0
let activeFontFetches = 0
const queuedFontFetches: Array<() => void> = []
const LOCAL_FONT_WAIT_MS = 5_000
const FONT_WAIT_TIMEOUT_MS = 30_000
let fontWaiters: Array<() => void> = []
const EMPTY_CUE_TIMES = new Int32Array(0)
let cueTracking = true
let cueTimes = EMPTY_CUE_TIMES
let cueTimeCount = 0
let lastActiveCues = new Map<number, CueEvent>()
let lastReportedDroppedFrames = 0
let demandRenderTime: number | undefined
let demandRenderCached = false
let debug = false
let clampPos = false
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
  if (changed) resetSoftwareCanvasContexts()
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
let firstTrackEventStartTime: number | null = null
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

const RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS = 128
const RAW_ASS_INSTANCE_FLOATS = 12

const RAW_ASS_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec4 a_destRect;
in vec4 a_texInfo;
in vec4 a_color;

uniform vec2 u_resolution;

out vec2 v_destXY;
flat out int v_texIndex;
flat out vec2 v_texSize;
flat out vec4 v_color;

vec2 quadPos(int id) {
  if (id == 0) return vec2(0.0, 0.0);
  if (id == 1) return vec2(1.0, 0.0);
  if (id == 2) return vec2(0.0, 1.0);
  if (id == 3) return vec2(1.0, 0.0);
  if (id == 4) return vec2(1.0, 1.0);
  return vec2(0.0, 1.0);
}

void main() {
  vec2 qp = quadPos(gl_VertexID);
  vec2 pixelPos = a_destRect.xy + qp * a_destRect.zw;
  vec2 clip = (pixelPos / u_resolution) * 2.0 - 1.0;
  clip.y = -clip.y;
  gl_Position = vec4(clip, 0.0, 1.0);
  v_destXY = a_destRect.xy;
  v_texIndex = int(a_texInfo.z);
  v_texSize = a_destRect.zw;
  v_color = a_color;
}
`

const RAW_ASS_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray u_maskArray;
uniform vec2 u_resolution;

in vec2 v_destXY;
flat in int v_texIndex;
flat in vec2 v_texSize;
flat in vec4 v_color;

out vec4 fragColor;

void main() {
  vec2 fragPos = vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
  ivec2 texCoord = ivec2(floor(fragPos - v_destXY));
  ivec2 texSizeI = ivec2(v_texSize);
  if (texCoord.x < 0 || texCoord.y < 0 || texCoord.x >= texSizeI.x || texCoord.y >= texSizeI.y) {
    discard;
  }
  float coverage = texelFetch(u_maskArray, ivec3(texCoord, v_texIndex), 0).r;
  float alpha = coverage * v_color.a;
  fragColor = vec4(v_color.rgb * alpha, alpha);
}
`

// Frame atlas path: libass packs every mask of a frame into R8 pages and
// describes each quad with a 32-byte ASS_AtlasInstance that is uploaded
// unchanged (layout and limits in raw-ass-atlas.ts).

// Same position, bounds and blend math as RAW_ASS_*_SHADER. Color channels
// come from u_byteUnit, which holds Math.fround(i / 255) exactly as the
// per-image path stores them in its Float32Array, so both paths feed the
// fragment stage bit-identical values (a GPU-side division by 255 may round
// differently).
const RAW_ASS_ATLAS_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

layout(location = 0) in ivec4 a_dest;
layout(location = 1) in ivec3 a_atlas;
layout(location = 2) in uint a_color;

uniform vec2 u_resolution;
uniform vec4 u_byteUnit[64];

out vec2 v_destXY;
flat out ivec3 v_atlas;
flat out ivec2 v_texSize;
flat out vec4 v_color;

vec2 quadPos(int id) {
  if (id == 0) return vec2(0.0, 0.0);
  if (id == 1) return vec2(1.0, 0.0);
  if (id == 2) return vec2(0.0, 1.0);
  if (id == 3) return vec2(1.0, 0.0);
  if (id == 4) return vec2(1.0, 1.0);
  return vec2(0.0, 1.0);
}

float byteUnit(uint b) {
  return u_byteUnit[b >> 2u][b & 3u];
}

void main() {
  vec4 destRect = vec4(a_dest);
  vec2 qp = quadPos(gl_VertexID);
  vec2 pixelPos = destRect.xy + qp * destRect.zw;
  vec2 clip = (pixelPos / u_resolution) * 2.0 - 1.0;
  clip.y = -clip.y;
  gl_Position = vec4(clip, 0.0, 1.0);
  v_destXY = destRect.xy;
  v_atlas = a_atlas;
  v_texSize = a_dest.zw;
  v_color = vec4(
    byteUnit((a_color >> 24u) & 255u),
    byteUnit((a_color >> 16u) & 255u),
    byteUnit((a_color >> 8u) & 255u),
    byteUnit(255u - (a_color & 255u))
  );
}
`

const RAW_ASS_ATLAS_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

uniform sampler2DArray u_atlas;
uniform vec2 u_resolution;

in vec2 v_destXY;
flat in ivec3 v_atlas;
flat in ivec2 v_texSize;
flat in vec4 v_color;

out vec4 fragColor;

void main() {
  vec2 fragPos = vec2(gl_FragCoord.x, u_resolution.y - gl_FragCoord.y);
  ivec2 texCoord = ivec2(floor(fragPos - v_destXY));
  if (texCoord.x < 0 || texCoord.y < 0 || texCoord.x >= v_texSize.x || texCoord.y >= v_texSize.y) {
    discard;
  }
  float coverage = texelFetch(u_atlas, ivec3(texCoord + v_atlas.xy, v_atlas.z), 0).r;
  float alpha = coverage * v_color.a;
  fragColor = vec4(v_color.rgb * alpha, alpha);
}
`

function compileRawAssShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('Failed to create WebGL2 shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`Raw ASS WebGL2 shader compilation failed: ${info}`)
  }
  return shader
}

function linkRawAssProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string): WebGLProgram {
  const vert = compileRawAssShader(gl, gl.VERTEX_SHADER, vertexSource)
  const frag = compileRawAssShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!program) throw new Error('Failed to create WebGL2 program')
  gl.attachShader(program, vert)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vert)
  gl.deleteShader(frag)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`Raw ASS WebGL2 program link failed: ${info}`)
  }
  return program
}

class RawASSImageWebGL2Renderer {
  readonly kind = 'webgl2' as const
  private _canvas: OffscreenCanvas | null = null
  private _gl: WebGL2RenderingContext | null = null
  private _program: WebGLProgram | null = null
  private _vao: WebGLVertexArrayObject | null = null
  private _instanceBuffer: WebGLBuffer | null = null
  private _maskArray: WebGLTexture | null = null
  private _resolutionLoc: WebGLUniformLocation | null = null
  private _texWidth = 0
  private _texHeight = 0
  private _texLayers = 0
  private _lastWidth = 0
  private _lastHeight = 0
  private readonly _instanceData = new Float32Array(RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS * RAW_ASS_INSTANCE_FLOATS)
  private _maskScratch = new Uint8Array(0)

  // Frame atlas path; a separate program, VAO and texture so the per-image
  // path above stays intact as the fallback.
  private _atlasProgram: WebGLProgram | null = null
  private _atlasVao: WebGLVertexArrayObject | null = null
  private _atlasInstanceBuffer: WebGLBuffer | null = null
  private _atlasTexture: WebGLTexture | null = null
  private _atlasResolutionLoc: WebGLUniformLocation | null = null
  private _atlasTexWidth = 0
  private _atlasTexHeight = 0
  private _atlasTexLayers = 0
  private _altAtlasTexture: WebGLTexture | null = null
  private _altAtlasTexWidth = 0
  private _altAtlasTexHeight = 0
  private _altAtlasTexLayers = 0
  private _atlasInstanceCapacity = 0
  // The GPU copy no longer matches the last pack libass reported (texture
  // reallocated, context restored, or a pack result that was not uploaded).
  private _atlasPixelsDirty = true
  private _atlasInstancesDirty = true
  private _maxTextureSize = 0
  private _maxArrayLayers = 0
  private _contextLost = false
  private _onContextLost: ((event: Event) => void) | null = null
  private _onContextRestored: (() => void) | null = null
  readonly atlasStats: RawASSAtlasStats = {
    pixelUploads: 0,
    instanceUploads: 0,
    textureAllocations: 0,
    contextLosses: 0,
    contextRestores: 0
  }
  /** Called after the WebGL context was lost; the GPU atlas copy is gone. */
  onContextLost: (() => void) | null = null
  /** Called once GPU state was rebuilt after a context restore. */
  onContextRestored: (() => void) | null = null

  init(canvas: OffscreenCanvas, width: number, height: number): boolean {
    this._canvas = canvas
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      preserveDrawingBuffer: false,
      stencil: false,
      powerPreference: 'high-performance'
    }) as WebGL2RenderingContext | null
    if (!gl) return false
    this._gl = gl
    this._setupGL(width, height)

    this._onContextLost = (event: Event) => {
      // Allow the browser to restore the context.
      event.preventDefault()
      this._contextLost = true
      this.atlasStats.contextLosses++
      this._markAtlasDirty()
      this.onContextLost?.()
    }
    this._onContextRestored = () => {
      this._contextLost = false
      try {
        this._setupGL(this._lastWidth, this._lastHeight)
      } catch (error) {
        console.error('[AkariSub] Raw ASS WebGL2 context restore failed:', error)
        return
      }
      this.atlasStats.contextRestores++
      this.onContextRestored?.()
    }
    canvas.addEventListener('webglcontextlost', this._onContextLost)
    canvas.addEventListener('webglcontextrestored', this._onContextRestored)
    return true
  }

  /** (Re)creates every GPU object; used at init and after a context restore. */
  private _setupGL(width: number, height: number): void {
    const gl = this._gl!
    applyWebGL2ColorSpace(gl, canvasColorSpace)

    const program = linkRawAssProgram(gl, RAW_ASS_VERTEX_SHADER, RAW_ASS_FRAGMENT_SHADER)
    this._program = program
    this._resolutionLoc = gl.getUniformLocation(program, 'u_resolution')

    this._vao = gl.createVertexArray()
    this._instanceBuffer = gl.createBuffer()
    if (!this._vao || !this._instanceBuffer) throw new Error('Failed to create WebGL2 buffers')
    gl.bindVertexArray(this._vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, this._instanceData.byteLength, gl.DYNAMIC_DRAW)

    const stride = RAW_ASS_INSTANCE_FLOATS * Float32Array.BYTES_PER_ELEMENT
    const aDestRect = gl.getAttribLocation(program, 'a_destRect')
    gl.enableVertexAttribArray(aDestRect)
    gl.vertexAttribPointer(aDestRect, 4, gl.FLOAT, false, stride, 0)
    gl.vertexAttribDivisor(aDestRect, 1)

    const aTexInfo = gl.getAttribLocation(program, 'a_texInfo')
    gl.enableVertexAttribArray(aTexInfo)
    gl.vertexAttribPointer(aTexInfo, 4, gl.FLOAT, false, stride, 4 * Float32Array.BYTES_PER_ELEMENT)
    gl.vertexAttribDivisor(aTexInfo, 1)

    const aColor = gl.getAttribLocation(program, 'a_color')
    gl.enableVertexAttribArray(aColor)
    gl.vertexAttribPointer(aColor, 4, gl.FLOAT, false, stride, 8 * Float32Array.BYTES_PER_ELEMENT)
    gl.vertexAttribDivisor(aColor, 1)
    gl.bindVertexArray(null)

    this._maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    this._maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number
    this._setupAtlasGL()

    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    this._maskArray = null
    this._allocateTextureArray(256, 256, 8)
    this._lastWidth = 0
    this._lastHeight = 0
    this.updateSize(width, height)
  }

  /** Atlas program and VAO; the atlas path stays off if they fail to build. */
  private _setupAtlasGL(): void {
    const gl = this._gl!
    this._atlasProgram = null
    this._atlasVao = null
    this._atlasInstanceBuffer = null
    this._atlasTexture = null
    this._atlasTexWidth = 0
    this._atlasTexHeight = 0
    this._atlasTexLayers = 0
    this._altAtlasTexture = null
    this._altAtlasTexWidth = 0
    this._altAtlasTexHeight = 0
    this._altAtlasTexLayers = 0
    this._atlasInstanceCapacity = 0
    this._markAtlasDirty()
    try {
      const program = linkRawAssProgram(gl, RAW_ASS_ATLAS_VERTEX_SHADER, RAW_ASS_ATLAS_FRAGMENT_SHADER)
      const vao = gl.createVertexArray()
      const buffer = gl.createBuffer()
      if (!vao || !buffer) throw new Error('Failed to create WebGL2 atlas buffers')
      gl.useProgram(program)
      gl.uniform4fv(gl.getUniformLocation(program, 'u_byteUnit'), rawAssByteUnitTable())
      gl.uniform1i(gl.getUniformLocation(program, 'u_atlas'), 0)
      gl.useProgram(null)

      gl.bindVertexArray(vao)
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
      const stride = RAW_ASS_ATLAS_INSTANCE_BYTES
      gl.enableVertexAttribArray(0)
      gl.vertexAttribIPointer(0, 4, gl.INT, stride, 0)
      gl.vertexAttribDivisor(0, 1)
      gl.enableVertexAttribArray(1)
      gl.vertexAttribIPointer(1, 3, gl.INT, stride, 16)
      gl.vertexAttribDivisor(1, 1)
      gl.enableVertexAttribArray(2)
      gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, stride, 28)
      gl.vertexAttribDivisor(2, 1)
      gl.bindVertexArray(null)

      this._atlasProgram = program
      this._atlasVao = vao
      this._atlasInstanceBuffer = buffer
      this._atlasResolutionLoc = gl.getUniformLocation(program, 'u_resolution')
    } catch (error) {
      console.warn('[AkariSub] Raw ASS WebGL2 atlas path unavailable:', error)
    }
  }

  private _markAtlasDirty(): void {
    this._atlasPixelsDirty = true
    this._atlasInstancesDirty = true
  }

  get contextLost(): boolean {
    return this._contextLost
  }

  get atlasAvailable(): boolean {
    return !!this._atlasProgram && !this._contextLost
  }

  /**
   * Page edge and page count to request from ass_frame_pack_atlas: bounded by
   * the GPU limits and by the texture budget for max-size pages, so any
   * successful pack can be uploaded. `maxSizeOverride` (tests) lowers the
   * page edge to force tiling and several pages.
   */
  atlasLimits(maxSizeOverride: number = 0): { maxSize: number; maxPages: number } {
    return atlasPackLimits(this._maxTextureSize, this._maxArrayLayers, maxSizeOverride)
  }

  /**
   * Records a pack result that is not drawn (unchanged frame): its changes
   * must still reach the GPU before the next draw reuses it.
   */
  noteUndrawnAtlas(frame: RawASSAtlasFrame): void {
    if (frame.pixelsChanged) this._atlasPixelsDirty = true
    if (frame.instancesChanged) this._atlasInstancesDirty = true
  }

  /** Marks the GPU atlas copy stale, e.g. after a frame took the fallback path. */
  invalidateAtlas(): void {
    this._markAtlasDirty()
  }

  /** Grow-only R8 array texture holding at least width x height x layers. */
  private _ensureAtlasTexture(width: number, height: number, layers: number): void {
    const gl = this._gl!
    if (
      this._atlasTexture &&
      width <= this._atlasTexWidth &&
      height <= this._atlasTexHeight &&
      layers <= this._atlasTexLayers
    ) {
      return
    }
    if (
      this._altAtlasTexture &&
      width <= this._altAtlasTexWidth &&
      height <= this._altAtlasTexHeight &&
      layers <= this._altAtlasTexLayers
    ) {
      const prevTex = this._atlasTexture
      const prevW = this._atlasTexWidth
      const prevH = this._atlasTexHeight
      const prevL = this._atlasTexLayers
      this._atlasTexture = this._altAtlasTexture
      this._atlasTexWidth = this._altAtlasTexWidth
      this._atlasTexHeight = this._altAtlasTexHeight
      this._atlasTexLayers = this._altAtlasTexLayers
      this._altAtlasTexture = prevTex
      this._altAtlasTexWidth = prevW
      this._altAtlasTexHeight = prevH
      this._altAtlasTexLayers = prevL
      this._atlasPixelsDirty = true
      return
    }
    const current = this._atlasTexture
      ? { width: this._atlasTexWidth, height: this._atlasTexHeight, layers: this._atlasTexLayers }
      : null
    const next = growAtlasTexture(
      current,
      { width, height, layers },
      atlasLayerLimit(this._maxArrayLayers),
      this._maxTextureSize || Number.POSITIVE_INFINITY
    )
    if (!next) return
    const { width: w, height: h, layers: l } = next
    const nextBytes = w * h * l
    const currentBytes = current ? current.width * current.height * current.layers : 0
    const shrunk = current !== null && (w < current.width || h < current.height || l < current.layers)
    if (shrunk && this._atlasTexture && currentBytes + nextBytes <= MAX_GPU_TEXTURE_ARRAY_BYTES) {
      if (this._altAtlasTexture) gl.deleteTexture(this._altAtlasTexture)
      this._altAtlasTexture = this._atlasTexture
      this._altAtlasTexWidth = this._atlasTexWidth
      this._altAtlasTexHeight = this._atlasTexHeight
      this._altAtlasTexLayers = this._atlasTexLayers
    } else {
      if (this._atlasTexture) gl.deleteTexture(this._atlasTexture)
      if (this._altAtlasTexture) {
        const altBytes = this._altAtlasTexWidth * this._altAtlasTexHeight * this._altAtlasTexLayers
        if (altBytes + nextBytes > MAX_GPU_TEXTURE_ARRAY_BYTES) {
          gl.deleteTexture(this._altAtlasTexture)
          this._altAtlasTexture = null
          this._altAtlasTexWidth = 0
          this._altAtlasTexHeight = 0
          this._altAtlasTexLayers = 0
        }
      }
    }
    this._atlasTexture = gl.createTexture()
    if (!this._atlasTexture) throw new Error('Failed to create WebGL2 atlas texture')
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._atlasTexture)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.R8, w, h, l)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this._atlasTexWidth = w
    this._atlasTexHeight = h
    this._atlasTexLayers = l
    this._atlasPixelsDirty = true
    this.atlasStats.textureAllocations++
  }

  /**
   * Draws a packed frame with one instanced call. Pages and instances are
   * uploaded only when libass reports them changed or the GPU copy is stale.
   * `heap` must be a view taken after the WASM call that packed the frame.
   * Returns the number of mask pixels drawn.
   */
  renderAtlas(frame: RawASSAtlasFrame, heap: Uint8Array, width: number, height: number): number {
    const gl = this._gl
    if (!gl || !this._atlasProgram || !this._atlasVao || !this._atlasInstanceBuffer) {
      throw new Error('Raw ASS atlas renderer is not initialized')
    }
    if (this._contextLost) throw new Error('WebGL2 context lost')
    assertAtlasInHeap(frame, heap.length)
    this.updateSize(width, height)

    const count = frame.instanceCount
    if (count > 0) {
      this._ensureAtlasTexture(frame.pageWidth, frame.pageHeight, frame.pages)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._atlasTexture)
      if (frame.pixelsChanged || this._atlasPixelsDirty) {
        // Pages are one tightly packed width x height x n_pages R8 volume.
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
        gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0)
        gl.texSubImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          0,
          0,
          0,
          frame.pageWidth,
          frame.pageHeight,
          frame.pages,
          gl.RED,
          gl.UNSIGNED_BYTE,
          heap,
          frame.bufferPtr
        )
        this._atlasPixelsDirty = false
        this.atlasStats.pixelUploads++
      }
      if (frame.instancesChanged || this._atlasInstancesDirty) {
        const bytes = count * RAW_ASS_ATLAS_INSTANCE_BYTES
        gl.bindBuffer(gl.ARRAY_BUFFER, this._atlasInstanceBuffer)
        if (bytes > this._atlasInstanceCapacity) {
          const capacity = growInstanceCapacity(this._atlasInstanceCapacity, bytes)
          gl.bufferData(gl.ARRAY_BUFFER, capacity, gl.DYNAMIC_DRAW)
          this._atlasInstanceCapacity = capacity
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, heap, frame.instancesPtr, bytes)
        this._atlasInstancesDirty = false
        this.atlasStats.instanceUploads++
      }
    }

    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (count === 0) return 0

    gl.useProgram(this._atlasProgram)
    gl.uniform2f(this._atlasResolutionLoc, width, height)
    gl.bindVertexArray(this._atlasVao)
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)
    gl.bindVertexArray(null)

    return atlasInstancePixels(
      new Int32Array(heap.buffer, frame.instancesPtr, count * RAW_ASS_ATLAS_INSTANCE_INTS),
      count
    )
  }

  /** Reads the drawing buffer back as RGBA rows, bottom row first (tests). */
  readPixels(): Uint8Array | null {
    const gl = this._gl
    if (!gl || this._contextLost) return null
    const pixels = new Uint8Array(this._lastWidth * this._lastHeight * 4)
    gl.readPixels(0, 0, this._lastWidth, this._lastHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
    return pixels
  }

  /** WEBGL_lose_context, kept across the loss so tests can restore (tests). */
  loseContextExtension(): WEBGL_lose_context | null {
    return this._gl?.getExtension('WEBGL_lose_context') ?? null
  }

  private _roundDim(n: number): number {
    return (Math.max(n, 64) + 63) & ~63
  }

  private _roundLayers(n: number): number {
    return Math.min((Math.max(n, 8) + 7) & ~7, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS)
  }

  private _allocateTextureArray(width: number, height: number, layers: number): void {
    const gl = this._gl!
    const w = this._roundDim(width)
    const h = this._roundDim(height)
    const l = Math.min(this._roundLayers(layers), textureArrayLayerCap(w, h, 1, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS))
    if (this._maskArray) gl.deleteTexture(this._maskArray)
    this._maskArray = gl.createTexture()
    if (!this._maskArray) throw new Error('Failed to create WebGL2 mask texture array')
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._maskArray)
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.R8, w, h, l, 0, gl.RED, gl.UNSIGNED_BYTE, null)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    this._texWidth = w
    this._texHeight = h
    this._texLayers = l
  }

  /** Returns the layers one batch may use; 0 when one mask layer exceeds the GPU budget. */
  private _ensureTextureArray(maxW: number, maxH: number, count: number): number {
    const newW = Math.max(this._texWidth, maxW)
    const newH = Math.max(this._texHeight, maxH)
    const cap = textureArrayLayerCap(newW, newH, 1, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS)
    if (cap === 0) return 0
    const c = Math.min(count, cap)
    if (maxW <= this._texWidth && maxH <= this._texHeight && c <= this._texLayers) {
      return Math.min(cap, this._texLayers)
    }
    this._allocateTextureArray(newW, newH, Math.max(this._texLayers, c))
    return Math.min(cap, this._texLayers)
  }

  updateSize(width: number, height: number): void {
    if (!this._gl || !this._canvas || width <= 0 || height <= 0) return
    if (this._lastWidth === width && this._lastHeight === height) return
    this._canvas.width = width
    this._canvas.height = height
    this._gl.viewport(0, 0, width, height)
    this._lastWidth = width
    this._lastHeight = height
  }

  private _uploadMaskRegion(w: number, h: number, stride: number, ptr: number, layer: number, heap: Uint8Array): void {
    const gl = this._gl!
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride > 0 ? stride : w)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, w, h, 1, gl.RED, gl.UNSIGNED_BYTE, heap, ptr)
  }

  private _uploadMask(img: RawASSImage, layer: number, heap: Uint8Array): void {
    this._uploadMaskRegion(img.w, img.h, img.stride, img.bitmap, layer, heap)
  }

  renderRawAssImages(images: RawASSImage[], heap: Uint8Array, width: number, height: number): void {
    if (!this._gl || !this._program || !this._maskArray || !this._instanceBuffer || !this._vao) return
    this.updateSize(width, height)
    let maxW = 0
    let maxH = 0
    for (const img of images) {
      if (img.w > maxW) maxW = img.w
      if (img.h > maxH) maxH = img.h
    }
    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(images.length, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) throw new Error('Raw ASS masks exceed the GPU texture budget')

    const gl = this._gl
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (!images.length) return
    gl.useProgram(this._program)
    gl.uniform2f(this._resolutionLoc, width, height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._maskArray)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)

    let imageIndex = 0
    while (imageIndex < images.length) {
      let count = 0
      while (imageIndex < images.length && count < layerCap) {
        const img = images[imageIndex++]
        if (img.w <= 0 || img.h <= 0 || img.bitmap <= 0) continue
        const color = img.color >>> 0
        const opacity = (255 - (color & 0xff)) / 255
        if (opacity <= 0) continue
        this._uploadMask(img, count, heap)
        const off = count * RAW_ASS_INSTANCE_FLOATS
        this._instanceData[off] = img.dst_x
        this._instanceData[off + 1] = img.dst_y
        this._instanceData[off + 2] = img.w
        this._instanceData[off + 3] = img.h
        this._instanceData[off + 4] = img.w
        this._instanceData[off + 5] = img.h
        this._instanceData[off + 6] = count
        this._instanceData[off + 7] = 0
        this._instanceData[off + 8] = ((color >>> 24) & 0xff) / 255
        this._instanceData[off + 9] = ((color >>> 16) & 0xff) / 255
        this._instanceData[off + 10] = ((color >>> 8) & 0xff) / 255
        this._instanceData[off + 11] = opacity
        count++
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
      if (count === 0) continue
      gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, this._instanceData.subarray(0, count * RAW_ASS_INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
      gl.bindVertexArray(this._vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)
      gl.bindVertexArray(null)
    }
  }

  renderRawAssMetadata(meta: Int32Array, imageCount: number, heap: Uint8Array, width: number, height: number): number {
    if (!this._gl || !this._program || !this._maskArray || !this._instanceBuffer || !this._vao) return 0
    this.updateSize(width, height)

    let maxW = 0
    let maxH = 0
    let validImages = 0
    for (let i = 0; i < imageCount; i++) {
      const off = i * RAW_RRC_IMG_STRIDE
      const w = meta[off + 2]
      const h = meta[off + 3]
      const ptr = meta[off + 4]
      if (w <= 0 || h <= 0 || ptr <= 0) continue
      const color = meta[off + 5] >>> 0
      if (255 - (color & 0xff) <= 0) continue
      if (w > maxW) maxW = w
      if (h > maxH) maxH = h
      validImages++
    }

    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(validImages, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) throw new Error('Raw ASS masks exceed the GPU texture budget')

    const gl = this._gl
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if (validImages === 0) return 0

    gl.useProgram(this._program)
    gl.uniform2f(this._resolutionLoc, width, height)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._maskArray)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)

    let imageIndex = 0
    let pixels = 0
    while (imageIndex < imageCount) {
      let count = 0
      while (imageIndex < imageCount && count < layerCap) {
        const metaOffset = imageIndex++ * RAW_RRC_IMG_STRIDE
        const w = meta[metaOffset + 2]
        const h = meta[metaOffset + 3]
        const ptr = meta[metaOffset + 4]
        if (w <= 0 || h <= 0 || ptr <= 0) continue
        const color = meta[metaOffset + 5] >>> 0
        const opacity = (255 - (color & 0xff)) / 255
        if (opacity <= 0) continue

        const stride = meta[metaOffset + 6]
        this._uploadMaskRegion(w, h, stride, ptr, count, heap)

        const off = count * RAW_ASS_INSTANCE_FLOATS
        this._instanceData[off] = meta[metaOffset]
        this._instanceData[off + 1] = meta[metaOffset + 1]
        this._instanceData[off + 2] = w
        this._instanceData[off + 3] = h
        this._instanceData[off + 4] = w
        this._instanceData[off + 5] = h
        this._instanceData[off + 6] = count
        this._instanceData[off + 7] = 0
        this._instanceData[off + 8] = ((color >>> 24) & 0xff) / 255
        this._instanceData[off + 9] = ((color >>> 16) & 0xff) / 255
        this._instanceData[off + 10] = ((color >>> 8) & 0xff) / 255
        this._instanceData[off + 11] = opacity
        pixels += w * h
        count++
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0)
      if (count === 0) continue
      gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, this._instanceData.subarray(0, count * RAW_ASS_INSTANCE_FLOATS), gl.DYNAMIC_DRAW)
      gl.bindVertexArray(this._vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)
      gl.bindVertexArray(null)
    }

    return pixels
  }

  setCanvasColorSpace(colorSpace: CanvasColorSpace, _hdr?: boolean): void {
    if (this._gl) applyWebGL2ColorSpace(this._gl, colorSpace)
  }

  destroy(): void {
    const gl = this._gl
    if (gl) {
      gl.deleteProgram(this._program)
      gl.deleteVertexArray(this._vao)
      gl.deleteBuffer(this._instanceBuffer)
      gl.deleteTexture(this._maskArray)
      gl.deleteProgram(this._atlasProgram)
      gl.deleteVertexArray(this._atlasVao)
      gl.deleteBuffer(this._atlasInstanceBuffer)
      gl.deleteTexture(this._atlasTexture)
      gl.deleteTexture(this._altAtlasTexture)
    }
    if (this._canvas && this._onContextLost && this._onContextRestored) {
      this._canvas.removeEventListener('webglcontextlost', this._onContextLost)
      this._canvas.removeEventListener('webglcontextrestored', this._onContextRestored)
    }
    this._onContextLost = null
    this._onContextRestored = null
    this.onContextLost = null
    this.onContextRestored = null
    this._canvas = null
    this._gl = null
    this._program = null
    this._vao = null
    this._instanceBuffer = null
    this._maskArray = null
    this._atlasProgram = null
    this._atlasVao = null
    this._atlasInstanceBuffer = null
    this._atlasTexture = null
    this._altAtlasTexture = null
    this._altAtlasTexWidth = 0
    this._altAtlasTexHeight = 0
    this._altAtlasTexLayers = 0
  }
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

let rawAssHeapView: Uint8Array | null = null
/**
 * A byte view of the whole WASM heap as it is now, for the raw GPU uploads.
 * self.HEAPU8 is only re-synced when memory grows on this thread; in the -mt
 * build a blend pthread can grow it too, and only wasmMemory.buffer is
 * current then.
 */
const currentHeapU8 = (): Uint8Array => {
  const buffer = self.wasmMemory.buffer
  let view = rawAssHeapView
  if (!view || view.buffer !== buffer) view = rawAssHeapView = new Uint8Array(buffer)
  return view
}

const prewarmRenderer = (time: number, generation: number = trackLifecycle.generation): void => {
  if (!akariSubHandle || generation !== trackLifecycle.generation) return

  const api = requireApi()
  const handle = requireHandle()
  ensureRenderCollectBuffer(PREWARM_MAX_IMAGES)

  if (blendMode === 'wasm') {
    api.renderBlendCollect(handle, time, 0, rrcBufPtr, rrcBufCapacity)
  } else {
    api.renderImageCollect(handle, time, 0, rrcBufPtr, rrcBufCapacity)
  }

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

const getFirstEventStartTime = (): number | null => {
  return getTrackEventTimeRange()?.start ?? null
}

let emptyWindowFrom = -1
let emptyWindowUntil = -1

const invalidateEmptyWindow = (): void => {
  emptyWindowFrom = -1
  emptyWindowUntil = -1
  lastRenderedRequestTime = Number.NaN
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

const computeEmptyWindow = (time: number): void => {
  if (!akariSubHandle || !_Module) return

  const outPtr = _Module._malloc(Int32Array.BYTES_PER_ELEMENT)
  if (!outPtr) return

  try {
    if (!requireApi().getEmptyWindow(requireHandle(), time, outPtr)) return

    const nextStart = new Int32Array(self.wasmMemory.buffer, outPtr, 1)[0]
    emptyWindowFrom = time
    emptyWindowUntil = nextStart < 0 ? Number.POSITIVE_INFINITY : nextStart / ASS_TIME_SCALE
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

const getWarmupAnchorTime = (fallbackTime: number): number => {
  if (firstTrackEventStartTime == null) return fallbackTime
  if (fallbackTime < firstTrackEventStartTime) return firstTrackEventStartTime
  return fallbackTime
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
  const bytes = encodeString(input)
  const ptr = _Module._malloc(bytes.length + 1)
  if (!ptr) return 0
  self.HEAPU8.set(bytes, ptr)
  self.HEAPU8[ptr + bytes.length] = 0
  return ptr
}

const readCString = (ptr: number): string => {
  if (!ptr) return ''
  let end = ptr
  const heap = self.HEAPU8
  while (heap[end] !== 0) end++
  const bytes = heap.subarray(ptr, end)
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

const withCBytes = <T>(input: Uint8Array, callback: (ptr: number) => T): T => {
  if (!_Module) throw new Error('AkariSub module is not initialized')

  const ptr = _Module._malloc(input.length + 1)
  if (!ptr) throw new Error('Failed to allocate subtitle content')

  try {
    self.HEAPU8.set(input, ptr)
    self.HEAPU8[ptr + input.length] = 0
    return callback(ptr)
  } finally {
    self.HEAPU8.fill(0, ptr, ptr + input.length + 1)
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

const createTrackFromBytes = (content: Uint8Array): void => {
  const api = requireApi()
  const handle = requireHandle()
  withCBytes(content, (contentPtr) => {
    api.createTrackMem(handle, contentPtr)
  })
}

const createTrackFromString = (content: string): void => {
  const api = requireApi()
  const handle = requireHandle()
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
const readBoundedFontUrl = (url: string): Promise<Uint8Array> =>
  fetchBoundedAsset(url, {
    maxBytes: MAX_FONT_BYTES,
    timeoutMs: FONT_FETCH_TIMEOUT_MS,
    label: 'Font'
  })

self.addFont = async ({ font, requestId }: { font: string | Uint8Array; requestId: number }): Promise<void> => {
  const respond = (bytes: Uint8Array): void => {
    if (bytes.byteLength > MAX_FONT_BYTES) {
      postMessage({ target: 'addFont', requestId, success: false, error: 'Font files are limited to 32 MiB' })
      return
    }
    const success = writeFontToFS(bytes, false)
    postMessage({
      target: 'addFont',
      requestId,
      success,
      error: success ? undefined : 'The renderer rejected the font bytes'
    })
  }
  try {
    respond(typeof font === 'string' ? await readBoundedFontUrl(font) : font)
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : 'The font could not be read'
    postMessage({ target: 'addFont', requestId, success: false, error })
  }
}

const notifyFontsSettled = (): void => {
  if (pendingFontFamilies.size > 0) return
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
  return typeof content === 'string' ? content : new TextDecoder('utf-8').decode(toUint8Array(content))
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

const ingestSubtitleText = (
  content: string,
  options?: { isFragment?: boolean; scanStyles?: boolean; scanFn?: boolean; scanCodepoints?: boolean }
): void => {
  if (!content) return
  if (!useLocalFonts && allAvailableFontsLoaded()) return
  let codepoints: CodepointIndex | undefined
  if (hasSubsettedAvailableFonts && lazyFonts && options?.scanCodepoints !== false) {
    const recordAscii = hasAsciiUnicodeRangeSubsets || !neededFontScripts.has('latn')
    codepoints = CodepointIndex.fromAss(content, neededFontScripts, recordAscii)
  }
  processAvailableFonts(content, options, codepoints)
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

/** Start a new font-acquisition generation: drop queued fetches and reset per-track budgets. */
const resetFontAcquisition = (): void => {
  fontGeneration++
  requestedFontFamilies.clear()
  requestedLocalFonts.clear()
  for (const start of queuedFontFetches.splice(0)) start()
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
    const generation = fontGeneration
    const run = (): void => {
      if (generation !== fontGeneration) {
        settled?.(false)
        return
      }
      activeFontFetches++
      void readBoundedFontUrl(font)
        .then((fontData) => {
          runtimeFontBytes += fontData.byteLength
          if (runtimeFontBytes > MAX_RUNTIME_FONT_BYTES) {
            runtimeFontBytes -= fontData.byteLength
            throw new Error('Font budget exceeded')
          }
          const success = writeFontToFS(fontData, isFallback)
          if (!success) runtimeFontBytes -= fontData.byteLength
          settled?.(success)
        })
        .catch((error) => {
          console.error(error)
          settled?.(false)
        })
        .finally(() => {
          activeFontFetches--
          queuedFontFetches.shift()?.()
        })
    }
    if (activeFontFetches < MAX_CONCURRENT_FONT_FETCHES) run()
    else queuedFontFetches.push(run)
  } else {
    const success = writeFontToFS(font, isFallback)
    settled?.(success)
  }
}

const fontReload = createFontReloadScheduler(() => {
  if (akariSubHandle) {
    requireApi().reloadFonts(akariSubHandle)
    markNextRenderForced()
  }
})
const scheduleReloadFonts = fontReload.schedule
// Every runtime font write schedules a reload, so flushing only reloads when one is pending.
const flushFontReload = fontReload.flush

/**
 * Add a font as an embedded font via ass_add_font.
 * Embedded fonts have higher priority than fontconfig fonts in libass.
 */
const addFontAsEmbedded = (uint8: Uint8Array, name: string): boolean => {
  if (!_Module || !akariSubHandle) {
    if (debug) console.warn('[AkariSub] Cannot add embedded font, module or AkariSub not ready:', name)
    return false
  }
  if (uint8.byteLength > MAX_FONT_BYTES) {
    if (debug) console.warn('[AkariSub] Rejected oversized embedded font:', name)
    return false
  }

  try {
    const api = requireApi()
    const ptr = _Module._malloc(uint8.length)
    if (!ptr) {
      console.warn('[AkariSub] Failed to allocate memory for embedded font:', name)
      return false
    }

    self.HEAPU8.set(uint8, ptr)

    let handedToNative = false
    let accepted = false
    try {
      accepted = withCString(name, (namePtr) => {
        handedToNative = true
        return api.addFont(akariSubHandle!, namePtr, ptr, uint8.length) === 1
      })
    } finally {
      if (!handedToNative) _Module._free(ptr)
    }
    if (!accepted) {
      if (debug) console.warn('[AkariSub] Rejected embedded font:', name)
      return false
    }
    if (debug) console.log('[AkariSub] Added embedded font:', name, 'size:', uint8.length)
    return true
  } catch (e) {
    console.warn('[AkariSub] Failed to add embedded font:', name, e)
    return false
  }
}

/**
 * Admit a font through FreeType/libass before retaining a MEMFS copy.
 */
const admitAndPersistFont = (uint8: Uint8Array, fontDir: string, fontFileName: string): boolean => {
  if (!_Module || !akariSubHandle || !addFontAsEmbedded(uint8, fontFileName)) return false
  try {
    _Module.FS_createDataFile(fontDir, fontFileName, uint8, true, true, true)
  } catch (e) {
    console.warn('Failed to write font to filesystem:', fontDir + '/' + fontFileName, e)
  }
  return true
}

/**
 * Write an admitted font to the virtual filesystem so fontconfig can index it.
 * Fonts are written to separate directories based on priority:
 * - /fonts/attached: For attached/preloaded fonts (highest priority)
 * - /fonts/fallback: For fallback fonts
 */
const writeFontToFS = (uint8: Uint8Array, isFallback: boolean = true): boolean => {
  const fontDir = isFallback ? '/fonts/fallback' : '/fonts/attached'
  const fontFileName = isFallback ? 'fallback-' + fallbackFontId++ : 'attached-' + attachedFontId++

  if (!admitAndPersistFont(uint8, fontDir, fontFileName)) return false
  scheduleReloadFonts()
  return true
}

/**
 * Immediate admitted-font write without debounced reload (for synchronous loading).
 */
const writeFontToFSImmediate = (uint8: Uint8Array, isFallback: boolean = true): boolean => {
  const fontDir = isFallback ? '/fonts/fallback' : '/fonts/attached'
  const fontFileName = isFallback ? 'fallback-' + fallbackFontId++ : 'attached-' + attachedFontId++

  const success = admitAndPersistFont(uint8, fontDir, fontFileName)
  if (success && debug)
    console.log('[AkariSub] Wrote admitted font to FS:', fontDir + '/' + fontFileName, 'size:', uint8.length)
  return success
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
  if (dropAllBlur) content = dropBlur(content)
  createTrackFromString(content)
  syncTotalEventsMetric()
  rebuildCueTimes()
  firstTrackEventStartTime = getFirstEventStartTime()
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
      api.eventGetInt(handle, last, EVENT_INT_FIELDS.Duration) !== cueTimes[last * 2 + 1]
    ) {
      return rebuildCueTimes()
    }
  }
  if (count === known) return
  if (count * 2 > cueTimes.length) {
    const grown = new Int32Array(Math.max(count * 2, cueTimes.length * 2))
    grown.set(cueTimes.subarray(0, known * 2))
    cueTimes = grown
  }
  for (let i = known; i < count; i++) {
    cueTimes[i * 2] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Start)
    cueTimes[i * 2 + 1] = api.eventGetInt(handle, i, EVENT_INT_FIELDS.Duration)
  }
  cueTimeCount = count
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
  const next = new Map<number, CueEvent>()
  for (let i = 0; i < cueTimeCount * 2; i += 2) {
    if (!isCueActiveAt(cueTimes[i], cueTimes[i + 1], nowMs)) continue
    const index = i / 2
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
}

const loadSubtitleUrl = async (
  url: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  onPartialTrack?: (text: string) => void,
  announcePartial = true
): Promise<{ content: string; emittedPartialReady: boolean; fontsScanned: boolean }> => {
  const decoder = new AssStreamDecoder()
  let emittedPartialReady = false
  let seenBytes = 0

  const emitPartialReady = (): void => {
    if (emittedPartialReady) return
    emittedPartialReady = true
    postMessage({ target: 'partial_ready' })
    if (debug) console.log('[AkariSub] Emitting partial_ready while the subtitle asset is still loading')
  }

  await fetchBoundedAsset(url, {
    maxBytes: maxSubtitleBytes,
    timeoutMs: SUBTITLE_FETCH_TIMEOUT_MS,
    signal,
    label: 'Subtitle',
    collectBytes: false,
    onChunk: (chunk, info) => {
      if (!isCurrent()) return
      seenBytes = Math.max(seenBytes, info.offset + chunk.byteLength)
      const { newComplete } = decoder.push(chunk)
      if (newComplete) {
        scanAssFonts(newComplete, {
          isFragment: true,
          scanStyles: true,
          scanFn: decoder.seenEvents,
          scanCodepoints: decoder.seenEvents
        })
      }
      const moreComing = info.total != null && seenBytes < info.total
      if (!moreComing || emittedPartialReady) return
      if (!announcePartial) return
      if (onPartialTrack && decoder.hasRenderablePrefix) {
        onPartialTrack(decoder.getCompleteText())
        emitPartialReady()
      } else if ((info.total ?? 0) > LARGE_SUBTITLE_BYTES) {
        emitPartialReady()
      }
    }
  })

  if (!isCurrent()) {
    throw new DOMException('The operation was aborted.', 'AbortError')
  }

  const { content, tail } = decoder.finishWithTail()
  if (tail) {
    scanAssFonts(tail, {
      isFragment: true,
      scanStyles: true,
      scanFn: decoder.seenEvents,
      scanCodepoints: decoder.seenEvents
    })
  }

  return { content, emittedPartialReady, fontsScanned: true }
}

const finishTrackLoad = (requestId?: number): void => {
  const api = requireApi()
  const handle = requireHandle()
  syncTotalEventsMetric()
  rebuildCueTimes()
  firstTrackEventStartTime = getFirstEventStartTime()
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
  trackLifecycle.invalidate()
  transferBufferPool.clear()
  preparedScratch.clear()
  sabScratch.clear()
  firstTrackEventStartTime = null
  protectedTrackContent = false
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
  firstTrackEventStartTime = getFirstEventStartTime()
  markNextRenderForced()
}

self.initStreamingTrack = ({ options }: { options: StreamingTrackOptions }): void => {
  resetFontAcquisition()
  stopWarmup()
  trackLifecycle.invalidate()
  protectedTrackContent = false
  resetCueState(lastCurrentTime)

  const parsed = parseStreamingTrackOptions(options)
  const api = requireStreamingApi()
  const handle = requireHandle()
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
  ingestSubtitleText(typeof content === 'string' ? content : contentToText(content))
}

const prepareStoredTrackContent = (
  content: string | Uint8Array | ArrayBuffer
): string | Uint8Array => {
  assertSubtitleBudget(content, maxSubtitleBytes)
  if (isBinaryContent(content)) return toUint8Array(content)

  let text = content
  if (clampPos) text = fixPlayRes(text)
  if (dropAllBlur) text = dropBlur(text)
  return text
}

const applyStoredTrack = (content: string | Uint8Array, encrypted: boolean, requestId?: number): void => {
  resetCueState(lastCurrentTime)
  protectedTrackContent = encrypted
  if (typeof content === 'string') createTrackFromString(content)
  else createTrackFromBytes(content)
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

  lastCurrentTime = currentTime
  lastCurrentTimeReceivedAt = nowMs()

  if (onDemandRenderMode) {
    return
  }

  if (!rafId) {
    if (_isPaused) {
      renderLoop()
      return
    }

    if (nextIsRaf) {
      rafId = requestAnimationFrame(renderLoop)
    } else {
      renderLoop()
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
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    return
  }

  _isPaused = isPaused
  if (isPaused) {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  } else {
    lastCurrentTimeReceivedAt = nowMs()
    rafId = requestAnimationFrame(renderLoop)
  }
}

interface RenderTimes {
  WASMRenderTime?: number
  WASMBitmapDecodeTime?: number
  JSRenderTime?: number
  JSBitmapGenerationTime?: number
  bitmaps?: number
}

const flushQueuedRender = (): void => {
  if (renderInFlight || queuedRenders.length === 0) return

  if (queuedRenders.length > 1) {
    const dropped = queuedRenders.length - 1
    metrics.framesDropped += dropped
    const latest = queuedRenders[queuedRenders.length - 1]
    latest.force = queuedRenders.some((item) => item.force) ? 1 : latest.force
    queuedRenders.length = 0
    queuedRenders.push(latest)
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
      queuedRenders.length = 0
    } else {
      const lastQueued = queuedRenders[queuedRenders.length - 1]
      if (lastQueued && Math.abs(lastQueued.time - queuedItem.time) > 0.25) {
        queuedItem.force = queuedRenders.some((item) => item.force) ? 1 : queuedItem.force
        queuedRenders.length = 0
      }
    }

    if (queuedRenders.length >= MAX_QUEUED_RENDERS) {
      const dropped = queuedRenders.shift()
      if (dropped?.force) queuedItem.force = 1
      metrics.framesDropped++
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

  // Inside a known-empty window the output cannot change: skip the WASM call
  if (!force && emptyWindowFrom >= 0 && time >= emptyWindowFrom && time < emptyWindowUntil) {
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
  const headerView = rrcHeaderView!
  const changed = headerView[0]

  // Frame produced no images: ask how long renders can be skipped.
  if (headerView[1] === 0 && (emptyWindowFrom < 0 || time < emptyWindowFrom || time >= emptyWindowUntil)) {
    computeEmptyWindow(time)
    // computeEmptyWindow allocates, which can grow (and detach) the memory.
    refreshRrcViews()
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
  metrics.totalRenderTime += renderDuration
  metrics.maxRenderTime = Math.max(metrics.maxRenderTime, renderDuration)
  if (renderDuration > 0) {
    metrics.minRenderTime = Math.min(metrics.minRenderTime, renderDuration)
  }

  if (changed !== 0 || force) {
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

    const useAsyncBitmapPath = asyncRender && prepareId == null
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

        const pointer = meta[metaOffset + 4]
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

      for (let i = 0; i < written; ++i) {
        const metaOffset = i * RRC_IMG_STRIDE
        const item = getPooledItem(i)
        item.x = meta[metaOffset]
        item.y = meta[metaOffset + 1]
        item.w = meta[metaOffset + 2]
        item.h = meta[metaOffset + 3]
        item.image = meta[metaOffset + 4]

        if (copyTarget) {
          const imagePtr = item.image as number
          const byteLength = item.w * item.h * 4
          const copiedData = copyTarget.subarray(copyOffset, copyOffset + byteLength)
          copiedData.set(self.HEAPU8C.subarray(imagePtr, imagePtr + byteLength))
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
  render(time, force ? 1 : 0, undefined, renderEpoch, prepareId)
}

const renderLoop = (force?: boolean | number): void => {
  rafId = null
  render(getRenderClockTime(), force || consumeNextRenderForce())
  if (!_isPaused) {
    rafId = requestAnimationFrame(renderLoop)
  }
}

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
      const pixels =
        image.image instanceof Uint8ClampedArray
          ? image.image
          : self.HEAPU8C.subarray(image.image as number, (image.image as number) + byteLength)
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
      const isSharedHeap = typeof SharedArrayBuffer !== 'undefined' && self.HEAPU8C.buffer instanceof SharedArrayBuffer
      const colorMatrix = activeColorMatrix
      for (let i = 0; i < imageCount; i++) {
        const img = images[i]
        if (img.image) {
          const imgW = img.w
          const imgH = img.h

          const pointer = img.image as number
          const byteLength = imgW * imgH * 4
          const rawData = self.HEAPU8C.subarray(pointer, pointer + byteLength)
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

const requestAnimationFrame = self.requestAnimationFrame
  ? self.requestAnimationFrame.bind(self)
  : ((): ((func: () => void) => number) => {
      let nextRAF = 0
      return (func: () => void): number => {
        const now = nowMs()
        if (nextRAF === 0) {
          nextRAF = now + 1000 / targetFps
        } else {
          while (now + 2 >= nextRAF) {
            nextRAF += 1000 / targetFps
          }
        }
        const delay = Math.max(nextRAF - now, 0)
        return setTimeout(func, delay) as unknown as number
      }
    })()

const cancelAnimationFrame = self.cancelAnimationFrame ? self.cancelAnimationFrame.bind(self) : clearTimeout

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

  const _fetch = self.fetch
  const setWasmUrl = (wasmUrl: string): void => {
    if ((WebAssembly as any).instantiateStreaming) {
      self.fetch = (_: any) => _fetch(wasmUrl)
    }
  }

  const restoreFetch = (): void => {
    self.fetch = _fetch
  }

  const loadWasm = async (wasmUrl: string, glueUrl?: string): Promise<AkariSubModule> => {
    const jsGlueUrl = glueUrl || glueUrlFromWasmUrl(wasmUrl)
    const glue = (await import(/* @vite-ignore */ jsGlueUrl)) as {
      default: (opts?: Record<string, unknown>) => Promise<AkariSubModule>
    }
    const WASM = glue.default
    setWasmUrl(wasmUrl)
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
        wasm: !(WebAssembly as any).instantiateStreaming ? (read_(wasmUrl, true) as ArrayBuffer) : undefined
      })
    } finally {
      restoreFetch()
    }
  }

  const onWasmLoaded = async (Module: AkariSubModule): Promise<void> => {
    _Module = Module // Store module reference for FS access

    akariSubApi = {
      create: Module._akarisub_create,
      destroy: Module._akarisub_destroy,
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
          await createImageBitmap(testData, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }).catch(() => {
            asyncRenderOptions = false
            console.warn('[AkariSub] createImageBitmap options not supported (Safari?), rendering without options')
          })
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

    // Load fallback fonts asynchronously to avoid blocking worker thread
    // This is critical for mobile devices where sync XHR can cause timeouts
    const loadFallbackFontsAsync = async (): Promise<void> => {
      const fontPromises: Promise<void>[] = []

      for (const font of fallbackFonts) {
        const fontLower = font.trim().toLowerCase()
        const fontKey = fontLower.startsWith('@') ? fontLower.substring(1) : fontLower
        const source = availableFonts?.[fontKey]
        if (!source) continue
        const matches = lazyFonts
          ? matchFontSubsets(fontKey, source, neededFontScripts, undefined, loadedFontSubsets)
          : normalizeFontFamilySource(source)
              .map((subset, index) => ({
                family: fontKey,
                index,
                subset,
                identity: subsetIdentity(fontKey, index, subset)
              }))
              .filter((match) => !loadedFontSubsets.has(match.identity))
        for (const match of matches) {
          if (loadedFontSubsets.has(match.identity)) continue
          const src = match.subset.src
          if (typeof src === 'string') {
            const promise = readBoundedFontUrl(src)
              .then((fontData) => {
                const accepted = writeFontToFSImmediate(fontData, true)
                if (accepted) {
                  loadedFontSubsets.add(match.identity)
                  fontMap_[fontKey] = true
                  if (debug) console.log('[AkariSub] Loaded fallback font async:', fontKey)
                }
              })
              .catch((error) => {
                console.error('Failed to load fallback font:', fontKey, error)
              })
            fontPromises.push(promise)
          } else if (writeFontToFSImmediate(src, true)) {
            loadedFontSubsets.add(match.identity)
            fontMap_[fontKey] = true
          }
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
    if (wasmThreads) {
      requireApi().setBlendThreads?.(akariSubHandle, 4)
    }

    // Admission requires a live libass handle. Load fallback bytes only after
    // creation so rejected files are never retained in MEMFS or fontMap_.
    await loadFallbackFontsAsync()

    if (fallbackFonts.length > 0) {
      withCString(fallbackFonts.join(','), (fontsPtr) => {
        requireApi().setFallbackFonts(requireHandle(), fontsPtr)
      })
    }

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
      if (!subContent && typeof data.subUrl === 'string' && data.subUrl) {
        const loaded = await trackLifecycle.initialUrl(data.subUrl)
        subContent = loaded.content
        emittedPartialReady = loaded.emittedPartialReady
        fontsAlreadyScanned = !!loaded.fontsScanned
      }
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
    } else if (debug && (clampPos || dropAllBlur)) {
      console.warn('[AkariSub] Text rewrite options are skipped for protected binary subtitle content')
    }

    // Load attached/preloaded fonts before ready to avoid runtime font churn during first playback.
    let hasAttachedFonts = false
    const attachedFontPromises: Promise<void>[] = []

    for (const font of data.fonts || []) {
      if (typeof font === 'string') {
        const promise = readBoundedFontUrl(font)
          .then((fontData) => {
            const accepted = writeFontToFSImmediate(fontData, false)
            if (accepted) {
              hasAttachedFonts = true
              if (debug) console.log('[AkariSub] Loaded attached font async:', font)
            }
          })
          .catch((error) => {
            console.error('Failed to load attached font:', font, error)
          })
        attachedFontPromises.push(promise)
      } else {
        if (writeFontToFSImmediate(font, false)) hasAttachedFonts = true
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

    if (hasAttachedFonts) {
      if (debug) console.log('[AkariSub] Reloading fonts after writing attached fonts to FS')
      requireApi().reloadFonts(requireHandle())
      if (debug) console.log('[AkariSub] Font reload complete')
    }

    // Enable fontconfig only after startup fonts are in MEMFS (see AkariSub ctor).
    requireApi().setUseFontconfigProvider(requireHandle(), useFontconfigProvider ? 1 : 0)

    if (typeof subContent === 'string') {
      createTrackFromString(subContent)
    } else {
      try {
        createTrackFromBytes(toUint8Array(subContent))
      } finally {
        decryptedSubContent?.fill(0)
      }
    }
    syncTotalEventsMetric()
    rebuildCueTimes()
    firstTrackEventStartTime = getFirstEventStartTime()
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

    markNextRenderForced()

    postMessage({ target: 'ready' })
    postMessage({ target: 'verifyColorSpace', subtitleColorSpace })
  }

  const fallbackWasmUrl = typeof data.fallbackWasmUrl === 'string' ? data.fallbackWasmUrl : null
  const fallbackGlueUrl = typeof data.fallbackGlueUrl === 'string' ? data.fallbackGlueUrl : undefined

  loadWasm(data.wasmUrl, data.glueUrl)
    .catch((e) => {
      if (!fallbackWasmUrl) throw e
      console.warn('[AkariSub] Threaded WASM failed, falling back to single-thread:', e)
      wasmThreads = false
      return loadWasm(fallbackWasmUrl, fallbackGlueUrl)
    })
    .then(onWasmLoaded)
    .catch((e) => {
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
    try {
      const renderer = new RawASSImageWebGL2Renderer()
      if (renderer.init(canvas, self.width, self.height)) {
        bindRawAssGpuRenderer(renderer)
        if (debug) console.log('[AkariSub] Using worker WebGL2 raw ASS_Image renderer')
        return
      }
    } catch (error) {
      rawAssGpuRenderer = null
      if (debug) console.warn('[AkariSub] Worker WebGL2 raw ASS_Image renderer unavailable:', error)
    }
  }

  offCanvasCtx = canvas.getContext('2d', workerCanvas2dSettings())
  offCanvasDirtyRects.invalidate()
  // Plain offscreen rendering draws raw WASM image pointers through a reusable
  // buffer canvas. Create it regardless of asyncRender because the render path
  // deliberately disables per-image ImageBitmap creation for offscreenRender=true.
  bufferCanvas = new OffscreenCanvas(1, 1)
  bufferCtx = bufferCanvas.getContext('2d', workerCanvas2dSettings(true))
  offscreenRender = true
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
  // The color space may have changed while a WebGPU device was pending.
  renderer.setCanvasColorSpace(canvasColorSpace, hdrCanvas)
  rawAssGpuRenderer = renderer
  offCanvasCtx = null
  bufferCanvas = null
  bufferCtx = null
  offscreenRender = true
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
  if (akariSubHandle) requireApi().resizeCanvas(akariSubHandle, width, height, videoWidth, videoHeight)
  if (force) render(getRenderClockTime(), true)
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
  if (currentTime != null) setCurrentTime(currentTime)
  if (isPaused != null) setIsPaused(isPaused)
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
      reply({ ok: true, ...state() })
      return
  }
}

self.destroy = (): void => {
  stopWarmup()
  trackLifecycle.destroy()
  resetCueState(lastCurrentTime)
  firstTrackEventStartTime = null

  releaseRawAssGpuRenderer()
  transferBufferPool.clear()
  preparedScratch.clear()
  sabScratch.clear()
  preparedCanvas = null
  preparedCtx = null
  preparedCanvasClean = false
  preparedBufferCanvas = null
  preparedBufferCtx = null
  preparedPixelScratch = null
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
  metrics.totalEvents = 0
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
  rebuildCueTimes()
  markNextRenderForced()
}

self.getEvents = (): void => {
  const events: ASSEvent[] = []
  const api = requireApi()
  const count = api.getEventCount(requireHandle())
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
  rebuildCueTimes()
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
  requireApi().removeStyle(requireHandle(), index)
  markNextRenderForced()
}

self.styleOverride = (data: { style: Partial<ASSStyle> }): void => {
  const index = self.createStyle(data)
  if (typeof index === 'number' && index >= 0) {
    requireApi().styleOverrideIndex(requireHandle(), index)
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
  'preloadTrack'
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
