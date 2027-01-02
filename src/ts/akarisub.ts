import { GPURecovery, type GPUFrameSnapshot, type GPUCanvasFrameSnapshot } from './gpu-recovery'
import { Canvas2DDirtyRectTracker } from './canvas2d-dirty-rects'
import { PreparedPresentation, type PreparedFrame } from './prepared-presentation'
import type {
  AkariSubOptions,
  ASSEvent,
  ASSStyle,
  CueEvent,
  PerformanceStats,
  PerformanceWarning,
  PreloadedTrack,
  PreloadTrackSource,
  RenderEvent,
  RenderImage,
  RendererChangeEvent,
  RendererRecoveryReason,
  RendererType,
  RenderTimes,
  StreamingTrackOptions,
  VideoFrameCallbackMetadata,
  SubtitleColorSpace,
  WebYCbCrColorSpace,
  FrameTimeline,
  PresentVideoFrameOptions,
  VideoFrameLike
} from './types'
import type { EncryptedSubtitleContent } from './types'
import {
  MAX_STREAM_PENDING_BYTES,
  MAX_STREAM_PENDING_MESSAGES,
  assertEncryptedBudget,
  assertStreamingEventBatch,
  assertStreamingPacket,
  assertSubtitleBudget,
  resolveSubtitleLimit,
  streamingPayloadBytes
} from './subtitle-budget'
import { MAX_SUBTITLE_BYTES } from './asset-loader'
import { classifyPerformanceWarnings, parsePreloadTrackSource, resolveCueTracking, toLibassTimestampMs } from './cue-events'
import { FrameLookahead } from './frame-lookahead'
import { parseStreamingTrackOptions } from './streaming'
import { normalizeFontFamilySource } from './font-subsets'
import {
  computeCanvasSize,
  getVideoPosition,
  fixAlpha,
  getAlphaBug,
  getBitmapBug,
  testImageBugs,
  unpackEvents
} from './utils'
import {
  applyColorMatrixToRgba,
  canvas2dContextSettings,
  createSubtitleImageData,
  DEFAULT_VIDEO_COLOR_PROFILE,
  getColorMatrix3,
  getColorSpaceFilterUrl,
  IDENTITY_COLOR_MATRIX,
  isIdentityColorMatrix,
  profileFromVideoFrameColorSpace,
  selectCanvasColorSpace,
  supportsHdrCanvas,
  videoColorProfilesEqual,
  webYCbCrMap,
  type CanvasColorSpace,
  type ColorMatrix3,
  type VideoColorProfile
} from './color-space'
import { selectWasmBinary } from './wasm-capabilities'
import { WebGPURenderer, isWebGPUSupported } from './webgpu-renderer'
import { WebGL2Renderer, isWebGL2Supported } from './webgl2-renderer'
import {
  compensatedMediaTime,
  estimateRefreshIntervalMs,
  isStalePresentation,
  normalizeFrameTimeline,
  predictFrameDisplayTimeMs,
  presentedFrameIndex,
  presentationLeadSeconds,
  resolvePresentationMediaTime,
  snapToSubtitleTimeline,
  subtitleTimeForFrame,
  updateTimingCompensation
} from './timing'
import { isVideoFrameLike, videoFrameCallbackMetadata } from './video-frame'
import { getDefaultFontUrl, getMtWasmGlueUrl, getMtWasmUrl, getWasmGlueUrl, getWasmUrl } from './wasm'

interface VideoFrameClock {
  currentTime: number
  paused: boolean
  rate: number
  width: number
  height: number
}

type AnyGPURenderer = WebGPURenderer | WebGL2Renderer

interface DemandMetadata {
  mediaTime: number
  width: number
  height: number
  expectedDisplayTime?: number
  force?: boolean
  presentationId?: number
  preparedPresentationAttempted?: boolean
}

interface DemandTiming {
  dispatchedAt: number
  renderEpoch: number
  frameIndex?: number
}

interface PrepareRequest {
  index: number
  renderEpoch: number
  dispatchedAt?: number
  presentation?: DemandMetadata
}

interface DeferredReadyEvent {
  type: 'ready' | 'trackReady'
  requestId?: number
}

interface PendingGPURender {
  images: RenderImage[]
  asyncRender: boolean
  preblended?: boolean
  colorConverted?: boolean
  recyclableBuffer?: boolean
  times: RenderTimes
  width: number
  height: number
  colorSpace: SubtitleColorSpace
  requestId?: number
  renderEpoch?: number
  presentationId?: number
  untilMs?: number
  renderTimeMs?: number
}

const DEFAULT_RENDER_AHEAD = 0

/**
 * Main-thread record of a canvas whose storage now belongs to the worker. A
 * transferred OffscreenCanvas is detached: resizing it throws and its size
 * reads as zero, so the worker resizes the real canvas from `canvas` messages.
 */
interface CanvasSize {
  width: number
  height: number
}

interface ComputedResizeLayout {
  width: number
  height: number
  top: number
  left: number
  cssWidth: string | null
  cssHeight: string | null
  storageWidth: number
  storageHeight: number
}

interface WorkerCanvasState {
  width: number
  height: number
  storageWidth: number
  storageHeight: number
}

const transferredCanvasSize = (canvas: OffscreenCanvas): CanvasSize => ({ width: canvas.width, height: canvas.height })

const waitForWorkerReady = (loaded: Promise<void>, destroyedSignal: Promise<void>): Promise<boolean> =>
  Promise.race([loaded.then(() => true), destroyedSignal.then(() => false)])

// Firefox can composite a scheduled opacity swap with the old stage already
// hidden and the new one not yet shown, blanking subtitles for a refresh or
// two. Only Gecko UAs carry `rv:<version>) Gecko/`; Blink and WebKit say
// "like Gecko".
const isLikelyGecko = (): boolean =>
  typeof navigator !== 'undefined' && /\brv:[\d.]+\) Gecko\/\d/.test(navigator.userAgent || '')

const isLikelyWebKit = (): boolean => {
  if (typeof navigator === 'undefined') return false

  const userAgent = navigator.userAgent || ''
  const vendor = navigator.vendor || ''
  const isIOSWebKit = /\b(iPhone|iPad|iPod)\b/i.test(userAgent)

  if (!/AppleWebKit/i.test(userAgent)) return false
  if (isIOSWebKit) return true

  if (/\b(Chrome|Chromium|Edg|OPR|SamsungBrowser|Firefox)\b/i.test(userAgent)) {
    return false
  }

  return vendor.includes('Apple')
}

/**
 * AkariSub - JavaScript ASS/SSA Subtitle Renderer
 *
 * Renders ASS/SSA subtitles on an HTML5 video element using libass compiled to WebAssembly.
 *
 * @example
 * ```typescript
 * const renderer = new AkariSub({
 *   video: document.querySelector('video'),
 *   subUrl: '/subtitles/example.ass'
 * });
 *
 * // Later, cleanup
 * renderer.destroy();
 * ```
 */
export default class AkariSub extends EventTarget {
  private static readonly MAX_PENDING_DEMANDS = 3
  private static readonly MAX_FONT_BYTES = 32 * 1024 * 1024
  private static readonly REFRESH_SAMPLE_TARGET = 48
  private static readonly MAX_REFRESH_SAMPLING_TICKS = 96
  private static readonly PREFETCH_SUSPEND_RATIO = 0.9
  private static readonly PREFETCH_RESUME_RATIO = 0.65
  private static readonly PREFETCH_SUSPEND_STREAK = 2
  private static readonly PREFETCH_RESUME_STREAK = 6
  private static readonly RESIZE_DEBOUNCE_MS = 64
  private static readonly RESIZE_MAX_WAIT_MS = 200

  private _loaded: Promise<void>
  private _init!: () => void
  private _destroyedSignal: Promise<void>
  private _resolveDestroyed!: () => void
  private _pendingWorkerRejectors = new Set<(error: Error) => void>()
  private _pendingTrackReadyWaiters = new Map<number, (error: Error) => void>()
  private _onDemandRender: boolean
  private _offscreenRender: boolean
  private _video?: HTMLVideoElement
  private _videoFrameClock: VideoFrameClock | null = null
  private _videoWidth: number = 0
  private _videoHeight: number = 0
  private _videoColorSpace: WebYCbCrColorSpace | null = null
  private _videoColorProfile: VideoColorProfile = { ...DEFAULT_VIDEO_COLOR_PROFILE }
  private _lastSubtitleColorSpace: SubtitleColorSpace = null
  private _canvasColorSpaceOverride: CanvasColorSpace | 'auto'
  private _hdrOverride: boolean | 'auto'
  private _appliedCanvasColorSpace: CanvasColorSpace = 'srgb'
  private _appliedHdr = false
  private _wasmSimd = false
  private _wasmThreads = false
  private _canvas!: HTMLCanvasElement
  private _canvasParent?: HTMLDivElement
  private _bufferCanvas: HTMLCanvasElement | OffscreenCanvas
  private _bufferCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
  private _canvasctrl!: HTMLCanvasElement | OffscreenCanvas | CanvasSize
  private _pendingOffscreenCanvas: OffscreenCanvas | null = null
  private _ctx: CanvasRenderingContext2D | false | null = null
  private _dirtyRects?: Canvas2DDirtyRectTracker
  private _playstate: boolean = true
  private _destroyed: boolean = false
  private _workerReady: boolean = false
  private _frameBufferReadyEvent: DeferredReadyEvent | null = null
  private _ro?: ResizeObserver
  private _resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null
  private _pendingObservedResize: boolean = false
  private _pendingResizeReady: boolean = false
  private _resizeBurstStartedAt: number | null = null
  private _lastObservedResizeCommitAt: number = -Infinity
  private _lastWorkerCanvas: WorkerCanvasState | null = null
  private _worker: Worker
  private _pendingDemandTimes: DemandMetadata[] = []
  private _demandTimings = new Map<number, DemandTiming>()
  private _adaptiveTiming: boolean
  private _frameTimeline: (Float64Array & { mediaTimeOrigin?: number; subtitleTimeOffset?: number }) | null
  private _presentationOwner?: PreparedPresentation
  private get _presentation(): PreparedPresentation {
    return this._presentationOwner ??= new PreparedPresentation(
      {
        canvas: () => this._canvas,
        release: stage => this._releaseStage(stage),
        committed: frame => {
          if (!this._gpuRenderer || !frame.stage) return
          this._gpuRecovery.commit({
            stage: frame.stage,
            width: frame.width,
            height: frame.height,
            sequence: this._gpuRecovery.sequence(),
            colorManaged: frame.gpuStage === true
          })
        },
        refreshInterval: () => estimateRefreshIntervalMs(this._refreshSamples ?? []),
        now: () => performance.now(),
        documentTime: () => Number(document.timeline?.currentTime)
      },
      !isLikelyGecko()
    )
  }
  private _predictedDisplayTimes = new Map<number, number>()
  private _displayClockOffsets: number[] = []
  private _displayGridAnchorMs?: number
  private _lastClockMediaTime?: number
  private _lastClockPlaybackRate?: number
  private _lastPresentedFrameIndex?: number
  private _refreshSamples: number[] = []
  private _refreshRafHandle: number | null = null
  private _refreshRafGeneration: number = 0
  private _refreshListenersAttached: boolean = false
  private _lastRefreshRafTime?: number
  private _prepareQueue: number[] = []
  private _prepareRequests = new Map<number, PrepareRequest>()
  private _lastRvfcMediaTime: number | null = null
  private _nextPrepareId: number = 1
  private _prepareForce: boolean = true
  private _prepareDirtiedBaseline: boolean = false
  private _prepareFailureEpoch: number = -1
  private _prefetchSuspended: boolean = false
  private _slowRenderStreak: number = 0
  private _fastRenderStreak: number = 0
  private _consecutiveObsoleteFallbacks: number = 0
  private _lastPaintedEpoch: number = -1
  private _lastPaintedFrameIndex?: number
  private _lastSyncedPaused?: boolean
  private _lastSyncedMediaTime?: number
  private _lastSyncedPlaybackRate?: number
  private _timingCompensationSeconds: number = 0
  private _rvfcHandle: number | null = null
  private _rvfcGeneration: number = 0
  private _colorSpaceRvfcHandle: number | null = null
  private _colorSpaceRvfcGeneration: number = 0
  private _renderEpoch: number = 0
  private _nextDemandId: number = 1
  private _nextPresentationId: number = 1
  private _latestPresentationId: number = 0
  private _nextFontRequestId: number = 1
  private readonly _isLikelyWebKit: boolean

  private _boundResize: () => void
  private _boundTimeUpdate: (e: Event) => void
  private _boundSetRate: () => void
  private _boundUpdateColorSpace: () => void
  private _boundVisibilityChange: () => void
  private _boundWindowResize: () => void

  private _gpuRenderer: AnyGPURenderer | null = null
  private _gpuInitPending: boolean = false
  private _pendingGPURender: PendingGPURender | null = null
  private _rendererType: RendererType = 'canvas2d'
  private _rawAssImageGpu: boolean = false
  private _workerRawAssGpuActive: boolean | null = null
  private _lastWorkerColorMatrix: ColorMatrix3 | null = null
  private _gpuRecoveryOwner?: GPURecovery
  private get _gpuRecovery(): GPURecovery {
    return this._gpuRecoveryOwner ??= new GPURecovery({
      current: () => this._gpuRenderer,
      use: renderer => { this._gpuRenderer = renderer },
      begin: reason => {
        this._emitPerformanceWarning({ kind: 'renderer-recovery', reason, rendererType: this._rendererType })
        this._renderEpoch++
        this._pendingDemandTimes.length = 0
        this._demandTimings.clear()
        this._materializeGPUSnapshot(this._gpuRecovery.snapshot)
        this._clearPreparedFrames(false)
        this._clearWebGPUStagePool()
        this._prepareForce = true
        this._showGPURecoveryFrame()
      },
      replay: async renderer => {
        this._applyGpuColorManagement()
        await this._restoreRetainedGPUFrame(renderer)
      },
      recovered: reason => {
        this._activateBaseCanvas(this._currentExactFrameIndex())
        this._setRendererType(this._rendererType, reason)
        this._hideGPURecoveryFrame()
        this._prepareForce = true
        this._syncVideoClock()
      },
      fallback: (reason, error) => {
        console.warn(`[AkariSub] GPU recovery failed after ${reason}; falling back to Canvas2D.`, error)
        this._adoptGPURecoveryCanvas()
        this._setRendererType('canvas2d', reason)
        this._notifyCanvas2dFallback()
        this._prepareForce = true
        this._syncVideoClock()
      },
      discard: snapshot => this._discardGPUSnapshot(snapshot)
    })
  }
  private _recoveryCanvas: HTMLCanvasElement | null = null
  private _recoveryCtx: CanvasRenderingContext2D | null = null
  private _gpuSnapshotPool: HTMLCanvasElement[] = []
  private _bitmapStagePool: Array<{ canvas: HTMLCanvasElement; ctx: ImageBitmapRenderingContext }> = []
  private _webgpuStagePool: HTMLCanvasElement[] = []
  private _2dStagePool: HTMLCanvasElement[] = []
  private _stageKinds = new WeakMap<HTMLCanvasElement, 'bitmaprenderer' | 'webgpu' | '2d'>()
  private _bitmapStageContexts = new WeakMap<HTMLCanvasElement, ImageBitmapRenderingContext>()
  private _onCanvasFallback?: () => void
  private _onCueEnter?: (cue: CueEvent) => void
  private _onCueExit?: (cue: CueEvent) => void
  private _onRender?: (event: RenderEvent) => void
  private _onRendererChange?: (event: RendererChangeEvent) => void
  private _onPerformanceWarning?: (warning: PerformanceWarning) => void
  private _preloadedTrackId: number | null = null
  private _nextTrackRequestId = 1
  private _maxSubtitleBytes = MAX_SUBTITLE_BYTES
  private _localFontIndex: Promise<Map<string, any>> | null = null
  private _lookahead: FrameLookahead<PendingGPURender> | null = null
  /** @internal */
  private _lookaheadRequestId = -1
  /** Frame that came up before the worker was done with it. @internal */
  private _lookaheadWanted: DemandMetadata | null = null
  /** @internal */
  private _demandMediaTime: { requestId: number; mediaTime: number; sentAt: number } | null = null
  /** @internal */
  private _cueTracking = true
  /** @internal */
  private _pendingCreatedEvents: Partial<ASSEvent>[] = []
  /** @internal */
  private _editSyncPending = false
  /** @internal */
  private _pendingStreamingSizes: number[] = []
  private _pendingStreamingBytes = 0

  private _lastRenderWidth: number = 0
  private _lastRenderHeight: number = 0
  private _gpuBitmapImages: Array<{ image: ImageBitmap; x: number; y: number }> = []

  private _timeOffset!: number
  private _debug!: boolean
  /** Extra scale applied to the subtitle canvas before height limits. */
  public prescaleFactor: number
  /** Maximum canvas height that still receives `prescaleFactor`. */
  public prescaleHeightLimit: number
  /** Hard cap on render height; `0` means unlimited. */
  public maxRenderHeight: number
  /** True while the worker is rendering a demand frame. */
  public busy: boolean = false
  /** Extra seconds of subtitle lookahead on top of adaptive timing. */
  public renderAhead: number
  /** Exact timeline frames to prepare ahead of the playhead. */
  public framePrefetch: number

  /**
   * Create a renderer and start loading the WASM worker.
   *
   * @param options Video or canvas target plus optional fonts and track.
   */
  constructor(options: AkariSubOptions) {
    super()

    this._destroyedSignal = new Promise((resolve) => {
      this._resolveDestroyed = resolve
    })

    if (!globalThis.Worker) {
      throw this.destroy(new Error('Worker not supported'))
    }
    if (!options) {
      throw this.destroy(new Error('No options provided'))
    }

    this._maxSubtitleBytes = resolveSubtitleLimit(options.maxSubtitleBytes)
    if (options.subContent) assertSubtitleBudget(options.subContent, this._maxSubtitleBytes)
    if (options.encryptedSubContent) assertEncryptedBudget(options.encryptedSubContent, this._maxSubtitleBytes)

    for (const [index, font] of (options.fonts ?? []).entries()) {
      if (typeof font !== 'string' && font.byteLength > AkariSub.MAX_FONT_BYTES) {
        throw new Error(`Font ${index + 1} exceeds the 32 MiB per-font limit`)
      }
    }
    for (const [name, font] of Object.entries(options.availableFonts ?? {})) {
      for (const subset of normalizeFontFamilySource(font)) {
        if (typeof subset.src !== 'string' && subset.src.byteLength > AkariSub.MAX_FONT_BYTES) {
          throw new Error(`Font ${name} exceeds the 32 MiB per-font limit`)
        }
      }
    }

    this._loaded = new Promise((resolve) => {
      this._init = resolve
    })

    this._isLikelyWebKit = isLikelyWebKit()
    this._canvasColorSpaceOverride = options.canvasColorSpace ?? 'auto'
    this._hdrOverride = options.hdr ?? 'auto'
    this._videoColorProfile = {
      ...DEFAULT_VIDEO_COLOR_PROFILE,
      canvasColorSpace: selectCanvasColorSpace('unknown', this._hdrOverride === true, this._canvasColorSpaceOverride),
      hdr: this._hdrOverride === true
    }
    this._appliedCanvasColorSpace = this._videoColorProfile.canvasColorSpace
    this._appliedHdr = this._shouldUseHdr()

    const test = AkariSub._test()

    const hasRVFC = typeof HTMLVideoElement !== 'undefined' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype
    const wantsOnDemand = options.onDemandRender ?? true
    this._onDemandRender = wantsOnDemand && (hasRVFC || (options.video == null && options.onDemandRender === true))
    this._adaptiveTiming = options.adaptiveTiming ?? true
    this._frameTimeline = options.frameTimeline ? normalizeFrameTimeline(options.frameTimeline) : null

    this._onCanvasFallback = options.onCanvasFallback
    this._onCueEnter = options.onCueEnter
    this._onCueExit = options.onCueExit
    this._onRender = options.onRender
    this._onRendererChange = options.onRendererChange
    this._onPerformanceWarning = options.onPerformanceWarning

    const isCustomCanvas = !!options.canvas
    const rawAssImageGpu = options.rawAssImageGpu ?? false
    const wantsOffscreenRender = options.offscreenRender ?? !isCustomCanvas
    const canTransferOffscreen = 'transferControlToOffscreen' in HTMLCanvasElement.prototype
    const wantsVideoRawAssGpu =
      !isCustomCanvas && rawAssImageGpu && canTransferOffscreen && wantsOffscreenRender && !this._frameTimeline
    const canUseGPURenderer =
      !this._isLikelyWebKit && !isCustomCanvas && !wantsVideoRawAssGpu && (isWebGPUSupported() || isWebGL2Supported())
    const shouldUseAsyncRender =
      typeof createImageBitmap !== 'undefined' &&
      (options.asyncRender ?? (!this._isLikelyWebKit && !canUseGPURenderer && !wantsVideoRawAssGpu))

    // Keep caller-owned canvases on the main thread by default. Worker-side raw
    // ASS composition remains opt-in; when requested on <video> (without
    // frameTimeline), transfer the overlay OffscreenCanvas to the worker GPU
    // instead of initializing a main-thread GPU renderer.
    this._offscreenRender = canTransferOffscreen && !canUseGPURenderer && wantsOffscreenRender
    this._rawAssImageGpu = rawAssImageGpu && this._offscreenRender

    this._timeOffset = options.timeOffset || 0
    this._video = options.video
    this._canvas = options.canvas!

    if (this._video && !this._canvas) {
      this._canvasParent = document.createElement('div')
      this._canvasParent.className = 'AkariSub'
      this._canvasParent.style.position = 'relative'
      this._canvasParent.style.zIndex = '1'
      this._canvasParent.style.isolation = 'isolate'
      this._canvasParent.style.pointerEvents = 'none'
      this._canvas = this._createCanvas()
      this._video.insertAdjacentElement('afterend', this._canvasParent)
    } else if (!this._canvas) {
      throw this.destroy(new Error("Don't know where to render: you should give video or canvas in options."))
    }

    this._startRefreshSampling()

    const buffer = this._createBufferCanvas()
    if (!buffer) throw this.destroy(new Error('Canvas rendering not supported'))
    this._bufferCanvas = buffer.canvas
    this._bufferCtx = buffer.ctx

    if (canUseGPURenderer) {
      this._gpuInitPending = true
      void this._initGPURenderer()
    } else if (!this._offscreenRender && (this._video || this._canvasColorSpaceOverride !== 'auto')) {
      this._ensureMainThreadCanvas2d()
    }

    if (this._offscreenRender) {
      const offscreenCanvas = (
        this._canvas as HTMLCanvasElement & { transferControlToOffscreen(): OffscreenCanvas }
      ).transferControlToOffscreen()
      this._canvasctrl = offscreenCanvas
      this._pendingOffscreenCanvas = offscreenCanvas
    } else {
      this._canvasctrl = this._canvas
    }

    this.debug = !!options.debug
    this.prescaleFactor = options.prescaleFactor || 1.0
    this.prescaleHeightLimit = options.prescaleHeightLimit || 1080
    this.maxRenderHeight = options.maxRenderHeight || 0
    this.renderAhead = options.renderAhead ?? DEFAULT_RENDER_AHEAD
    this.framePrefetch = Math.max(0, Math.min(24, Math.floor(options.framePrefetch ?? 2)))

    this._boundResize = () => this.resize()
    this._boundTimeUpdate = (event) => this._syncVideoClock(event)
    this._boundSetRate = () => this._syncVideoClock(new Event('ratechange'))
    this._boundUpdateColorSpace = this._updateColorSpace.bind(this)
    this._boundVisibilityChange = () => {
      if (this._destroyed) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this._stopRefreshSampling()
      } else {
        this._startRefreshSampling(true)
      }
    }
    this._boundWindowResize = () => {
      if (this._destroyed || !this._frameTimeline) return
      this._startRefreshSampling(true)
    }
    if (this._frameTimeline) {
      this._attachRefreshListeners()
    }

    if (this._video) {
      this.setVideo(this._video)
    }

    if (this._onDemandRender) {
      this.busy = false
      this._pendingDemandTimes.length = 0
    }

    this._cueTracking = resolveCueTracking(options.cueTracking)
    if (
      (options.frameLookahead ?? true) &&
      this._onDemandRender &&
      this._video &&
      !this._frameTimeline &&
      !this._offscreenRender
    ) {
      this._lookahead = new FrameLookahead(
        (mediaTime) => toLibassTimestampMs(mediaTime + this.timeOffset),
        (frame) => this._discardRender(frame)
      )
    }

    this._worker = options.workerUrl
      ? new Worker(options.workerUrl, { type: 'module' })
      : new Worker(new URL('./worker.js', import.meta.url), { type: 'module' })
    this._worker.onmessage = (e) => this._onmessage(e)
    this._worker.onerror = (e) => this._error(e)

    test
      .then(() => {
        if (this._destroyed) return

        const wasmUrl = options.wasmUrl ?? getWasmUrl()
        const glueUrl = options.glueUrl ?? getWasmGlueUrl()
        const mtWasmUrl = options.mtWasmUrl ?? getMtWasmUrl()
        const mtGlueUrl = options.mtGlueUrl ?? (options.mtWasmUrl ? undefined : getMtWasmGlueUrl())
        const wasmBinary = selectWasmBinary({
          wasmUrl,
          glueUrl,
          modernWasmUrl: options.modernWasmUrl,
          modernGlueUrl: options.modernGlueUrl,
          mtWasmUrl,
          mtGlueUrl
        })
        this._wasmSimd = wasmBinary.simd
        this._wasmThreads = wasmBinary.threads
        const fallbackBinary = wasmBinary.threads
          ? selectWasmBinary({
              wasmUrl,
              glueUrl,
              modernWasmUrl: options.modernWasmUrl,
              modernGlueUrl: options.modernGlueUrl
            })
          : null

        const initialTime = (this._video?.currentTime ?? 0) + this.timeOffset
        const initialPlaybackRate = this._videoPlaybackRateForWorker()
        const initMessage = {
          target: 'init',
          wasmUrl: wasmBinary.wasmUrl,
          glueUrl: wasmBinary.glueUrl,
          fallbackWasmUrl:
            fallbackBinary && fallbackBinary.wasmUrl !== wasmBinary.wasmUrl ? fallbackBinary.wasmUrl : undefined,
          fallbackGlueUrl:
            fallbackBinary && fallbackBinary.wasmUrl !== wasmBinary.wasmUrl ? fallbackBinary.glueUrl : undefined,
          canvasColorSpace: this._videoColorProfile.canvasColorSpace,
          hdr: this._shouldUseHdr(),
          videoColorSpace: this._videoColorProfile.matrix ?? this._videoColorSpace,
          applyColorMatrixInWorker: this._shouldApplyColorMatrixInWorker(),
          wasmSimd: wasmBinary.simd,
          wasmThreads: wasmBinary.threads,
          asyncRender: shouldUseAsyncRender,
          fullTrackWarmup: options.fullTrackWarmup ?? false,
          blockingFullTrackWarmup: options.blockingFullTrackWarmup ?? false,
          fullTrackWarmupStep: options.fullTrackWarmupStep ?? 1,
          adaptiveBlendLayouts: options.adaptiveBlendLayouts ?? true,
          cueTracking: resolveCueTracking(options.cueTracking),
          rawAssImageGpu,
          rawAssImageAtlas: options.rawAssImageAtlas ?? true,
          rawAssImageWebGPU: options.rawAssImageWebGPU ?? false,
          onDemandRender: this._onDemandRender,
          initialTime,
          initialIsPaused: this._isVideoPausedForWorker(),
          initialPlaybackRate,
          initialTimeSnapshotAtMs: Date.now(),
          width: this._canvasctrl.width || 0,
          height: this._canvasctrl.height || 0,
          blendMode: options.blendMode ?? 'wasm',
          subUrl: options.subUrl,
          subContent: options.subContent || null,
          encryptedSubContent: options.encryptedSubContent || null,
          fonts: options.fonts || [],
          availableFonts: options.availableFonts || { 'liberation sans': getDefaultFontUrl() },
          fallbackFonts: options.fallbackFonts || ['liberation sans'],
          lazyFonts: options.lazyFonts !== false,
          debug: this.debug,
          targetFps: options.targetFps || 24,
          renderAhead: this.renderAhead,
          adaptiveTiming: this._adaptiveTiming,
          frameTimelineMode: this._frameTimeline != null && this.framePrefetch > 0,
          dropAllAnimations: options.dropAllAnimations,
          dropAllBlur: options.dropAllBlur,
          clampPos: options.clampPos,
          libassMemoryLimit: options.libassMemoryLimit ?? 64,
          libassGlyphLimit: options.libassGlyphLimit ?? 2048,
          useLocalFonts: typeof (globalThis as any).queryLocalFonts !== 'undefined' && (options.useLocalFonts ?? true),
          maxSubtitleBytes: this._maxSubtitleBytes,
          useFontconfigProvider: options.useFontconfigProvider ?? true,
          hasBitmapBug: getBitmapBug()
        }

        this._worker.postMessage(
          initMessage,
          AkariSub._getSubtitleTransfers(options.subContent, options.encryptedSubContent)
        )

        if (this._offscreenRender && this._pendingOffscreenCanvas) {
          const offscreenCanvas = this._pendingOffscreenCanvas
          this._pendingOffscreenCanvas = null
          const size = transferredCanvasSize(offscreenCanvas)
          // Post this immediately after init, before the worker can emit ready and
          // trigger an on-demand render. sendMessage() waits for ready and races
          // the first render, leaving offscreenRender=true with no canvas bound.
          this._worker.postMessage(
            {
              target: 'offscreenCanvas',
              rawAssImageGpu,
              rawAssImageWebGPU: options.rawAssImageWebGPU ?? false,
              canvasColorSpace: this._videoColorProfile.canvasColorSpace,
              hdr: this._shouldUseHdr(),
              transferable: [offscreenCanvas]
            },
            [offscreenCanvas]
          )
          this._canvasctrl = size
        }
      })
      .catch((error) => {
        if (!this._destroyed) {
          this.destroy(error instanceof Error ? error : new Error(String(error)))
        }
      })
  }

  /** @internal */
  private static async _test(): Promise<void> {
    await testImageBugs()
  }

  /** @internal */
  private static _getSubtitleTransfers(
    subContent?: string | Uint8Array | ArrayBuffer,
    encryptedSubContent?: EncryptedSubtitleContent
  ): Transferable[] {
    const transfers: Transferable[] = []
    const seen = new Set<Transferable>()
    const add = (value: unknown): void => {
      if (value instanceof ArrayBuffer && !seen.has(value)) {
        seen.add(value)
        transfers.push(value)
      }
    }

    if (subContent instanceof ArrayBuffer) {
      add(subContent)
    }

    if (encryptedSubContent?.encrypted) {
      add(encryptedSubContent.encrypted)
    }

    for (const chunk of encryptedSubContent?.encryptedChunks || []) {
      add(chunk)
    }

    return transfers
  }

  /** @internal */
  private _clearPendingGPURender(): void {
    const pending = this._pendingGPURender
    if (!pending) return
    this._pendingGPURender = null
    this._closeRenderImages(pending.images)
    if (pending.recyclableBuffer) this._recycleRenderBuffers(pending.images)
  }

  /** @internal */
  private _flushPendingGPURender(): void {
    const pending = this._pendingGPURender
    if (!pending) return
    this._pendingGPURender = null
    if (this._destroyed) {
      this._closeRenderImages(pending.images)
      return
    }
    this._render(pending, true)
  }

  /** @internal */
  private _notifyCanvas2dFallback(): void {
    void this.sendMessage('setAsyncRender', { value: false })
    void this.sendMessage('getColorSpace', {
      videoColorSpace: this._videoColorProfile?.matrix ?? this._videoColorSpace,
      applyColorMatrixInWorker: true
    })
    this._onCanvasFallback?.()
  }

  /** @internal */
  private async _initGPURenderer(): Promise<void> {
    this._gpuInitPending = true
    try {
      const candidates: Array<{
        supported: () => boolean
        create: () => AnyGPURenderer
        type: 'webgpu' | 'webgl2'
        label: string
        lostMessage: string
        nextLabel: string
      }> = [
        {
          supported: isWebGPUSupported,
          create: () => new WebGPURenderer(),
          type: 'webgpu',
          label: 'WebGPU',
          lostMessage: 'WebGPU device was lost during initialization',
          nextLabel: 'trying WebGL2'
        },
        {
          supported: isWebGL2Supported,
          create: () => new WebGL2Renderer(),
          type: 'webgl2',
          label: 'WebGL2',
          lostMessage: 'WebGL2 context was lost during initialization',
          nextLabel: 'falling back to Canvas2D'
        }
      ]

      for (const candidate of candidates) {
        if (!candidate.supported()) continue
        const renderer = candidate.create()
        this._bindGPURecovery(renderer)
        let canvasTouched = false
        try {
          await renderer.init()
          if (!this._canvas || this._destroyed) {
            renderer.destroy()
            return
          }
          canvasTouched = true
          await renderer.setCanvas(
            this._canvas,
            Math.max(1, this._canvas.width || 1),
            Math.max(1, this._canvas.height || 1)
          )
          if (!renderer.initialized) throw new Error(candidate.lostMessage)
          if (this._destroyed) {
            renderer.destroy()
            return
          }
          this._gpuRenderer = renderer
          this._setRendererType(candidate.type)
          this._applyGpuColorManagement()
          console.log(`[AkariSub] Using ${candidate.label} renderer`)
          return
        } catch (error) {
          renderer.destroy()
          if (canvasTouched && !this._destroyed) this._replaceOwnedOverlayCanvas('none')
          console.warn(`[AkariSub] ${candidate.label} init failed, ${candidate.nextLabel}:`, error)
        }
      }

      if (this._destroyed) return
      this._setRendererType('canvas2d')
      if (!this._offscreenRender && !this._ctx && this._canvas) {
        this._ctx = this._canvas.getContext('2d', this._canvas2dSettings())
      }
      this._notifyCanvas2dFallback()
    } finally {
      this._gpuInitPending = false
      this._flushPendingGPURender()
    }
  }

  /** @internal */
  private _bindGPURecovery(renderer: AnyGPURenderer): void {
    if (renderer instanceof WebGPURenderer) {
      renderer.onDeviceLost = () => {
        void this._recoverWebGPU(renderer)
      }
      return
    }

    renderer.onContextLost = () => this._gpuRecovery.waitForRestore(renderer)
    renderer.onContextRestored = (error) => {
      if (error) {
        this._gpuRecovery.fail(renderer, error)
      } else {
        void this._gpuRecovery.restore(renderer)
      }
    }
  }

  /** @internal */
  private async _recoverWebGPU(renderer: WebGPURenderer): Promise<void> {
    await this._gpuRecovery.replace(renderer, () => {
      const replacement = new WebGPURenderer()
      this._bindGPURecovery(replacement)
      return replacement
    }, async (replacement, isCurrent) => {
      const gpu = replacement as WebGPURenderer
      await gpu.init()
      if (!isCurrent()) return
      if (!this._canvas) throw new Error('Subtitle canvas is unavailable during GPU recovery')
      await gpu.setCanvas(
        this._canvas,
        Math.max(1, this._canvas.width || this._lastRenderWidth || 1),
        Math.max(1, this._canvas.height || this._lastRenderHeight || 1)
      )
      if (!gpu.initialized) throw new Error('Replacement WebGPU device was lost during initialization')
    })
  }

  /** Active compositor: WebGPU, WebGL2, or Canvas2D. */
  get rendererType(): RendererType {
    return this._rendererType
  }

  /** @deprecated Use rendererType === 'webgpu' */
  get isUsingWebGPU(): boolean {
    return this._rendererType === 'webgpu'
  }

  /** True when WebGPU or WebGL2 is compositing bitmaps or raw ASS masks. */
  get isUsingGPURenderer(): boolean {
    return this._gpuRenderer !== null || this._workerRawAssGpuActive === true
  }

  /** @internal */
  private _usesWorkerRawAssGpu(): boolean {
    if (this._workerRawAssGpuActive === true) return true
    if (this._workerRawAssGpuActive === false) return false
    return Boolean(this._rawAssImageGpu && this._offscreenRender && !this._ctx)
  }

  /** @internal */
  private _workerRenderer(data: { renderer: RendererType }): void {
    if (this._destroyed || this._gpuRenderer) return
    const next = data.renderer
    const isGpu = next === 'webgpu' || next === 'webgl2'
    this._workerRawAssGpuActive = isGpu
    this._setRendererType(next)
    if (isGpu) {
      this._applyGpuColorManagement()
    } else if (this._requiresCanvasColorConversion()) {
      this._verifyColorSpace({ subtitleColorSpace: this._lastSubtitleColorSpace })
    }
  }

  /** @internal */
  private _setRendererType(next: RendererType, reason?: RendererRecoveryReason): void {
    const previous = this._rendererType
    if ((previous === next && reason == null) || this._destroyed) return
    this._rendererType = next
    const event: RendererChangeEvent = reason
      ? { rendererType: next, previous, reason }
      : { rendererType: next, previous }
    this._onRendererChange?.(event)
    this.dispatchEvent(new CustomEvent('rendererChange', { detail: event }))
  }

  /** @internal */
  private _snapshotCanvas(width: number, height: number): HTMLCanvasElement | null {
    if (!this._gpuSnapshotPool || typeof document === 'undefined' || width <= 0 || height <= 0) return null
    try {
      const canvas = this._gpuSnapshotPool.pop() ?? document.createElement('canvas')
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      return canvas
    } catch {
      return null
    }
  }

  /** @internal */
  private _snapshotRenderImages(
    images: RenderImage[],
    width: number,
    height: number,
    options: { sequence?: number; recyclableBuffer?: boolean; ownsBitmaps?: boolean } = {}
  ): GPUFrameSnapshot | null {
    if (!this._gpuSnapshotPool) return null
    const sequence = options.sequence ?? this._gpuRecovery.sequence()
    const canRetainDirect = images.every(
      (image) =>
        image.image instanceof ArrayBuffer ||
        image.image instanceof Uint8Array ||
        image.image instanceof Uint8ClampedArray ||
        (typeof ImageBitmap !== 'undefined' && image.image instanceof ImageBitmap)
    )
    if (canRetainDirect) {
      return {
        images: images.map((image) => ({ ...image })),
        width,
        height,
        sequence,
        colorManaged: false,
        recyclableBuffer: options.recyclableBuffer,
        ownsBitmaps: options.ownsBitmaps
      }
    }

    return this._rasterizeGPUFrame(images, width, height, sequence)
  }

  /** @internal */
  private _rasterizeGPUFrame(
    images: RenderImage[],
    width: number,
    height: number,
    sequence: number
  ): GPUCanvasFrameSnapshot | null {
    const canvas = this._snapshotCanvas(width, height)
    if (!canvas) return null
    const context =
      canvas.getContext('2d', this._canvas2dSettings(false)) ?? canvas.getContext('2d')
    if (!context) {
      this._gpuSnapshotPool.push(canvas)
      return null
    }

    context.filter = 'none'
    context.clearRect(0, 0, width, height)
    const hasAlphaBug = getAlphaBug() ?? false
    for (const image of images) {
      if (typeof ImageBitmap !== 'undefined' && image.image instanceof ImageBitmap) {
        try {
          context.drawImage(image.image, image.x, image.y)
        } catch {
          // A GPU-process crash can invalidate an ImageBitmap before recovery.
        }
        continue
      }
      if (
        !(image.image instanceof ArrayBuffer) &&
        !(image.image instanceof Uint8Array) &&
        !(image.image instanceof Uint8ClampedArray)
      ) {
        continue
      }

      const rawData =
        image.image instanceof Uint8ClampedArray
          ? image.image
          : image.image instanceof Uint8Array
            ? new Uint8ClampedArray(image.image.buffer, image.image.byteOffset, image.image.byteLength)
            : new Uint8ClampedArray(image.image)
      const fixedData = fixAlpha(rawData, hasAlphaBug)
      if (this._bufferCanvas.width !== image.w || this._bufferCanvas.height !== image.h) {
        this._bufferCanvas.width = image.w
        this._bufferCanvas.height = image.h
      }
      this._bufferCtx.putImageData(createSubtitleImageData(fixedData, image.w, image.h), 0, 0)
      context.drawImage(this._bufferCanvas, image.x, image.y)
    }

    return { canvas, sequence, colorManaged: false }
  }

  /** @internal */
  private _snapshotRenderedCanvas(
    source: HTMLCanvasElement,
    colorManaged: boolean,
    sequence: number = this._gpuRecovery.sequence()
  ): GPUCanvasFrameSnapshot | null {
    const canvas = this._snapshotCanvas(source.width, source.height)
    if (!canvas) return null
    const context =
      canvas.getContext('2d', this._canvas2dSettings(false)) ?? canvas.getContext('2d')
    if (!context) {
      this._gpuSnapshotPool.push(canvas)
      return null
    }
    try {
      context.filter = 'none'
      context.clearRect(0, 0, canvas.width, canvas.height)
      context.drawImage(source, 0, 0)
      return { canvas, sequence, colorManaged }
    } catch {
      this._gpuSnapshotPool.push(canvas)
      return null
    }
  }

  /** @internal */
  private _discardGPUSnapshot(snapshot: GPUFrameSnapshot | null): void {
    if (!snapshot) return
    if ('canvas' in snapshot) {
      if (!this._destroyed && this._gpuSnapshotPool) this._gpuSnapshotPool.push(snapshot.canvas)
      return
    }
    if ('images' in snapshot) {
      if (snapshot.ownsBitmaps) {
        this._closeRenderImages(snapshot.images)
      }
      if (snapshot.recyclableBuffer) {
        this._recycleRenderBuffers(snapshot.images)
      }
    }
  }

  /** @internal */
  private _materializeGPUSnapshot(snapshot: GPUFrameSnapshot | null): GPUCanvasFrameSnapshot | null {
    if (!snapshot || 'canvas' in snapshot) return snapshot
    const materialized =
      'stage' in snapshot
        ? this._snapshotRenderedCanvas(snapshot.stage, snapshot.colorManaged, snapshot.sequence)
        : this._rasterizeGPUFrame(snapshot.images, snapshot.width, snapshot.height, snapshot.sequence)
    if (materialized) this._gpuRecovery.materialize(snapshot, materialized)
    return materialized
  }

  /** @internal */
  private _shouldApplyColorMatrixInWorker(): boolean {
    return !this._gpuRenderer && !this._gpuInitPending
  }

  /** @internal */
  private _currentCanvasFilter(): string {
    const target = this._videoColorProfile.matrix ?? this._videoColorSpace
    if (!this._lastSubtitleColorSpace || !target) return 'none'
    return getColorSpaceFilterUrl(this._lastSubtitleColorSpace, target) ?? 'none'
  }

  /** @internal */
  private _requiresCanvasColorConversion(): boolean {
    const target = this._videoColorProfile?.matrix ?? this._videoColorSpace
    return (
      !this._gpuRenderer &&
      !this._usesWorkerRawAssGpu() &&
      !!this._lastSubtitleColorSpace &&
      !!target &&
      this._lastSubtitleColorSpace !== target
    )
  }

  /** @internal */
  private _showGPURecoveryFrame(): void {
    if (!this._canvasParent || !this._canvas) return
    const snapshot = this._materializeGPUSnapshot(this._gpuRecovery.snapshot)
    const width = snapshot?.canvas.width || this._canvas.width || this._lastRenderWidth || 1
    const height = snapshot?.canvas.height || this._canvas.height || this._lastRenderHeight || 1
    const canvas = this._recoveryCanvas ?? document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    this._syncStagedCanvasLayout(canvas)
    canvas.style.opacity = '1'
    canvas.style.zIndex = '2'
    const context = canvas.getContext('2d', this._canvas2dSettings()) ?? canvas.getContext('2d')
    if (!context) return

    context.clearRect(0, 0, width, height)
    context.filter = snapshot?.colorManaged ? 'none' : this._currentCanvasFilter()
    if (snapshot) context.drawImage(snapshot.canvas, 0, 0)
    if (!canvas.isConnected) this._canvasParent.appendChild(canvas)
    this._canvas.style.opacity = '0'
    this._recoveryCanvas = canvas
    this._recoveryCtx = context
  }

  /** @internal */
  private _hideGPURecoveryFrame(): void {
    this._recoveryCanvas?.remove()
    this._recoveryCanvas = null
    this._recoveryCtx = null
    if (this._canvas) this._canvas.style.opacity = '1'
  }

  /** @internal */
  private _adoptGPURecoveryCanvas(): void {
    if (!this._recoveryCanvas || !this._recoveryCtx) this._showGPURecoveryFrame()
    const canvas = this._recoveryCanvas
    const context = this._recoveryCtx
    if (!canvas || !context) {
      this._replaceOwnedOverlayCanvas('2d')
      return
    }

    const failedCanvas = this._canvas
    failedCanvas.remove()
    canvas.style.zIndex = '0'
    canvas.style.opacity = '1'
    this._canvas = canvas
    this._canvasctrl = canvas
    this._lastWorkerCanvas = null
    this._ctx = context
    this._dirtyRects?.invalidate()
    this._offscreenRender = false
    this._recoveryCanvas = null
    this._recoveryCtx = null
    context.filter = 'none'
  }

  /** @internal */
  private async _restoreRetainedGPUFrame(renderer: AnyGPURenderer): Promise<void> {
    const rawSnapshot = this._gpuRecovery.snapshot
    const snapshot = rawSnapshot && 'stage' in rawSnapshot ? this._materializeGPUSnapshot(rawSnapshot) : rawSnapshot
    let painted: boolean | void = undefined
    if (!snapshot) {
      painted = renderer.clear()
    } else if ('images' in snapshot) {
      renderer.updateSize(snapshot.width, snapshot.height)
      painted = renderer.render(snapshot.images, snapshot.width, snapshot.height)
    } else if ('canvas' in snapshot) {
      const context =
        snapshot.canvas.getContext('2d', this._canvas2dSettings(false)) ?? snapshot.canvas.getContext('2d')
      if (!context) throw new Error('Could not read the retained subtitle frame')
      if (snapshot.colorManaged) {
        if (renderer instanceof WebGPURenderer) {
          renderer.setColorManagement(
            IDENTITY_COLOR_MATRIX,
            this._videoColorProfile.canvasColorSpace,
            this._shouldUseHdr()
          )
        } else {
          renderer.setColorManagement(IDENTITY_COLOR_MATRIX, this._videoColorProfile.canvasColorSpace)
        }
      }
      const pixels = context.getImageData(0, 0, snapshot.canvas.width, snapshot.canvas.height).data
      renderer.updateSize(snapshot.canvas.width, snapshot.canvas.height)
      painted = renderer.render(
        [{ image: pixels, x: 0, y: 0, w: snapshot.canvas.width, h: snapshot.canvas.height }],
        snapshot.canvas.width,
        snapshot.canvas.height
      )
      if (snapshot.colorManaged) this._applyGpuColorManagement()
    }
    if (painted === false) throw new Error('The recovered GPU renderer rejected the retained subtitle frame')
    if (renderer instanceof WebGPURenderer) await renderer.submittedWorkDone()
  }

  /** @internal */
  private _shouldUseHdr(): boolean {
    if (this._hdrOverride === false) return false
    if (this._hdrOverride === true) return true
    return this._videoColorProfile?.hdr ?? false
  }

  /** @internal */
  private _canvas2dSettings(
    hdr: boolean = this._shouldUseHdr(),
    willReadFrequently: boolean = false
  ): CanvasRenderingContext2DSettings {
    return canvas2dContextSettings({
      colorSpace: this._videoColorProfile.canvasColorSpace,
      hdr,
      alpha: true,
      willReadFrequently
    })
  }

  /** @internal */
  private _ensureMainThreadCanvas2d(): void {
    if (this._gpuRenderer || this._gpuInitPending || this._offscreenRender || this._ctx || !this._canvas) return
    // Caller-owned canvases cannot replace a 2D context later. Open the widest
    // supported surface when color space is still auto so a later HDR frame
    // does not stay locked to sRGB/uint8.
    const settings =
      this._canvasColorSpaceOverride === 'auto' && !this._canvasParent
        ? canvas2dContextSettings({
            colorSpace: selectCanvasColorSpace('bt2020', true),
            hdr: supportsHdrCanvas() || this._shouldUseHdr(),
            alpha: true
          })
        : this._canvas2dSettings()
    this._ctx = this._canvas.getContext('2d', settings)
    this._canvasctrl = this._canvas
  }

  /**
   * Create a CPU-backed staging canvas (`willReadFrequently: true`) for
   * `putImageData` -> `drawImage` compositing. Prefers `OffscreenCanvas` to
   * avoid DOM invalidation overhead and keeps exact per-plane sizing so Skia's
   * copy-on-write snapshot only copies the active plane (not a high-water mark).
   * @internal
   */
  private _createBufferCanvas(
    width: number = 1,
    height: number = 1
  ): {
    canvas: HTMLCanvasElement | OffscreenCanvas
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D
  } | null {
    const settings = this._canvas2dSettings(false, true)
    const w = Math.max(1, width)
    const h = Math.max(1, height)
    if (typeof OffscreenCanvas !== 'undefined') {
      try {
        const offscreen = new OffscreenCanvas(w, h)
        const ctx = offscreen.getContext('2d', settings) as OffscreenCanvasRenderingContext2D | null
        if (ctx) return { canvas: offscreen, ctx }
      } catch {
        // Fall through to HTMLCanvasElement when OffscreenCanvas 2D is unavailable.
      }
    }
    const element = document.createElement('canvas')
    element.width = w
    element.height = h
    const ctx = element.getContext('2d', settings)
    return ctx ? { canvas: element, ctx } : null
  }

  /** @internal */
  private _replaceCanvas2dContexts(): void {
    this._clearBitmapAnd2dStagePools()
    if (this._bufferCanvas && this._bufferCtx) {
      const next = this._createBufferCanvas(this._bufferCanvas.width, this._bufferCanvas.height)
      if (next) {
        this._bufferCanvas.width = 0
        this._bufferCanvas.height = 0
        this._bufferCanvas = next.canvas
        this._bufferCtx = next.ctx
      }
    }

    if (this._gpuRenderer || this._gpuInitPending) return

    if (this._canvasParent) {
      this._replaceOwnedOverlayCanvas(this._offscreenRender && !this._ctx ? 'offscreen' : '2d')
      return
    }

    this._ensureMainThreadCanvas2d()
  }

  /** @internal */
  private _replaceOwnedOverlayCanvas(mode: '2d' | 'offscreen' | 'none'): void {
    if (!this._canvasParent || !this._canvas) return
    const previous = this._canvas
    const width = previous.width
    const height = previous.height
    const top = previous.style.top
    const left = previous.style.left
    const cssWidth = previous.style.width
    const cssHeight = previous.style.height
    const filter = this._ctx ? this._ctx.filter : 'none'
    previous.remove()
    this._createCanvas()
    this._canvas.width = width
    this._canvas.height = height
    this._canvas.style.top = top
    this._canvas.style.left = left
    this._canvas.style.width = cssWidth
    this._canvas.style.height = cssHeight

    if (mode === 'offscreen') {
      const offscreenCanvas = (
        this._canvas as HTMLCanvasElement & { transferControlToOffscreen(): OffscreenCanvas }
      ).transferControlToOffscreen()
      this._ctx = false
      if (this._pendingOffscreenCanvas) {
        this._canvasctrl = offscreenCanvas
        this._pendingOffscreenCanvas = offscreenCanvas
      } else {
        this._canvasctrl = transferredCanvasSize(offscreenCanvas)
        this.sendMessage(
          'offscreenCanvas',
          {
            canvasColorSpace: this._videoColorProfile.canvasColorSpace,
            hdr: this._shouldUseHdr()
          },
          [offscreenCanvas]
        )
      }
    } else if (mode === '2d') {
      this._pendingOffscreenCanvas = null
      this._canvasctrl = this._canvas
      this._ctx = this._canvas.getContext('2d', this._canvas2dSettings())
      this._dirtyRects?.invalidate()
      if (this._ctx && filter && filter !== 'none') this._ctx.filter = filter
    } else {
      this._pendingOffscreenCanvas = null
      this._canvasctrl = this._canvas
      this._ctx = null
      this._dirtyRects?.invalidate()
      return
    }

    this._lastWorkerCanvas = null
    if (this._video) this.resize(0, 0, 0, 0, true)
  }

  /** @internal */
  private _sendWorkerColorMatrix(matrix: ColorMatrix3 | null): void {
    const prev = this._lastWorkerColorMatrix
    if (prev === matrix) return
    if (prev && matrix && prev.every((v, i) => v === matrix[i])) return
    this._lastWorkerColorMatrix = matrix
    if (this._worker) {
      this._postWorkerMessage('colorMatrix', { matrix })
    }
  }

  /** @internal */
  private _applyGpuColorManagement(videoColorSpace?: WebYCbCrColorSpace | null): void {
    const targetMatrix = videoColorSpace !== undefined ? videoColorSpace : (this._videoColorProfile?.matrix ?? this._videoColorSpace)
    const matrix = getColorMatrix3(this._lastSubtitleColorSpace, targetMatrix)
    if (this._gpuRenderer instanceof WebGPURenderer) {
      this._gpuRenderer.setColorManagement(matrix, this._videoColorProfile.canvasColorSpace, this._shouldUseHdr())
    } else if (this._gpuRenderer instanceof WebGL2Renderer) {
      this._gpuRenderer.setColorManagement(matrix, this._videoColorProfile.canvasColorSpace)
    } else if (this._usesWorkerRawAssGpu()) {
      this._sendWorkerColorMatrix(matrix === IDENTITY_COLOR_MATRIX ? null : matrix)
    }
  }

  /** @internal */
  private _createCanvas(): HTMLCanvasElement {
    this._canvas = document.createElement('canvas')
    this._lastWorkerCanvas = null
    this._canvas.style.display = 'block'
    this._canvas.style.position = 'absolute'
    this._canvas.style.pointerEvents = 'none'
    this._canvas.style.zIndex = '0'
    this._canvasParent!.appendChild(this._canvas)
    return this._canvas
  }

  /** @internal */
  private _computeResizeLayout(width: number, height: number, top: number, left: number): ComputedResizeLayout {
    let cssWidth: string | null = null
    let cssHeight: string | null = null
    if ((!width || !height) && this._video) {
      const rawVideoWidth = this._video.videoWidth
      const rawVideoHeight = this._video.videoHeight
      if (rawVideoWidth > 0 && rawVideoHeight > 0) {
        const videoSize = getVideoPosition(this._video)
        const vw = Number.isFinite(videoSize.width) ? videoSize.width : 0
        const vh = Number.isFinite(videoSize.height) ? videoSize.height : 0
        let renderSize: { width: number; height: number }

        if (this._videoWidth > 0 && this._videoHeight > 0) {
          const widthRatio = rawVideoWidth / this._videoWidth
          const heightRatio = rawVideoHeight / this._videoHeight
          renderSize = computeCanvasSize(
            vw / widthRatio,
            vh / heightRatio,
            this.prescaleFactor,
            this.prescaleHeightLimit,
            this.maxRenderHeight
          )
        } else {
          renderSize = computeCanvasSize(
            vw,
            vh,
            this.prescaleFactor,
            this.prescaleHeightLimit,
            this.maxRenderHeight
          )
        }

        width = renderSize.width
        height = renderSize.height

        if (this._canvasParent) {
          const vy = Number.isFinite(videoSize.y) ? videoSize.y : 0
          const vx = Number.isFinite(videoSize.x) ? videoSize.x : 0
          top = vy - (this._canvasParent.getBoundingClientRect().top - this._video.getBoundingClientRect().top)
          left = vx
        }

        cssWidth = vw + 'px'
        cssHeight = vh + 'px'
      } else {
        width = 0
        height = 0
      }
    } else if ((!width || !height) && this._videoFrameClock) {
      const renderSize = computeCanvasSize(
        this._videoFrameClock.width,
        this._videoFrameClock.height,
        this.prescaleFactor,
        this.prescaleHeightLimit,
        this.maxRenderHeight,
        1
      )
      width = renderSize.width
      height = renderSize.height
    }

    // Explicit resize calls can also supply fractional CSS/DPR dimensions.
    // Keep canvas storage, GPU uploads and worker snapshots on the same size.
    width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0
    height = Number.isFinite(height) ? Math.max(0, Math.floor(height)) : 0
    top = Number.isFinite(top) ? top : 0
    left = Number.isFinite(left) ? left : 0

    const storageWidth = this._videoWidth || this._video?.videoWidth || width || this._canvasctrl.width || 0
    const storageHeight = this._videoHeight || this._video?.videoHeight || height || this._canvasctrl.height || 0

    return { width, height, top, left, cssWidth, cssHeight, storageWidth, storageHeight }
  }

  /** @internal */
  private _applyResizeCssLayout(layout: ComputedResizeLayout): boolean {
    const style = this._canvas.style
    let changed = false

    if (layout.cssWidth !== null && style.width !== layout.cssWidth) {
      style.width = layout.cssWidth
      changed = true
    }
    if (layout.cssHeight !== null && style.height !== layout.cssHeight) {
      style.height = layout.cssHeight
      changed = true
    }

    const topCss = layout.top + 'px'
    const leftCss = layout.left + 'px'
    if (style.top !== topCss) {
      style.top = topCss
      changed = true
    }
    if (style.left !== leftCss) {
      style.left = leftCss
      changed = true
    }

    if (changed) {
      this._presentationOwner?.layout((stage) => this._syncStagedCanvasLayout(stage))
    }

    return changed
  }

  /** @internal */
  private _needsWorkerCanvasUpdate(layout: ComputedResizeLayout, explicitForce: boolean): boolean {
    if (explicitForce) return true
    const { width, height, storageWidth, storageHeight } = layout
    if (width > 0 && height > 0 && (this._canvasctrl.width !== width || this._canvasctrl.height !== height)) {
      return true
    }
    const last = this._lastWorkerCanvas
    if (!last) return true
    return (
      !Object.is(last.width, width) ||
      !Object.is(last.height, height) ||
      !Object.is(last.storageWidth, storageWidth) ||
      !Object.is(last.storageHeight, storageHeight)
    )
  }

  /** @internal */
  private _commitResizeBackingStore(
    layout: ComputedResizeLayout,
    force: boolean,
    observedCommitAt?: number
  ): void {
    const { width, height, storageWidth, storageHeight } = layout

    if (width > 0 && height > 0 && (this._canvasctrl.width !== width || this._canvasctrl.height !== height)) {
      this._prefetchSuspended = false
      this._bumpRenderEpoch()
      this._canvasctrl.width = width
      this._canvasctrl.height = height
      if (this._frameTimeline && this._canvasParent && !this._isVideoPausedForWorker()) {
        this._startRefreshSampling(true)
      }
    }

    if (this._gpuRenderer && width > 0 && height > 0) {
      this._gpuRenderer.updateSize(width, height)
    }

    // sendMessage('canvas', ...) drops pre-ready messages when a video is attached;
    // avoid claiming the busy slot or caching worker state until the worker can receive it.
    if (this._workerReady === false && this._video) {
      return
    }

    if (force && this.busy === false) {
      this.busy = true
    } else {
      force = false
    }

    this._lastWorkerCanvas = { width, height, storageWidth, storageHeight }
    if (observedCommitAt !== undefined) {
      this._lastObservedResizeCommitAt = observedCommitAt
    }
    this.sendMessage('canvas', {
      width,
      height,
      videoWidth: storageWidth,
      videoHeight: storageHeight,
      force
    })
  }

  /** @internal */
  private _cancelPendingResize(): void {
    if (this._resizeDebounceTimer != null) {
      clearTimeout(this._resizeDebounceTimer)
      this._resizeDebounceTimer = null
    }
    this._pendingObservedResize = false
    this._pendingResizeReady = false
    this._resizeBurstStartedAt = null
  }

  /** @internal */
  private _scheduleObservedResizeTimer(): void {
    if (this._resizeDebounceTimer != null) {
      clearTimeout(this._resizeDebounceTimer)
    }
    this._resizeDebounceTimer = setTimeout(() => this._onObservedResizeTimer(), AkariSub.RESIZE_DEBOUNCE_MS)
  }

  /** @internal */
  private _shouldFlushObservedResize(): boolean {
    if (!this._pendingObservedResize || this._destroyed) return false
    if (this._pendingResizeReady) return true
    const burstStart = this._resizeBurstStartedAt
    return burstStart != null && performance.now() - burstStart >= AkariSub.RESIZE_MAX_WAIT_MS
  }

  /** @internal */
  private _onObservedResizeTimer(): void {
    this._resizeDebounceTimer = null
    if (this._destroyed || !this._pendingObservedResize) return
    if (this.busy) {
      this._pendingResizeReady = true
      return
    }
    this._flushObservedResize()
  }

  /** @internal */
  private _flushObservedResize(): void {
    this._cancelPendingResize()
    if (this._destroyed || !this._video) return

    const layout = this._computeResizeLayout(0, 0, 0, 0)
    this._applyResizeCssLayout(layout)
    if (!this._needsWorkerCanvasUpdate(layout, false)) return

    this._commitResizeBackingStore(layout, this._video.paused ?? false, performance.now())
  }

  /** @internal */
  private _handleResizeObserver(): void {
    if (this._destroyed || !this._video) return

    const layout = this._computeResizeLayout(0, 0, 0, 0)
    this._applyResizeCssLayout(layout)

    if (!this._needsWorkerCanvasUpdate(layout, false)) {
      if (this._pendingObservedResize) this._cancelPendingResize()
      return
    }

    const now = performance.now()
    const lastCommit = this._lastObservedResizeCommitAt ?? -Infinity
    const inRecentWindow = this._pendingObservedResize || now - lastCommit < AkariSub.RESIZE_DEBOUNCE_MS

    if (!inRecentWindow) {
      if (!this.busy) {
        this._commitResizeBackingStore(layout, this._video.paused ?? false, now)
        return
      }
      this._pendingObservedResize = true
      this._pendingResizeReady = true
      this._resizeBurstStartedAt = now
      this._scheduleObservedResizeTimer()
      return
    }

    this._pendingObservedResize = true
    if (this._resizeBurstStartedAt == null) {
      this._resizeBurstStartedAt = now
    }

    if (now - this._resizeBurstStartedAt >= AkariSub.RESIZE_MAX_WAIT_MS) {
      if (!this.busy) {
        this._cancelPendingResize()
        this._commitResizeBackingStore(layout, this._video.paused ?? false, now)
        return
      }
      this._pendingResizeReady = true
    }

    this._scheduleObservedResizeTimer()
  }

  /**
   * Resize the overlay canvas.
   *
   * When `width` or `height` is `0` and a video is attached, the overlay is
   * fitted to the letterboxed video rectangle.
   */
  resize(width: number = 0, height: number = 0, top: number = 0, left: number = 0, force?: boolean): void {
    this._cancelPendingResize()

    const explicitForce = force === true
    const layout = this._computeResizeLayout(width, height, top, left)
    this._applyResizeCssLayout(layout)
    if (!this._needsWorkerCanvasUpdate(layout, explicitForce)) return

    const effectiveForce = force ?? (this._video?.paused ?? false)
    this._commitResizeBackingStore(layout, effectiveForce)
  }

  /** Attach a video element and subscribe to its playback and resize events. */
  setVideo(video: HTMLVideoElement): void {
    if (video instanceof HTMLVideoElement) {
      this._removeListeners()
      this._lastWorkerCanvas = null
      this._lastObservedResizeCommitAt = -Infinity
      this._videoFrameClock = null
      this._videoWidth = 0
      this._videoHeight = 0
      this._video = video
      this._playstate = video.paused || video.ended
      this._lastRvfcMediaTime = null

      if (this._onDemandRender) {
        this._scheduleRVFC(video)
      } else {
        video.addEventListener('resize', this._boundResize, false)
      }

      video.addEventListener('timeupdate', this._boundTimeUpdate, false)
      video.addEventListener('play', this._boundTimeUpdate, false)
      video.addEventListener('playing', this._boundTimeUpdate, false)
      video.addEventListener('pause', this._boundTimeUpdate, false)
      video.addEventListener('ended', this._boundTimeUpdate, false)
      video.addEventListener('waiting', this._boundTimeUpdate, false)
      video.addEventListener('stalled', this._boundTimeUpdate, false)
      video.addEventListener('seeking', this._boundTimeUpdate, false)
      video.addEventListener('seeked', this._boundTimeUpdate, false)
      video.addEventListener('ratechange', this._boundSetRate, false)

      if ('VideoFrame' in window) {
        video.addEventListener('loadedmetadata', this._boundUpdateColorSpace, false)
        if (video.readyState >= 1) this._updateColorSpace()
      }

      if (video.videoWidth > 0) this.resize()

      this._syncVideoClock()

      if (typeof ResizeObserver !== 'undefined') {
        if (!this._ro) this._ro = new ResizeObserver(() => this._handleResizeObserver())
        this._ro.observe(video)
      }
    } else {
      this._error(new Error('Video element invalid!'))
    }
  }

  /**
   * Present a decoded WebCodecs `VideoFrame` as the current video clock.
   *
   * Uses the same demand, prefetch, and frame-timeline path as
   * `requestVideoFrameCallback`. Does not take ownership of `frame`; the caller
   * must `close()` it. Canvas-only WebCodecs players should pass `canvas` at
   * construction and leave `onDemandRender` enabled, or set it `true` when the
   * browser has no `requestVideoFrameCallback`.
   */
  presentVideoFrame(frame: VideoFrameLike, options: PresentVideoFrameOptions = {}): void {
    if (this._destroyed) return
    if (!isVideoFrameLike(frame)) {
      this._error(new Error('VideoFrame invalid!'))
      return
    }

    const metadata = videoFrameCallbackMetadata(frame, options)
    const previous = this._videoFrameClock
    const isPaused = options.isPaused ?? previous?.paused ?? false
    const rate = Number.isFinite(options.rate) ? options.rate! : (previous?.rate ?? 1)

    this._videoFrameClock = {
      currentTime: metadata.mediaTime,
      paused: isPaused,
      rate,
      width: metadata.width,
      height: metadata.height
    }
    this._playstate = isPaused
    this._setVideoColorProfile(profileFromVideoFrameColorSpace(frame.colorSpace, this._canvasColorSpaceOverride))
    this.setCurrentTime(isPaused, metadata.mediaTime + this.timeOffset, rate)

    if (this._onDemandRender) {
      this._handleRVFC(Number.isFinite(options.now) ? options.now! : (metadata.presentationTime ?? 0), metadata)
    }
  }

  /**
   * Set the video YCbCr matrix used for subtitle color conversion.
   *
   * Accepts `'BT709'` / `'BT601'`, a WebCodecs matrix name such as `'bt709'`,
   * or a `VideoFrame.colorSpace` object. Pass `null` to clear the override.
   */
  setVideoColorSpace(colorSpace: WebYCbCrColorSpace | VideoFrameLike['colorSpace'] | string | null): void {
    if (colorSpace === 'BT709' || colorSpace === 'BT601' || colorSpace === 'BT2020') {
      this._setVideoColorSpace(colorSpace)
      return
    }
    if (colorSpace == null || typeof colorSpace === 'string') {
      this._setVideoColorSpace(typeof colorSpace === 'string' ? (webYCbCrMap[colorSpace] ?? null) : null)
      return
    }
    this._setVideoColorProfile(profileFromVideoFrameColorSpace(colorSpace, this._canvasColorSpaceOverride))
  }

  /** @internal */
  private _replaceTrack(target: string, data: Record<string, any>, transferable?: Transferable[]): void {
    this._supersedePendingTrackActivation()
    this._prefetchSuspended = false
    this._bumpRenderEpoch()
    this.sendMessage(target, data, transferable)
    if (this._ctx) this._ctx.filter = 'none'
  }

  /** Fetch and load an ASS/SSA track from `url`. */
  setTrackByUrl(url: string): void {
    this._replaceTrack('setTrackByUrl', { url })
  }

  /** Replace the current track with ASS/SSA text or bytes. */
  setTrack(content: string | Uint8Array | ArrayBuffer): void {
    assertSubtitleBudget(content, this._maxSubtitleBytes)
    this._replaceTrack('setTrack', { content }, AkariSub._getSubtitleTransfers(content))
  }

  /**
   * Overwrites the current subtitle content with encrypted v2 payloads.
   * Decryption happens inside the AkariSub worker so plaintext ASS text is not
   * materialized in the main thread.
   */
  setEncryptedTrack(content: EncryptedSubtitleContent): void {
    assertEncryptedBudget(content, this._maxSubtitleBytes)
    this._replaceTrack('setEncryptedTrack', { content }, AkariSub._getSubtitleTransfers(undefined, content))
  }

  /** Unload the current track without destroying the renderer. */
  freeTrack(): void {
    this._supersedePendingTrackActivation()
    this._sendMutatingMessage('freeTrack')
  }

  /**
   * Start a track that can grow as live or HLS fragments arrive. Pass an ASS
   * header (Script Info + Styles) or Matroska CodecPrivate. Events can follow
   * with {@linkcode appendSubtitleData}, {@linkcode appendSubtitleChunk}, or
   * {@linkcode appendEvents}.
   */
  initStreamingTrack(options?: StreamingTrackOptions | string | Uint8Array | ArrayBuffer): void {
    const parsed = parseStreamingTrackOptions(options)
    if (parsed.header) assertSubtitleBudget(parsed.header, this._maxSubtitleBytes)
    this._pendingStreamingSizes = []
    this._pendingStreamingBytes = 0
    this._replaceTrack(
      'initStreamingTrack',
      { options: parsed },
      parsed.header ? AkariSub._getSubtitleTransfers(parsed.header) : undefined
    )
  }

  /**
   * Parse ASS text into the current track. Use this for live Dialogue lines
   * or HLS fragments converted to ASS.
   */
  appendSubtitleData(content: string | Uint8Array | ArrayBuffer): void {
    assertStreamingPacket(content)
    this._reserveStreaming(streamingPayloadBytes(content))
    this._sendMutatingMessage(
      'appendSubtitleData',
      { content },
      AkariSub._getSubtitleTransfers(content)
    )
  }

  /**
   * Append one Matroska subtitle packet. `start` and `duration` are seconds on
   * the subtitle clock. Prefer this over {@linkcode appendSubtitleData} when
   * the source is a Matroska/WebM stream.
   */
  appendSubtitleChunk(content: string | Uint8Array | ArrayBuffer, start: number, duration: number): void {
    assertStreamingPacket(content)
    this._reserveStreaming(streamingPayloadBytes(content))
    this._sendMutatingMessage(
      'appendSubtitleChunk',
      { content, start, duration },
      AkariSub._getSubtitleTransfers(content)
    )
  }

  /** Append several Dialogue events in one worker message. */
  appendEvents(events: Partial<ASSEvent>[]): void {
    assertStreamingEventBatch(events)
    this._reserveStreaming(events.length * 256)
    this._sendMutatingMessage('appendEvents', { events })
  }

  /** Drop every event and keep styles and script info. */
  flushEvents(): void {
    this._sendMutatingMessage('flushEvents')
  }

  /**
   * Drop events whose end time is before `before` seconds on the subtitle
   * clock. Use this as a live window so a long HLS session does not retain
   * every past cue.
   */
  pruneEvents(before: number): void {
    this._sendMutatingMessage('pruneEvents', { before })
  }

  /**
   * After each render, drop events that ended more than `delay` seconds ago.
   * Pass a negative number to disable.
   */
  configurePrune(delay: number): void {
    this.sendMessage('configurePrune', { delay })
  }

  /**
   * Fetch, parse, and load fonts for a track without replacing the visible
   * one. Call {@linkcode activatePreloadedTrack} to swap atomically.
   */
  async preloadTrack(source: PreloadTrackSource | string | Uint8Array | ArrayBuffer): Promise<PreloadedTrack> {
    const parsed = parsePreloadTrackSource(source)
    if (parsed.kind === 'content') assertSubtitleBudget(parsed.content, this._maxSubtitleBytes)
    else if (parsed.kind === 'encrypted') assertEncryptedBudget(parsed.content, this._maxSubtitleBytes)
    if (!(this._workerReady || (await waitForWorkerReady(this._loaded, this._destroyedSignal))) || this._destroyed) {
      throw new Error('Renderer was destroyed before the track could be preloaded')
    }

    const requestId = this._nextTrackRequestId++
    const transfers =
      parsed.kind === 'content'
        ? AkariSub._getSubtitleTransfers(parsed.content)
        : parsed.kind === 'encrypted'
          ? AkariSub._getSubtitleTransfers(undefined, parsed.content)
          : []

    const result = await this._fetchFromWorker<{ success: boolean; id?: number; error?: string }>({
      target: 'preloadTrack',
      requestId,
      source: parsed,
      timeoutMs: null,
      transferable: transfers
    })
    if (!result.success || result.id == null) {
      throw new Error(result.error || 'The renderer rejected the preloaded track')
    }
    this._preloadedTrackId = result.id
    return { id: result.id }
  }

  /**
   * Replace the visible track with a previously preloaded one. The returned
   * promise waits for the matching readiness cycle; paused exact-timeline
   * renderers also finish their configured frame-prefetch runway.
   */
  async activatePreloadedTrack(id: number = this._preloadedTrackId ?? -1): Promise<PreloadedTrack> {
    if (!(this._workerReady || (await waitForWorkerReady(this._loaded, this._destroyedSignal))) || this._destroyed) {
      throw new Error('Renderer was destroyed before the track could be activated')
    }
    if (id < 0) throw new Error('No preloaded track is ready')

    this._prefetchSuspended = false
    this._bumpRenderEpoch()
    const requestId = this._nextTrackRequestId++
    const readiness = this._waitForTrackReady(requestId)

    try {
      const result = await this._fetchFromWorker<{ success: boolean; id?: number; error?: string }>({
        target: 'activatePreloadedTrack',
        requestId,
        id,
        timeoutMs: null
      })
      if (!result.success || result.id == null) {
        throw new Error(result.error || 'The preloaded track could not be activated')
      }
      if (this._preloadedTrackId === result.id) this._preloadedTrackId = null
      if (this._ctx) this._ctx.filter = 'none'

      const readinessError = await readiness.promise
      if (readinessError) throw readinessError
      return { id: result.id }
    } finally {
      readiness.cancel()
    }
  }

  /** Tell the worker whether playback is paused, syncing the attached video or VideoFrame clock when present. */
  setIsPaused(isPaused: boolean): void {
    if (this._video) {
      this._playstate = isPaused
      this._syncVideoClock()
      return
    }

    if (this._videoFrameClock) {
      this._videoFrameClock.paused = isPaused
      this._playstate = isPaused
      this._syncVideoClock()
      return
    }

    this.sendMessage('video', { isPaused })
  }

  /** Tell the worker the playback rate, forwarding the current video time when a video element is attached. */
  setRate(rate: number): void {
    if (this._video) {
      this.setCurrentTime(this._isVideoPausedForWorker(), this._currentVideoTimeWithOffset(), rate)
      return
    }

    if (this._videoFrameClock && Number.isFinite(rate)) this._videoFrameClock.rate = rate

    this.sendMessage('video', { rate })
  }

  /**
   * Push a manual clock sample to the worker.
   *
   * Omit fields to keep the last known paused state, time, or rate.
   */
  setCurrentTime(isPaused?: boolean, currentTime?: number, rate?: number): void {
    if (!this._video && this._videoFrameClock) {
      if (isPaused != null) {
        this._videoFrameClock.paused = isPaused
        this._playstate = isPaused
      }
      if (currentTime != null && Number.isFinite(currentTime)) {
        this._videoFrameClock.currentTime = currentTime - this.timeOffset
      }
      if (rate != null && Number.isFinite(rate)) this._videoFrameClock.rate = rate
    }

    this.sendMessage('video', {
      isPaused,
      currentTime,
      rate,
      renderAhead: this.renderAhead,
      colorSpace: this._videoColorSpace
    })
  }

  /** Append a Dialogue event to the loaded track. */
  createEvent(event: Partial<ASSEvent>): void {
    if (!this._workerReady || this._destroyed) {
      this._sendMutatingMessage('createEvent', { event })
      return
    }
    this._bumpRenderEpoch()
    // Events created in one go travel in one message.
    if (this._pendingCreatedEvents.push({ ...event }) === 1) queueMicrotask(() => this._flushCreatedEvents())
    this._syncClockAfterEdits()
  }

  /** Overwrite the event at `index`. */
  setEvent(event: Partial<ASSEvent>, index: number): void {
    this._sendMutatingMessage('setEvent', { event, index })
  }

  /** Delete the event at `index`. */
  removeEvent(index: number): void {
    this._sendMutatingMessage('removeEvent', { index })
  }

  /** Return a snapshot of every event in the loaded track. */
  async getEvents(): Promise<ASSEvent[]> {
    const data = await this._fetchFromWorker<
      | { events: ASSEvent[]; packed?: false }
      | { packed: true; count: number; ints: Int32Array; strBytes: Uint8Array }
    >({ target: 'getEvents' })
    if (data.packed) {
      return unpackEvents(data.count, data.ints, data.strBytes)
    }
    return data.events ?? []
  }

  /** Force a style onto every event until {@linkcode disableStyleOverride}. */
  styleOverride(style: Partial<ASSStyle>): void {
    this._sendMutatingMessage('styleOverride', { style })
  }

  /** Clear a style override previously set with {@linkcode styleOverride}. */
  disableStyleOverride(): void {
    this._sendMutatingMessage('disableStyleOverride')
  }

  /** Append a style to the loaded track. */
  createStyle(style: Partial<ASSStyle>): void {
    this._sendMutatingMessage('createStyle', { style })
  }

  /** Overwrite the style at `index`. */
  setStyle(style: Partial<ASSStyle>, index: number): void {
    this._sendMutatingMessage('setStyle', { style, index })
  }

  /** Delete the style at `index`. */
  removeStyle(index: number): void {
    this._sendMutatingMessage('removeStyle', { index })
  }

  /** Return a snapshot of every style in the loaded track. */
  async getStyles(): Promise<ASSStyle[]> {
    const data = await this._fetchFromWorker<{ styles: ASSStyle[] }>({ target: 'getStyles' })
    return data.styles ?? []
  }

  /** Register a font URL or file. Fonts larger than 32 MiB are rejected. */
  async addFont(font: string | Uint8Array): Promise<void> {
    return this._addFontInternal(font, false)
  }

  /** @internal */
  private async _addFontInternal(font: string | Uint8Array, transferOwnedBuffer: boolean): Promise<void> {
    if (typeof font !== 'string' && font.byteLength > AkariSub.MAX_FONT_BYTES) {
      throw new Error('Font files are limited to 32 MiB')
    }
    if (!(this._workerReady || (await waitForWorkerReady(this._loaded, this._destroyedSignal))) || this._destroyed) {
      throw new Error('Renderer was destroyed before the font could be added')
    }
    const requestId = this._nextFontRequestId++
    const transferable =
      transferOwnedBuffer &&
      font instanceof Uint8Array &&
      font.byteOffset === 0 &&
      font.byteLength === font.buffer.byteLength &&
      font.buffer instanceof ArrayBuffer
        ? [font.buffer]
        : undefined
    const result = await this._fetchFromWorker<{ success: boolean; error?: string }>({
      target: 'addFont',
      font,
      requestId,
      timeoutMs: null,
      transferable
    })
    if (!result.success) throw new Error(result.error || 'The renderer rejected the font')
    if (this._destroyed) return
    this._bumpRenderEpoch()
    this._syncVideoClock()
  }

  /** Set the default font family used when a style font is missing. */
  setDefaultFont(font: string): void {
    this._sendMutatingMessage('defaultFont', { font })
  }

  /** Return renderer throughput and latency counters. */
  async getStats(): Promise<PerformanceStats> {
    const data = await this._fetchFromWorker<{ stats: Partial<PerformanceStats> }>({ target: 'getStats' })
    const stats = data.stats ?? {}
    return {
      framesRendered: stats.framesRendered ?? 0,
      framesDropped: stats.framesDropped ?? 0,
      avgRenderTime: stats.avgRenderTime ?? 0,
      maxRenderTime: stats.maxRenderTime ?? 0,
      minRenderTime: stats.minRenderTime ?? 0,
      lastRenderTime: stats.lastRenderTime ?? 0,
      timingCompensationMs: this._onDemandRender
        ? Math.round(this._timingCompensationSeconds * 100_000) / 100
        : stats.timingCompensationMs,
      lastImageCount: stats.lastImageCount,
      lastImagePixels: stats.lastImagePixels,
      pendingRenders: stats.pendingRenders ?? 0,
      totalEvents: stats.totalEvents ?? 0,
      cacheHits: stats.cacheHits ?? 0,
      cacheMisses: stats.cacheMisses ?? 0,
      renderFps: stats.avgRenderTime && stats.avgRenderTime > 0 ? Math.round(1000 / stats.avgRenderTime) : 0,
      usingWorker: stats.usingWorker ?? true,
      rawAssImageGpu: stats.rawAssImageGpu,
      workerRenderer: stats.workerRenderer,
      workerRendererLost: stats.workerRendererLost,
      offscreenRender: stats.offscreenRender ?? this._offscreenRender,
      onDemandRender: stats.onDemandRender ?? this._onDemandRender,
      wasmSimd: stats.wasmSimd ?? this._wasmSimd,
      wasmThreads: stats.wasmThreads ?? this._wasmThreads,
      canvasColorSpace: this._videoColorProfile.canvasColorSpace,
      videoTransfer: this._videoColorProfile.transfer,
      videoPrimaries: this._videoColorProfile.primaries
    }
  }

  /** Zero the worker-side performance counters. */
  async resetStats(): Promise<void> {
    await this._fetchFromWorker({ target: 'resetStats' })
  }

  /**
   * Set encoded video-frame timestamps used to snap live predictions to exact
   * libass sampling times. Pass null to return to continuous-time prediction.
   */
  setFrameTimeline(frameTimes: FrameTimeline | null): void {
    this._frameTimeline = frameTimes ? normalizeFrameTimeline(frameTimes) : null
    this._prefetchSuspended = false
    if (this._frameTimeline) {
      this._attachRefreshListeners()
      this._startRefreshSampling(true)
    } else {
      this._detachRefreshListeners()
      this._stopRefreshSampling()
    }
    this._bumpRenderEpoch()
    void this.sendMessage('frameTimelineMode', {
      enabled: this._frameTimeline != null && this.framePrefetch > 0
    })
    this._syncVideoClock()
    this._primePreparedFrames(this._currentExactFrameMediaTime())
    this._dispatchNextPreparation()
  }

  /** When true, the worker prints libass and renderer logs. */
  get debug(): boolean {
    return this._debug
  }

  set debug(value: boolean) {
    const next = !!value
    const previous = this._debug
    this._debug = next
    if (typeof previous !== 'boolean' || next === previous || this._destroyed || !this._worker) return
    void this.sendMessage('setDebug', { debug: next })
  }

  /** Subtitle time offset in seconds. Changing it discards prepared frames rendered with the previous offset. */
  get timeOffset(): number {
    return this._timeOffset
  }

  set timeOffset(value: number) {
    if (!Number.isFinite(value) || value === this._timeOffset) return
    const previous = this._timeOffset
    this._timeOffset = value
    if (typeof previous !== 'number' || this._destroyed) return
    this._bumpRenderEpoch()
    this._syncVideoClock()
    this._primePreparedFrames(this._currentExactFrameMediaTime())
    this._dispatchNextPreparation()
  }

  /** Number of events in the loaded track. */
  async getEventCount(): Promise<number> {
    const data = await this._fetchFromWorker<{ count: number }>({ target: 'getEventCount' })
    return data.count
  }

  /** Number of styles in the loaded track. */
  async getStyleCount(): Promise<number> {
    const data = await this._fetchFromWorker<{ count: number }>({ target: 'getStyleCount' })
    return data.count
  }

  /** One enumeration per renderer; retried only if it failed. @internal */
  private _getLocalFontIndex(): Promise<Map<string, any>> {
    this._localFontIndex ??= (async () => {
      const fontData = await (globalThis as any).queryLocalFonts()
      const index = new Map<string, any>()
      for (const obj of fontData ?? []) {
        const key = String(obj.fullName).toLowerCase()
        if (!index.has(key)) index.set(key, obj)
      }
      return index
    })().catch((error) => {
      this._localFontIndex = null
      throw error
    })
    return this._localFontIndex
  }

  /** @internal */
  private _replyLocalFontFailure(font: string): void {
    if (this._destroyed) return
    void this.sendMessage('localFontResult', { font, success: false }).catch((error) => {
      if (!this._destroyed) console.warn('Local font result:', error)
    })
  }

  /** @internal */
  private async _sendLocalFont(name: string): Promise<void> {
    let success = false
    try {
      const font = (await this._getLocalFontIndex()).get(name)
      if (font) {
        const blob = await font.blob()
        const buffer = await blob.arrayBuffer()
        // Transfer the freshly allocated ArrayBuffer zero-copy to the worker.
        await this._addFontInternal(new Uint8Array(buffer), true)
        success = true
      }
    } catch (error) {
      console.warn('Local fonts API:', error)
    } finally {
      if (!this._destroyed) {
        void this.sendMessage('localFontResult', { font: name, success }).catch((error) => {
          if (!this._destroyed) console.warn('Local font result:', error)
        })
      }
    }
  }

  /** @internal */
  private _getLocalFont(data: { font: string }): void {
    try {
      if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
        ;(navigator.permissions.query as any)({ name: 'local-fonts' })
          .then((permission: any) => {
            if (permission?.state === 'granted') {
              void this._sendLocalFont(data.font)
            } else {
              this._replyLocalFontFailure(data.font)
            }
          })
          .catch((e: unknown) => {
            console.warn('Local fonts API:', e)
            this._replyLocalFontFailure(data.font)
          })
      } else {
        this._replyLocalFontFailure(data.font)
      }
    } catch (e) {
      console.warn('Local fonts API:', e)
      this._replyLocalFontFailure(data.font)
    }
  }

  /** @internal */
  private _unbusy(
    data: {
      requestId?: number
      renderEpoch?: number
      painted?: boolean
      images?: RenderImage[]
      untilMs?: number
    } = {},
    observeDemandCompletion: boolean = true
  ): void {
    if (data.requestId != null && data.requestId === this._lookaheadRequestId) {
      this._finishLookahead(data)
      return
    }
    if (observeDemandCompletion) {
      this._observeDemandCompletion(data.requestId, data.renderEpoch, data.painted ?? data.images != null)
    }
    this._prepareForce = true

    const demand = this._demandMediaTime
    if (demand && demand.requestId === data.requestId) {
      this._demandMediaTime = null
      this._lookahead?.noteCost(performance.now() - demand.sentAt)
      if (data.untilMs != null && data.renderEpoch === this._renderEpoch) {
        this._lookahead?.noteShown(demand.mediaTime, data.untilMs)
      }
    }

    this._finishWorkerSlot()
  }

  /** @internal */
  private _discardRender(data: PendingGPURender): void {
    this._closeRenderImages(data.images)
    if (data.recyclableBuffer) this._recycleRenderBuffers(data.images)
  }

  /** @internal */
  private _lookaheadActive(): boolean {
    return this._lookahead != null && this._workerReady && this.renderAhead === 0 && !this._isVideoPausedForWorker()
  }

  /** Use a frame rendered ahead for a video frame. False if it has to be requested. @internal */
  private _showLookahead(metadata: DemandMetadata): boolean {
    if (!this._lookahead || !this._lookaheadActive()) return false
    this._lookahead.clock.observe(metadata.mediaTime, performance.now())
    if (metadata.width !== this._videoWidth || metadata.height !== this._videoHeight) return false
    return this._paintLookahead(metadata)
  }

  /** @internal */
  private _paintLookahead(metadata: DemandMetadata): boolean {
    const match = this._lookahead!.match(metadata.mediaTime)
    this._lookaheadWanted = match.kind === 'wait' ? metadata : null
    if (match.kind === 'miss') return false
    if (match.kind === 'wait') return true

    // Answers to older requests come too late now
    this._latestPresentationId = Math.max(this._latestPresentationId, metadata.presentationId ?? -1)
    this._pendingDemandTimes.length = 0
    const time = metadata.mediaTime + this.timeOffset
    const frame = match.kind === 'paint' ? match.payload : null
    // Large frames take a while to paint. The worker goes on in the meantime.
    if (match.kind !== 'paint' || match.exact) this._pumpLookahead()
    if (frame) {
      frame.requestId = undefined
      frame.presentationId = metadata.presentationId
      this._render(frame, false, true)
    }
    if (this._cueTracking && (match.kind === 'paint' || match.boundary)) {
      this._postWorkerMessage('cueTime', { time })
    }
    // Newer than what was shown, but not up to date: see what else there is
    if (match.kind === 'paint' && !match.exact) return this._paintLookahead(metadata)

    this._lookaheadShown(metadata.mediaTime)
    this._renderInfo({
      time,
      cached: !frame,
      renderTimeMs: frame?.renderTimeMs ?? 0,
      imageCount: frame?.images.length ?? 0,
      framesDropped: 0,
      pendingRenders: 0
    })
    return true
  }

  /** The canvas shows the subtitles of the video frame at mediaTime. @internal */
  private _lookaheadShown(_mediaTime: number): void {}

  /** Have the worker render the next frame that will be needed. True if it does. @internal */
  private _pumpLookahead(): boolean {
    const lookahead = this._lookahead
    if (!lookahead || this.busy || this._destroyed || !this._lookaheadActive()) return false
    const mediaTime = lookahead.next(performance.now(), this._videoPlaybackRateForWorker())
    if (mediaTime === null) return false
    this._lookaheadRequestId = this._nextDemandId++
    this._postWorkerMessage('demand', {
      time: mediaTime + this.timeOffset,
      force: lookahead.takeForce(),
      requestId: this._lookaheadRequestId,
      renderEpoch: this._renderEpoch,
      speculative: true
    })
    return true
  }

  /** @internal */
  private _finishLookahead(data: { images?: RenderImage[]; untilMs?: number }): void {
    this._lookaheadRequestId = -1
    const lookahead = this._lookahead!
    if (data.untilMs == null) lookahead.fail()
    else lookahead.resolve(data.images ? (data as PendingGPURender) : null, data.untilMs, performance.now())
    this._pumpLookahead()

    const wanted = this._lookaheadWanted
    if (wanted && !this.busy && this._lookaheadActive() && !this._paintLookahead(wanted)) {
      this._requestDemandRender(wanted)
    }
    this._pumpLookahead()
  }

  /** The worker has to draw again, as fonts or settings changed there. @internal */
  private _framesInvalid(): void {
    this._lookahead?.clear()
  }

  /** @internal */
  private _finishWorkerSlot(): void {
    let nextDemand: DemandMetadata | undefined
    if (this._pendingDemandTimes.length > 0) {
      if (this._pendingDemandTimes.length > 1) {
        const latestDemand = this._pendingDemandTimes[this._pendingDemandTimes.length - 1]
        latestDemand.force = latestDemand.force || this._pendingDemandTimes.some((demand) => demand.force)
        this._pendingDemandTimes.length = 0
        this._pendingDemandTimes.push(latestDemand)
      }

      nextDemand = this._pendingDemandTimes.shift()
    }

    if (this._shouldFlushObservedResize()) {
      this.busy = false
      this._flushObservedResize()
      if (this.busy) return
      if (nextDemand) nextDemand.force = true
    }

    if (nextDemand && !nextDemand.force) {
      // It waited for the worker, so its frame is over. Catching up would make
      // the next one wait as well; a frame that is still to come can be in time.
      this.busy = false
      if (this._pumpLookahead()) return
    }

    if (nextDemand) {
      if (!this._tryPresentPreparedDemand(nextDemand)) {
        this.busy = true
        this._demandRender(nextDemand)
        return
      }
    }

    this.busy = false
    this._pumpLookahead()
    this._primePreparedFrames(this._currentExactFrameMediaTime())
    this._dispatchNextPreparation()
    this._dispatchReadyWhenFrameBufferFilled()
  }

  /** @internal */
  private _tryPresentPreparedDemand(metadata: DemandMetadata): boolean {
    if (
      !this._frameTimeline ||
      this.framePrefetch <= 0 ||
      this._isVideoPausedForWorker() ||
      metadata.presentationId == null
    ) {
      return false
    }

    if (isStalePresentation(metadata.presentationId, this._latestPresentationId)) return true

    const frameIndex = presentedFrameIndex(this._frameTimeline, metadata.mediaTime)
    if (frameIndex < 0 || this._lastPresentedFrameIndex == null) return false
    if (frameIndex !== this._lastPresentedFrameIndex) return true
    if (metadata.width !== this._videoWidth || metadata.height !== this._videoHeight) return false

    const prepared = this._presentationOwner?.take(frameIndex)
    if (!prepared) return false

    if (prepared.width !== this._canvasctrl.width || prepared.height !== this._canvasctrl.height) {
      this._presentationOwner!.dispose(prepared)
      this._prepareForce = true
      return false
    }

    this._presentPreparedFrame(prepared, metadata.presentationId, metadata.expectedDisplayTime)
    return true
  }

  /** @internal */
  private _dispatchReadyWhenFrameBufferFilled(): void {
    if (
      !this._frameBufferReadyEvent ||
      this.busy ||
      (this._pendingDemandTimes?.length ?? 0) > 0 ||
      (this._prepareQueue?.length ?? 0) > 0 ||
      (this._prepareRequests?.size ?? 0) > 0
    ) {
      return
    }

    const event = this._frameBufferReadyEvent
    this._frameBufferReadyEvent = null
    this.dispatchEvent(
      new CustomEvent(event.type, event.requestId == null ? undefined : { detail: { requestId: event.requestId } })
    )
  }

  /** @internal */
  private _attachRefreshListeners(): void {
    if (this._destroyed || this._refreshListenersAttached) return
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && this._boundVisibilityChange) {
      document.addEventListener('visibilitychange', this._boundVisibilityChange, false)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && this._boundWindowResize) {
      window.addEventListener('resize', this._boundWindowResize, false)
    }
    this._refreshListenersAttached = true
  }

  /** @internal */
  private _detachRefreshListeners(): void {
    if (!this._refreshListenersAttached) return
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function' && this._boundVisibilityChange) {
      document.removeEventListener('visibilitychange', this._boundVisibilityChange, false)
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function' && this._boundWindowResize) {
      window.removeEventListener('resize', this._boundWindowResize, false)
    }
    this._refreshListenersAttached = false
  }

  /** @internal */
  private _stopRefreshSampling(): void {
    this._refreshRafGeneration = (this._refreshRafGeneration ?? 0) + 1
    if (this._refreshRafHandle != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._refreshRafHandle)
    }
    this._refreshRafHandle = null
    this._lastRefreshRafTime = undefined
  }

  /** @internal */
  private _startRefreshSampling(reset: boolean = false): void {
    if (
      this._destroyed ||
      !this._frameTimeline ||
      !this._canvasParent ||
      typeof requestAnimationFrame !== 'function'
    ) {
      return
    }

    const samples = (this._refreshSamples ??= [])
    if (reset) {
      // Always discard stale samples on display/timeline resets, even while
      // paused or hidden, so resuming on a different-refresh monitor re-samples.
      this._stopRefreshSampling()
      samples.length = 0
    }

    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this._stopRefreshSampling()
      return
    }

    if ((this._video || this._videoFrameClock) && this._isVideoPausedForWorker()) {
      this._stopRefreshSampling()
      return
    }

    if (this._refreshRafHandle != null) return
    if (!reset && samples.length >= AkariSub.REFRESH_SAMPLE_TARGET) return

    const generation = ++this._refreshRafGeneration
    let ticks = 0
    const sample = (time: number): void => {
      if (generation !== this._refreshRafGeneration) return
      this._refreshRafHandle = null
      if (
        this._destroyed ||
        !this._frameTimeline ||
        (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
        ((this._video || this._videoFrameClock) && this._isVideoPausedForWorker())
      ) {
        this._lastRefreshRafTime = undefined
        return
      }

      ticks++
      if (Number.isFinite(this._lastRefreshRafTime)) {
        const interval = time - this._lastRefreshRafTime!
        if (interval >= 2 && interval <= 50) {
          samples.push(interval)
          if (samples.length > AkariSub.REFRESH_SAMPLE_TARGET) samples.shift()
        }
      }
      this._lastRefreshRafTime = time

      if (samples.length >= AkariSub.REFRESH_SAMPLE_TARGET || ticks >= AkariSub.MAX_REFRESH_SAMPLING_TICKS) {
        this._lastRefreshRafTime = undefined
        return
      }

      this._refreshRafHandle = requestAnimationFrame(sample)
    }

    this._refreshRafHandle = requestAnimationFrame(sample)
  }

  /** @internal */
  private _syncStagedCanvasLayout(stage: HTMLCanvasElement): void {
    stage.style.display = 'block'
    stage.style.position = 'absolute'
    stage.style.pointerEvents = 'none'
    stage.style.top = this._canvas.style.top
    stage.style.left = this._canvas.style.left
    stage.style.width = this._canvas.style.width
    stage.style.height = this._canvas.style.height
    stage.style.willChange = 'opacity'
    stage.style.zIndex = '0'
  }

  /** @internal */
  private _maxStagePoolSize(): number {
    return Math.max(2, (this.framePrefetch || 0) + 2)
  }

  /** @internal */
  private _hasActiveColorMatrix(): boolean {
    const target = this._videoColorProfile?.matrix ?? this._videoColorSpace
    if (!this._lastSubtitleColorSpace || !target) return false
    return getColorMatrix3(this._lastSubtitleColorSpace, target) !== IDENTITY_COLOR_MATRIX
  }

  /** @internal */
  private _supportsBitmapRenderer(): boolean {
    return (
      typeof ImageBitmapRenderingContext !== 'undefined' &&
      typeof ImageBitmapRenderingContext.prototype?.transferFromImageBitmap === 'function'
    )
  }

  /** @internal */
  private _clearBitmapAnd2dStagePools(): void {
    if (this._bitmapStagePool) {
      for (const entry of this._bitmapStagePool) {
        entry.canvas.width = 0
        entry.canvas.height = 0
        try {
          entry.ctx.transferFromImageBitmap(null)
        } catch {
          // Ignore invalid/mock contexts on teardown.
        }
      }
      this._bitmapStagePool.length = 0
    }
    if (this._2dStagePool) {
      for (const canvas of this._2dStagePool) {
        canvas.width = 0
        canvas.height = 0
      }
      this._2dStagePool.length = 0
    }
  }

  /** @internal */
  private _clearWebGPUStagePool(): void {
    if (!this._webgpuStagePool || this._webgpuStagePool.length === 0) return
    const webgpuRenderer =
      this._rendererType === 'webgpu' ? (this._gpuRenderer as WebGPURenderer | null) : null
    for (const stage of this._webgpuStagePool) {
      webgpuRenderer?.releaseCanvas(stage)
    }
    this._webgpuStagePool.length = 0
  }

  /** @internal */
  private _clearStagePools(): void {
    this._clearBitmapAnd2dStagePools()
    this._clearWebGPUStagePool()
  }

  /** @internal */
  private _releaseStage(stage: HTMLCanvasElement): void {
    if (!this._destroyed) {
      const retained = this._gpuRecoveryOwner?.snapshot
      if (retained && 'stage' in retained && retained.stage === stage) {
        this._materializeGPUSnapshot(retained)
      }
    }

    const kind = this._stageKinds?.get(stage)
    if (kind === 'bitmaprenderer') {
      const ctx = this._bitmapStageContexts?.get(stage)
      if (!this._destroyed && ctx && (this._bitmapStagePool ??= []).length < this._maxStagePoolSize()) {
        // Do not call transferFromImageBitmap(null) on a full-size pooled
        // canvas: Chromium allocates and zero-fills a fresh WxH transparent
        // bitmap (~37 ms at 4K). The detached stage is overwritten directly on
        // the next transferFromImageBitmap(nextBitmap) and zeroed on eviction/destroy.
        this._bitmapStagePool.push({ canvas: stage, ctx })
        return
      }
      stage.width = 0
      stage.height = 0
      try {
        ctx?.transferFromImageBitmap(null)
      } catch {
        // Ignore invalid/mock contexts.
      }
      return
    }

    if (kind === 'webgpu') {
      if (
        !this._destroyed &&
        this._rendererType === 'webgpu' &&
        this._gpuRenderer instanceof WebGPURenderer &&
        (this._webgpuStagePool ??= []).length < this._maxStagePoolSize()
      ) {
        this._webgpuStagePool.push(stage)
        return
      }
      if (this._rendererType === 'webgpu') {
        ;(this._gpuRenderer as WebGPURenderer | null)?.releaseCanvas(stage)
      }
      return
    }

    if (kind === '2d') {
      if (!this._destroyed && (this._2dStagePool ??= []).length < this._maxStagePoolSize()) {
        this._2dStagePool.push(stage)
      } else {
        stage.width = 0
        stage.height = 0
      }
      return
    }

    if (this._rendererType === 'webgpu') {
      ;(this._gpuRenderer as WebGPURenderer | null)?.releaseCanvas(stage)
    }
  }

  /** @internal */
  private _currentExactFrameIndex(): number | undefined {
    if (!this._frameTimeline) return undefined
    const currentTime = this._clockCurrentTime()
    if (currentTime == null) return undefined
    if (!this._isVideoPausedForWorker() && this._lastPresentedFrameIndex != null) {
      return this._lastPresentedFrameIndex
    }
    return presentedFrameIndex(this._frameTimeline, currentTime)
  }

  /** @internal */
  private _currentExactFrameMediaTime(): number {
    const index = this._currentExactFrameIndex()
    if (index != null && this._frameTimeline) return this._frameTimeline[index]
    return this._clockCurrentTime() ?? 0
  }

  /** Make a freshly painted base canvas visible without discarding future prefetch. */
  private _activateBaseCanvas(presentedIndex?: number): void {
    this._lastPaintedEpoch = this._renderEpoch
    if (presentedIndex != null) this._lastPaintedFrameIndex = presentedIndex
    if (!this._presentationOwner) return
    this._presentationOwner.activateBase(presentedIndex)
  }

  /** @internal */
  private _activateBaseCanvasAfterGPUWork(
    renderEpoch: number = this._renderEpoch,
    presentedIndex?: number
  ): Promise<boolean> | null {
    if (
      this._rendererType !== 'webgpu' ||
      !(this._gpuRenderer instanceof WebGPURenderer) ||
      !this._presentationOwner?.hasActiveStages()
    ) {
      this._activateBaseCanvas(presentedIndex)
      return null
    }

    const renderer = this._gpuRenderer
    let submittedWork: Promise<void>
    try {
      submittedWork = renderer.submittedWorkDone()
    } catch {
      return Promise.resolve(false)
    }

    return submittedWork.then(
      () => {
        if (this._destroyed || renderEpoch !== this._renderEpoch) return false
        this._activateBaseCanvas(presentedIndex)
        return true
      },
      () => {
        // Keep the last committed stage visible when the GPU device/queue is lost.
        return false
      }
    )
  }

  /** @internal */
  private _stagePreparedFrame(index: number, frame: PreparedFrame, allowWebGPU: boolean = true): void {
    if (!this._canvasParent || !frame.bitmap || this._destroyed) return

    const prepareStageElement = (stage: HTMLCanvasElement): void => {
      if (stage.width !== frame.width) stage.width = frame.width
      if (stage.height !== frame.height) stage.height = frame.height
      this._syncStagedCanvasLayout(stage)
      stage.style.opacity = '0'
    }

    const registerStage = (
      stage: HTMLCanvasElement,
      kind: 'bitmaprenderer' | 'webgpu' | '2d',
      ready: boolean
    ): void => {
      frame.index = index
      frame.stage = stage
      frame.ready = ready
      ;(this._stageKinds ??= new WeakMap()).set(stage, kind)
      this._presentation.register(stage, index)
    }

    const scheduleStagedFrame = (): void => {
      const targetDisplayTime = this._predictedDisplayTimes.get(index)
      if (Number.isFinite(targetDisplayTime)) {
        frame.targetDisplayTime = targetDisplayTime
      }
      this._presentation.scheduleNext()
    }

    const needsColorMatrix = this._hasActiveColorMatrix()
    const webgpuRenderer =
      allowWebGPU && this._rendererType === 'webgpu' && this._gpuRenderer instanceof WebGPURenderer
        ? this._gpuRenderer
        : null
    const needsWebGPUColorTransform = webgpuRenderer !== null && (needsColorMatrix || this._shouldUseHdr())

    // Fast path: zero-copy ImageBitmapRenderingContext.transferFromImageBitmap
    // when no YCbCr color matrix or WebGPU HDR extended tone mapping is active.
    if (!needsColorMatrix && !needsWebGPUColorTransform && this._supportsBitmapRenderer()) {
      const pool = (this._bitmapStagePool ??= [])
      const pooled = pool.pop()
      let stage: HTMLCanvasElement
      let bitmapCtx: ImageBitmapRenderingContext | null = null

      if (pooled) {
        stage = pooled.canvas
        bitmapCtx = pooled.ctx
      } else {
        stage = document.createElement('canvas')
        try {
          const candidate = stage.getContext('bitmaprenderer')
          if (candidate && typeof candidate.transferFromImageBitmap === 'function') {
            bitmapCtx = candidate
          }
        } catch {
          bitmapCtx = null
        }
      }

      if (bitmapCtx) {
        prepareStageElement(stage)

        let transferred = false
        try {
          bitmapCtx.transferFromImageBitmap(frame.bitmap)
          transferred = true
        } catch {
          transferred = false
        }

        if (transferred) {
          ;(this._bitmapStageContexts ??= new WeakMap()).set(stage, bitmapCtx)
          frame.gpuStage = false
          // transferFromImageBitmap consumes and transfers ownership of bitmap.
          frame.bitmap = undefined
          registerStage(stage, 'bitmaprenderer', true)
          if (!stage.isConnected) this._canvasParent.appendChild(stage)
          scheduleStagedFrame()
          return
        }
      }
    }

    // WebGPU path: pooled swap-chain canvases when a GPU color/HDR transform is
    // active or when bitmaprenderer is unavailable.
    let stage: HTMLCanvasElement | undefined
    let rendered = false
    if (webgpuRenderer) {
      const pool = (this._webgpuStagePool ??= [])
      stage = pool.pop() ?? document.createElement('canvas')
      prepareStageElement(stage)
      registerStage(stage, 'webgpu', false)

      // A WebGPU canvas is a presentation surface, not retained bitmap storage.
      // Connect it before submitting work so Chromium cannot discard a frame
      // rendered into a detached/never-composited swap chain.
      if (!stage.isConnected) this._canvasParent.appendChild(stage)
      try {
        rendered = webgpuRenderer.renderBitmapToCanvas(stage, frame.bitmap, frame.width, frame.height)
      } catch {
        rendered = false
      }
      if (!rendered) {
        this._presentation.remove(stage)
        stage = undefined
        frame.stage = undefined
      }
    }

    frame.gpuStage = rendered
    if (!rendered) {
      // Pooled Canvas2D fallback (also applies CSS SVG filter when YCbCr matrix
      // conversion is active without WebGPU).
      const pool = (this._2dStagePool ??= [])
      stage = pool.pop() ?? document.createElement('canvas')
      prepareStageElement(stage)
      registerStage(stage, '2d', false)

      // A synchronized context guarantees drawImage has entered the canvas
      // presentation pipeline before this hidden stage is compositor-scheduled.
      // desynchronized:true can expose a newly appended but not-yet-painted layer.
      const context = stage.getContext('2d', this._canvas2dSettings())
      if (!context) {
        this._presentation.remove(stage)
        frame.stage = undefined
        frame.bitmap.close()
        frame.bitmap = undefined
        return
      }
      context.filter = needsColorMatrix && this._gpuRenderer ? this._currentCanvasFilter() : 'none'
      context.clearRect(0, 0, frame.width, frame.height)
      context.drawImage(frame.bitmap, 0, 0)
      frame.ready = true
      frame.gpuStage = false
      if (!stage.isConnected) this._canvasParent.appendChild(stage)
    }

    frame.bitmap.close()
    frame.bitmap = undefined

    if (webgpuRenderer && rendered) {
      // WebGPU queue submission is ordered. The target is still multiple video
      // frames ahead, and waiting on the whole queue creates a teardown race:
      // a demand handoff can unconfigure this context while the readiness
      // promise is pending, rejecting it and starving prefetch forever.
      frame.ready = true
    }

    scheduleStagedFrame()
  }

  /** @internal */
  private _recordPresentationClock(frameIndex: number, mediaTime: number, expectedDisplayTime?: number): void {
    const timeline = this._frameTimeline
    const playbackRate = this._videoPlaybackRateForWorker()
    if (timeline && frameIndex >= 0) {
      this._predictedDisplayTimes.delete(frameIndex)
    }
    if (
      !timeline ||
      frameIndex < 0 ||
      frameIndex + 1 >= timeline.length ||
      !Number.isFinite(expectedDisplayTime) ||
      playbackRate <= 0
    ) {
      return
    }

    if (
      (Number.isFinite(this._lastClockMediaTime) &&
        (mediaTime <= this._lastClockMediaTime! || Math.abs(mediaTime - this._lastClockMediaTime!) > 0.5)) ||
      (Number.isFinite(this._lastClockPlaybackRate) && this._lastClockPlaybackRate !== playbackRate)
    ) {
      this._displayClockOffsets.length = 0
      this._predictedDisplayTimes.clear()
      this._displayGridAnchorMs = undefined
    }
    this._lastClockMediaTime = mediaTime
    this._lastClockPlaybackRate = playbackRate

    this._displayGridAnchorMs = expectedDisplayTime
    const frameMediaTime = timeline[frameIndex]
    this._displayClockOffsets.push(expectedDisplayTime! - (frameMediaTime * 1000) / playbackRate)
    if (this._displayClockOffsets.length > 12) this._displayClockOffsets.shift()

    const refreshInterval = estimateRefreshIntervalMs(this._refreshSamples)
    const targetDisplayTime = predictFrameDisplayTimeMs(
      timeline[frameIndex + 1],
      playbackRate,
      this._displayClockOffsets,
      this._displayGridAnchorMs,
      refreshInterval
    )
    if (!Number.isFinite(targetDisplayTime)) return

    this._predictedDisplayTimes.set(frameIndex + 1, targetDisplayTime!)
    const prepared = this._presentationOwner?.get(frameIndex + 1)
    if (prepared) {
      prepared.targetDisplayTime = targetDisplayTime
      this._presentationOwner!.scheduleNext()
    }
  }

  /** @internal */
  private _clearPreparedFrames(preservePresentation: boolean = true): void {
    this._presentationOwner?.clear(preservePresentation)
    this._predictedDisplayTimes.clear()
    this._displayClockOffsets.length = 0
    this._displayGridAnchorMs = undefined
    this._lastClockMediaTime = undefined
    this._lastClockPlaybackRate = undefined
    this._lastPresentedFrameIndex = undefined
    this._prepareQueue.length = 0
    this._prepareRequests.clear()
  }

  /** @internal */
  private _isPrefetchActive(): boolean {
    return (
      this._frameTimeline != null &&
      this.framePrefetch > 0 &&
      !this._prefetchSuspended &&
      !((this._prepareFailureEpoch ?? -1) >= 0 && this._prepareFailureEpoch === this._renderEpoch)
    )
  }

  /** @internal */
  private _framePeriodMsAt(frameIndex?: number): number | null {
    const timeline = this._frameTimeline
    if (!timeline || timeline.length < 2) return null
    const rawRate = Math.abs(this._videoPlaybackRateForWorker())
    if (!Number.isFinite(rawRate) || rawRate === 0) return null
    const playbackRate = Math.max(0.1, rawRate)

    // Use the local median of up to 5 adjacent intervals so single-frame VFR
    // glitches or long still-frame gaps do not skew overload detection.
    const center = frameIndex != null && frameIndex >= 0 ? Math.min(frameIndex, timeline.length - 2) : 0
    const start = Math.max(0, center - 2)
    const end = Math.min(timeline.length - 2, center + 2)
    const intervals: number[] = []
    for (let i = start; i <= end; i++) {
      const dt = timeline[i + 1] - timeline[i]
      if (Number.isFinite(dt) && dt > 0) intervals.push(dt)
    }
    if (intervals.length === 0) return null
    intervals.sort((a, b) => a - b)
    const medianSec = intervals[intervals.length >> 1]
    const periodMs = (medianSec * 1000) / playbackRate
    return periodMs >= 1 && periodMs <= 1000 ? periodMs : null
  }

  /** @internal */
  private _suspendPrefetch(): void {
    this._prefetchSuspended = true
    this._fastRenderStreak = 0
    if (this._prepareQueue) this._prepareQueue.length = 0
  }

  /** @internal */
  private _observeRenderDuration(durationMs: number, frameIndex?: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 2000) return
    const framePeriodMs = this._framePeriodMsAt(frameIndex)
    if (framePeriodMs == null) return

    if (!this._prefetchSuspended) {
      if (durationMs > framePeriodMs * AkariSub.PREFETCH_SUSPEND_RATIO) {
        this._slowRenderStreak = (this._slowRenderStreak ?? 0) + 1
        this._fastRenderStreak = 0
        if (this._slowRenderStreak >= AkariSub.PREFETCH_SUSPEND_STREAK) {
          this._suspendPrefetch()
        }
      } else {
        this._slowRenderStreak = 0
      }
      return
    }

    if (durationMs < framePeriodMs * AkariSub.PREFETCH_RESUME_RATIO) {
      this._fastRenderStreak = (this._fastRenderStreak ?? 0) + 1
      if (this._fastRenderStreak >= AkariSub.PREFETCH_RESUME_STREAK) {
        this._prefetchSuspended = false
        this._slowRenderStreak = 0
        this._fastRenderStreak = 0
        this._consecutiveObsoleteFallbacks = 0
      }
    } else {
      this._fastRenderStreak = 0
    }
  }

  /** @internal */
  private _primePreparedFrames(mediaTime: number): void {
    const timeline = this._frameTimeline
    if (!this._isPrefetchActive() || !timeline || timeline.length === 0 || this._destroyed) {
      return
    }

    const currentIndex = presentedFrameIndex(timeline, mediaTime)
    const lastIndex = Math.min(timeline.length - 1, currentIndex + this.framePrefetch)

    this._presentationOwner?.prune(currentIndex, lastIndex)

    const queued = this._prepareQueue.filter((index) => index > currentIndex && index <= lastIndex)
    this._prepareQueue.length = 0
    this._prepareQueue.push(...queued)

    const requested = new Set<number>()
    for (const request of this._prepareRequests.values()) requested.add(request.index)
    for (const index of this._prepareQueue) requested.add(index)

    for (let index = currentIndex + 1; index <= lastIndex; index++) {
      if (!this._presentationOwner?.has(index) && !requested.has(index)) this._prepareQueue.push(index)
    }
  }

  /** @internal */
  private _dispatchNextPreparation(): void {
    if (this.busy || !this._workerReady || !this._isPrefetchActive() || !this._frameTimeline) {
      return
    }

    let index: number | undefined
    while ((index = this._prepareQueue.shift()) != null) {
      if (!this._presentationOwner?.has(index)) break
    }
    if (index == null) return

    const time = subtitleTimeForFrame(this._frameTimeline, index)
    if (!Number.isFinite(time)) return

    const prepareId = this._nextPrepareId++
    this._prepareRequests.set(prepareId, { index, renderEpoch: this._renderEpoch, dispatchedAt: performance.now() })
    this.busy = true
    const force = this._prepareForce
    this._prepareForce = false
    this._prepareDirtiedBaseline = true
    this._postWorkerMessage('prepare', {
      time: time + this.timeOffset,
      prepareId,
      renderEpoch: this._renderEpoch,
      force
    })
  }

  /** @internal */
  private _preparedFrame(data: {
    prepareId: number
    renderEpoch: number
    time: number
    width?: number
    height?: number
    bitmap?: ImageBitmap
    failed?: boolean
  }): void {
    const request = this._prepareRequests.get(data.prepareId)
    this._prepareRequests.delete(data.prepareId)

    const validEpoch =
      request != null && request.renderEpoch === this._renderEpoch && data.renderEpoch === this._renderEpoch
    if (data.failed && validEpoch) {
      // A snapshot failure must not immediately enqueue the same frame again.
      // Fall back to demand rendering for this epoch and let a later epoch retry.
      this._prepareFailureEpoch = this._renderEpoch
      this._prepareQueue.length = 0
    } else if (validEpoch && request?.dispatchedAt != null) {
      this._observeRenderDuration(performance.now() - request.dispatchedAt, request.index)
    }

    if (request?.presentation) {
      const presentation = request.presentation
      const currentIndex = this._currentExactFrameIndex()
      const obsolete = currentIndex != null && request.index < currentIndex
      const paintedThisEpoch = this._lastPaintedEpoch === this._renderEpoch
      const lastPaintedIndex = paintedThisEpoch ? (this._lastPaintedFrameIndex ?? -1) : -1
      const priorObsoleteFallbacks = this._consecutiveObsoleteFallbacks ?? 0
      const pendingCount = this._pendingDemandTimes?.length ?? 0
      // Under sustained overload (renderTime > framePeriod), every fallback
      // frame arrives behind the playhead. After one transient skip, present
      // the completed frame instead of discarding forever and suspend prefetch
      // so normal demand rendering can keep presenting frames.
      const rescueObsolete =
        obsolete && request.index > lastPaintedIndex && (priorObsoleteFallbacks >= 1 || pendingCount === 0)

      const stalePresentation = isStalePresentation(presentation.presentationId, this._latestPresentationId)
      if (data.bitmap && validEpoch && !stalePresentation && (!obsolete || rescueObsolete)) {
        if (rescueObsolete) {
          this._suspendPrefetch()
        }
        this._consecutiveObsoleteFallbacks = 0
        this._lastPaintedEpoch = this._renderEpoch
        this._lastPaintedFrameIndex = request.index
        this._presentPreparedFrame(
          {
            width: data.width ?? this._canvasctrl.width,
            height: data.height ?? this._canvasctrl.height,
            bitmap: data.bitmap,
            index: request.index,
            time: data.time
          },
          presentation.presentationId!,
          presentation.expectedDisplayTime
        )
        this._prepareForce = true
        this._finishWorkerSlot()
        return
      }

      data.bitmap?.close()
      if (validEpoch && stalePresentation) {
        this._prepareForce = true
        this._finishWorkerSlot()
        return
      }
      if (validEpoch && obsolete) {
        this._consecutiveObsoleteFallbacks = priorObsoleteFallbacks + 1
        this._prepareForce = true
        this._finishWorkerSlot()
        return
      }

      if (validEpoch) {
        this._demandRender({ ...presentation, preparedPresentationAttempted: true })
        return
      }

      this._prepareForce = true
      this._finishWorkerSlot()
      return
    }

    const currentIndex = this._currentExactFrameIndex() ?? -1

    if (
      request &&
      data.bitmap &&
      request.renderEpoch === this._renderEpoch &&
      data.renderEpoch === this._renderEpoch &&
      request.index >= currentIndex
    ) {
      const prepared: PreparedFrame = {
        width: data.width ?? this._canvasctrl.width,
        height: data.height ?? this._canvasctrl.height,
        bitmap: data.bitmap,
        index: request.index,
        time: data.time
      }
      this._stagePreparedFrame(request.index, prepared)
      this._presentation.store(request.index, prepared)
    } else {
      data.bitmap?.close()
    }

    // Preparations share libass' changed-frame baseline with demand renders but
    // paint to a different canvas; force complete snapshots afterwards.
    this._prepareForce = true

    this._finishWorkerSlot()
  }

  /** @internal */
  private _presentPreparedFrame(frame: PreparedFrame, presentationId: number, expectedDisplayTime?: number): void {
    if (!this._activatePresentation(presentationId, frame.time)) {
      this._presentation.reject(frame)
      return
    }

    this._prepareDirtiedBaseline = true
    this._consecutiveObsoleteFallbacks = 0
    if (frame.index != null) {
      this._lastPaintedEpoch = this._renderEpoch
      this._lastPaintedFrameIndex = frame.index
    }

    const { bitmap, width, height, stage } = frame
    if (stage) {
      this._presentation.present(frame, expectedDisplayTime)
      return
    }

    if (!bitmap) return

    if (
      this._canvasParent &&
      !this._hasActiveColorMatrix() &&
      !(this._gpuRenderer instanceof WebGPURenderer && this._shouldUseHdr()) &&
      this._supportsBitmapRenderer()
    ) {
      this._stagePreparedFrame(frame.index ?? -1, frame, false)
      if (frame.stage) {
        this._presentation.present(frame, expectedDisplayTime)
        return
      }
      if (!frame.bitmap) return
    }

    let retainedBitmap = false
    try {
      if (this._gpuRenderer) {
        const sequence = this._gpuSnapshotPool ? this._gpuRecovery.sequence() : 0
        let painted: boolean | void = false
        try {
          painted = this._gpuRenderer.renderBitmaps([{ image: bitmap, x: 0, y: 0 }], width, height)
        } catch (error) {
          console.warn('[AkariSub] GPU prepared-frame presentation failed; using Canvas2D fallback.', error)
        }
        if (painted === false) {
          frame.bitmap = bitmap
          frame.replaceAll = true
          this._stagePreparedFrame(-1, frame, false)
          if (frame.stage) this._presentation.commit(frame)
          retainedBitmap = !frame.bitmap
          return
        }
        const snapshot = this._snapshotRenderImages(
          [{ image: bitmap, x: 0, y: 0, w: width, h: height }],
          width,
          height,
          { sequence, ownsBitmaps: true }
        )
        retainedBitmap = !!(snapshot && 'images' in snapshot && snapshot.ownsBitmaps)
        const completion = this._activateBaseCanvasAfterGPUWork(this._renderEpoch, frame.index) ?? true
        void this._gpuRecovery.retainAfter(completion, snapshot)
        return
      }

      if (this._ctx) {
        this._dirtyRects?.invalidate()
        this._ctx.clearRect(0, 0, width, height)
        this._ctx.drawImage(bitmap, 0, 0)
        this._activateBaseCanvas(frame.index)
        return
      }

      this._postWorkerMessage(
        'presentFrame',
        { bitmap, presentationId, renderEpoch: this._renderEpoch, frameIndex: frame.index },
        [bitmap]
      )
    } finally {
      if (!retainedBitmap && (this._ctx || this._gpuRenderer)) bitmap.close()
    }
  }

  /** @internal */
  private _presentedFrame(data: { presentationId: number; renderEpoch?: number; frameIndex?: number }): void {
    if (
      (data.renderEpoch != null && data.renderEpoch !== this._renderEpoch) ||
      isStalePresentation(data.presentationId, this._latestPresentationId)
    ) {
      return
    }
    this._activateBaseCanvas(data.frameIndex)
  }

  // Advance the presentation watermark only when a frame enters the pipeline,
  // not when an RVFC is merely queued (avoids starving the in-flight render).
  /** @internal */
  private _activatePresentation(presentationId: number, time?: number): boolean {
    if (isStalePresentation(presentationId, this._latestPresentationId)) return false
    this._latestPresentationId = presentationId
    if (this._workerReady) this._postWorkerMessage('presentation', { presentationId, time })
    return true
  }

  /** @internal */
  private _bumpRenderEpoch(): void {
    this._renderEpoch++
    this._lookahead?.clear()
    this._lookaheadWanted = null
    this._prepareFailureEpoch = -1
    this._consecutiveObsoleteFallbacks = 0
    this._lastPaintedEpoch = -1
    this._lastPaintedFrameIndex = undefined
    this._slowRenderStreak = 0
    this._fastRenderStreak = 0
    this._pendingDemandTimes.length = 0
    this._demandTimings.clear()
    this._clearPendingGPURender()
    this._clearPreparedFrames()
    this._prepareForce = true
  }

  /**
   * Account for one unacknowledged append. Throws instead of queueing without
   * bound; callers should retry after the worker catches up.
   * @internal
   */
  private _reserveStreaming(bytes: number): void {
    if (
      this._pendingStreamingSizes.length >= MAX_STREAM_PENDING_MESSAGES ||
      this._pendingStreamingBytes + bytes > MAX_STREAM_PENDING_BYTES
    ) {
      throw new Error('Streaming backlog: the worker has not processed earlier appends yet')
    }
    this._pendingStreamingSizes.push(bytes)
    this._pendingStreamingBytes += bytes
  }

  /** @internal */
  private _streamingAck(): void {
    this._pendingStreamingBytes -= this._pendingStreamingSizes.shift() ?? 0
  }

  /** @internal */
  private _sendMutatingMessage(target: string, data: Record<string, any> = {}, transferable?: Transferable[]): void {
    this._bumpRenderEpoch()
    void this.sendMessage(target, data, transferable).then(() => this._syncClockAfterEdits())
  }

  /** Sync, and repaint while paused, once for all edits made in the same task. @internal */
  private _syncClockAfterEdits(): void {
    if (this._editSyncPending) return
    this._editSyncPending = true
    queueMicrotask(() => {
      this._editSyncPending = false
      this._syncVideoClock()
    })
  }

  /** @internal */
  private _flushCreatedEvents(): void {
    const events = this._pendingCreatedEvents
    if (!events?.length) return
    this._pendingCreatedEvents = []
    if (this._destroyed) return
    this._worker.postMessage(
      events.length === 1 ? { target: 'createEvent', event: events[0] } : { target: 'createEvents', events }
    )
  }

  /** @internal */
  private _cancelRVFC(): void {
    this._rvfcGeneration++

    if (this._video && this._rvfcHandle != null) {
      const cancelVideoFrameCallback = (this._video as any).cancelVideoFrameCallback
      if (typeof cancelVideoFrameCallback === 'function') {
        try {
          cancelVideoFrameCallback.call(this._video, this._rvfcHandle)
        } catch {
          // Some browser/polyfill combinations can throw for already-fired
          // handles. The generation guard below still rejects stale callbacks.
        }
      }
    }

    this._rvfcHandle = null
  }

  /** @internal */
  private _scheduleRVFC(video: HTMLVideoElement | undefined = this._video): void {
    if (!this._onDemandRender || !video || this._destroyed) return

    const requestVideoFrameCallback = (video as any).requestVideoFrameCallback
    if (typeof requestVideoFrameCallback !== 'function') return

    const generation = this._rvfcGeneration
    this._rvfcHandle = requestVideoFrameCallback.call(
      video,
      (now: number, metadata: VideoFrameCallbackMetadata): void => {
        if (this._video === video && generation === this._rvfcGeneration) {
          this._rvfcHandle = null
        }

        if (this._destroyed || this._video !== video || generation !== this._rvfcGeneration) return

        if (
          this._playstate &&
          !video.paused &&
          !video.ended &&
          !video.seeking &&
          this._lastRvfcMediaTime != null &&
          metadata.mediaTime > this._lastRvfcMediaTime
        ) {
          this._playstate = false
          this._syncVideoClock()
        }
        this._lastRvfcMediaTime = metadata.mediaTime

        this._handleRVFC(now, metadata)
      }
    )
  }

  /** @internal */
  private _closeRenderImages(images: RenderImage[]): void {
    for (const image of images) {
      if (typeof ImageBitmap !== 'undefined' && image.image instanceof ImageBitmap) {
        image.image.close()
      }
    }
  }

  /** @internal */
  private _recycleRenderBuffers(images: RenderImage[]): void {
    if (this._destroyed || !this._workerReady || !this._worker || images.length === 0) return

    let first: ArrayBuffer | null = null
    let extra: Set<ArrayBuffer> | null = null

    for (let i = 0; i < images.length; i++) {
      const img = images[i].image
      const buf =
        img instanceof ArrayBuffer
          ? img
          : img instanceof Uint8ClampedArray || img instanceof Uint8Array
            ? img.buffer
            : null
      if (!(buf instanceof ArrayBuffer) || buf.byteLength === 0) continue
      if (first === null) {
        first = buf
      } else if (buf !== first) {
        if (!extra) {
          extra = new Set<ArrayBuffer>()
          extra.add(first)
        }
        extra.add(buf)
      }
    }

    if (extra) {
      const buffers = [...extra]
      try {
        this._worker.postMessage({ target: 'recycleBuffer', buffers }, buffers)
      } catch {
        // Buffer may already be detached or worker terminated.
      }
    } else if (first) {
      try {
        this._worker.postMessage({ target: 'recycleBuffer', buffer: first }, [first])
      } catch {
        // Buffer may already be detached or worker terminated.
      }
    }
  }

  /** @internal */
  private _isVideoPausedForWorker(): boolean {
    if (this._video) return this._video.paused || this._video.ended || this._playstate
    if (this._videoFrameClock) return this._videoFrameClock.paused || this._playstate
    return true
  }

  /** @internal */
  private _videoPlaybackRateForWorker(): number {
    const playbackRate = this._video?.playbackRate ?? this._videoFrameClock?.rate ?? 1
    return Number.isFinite(playbackRate) ? playbackRate : 1
  }

  /** @internal */
  private _clockCurrentTime(): number | undefined {
    if (this._video) {
      const currentTime = this._video.currentTime
      return Number.isFinite(currentTime) ? currentTime : 0
    }
    if (this._videoFrameClock) return this._videoFrameClock.currentTime
    return undefined
  }

  /** @internal */
  private _setVideoClockStateFromEvent(event?: Event): void {
    if (!event || !this._video) return

    switch (event.type) {
      case 'play':
      case 'playing':
        this._playstate = false
        break
      case 'pause':
      case 'ended':
      case 'seeking':
      case 'waiting':
        this._playstate = true
        break
      case 'seeked':
        this._playstate = this._video.paused || this._video.ended
        break
    }
  }

  /** @internal */
  private _currentVideoTimeWithOffset(): number {
    return (this._clockCurrentTime() ?? 0) + this.timeOffset
  }

  /** @internal */
  private _syncVideoClock(event?: Event): void {
    if (this._destroyed) return
    if (this._video) this._setVideoClockStateFromEvent(event)
    else if (!this._videoFrameClock) return

    const currentTime = this._currentVideoTimeWithOffset()
    const playbackRate = this._videoPlaybackRateForWorker()
    const isPaused = this._isVideoPausedForWorker()

    const previousSyncedTime = this._lastSyncedMediaTime
    const previousSyncedRate = this._lastSyncedPlaybackRate

    const isPassiveNetworkEvent = event?.type === 'progress' || event?.type === 'stalled'
    if (
      isPassiveNetworkEvent &&
      this._lastSyncedPaused === isPaused &&
      previousSyncedTime === currentTime &&
      previousSyncedRate === playbackRate
    ) {
      return
    }
    this._lastSyncedPaused = isPaused
    this._lastSyncedMediaTime = currentTime
    this._lastSyncedPlaybackRate = playbackRate

    if (this._prefetchSuspended) {
      const rateDecreased =
        previousSyncedRate != null && Math.abs(playbackRate) < Math.abs(previousSyncedRate) - 0.05
      const largeSeek =
        (event?.type === 'seeking' || event?.type === 'seeked') &&
        previousSyncedTime != null &&
        Math.abs(currentTime - previousSyncedTime) > 5
      if (rateDecreased || largeSeek) {
        this._prefetchSuspended = false
        this._slowRenderStreak = 0
        this._fastRenderStreak = 0
        this._consecutiveObsoleteFallbacks = 0
      }
    }

    if (this._frameTimeline) {
      if (isPaused) this._stopRefreshSampling()
      else this._startRefreshSampling()
    }

    this.setCurrentTime(isPaused, currentTime, playbackRate)

    if (!this._onDemandRender) return

    // RVFC and presentVideoFrame render ahead while frames are advancing. When
    // playback pauses, stalls, or seeks, the last ahead render can be visibly
    // in the future. Force an exact render at the displayed media time.
    // `progress` and `stalled` only reflect network fetch activity and must not
    // invalidate prepared frames or force paused re-renders.
    const shouldRenderExactFrame =
      !isPassiveNetworkEvent &&
      (isPaused ||
        event?.type === 'pause' ||
        event?.type === 'seeking' ||
        event?.type === 'seeked' ||
        event?.type === 'waiting' ||
        event?.type === 'ended')

    if (shouldRenderExactFrame) {
      this._bumpRenderEpoch()
      const presentationId = this._nextPresentationId++
      // Pause/seek is terminal: supersede any speculative play-ahead immediately.
      this._activatePresentation(presentationId)
      this._requestDemandRender({
        mediaTime: currentTime - this.timeOffset,
        width: this._video?.videoWidth || this._videoFrameClock?.width || this._videoWidth || 0,
        height: this._video?.videoHeight || this._videoFrameClock?.height || this._videoHeight || 0,
        force: true,
        presentationId
      })
    }
  }

  /** @internal */
  private _requestDemandRender(metadata: DemandMetadata): void {
    if (!this._workerReady) {
      this._enqueueDemand(metadata)
      return
    }

    if (this.busy) {
      this._enqueueDemand(metadata)
    } else {
      this.busy = true
      this._demandRender(metadata)
    }
  }

  /** @internal */
  private _enqueueDemand(metadata: DemandMetadata): void {
    const queue = this._pendingDemandTimes

    if (queue.length > 0) {
      const lastQueued = queue[queue.length - 1]
      if (Math.abs(lastQueued.mediaTime - metadata.mediaTime) > 0.25) {
        metadata.force = metadata.force || queue.some((demand) => demand.force)
        queue.length = 0
      }
    }

    if (queue.length >= AkariSub.MAX_PENDING_DEMANDS) {
      const dropped = queue.shift()
      if (dropped?.force) metadata.force = true
    }

    queue.push(metadata)
    this._emitPerformanceWarnings({ pendingRenders: queue.length })
  }

  /** @internal */
  private _handleRVFC(now: number, metadata: VideoFrameCallbackMetadata): void {
    if (this._destroyed) return

    const presentationId = this._nextPresentationId++

    // Keep the browser frame timestamp unmodified while queued; predict at dispatch.
    const isPaused = this._isVideoPausedForWorker()
    const expectedDisplayTime = Number.isFinite(metadata.expectedDisplayTime)
      ? metadata.expectedDisplayTime
      : Number.isFinite(metadata.presentationTime)
        ? metadata.presentationTime
        : now
    const mediaTime = resolvePresentationMediaTime(
      metadata.mediaTime,
      this._clockCurrentTime(),
      !!this._frameTimeline?.length,
      this._frameTimeline?.mediaTimeOrigin,
      this._frameTimeline ?? undefined
    )

    const demandData = {
      mediaTime,
      width: metadata.width,
      height: metadata.height,
      expectedDisplayTime: isPaused ? undefined : expectedDisplayTime,
      presentationId
    }

    let presented = false
    if (!isPaused && this._frameTimeline && this.framePrefetch > 0) {
      const frameIndex = presentedFrameIndex(this._frameTimeline, mediaTime)
      if (frameIndex >= 0) this._lastPresentedFrameIndex = frameIndex
      const prepared = this._presentationOwner?.take(frameIndex)
      if (prepared) {
        if (prepared.width === this._canvasctrl.width && prepared.height === this._canvasctrl.height) {
          this._presentPreparedFrame(prepared, presentationId, expectedDisplayTime)
          presented = true
        } else {
          this._presentationOwner!.dispose(prepared)
          this._prepareForce = true
        }
      }
      this._primePreparedFrames(mediaTime)
      this._recordPresentationClock(frameIndex, mediaTime, expectedDisplayTime)
    }

    if (!presented && !this._showLookahead(demandData)) this._requestDemandRender(demandData)
    this._pumpLookahead()
    this._dispatchNextPreparation()
    this._scheduleRVFC(this._video)
  }

  /** @internal */
  private _observeDemandCompletion(requestId?: number, renderEpoch?: number, painted: boolean = false): void {
    if (requestId == null) return

    const timing = this._demandTimings.get(requestId)
    if (!timing) return
    this._demandTimings.delete(requestId)

    if (!painted) return
    if (renderEpoch != null && renderEpoch !== timing.renderEpoch) return
    if (timing.renderEpoch !== this._renderEpoch) return

    const completedAt = performance.now()
    this._observeRenderDuration(completedAt - timing.dispatchedAt, timing.frameIndex)

    if (!this._adaptiveTiming) return

    this._timingCompensationSeconds = updateTimingCompensation(
      this._timingCompensationSeconds,
      completedAt,
      timing.dispatchedAt
    )
  }

  /** @internal */
  private _demandRender(metadata: DemandMetadata): void {
    if (metadata.width !== this._videoWidth || metadata.height !== this._videoHeight) {
      this._videoWidth = metadata.width
      this._videoHeight = metadata.height
      this.resize()
    }

    const isPaused = this._isVideoPausedForWorker()
    const presentationId = metadata.presentationId ?? this._nextPresentationId++
    metadata.presentationId = presentationId

    if (!isPaused && this._isPrefetchActive() && !metadata.preparedPresentationAttempted) {
      const frameIndex = presentedFrameIndex(this._frameTimeline!, metadata.mediaTime)
      const renderTime = frameIndex >= 0 ? subtitleTimeForFrame(this._frameTimeline!, frameIndex) : metadata.mediaTime
      const prepareId = this._nextPrepareId++
      this._prepareRequests.set(prepareId, {
        index: frameIndex,
        renderEpoch: this._renderEpoch,
        dispatchedAt: performance.now(),
        presentation: metadata
      })
      this._prepareDirtiedBaseline = true
      this._postWorkerMessage('prepare', {
        time: renderTime + this.timeOffset,
        prepareId,
        renderEpoch: this._renderEpoch,
        force: true
      })
      return
    }

    const dispatchedAt = performance.now()
    const adaptiveLead =
      this._adaptiveTiming && !isPaused && !this._lookaheadActive()
        ? presentationLeadSeconds(dispatchedAt, metadata.expectedDisplayTime, this._timingCompensationSeconds)
        : 0
    const predictedRenderTime = compensatedMediaTime(
      metadata.mediaTime,
      this._videoPlaybackRateForWorker(),
      this.renderAhead,
      adaptiveLead,
      isPaused
    )
    const renderTime =
      this._frameTimeline && this._frameTimeline.length > 0
        ? snapToSubtitleTimeline(this._frameTimeline, metadata.mediaTime)
        : predictedRenderTime

    if (!this._activatePresentation(presentationId)) {
      this._finishWorkerSlot()
      return
    }

    const requestId = this._nextDemandId++
    if ((this._adaptiveTiming || this._prefetchSuspended) && !isPaused) {
      this._demandTimings.set(requestId, {
        dispatchedAt,
        renderEpoch: this._renderEpoch,
        frameIndex: this._frameTimeline ? presentedFrameIndex(this._frameTimeline, metadata.mediaTime) : undefined
      })
    }

    // The worker may have gone on to later frames, which this one replaces
    this._lookahead?.clear()
    this._lookaheadWanted = null
    this._demandMediaTime = { requestId, mediaTime: metadata.mediaTime, sentAt: performance.now() }
    const baselineLost = this._lookahead?.takeForce() ?? false
    const force = Boolean(metadata.force || this._prepareDirtiedBaseline || baselineLost)
    this._prepareDirtiedBaseline = false
    this.sendMessage('demand', {
      time: renderTime + this.timeOffset,
      force,
      requestId,
      renderEpoch: this._renderEpoch,
      presentationId
    })
  }

  /**
   * @internal Worker WebGPU gave up on its device. The transferred canvas can
   * hold no other context, so an owned overlay canvas is replaced and the
   * worker binds the new one to WebGL2 (or 2D); a caller-owned canvas cannot
   * be replaced and stays blank.
   */
  private _rawAssGpuFailed(): void {
    if (this._destroyed) return
    this._emitPerformanceWarning({ kind: 'renderer-recovery', reason: 'device-lost', rendererType: this._rendererType })
    if (this._offscreenRender && !this._ctx && this._canvasParent) {
      this._replaceOwnedOverlayCanvas('offscreen')
      return
    }
    console.warn('[AkariSub] Worker WebGPU failed; the caller-owned canvas cannot be replaced, so subtitles are not drawn')
  }

  /** @internal */
  private _setVideoColorSpace(next: WebYCbCrColorSpace | null, forceNotify: boolean = false): void {
    this._setVideoColorProfile(
      {
        ...this._videoColorProfile,
        matrix: next
      },
      forceNotify
    )
  }

  /** @internal */
  private _setVideoColorProfile(profile: VideoColorProfile, forceNotify: boolean = false): void {
    const current = this._videoColorProfile ?? DEFAULT_VIDEO_COLOR_PROFILE
    const matrixChanged = profile.matrix !== this._videoColorSpace
    const profileChanged = !videoColorProfilesEqual(current, profile)
    this._videoColorSpace = profile.matrix
    this._videoColorProfile = profile
    if (profileChanged) this._applyVideoColorProfile()
    if (matrixChanged && !this._gpuRenderer && this._presentationOwner) {
      this._bumpRenderEpoch()
    }
    if (forceNotify || matrixChanged) {
      this.sendMessage('getColorSpace', {
        videoColorSpace: profile.matrix,
        applyColorMatrixInWorker: this._shouldApplyColorMatrixInWorker()
      })
    }
  }

  /** @internal */
  private _cancelColorSpaceRVFC(): void {
    this._colorSpaceRvfcGeneration = (this._colorSpaceRvfcGeneration ?? 0) + 1

    if (this._video && this._colorSpaceRvfcHandle != null) {
      const cancelVideoFrameCallback = (this._video as any).cancelVideoFrameCallback
      if (typeof cancelVideoFrameCallback === 'function') {
        try {
          cancelVideoFrameCallback.call(this._video, this._colorSpaceRvfcHandle)
        } catch {
          // Some browser/polyfill combinations can throw for already-fired
          // handles. The generation guard below still rejects stale callbacks.
        }
      }
    }

    this._colorSpaceRvfcHandle = null
  }

  /** @internal */
  private _updateColorSpace(): void {
    const video = this._video
    if (this._destroyed || !video) return

    const requestVideoFrameCallback = (video as any).requestVideoFrameCallback
    if (typeof requestVideoFrameCallback !== 'function') return

    this._cancelColorSpaceRVFC()
    const generation = this._colorSpaceRvfcGeneration
    this._colorSpaceRvfcHandle = requestVideoFrameCallback.call(video, () => {
      if (this._video === video && generation === this._colorSpaceRvfcGeneration) {
        this._colorSpaceRvfcHandle = null
      }
      if (this._destroyed || this._video !== video || generation !== this._colorSpaceRvfcGeneration) return

      try {
        const frame = new (globalThis as any).VideoFrame(video)
        let profile: VideoColorProfile
        try {
          profile = profileFromVideoFrameColorSpace(frame.colorSpace, this._canvasColorSpaceOverride)
        } finally {
          frame.close()
        }
        this._setVideoColorProfile(profile, true)
      } catch (e) {
        console.warn(e)
      }
    })
  }

  /** @internal */
  private _applyVideoColorProfile(): void {
    this._applyGpuColorManagement()
    const hdr = this._shouldUseHdr()
    const canvasColorSpace = this._videoColorProfile.canvasColorSpace
    const canvasChanged = this._appliedCanvasColorSpace !== canvasColorSpace || this._appliedHdr !== hdr
    this._appliedCanvasColorSpace = canvasColorSpace
    this._appliedHdr = hdr
    if (canvasChanged) this._replaceCanvas2dContexts()
    if (!this._workerReady) return
    if (canvasChanged) {
      this.sendMessage('video', { canvasColorSpace, hdr })
    }
  }

  /** @internal */
  private _verifyColorSpace(data: {
    subtitleColorSpace: SubtitleColorSpace
    videoColorSpace?: WebYCbCrColorSpace | null
  }): void {
    const { subtitleColorSpace, videoColorSpace = this._videoColorProfile?.matrix ?? this._videoColorSpace } = data
    this._lastSubtitleColorSpace = subtitleColorSpace
    this._applyGpuColorManagement(videoColorSpace)

    // Canvas2D color conversion is applied directly to dirty subtitle rects in
    // the worker (and main-thread Canvas2D fallback) instead of detaching
    // offscreen rendering into a full-canvas SVG feColorMatrix pass.
    if (this._ctx) this._ctx.filter = 'none'
  }

  /** @internal */
  private _render(data: PendingGPURender, replayingPending: boolean = false, held: boolean = false): void {
    if (data.requestId != null && data.requestId === this._lookaheadRequestId) {
      this._finishLookahead(data)
      return
    }
    const paintStart = performance.now()
    let gpuCompletion: boolean | Promise<boolean> | undefined
    let heldForGpuInit = false
    let painted = false
    try {
      if (
        (data.renderEpoch != null && data.renderEpoch !== this._renderEpoch) ||
        isStalePresentation(data.presentationId, this._latestPresentationId)
      ) {
        this._discardRender(data)
        this._lookahead?.loseBaseline()
        return
      }

      const dataWidth = data.width
      const dataHeight = data.height

      if (this.debug) {
        data.times.IPCTime = Date.now() - (data.times.JSRenderTime || 0)
      }

      const sizeChanged = this._canvasctrl.width !== dataWidth || this._canvasctrl.height !== dataHeight
      if (sizeChanged) {
        this._canvasctrl.width = dataWidth
        this._canvasctrl.height = dataHeight
        this._lastRenderWidth = dataWidth
        this._lastRenderHeight = dataHeight

        if (this._gpuRenderer) {
          this._gpuRenderer.updateSize(dataWidth, dataHeight)
        }

        this._verifyColorSpace({ subtitleColorSpace: data.colorSpace })
      }

      if (this._gpuRenderer) {
        if (replayingPending) {
          this._gpuRenderer.updateSize(dataWidth, dataHeight)
        }
        gpuCompletion = this._renderGPU(data)
        return
      }

      if (this._gpuInitPending) {
        this._clearPendingGPURender()
        this._pendingGPURender = data
        heldForGpuInit = true
        return
      }

      this._ensureMainThreadCanvas2d()
      if (!this._ctx) {
        this._closeRenderImages(data.images)
        if (data.recyclableBuffer) this._recycleRenderBuffers(data.images)
        return
      }

      const ctx = this._ctx
      const images = data.images
      const imageCount = images.length
      const canWritePreblendedDirectly = !data.asyncRender && data.preblended === true && ctx.filter === 'none'
      const dirtyRects = (this._dirtyRects ??= new Canvas2DDirtyRectTracker())
      if (sizeChanged) dirtyRects.invalidate()
      dirtyRects.clear(ctx, dataWidth, dataHeight, canWritePreblendedDirectly)

      if (data.asyncRender) {
        for (let i = 0; i < imageCount; i++) {
          const image = images[i]
          if (image.image) {
            ctx.drawImage(image.image as ImageBitmap, image.x, image.y)
            ;(image.image as ImageBitmap).close()
          }
        }
      } else {
        const hasAlphaBug = getAlphaBug() ?? false
        const bufferCanvas = this._bufferCanvas
        const bufferCtx = this._bufferCtx
        const fallbackMatrix =
          !data.colorConverted && ctx.filter === 'none'
            ? getColorMatrix3(
                data.colorSpace ?? this._lastSubtitleColorSpace,
                this._videoColorProfile?.matrix ?? this._videoColorSpace
              )
            : IDENTITY_COLOR_MATRIX
        const applyFallbackMatrix = !isIdentityColorMatrix(fallbackMatrix)

        try {
          for (let i = 0; i < imageCount; i++) {
            const image = images[i]
            if (image.image) {
              const imgW = image.w
              const imgH = image.h

              const rawImage = image.image
              const rawData =
                rawImage instanceof Uint8ClampedArray
                  ? rawImage
                  : rawImage instanceof Uint8Array
                    ? new Uint8ClampedArray(rawImage.buffer, rawImage.byteOffset, rawImage.byteLength)
                    : new Uint8ClampedArray(rawImage as ArrayBuffer)
              if (applyFallbackMatrix) {
                applyColorMatrixToRgba(rawData, fallbackMatrix)
              }
              const fixedData = fixAlpha(rawData, hasAlphaBug)
              const imageData = createSubtitleImageData(fixedData, imgW, imgH)

              if (canWritePreblendedDirectly) {
                // renderBlendCollect guarantees these rectangles are already
                // source-over flattened and mutually disjoint. The previous
                // frame's painted rects were cleared above, so direct writes
                // preserve the same frame without an upload/draw per plane.
                ctx.putImageData(imageData, image.x, image.y)
                dirtyRects.record(image.x, image.y, imgW, imgH)
                continue
              }

              if (bufferCanvas.width !== imgW || bufferCanvas.height !== imgH) {
                bufferCanvas.width = imgW
                bufferCanvas.height = imgH
              }
              bufferCtx.putImageData(imageData, 0, 0)
              ctx.drawImage(bufferCanvas, image.x, image.y)
            }
          }
        } finally {
          if (data.recyclableBuffer) this._recycleRenderBuffers(images)
        }
      }

      this._activateBaseCanvas(this._currentExactFrameIndex())
      painted = true

      if (this.debug) {
        this._logRenderTimes(data.times, imageCount)
      }
    } finally {
      if (data.images.length > 0 && (painted || gpuCompletion !== undefined)) {
        this._lookahead?.notePaint(performance.now() - paintStart)
      }
      if (gpuCompletion !== undefined) {
        if (typeof gpuCompletion === 'boolean') {
          this._observeDemandCompletion(data.requestId, data.renderEpoch, gpuCompletion)
        } else {
          void gpuCompletion.then(
            (done) => this._observeDemandCompletion(data.requestId, data.renderEpoch, done),
            () => this._observeDemandCompletion(data.requestId, data.renderEpoch, false)
          )
        }
      }
      if (held) {
        // No request waits for this frame
      } else if (replayingPending) {
        if (gpuCompletion === undefined) {
          this._observeDemandCompletion(data.requestId, data.renderEpoch, painted)
        }
      } else if (heldForGpuInit || gpuCompletion !== undefined) {
        // GPU submission frees the worker immediately; only the latency sample
        // waits for the queue fence so queued RVFCs can continue to coalesce.
        this._unbusy(data, false)
      } else {
        this._unbusy(painted ? data : { requestId: data.requestId, renderEpoch: data.renderEpoch, painted: false })
      }
    }
  }

  /** @internal */
  private _logRenderTimes(times: RenderTimes, imageCount: number, prefix?: string): void {
    times.JSRenderTime = Date.now() - (times.JSRenderTime || 0) - (times.IPCTime || 0)
    let total = 0
    const count = times.bitmaps || imageCount
    delete times.bitmaps

    for (const value of Object.values(times)) {
      total += value || 0
    }

    console.log(`${prefix ? `${prefix} ` : ''}Bitmaps: ${count} Total: ${total | 0}ms`, times)
  }

  /** @internal */
  private _renderGPU(data: {
    images: RenderImage[]
    asyncRender: boolean
    recyclableBuffer?: boolean
    times: RenderTimes
    presentationId?: number
    renderEpoch?: number
  }): boolean | Promise<boolean> {
    const renderer = this._gpuRenderer
    if (!renderer) return false
    const presentedIndex = this._currentExactFrameIndex()
    const sequence = this._gpuSnapshotPool ? this._gpuRecovery.sequence() : 0

    if (data.images.length === 0) {
      let painted: boolean | void = false
      try {
        painted = renderer.clear()
      } catch (error) {
        console.warn('[AkariSub] GPU clear failed; preserving the last subtitle frame.', error)
      }
      if (painted !== false) {
        const snapshot = this._snapshotRenderImages(data.images, this._canvasctrl.width, this._canvasctrl.height, {
          sequence
        })
        const completion = this._activateBaseCanvasAfterGPUWork(data.renderEpoch, presentedIndex) ?? true
        return this._gpuRecovery.retainAfter(completion, snapshot)
      }
      return false
    }

    let painted: boolean | void
    let snapshot: GPUFrameSnapshot | null = null
    if (data.asyncRender) {
      const bitmapImages = this._gpuBitmapImages
      let bitmapCount = 0

      for (let i = 0; i < data.images.length; i++) {
        const img = data.images[i]
        if (!(img.image instanceof ImageBitmap)) continue

        const target = bitmapImages[bitmapCount] || (bitmapImages[bitmapCount] = { image: img.image, x: 0, y: 0 })
        target.image = img.image
        target.x = img.x
        target.y = img.y
        bitmapCount++
      }

      bitmapImages.length = bitmapCount

      try {
        painted = renderer.renderBitmaps(bitmapImages, this._canvasctrl.width, this._canvasctrl.height)
      } catch (error) {
        painted = false
        console.warn('[AkariSub] GPU bitmap render failed; preserving the last subtitle frame.', error)
      }

      if (painted !== false && this._gpuSnapshotPool) {
        snapshot = this._snapshotRenderImages(data.images, this._canvasctrl.width, this._canvasctrl.height, {
          sequence,
          ownsBitmaps: true
        })
      }
      if (!snapshot || !('images' in snapshot) || !snapshot.ownsBitmaps) {
        this._closeRenderImages(data.images)
      }
    } else {
      try {
        painted = renderer.render(data.images, this._canvasctrl.width, this._canvasctrl.height)
      } catch (error) {
        painted = false
        console.warn('[AkariSub] GPU render failed; preserving the last subtitle frame.', error)
      }

      if (painted !== false && this._gpuSnapshotPool) {
        snapshot = this._snapshotRenderImages(data.images, this._canvasctrl.width, this._canvasctrl.height, {
          sequence,
          recyclableBuffer: data.recyclableBuffer === true
        })
      }
      if (data.recyclableBuffer && (!snapshot || !('images' in snapshot) || !snapshot.recyclableBuffer)) {
        this._recycleRenderBuffers(data.images)
      }
    }

    const completion =
      painted !== false ? (this._activateBaseCanvasAfterGPUWork(data.renderEpoch, presentedIndex) ?? true) : false
    const retainedCompletion = this._gpuRecovery.retainAfter(completion, snapshot)

    if (this.debug) {
      this._logRenderTimes(data.times, data.images.length, `[${this._rendererType.toUpperCase()}]`)
    }

    return retainedCompletion
  }

  /** @internal */
  private _ready(): void {
    this._workerReady = true
    this._lastWorkerCanvas = null
    this._init()

    if (this._video || this._videoFrameClock) {
      const currentTime = this._clockCurrentTime() ?? 0
      const isPaused = this._isVideoPausedForWorker()
      const bufferExactFrames =
        isPaused && this._onDemandRender && !!this._frameTimeline?.length && this.framePrefetch > 0
      this._frameBufferReadyEvent = bufferExactFrames ? { type: 'ready' } : null
      this.setCurrentTime(isPaused, currentTime + this.timeOffset, this._videoPlaybackRateForWorker())

      if (!this._onDemandRender) {
        this.dispatchEvent(new CustomEvent('ready'))
        return
      }

      const latestPending = this._pendingDemandTimes[this._pendingDemandTimes.length - 1]
      const canUsePendingDemand = !isPaused && latestPending && Math.abs(latestPending.mediaTime - currentTime) <= 0.25
      const pending = canUsePendingDemand
        ? latestPending
        : {
            mediaTime: currentTime,
            width: this._video?.videoWidth || this._videoFrameClock?.width || this._videoWidth || 0,
            height: this._video?.videoHeight || this._videoFrameClock?.height || this._videoHeight || 0,
            expectedDisplayTime: isPaused ? undefined : performance.now()
          }

      this._pendingDemandTimes.length = 0
      this.busy = true
      this._demandRender(pending)
      if (bufferExactFrames) return
    }

    this.dispatchEvent(new CustomEvent('ready'))
  }

  /** @internal */
  private _partial_ready(): void {
    this.dispatchEvent(new CustomEvent('partial_ready'))
  }

  /** @internal */
  private _trackReady(data: { requestId?: number } = {}): void {
    this._supersedePendingTrackActivation(data.requestId)

    const bufferExactFrames =
      this._workerReady &&
      Boolean(this._video || this._videoFrameClock) &&
      this._isVideoPausedForWorker() &&
      this._onDemandRender &&
      !!this._frameTimeline?.length &&
      this.framePrefetch > 0
    this._frameBufferReadyEvent = bufferExactFrames
      ? { type: 'trackReady', requestId: data.requestId }
      : null
    this._syncVideoClock()
    if (bufferExactFrames) {
      this._primePreparedFrames(this._currentExactFrameMediaTime())
      this._dispatchNextPreparation()
      this._dispatchReadyWhenFrameBufferFilled()
      return
    }
    this.dispatchEvent(
      new CustomEvent('trackReady', data.requestId == null ? undefined : { detail: { requestId: data.requestId } })
    )
  }

  /** @internal */
  private _supersedePendingTrackActivation(nextRequestId?: number): void {
    const supersededRequestIds = new Set<number>()
    for (const [requestId, supersede] of [...(this._pendingTrackReadyWaiters ?? [])]) {
      if (requestId === nextRequestId) continue
      supersededRequestIds.add(requestId)
      supersede(new Error('Track activation was superseded by a newer track change'))
    }

    const pending = this._frameBufferReadyEvent
    if (
      pending?.type === 'trackReady' &&
      pending.requestId != null &&
      supersededRequestIds.has(pending.requestId)
    ) {
      this._frameBufferReadyEvent = null
    }
  }

  /** Send a raw message to the worker. Prefer the typed methods above. */
  async sendMessage(target: string, data: Record<string, any> = {}, transferable?: Transferable[]): Promise<void> {
    if (this._destroyed) return

    if (this._workerReady) {
      this._postWorkerMessage(target, data, transferable)
      return
    }

    const ready = this._destroyedSignal
      ? await waitForWorkerReady(this._loaded, this._destroyedSignal)
      : (await this._loaded, true)
    if (!ready || this._destroyed) return

    // Drop stale pre-ready video/canvas updates; ready re-syncs current state.
    if ((target === 'video' || target === 'canvas') && this._video) return

    this._postWorkerMessage(target, data, transferable)
  }

  /** @internal */
  private _postWorkerMessage(target: string, data: Record<string, any> = {}, transferable?: Transferable[]): void {
    this._flushCreatedEvents()
    if (transferable) {
      this._worker.postMessage({ target, transferable, ...data }, [...transferable])
    } else {
      this._worker.postMessage({ target, ...data })
    }
  }

  /** @internal */
  private _fetchFromWorker<T = any>(workerOptions: {
    target: string
    requestId?: number
    timeoutMs?: number | null
    transferable?: Transferable[]
    [key: string]: any
  }): Promise<T> {
    return new Promise((resolve, reject) => {
      let cleanup = (): void => {}
      try {
        if (this._destroyed) throw new Error('Renderer was destroyed before the worker request started')
        this._flushCreatedEvents()
        const { timeoutMs = 5000, transferable, ...workerMessage } = workerOptions
        const target = workerMessage.target

        const timeout =
          timeoutMs === null
            ? null
            : setTimeout(() => {
                cleanup()
                reject(new Error('Error: Timeout while trying to fetch ' + target))
              }, timeoutMs)

        const handleMessage = (event: MessageEvent) => {
          if (event.data.target === 'error') {
            const workerError = event.data.error
            handleDestroyed(
              workerError instanceof Error
                ? workerError
                : new Error(
                    typeof workerError === 'string'
                      ? workerError
                      : workerError?.message || 'Unknown worker error'
                  )
            )
            return
          }
          if (
            event.data.target === target &&
            (workerMessage.requestId === undefined || event.data.requestId === workerMessage.requestId)
          ) {
            cleanup()
            resolve(event.data as T)
          }
        }

        const handleError = (event: ErrorEvent) => {
          cleanup()
          reject(event.error || new Error('Worker error'))
        }

        const handleDestroyed = (error: Error) => {
          cleanup()
          reject(error)
        }

        cleanup = () => {
          this._worker.removeEventListener('message', handleMessage)
          this._worker.removeEventListener('error', handleError)
          this._pendingWorkerRejectors.delete(handleDestroyed)
          if (timeout !== null) clearTimeout(timeout)
        }

        this._worker.addEventListener('message', handleMessage)
        this._worker.addEventListener('error', handleError)
        this._pendingWorkerRejectors.add(handleDestroyed)
        if (transferable?.length) {
          this._worker.postMessage({ ...workerMessage, transferable }, transferable)
        } else {
          this._worker.postMessage(workerMessage)
        }
      } catch (error) {
        cleanup()
        reject(error)
      }
    })
  }

  /** @internal */
  private _waitForTrackReady(requestId: number): {
    promise: Promise<Error | null>
    cancel: () => void
  } {
    let cancel = (): void => {}
    const promise = new Promise<Error | null>((resolve) => {
      let settled = false

      const cleanup = (): void => {
        this.removeEventListener('trackReady', handleTrackReady)
        this.removeEventListener('error', handleError)
        this._pendingWorkerRejectors.delete(handleDestroyed)
        if (this._pendingTrackReadyWaiters.get(requestId) === handleSuperseded) {
          this._pendingTrackReadyWaiters.delete(requestId)
        }
      }
      const settle = (error: Error | null): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(error)
      }
      const handleTrackReady = (event: Event): void => {
        if ((event as CustomEvent<{ requestId?: number }>).detail?.requestId !== requestId) return
        settle(null)
      }
      const handleError = (event: Event): void => {
        const errorEvent = event as ErrorEvent
        settle(errorEvent.error instanceof Error ? errorEvent.error : new Error(errorEvent.message || 'Renderer error'))
      }
      const handleDestroyed = (error: Error): void => settle(error)
      const handleSuperseded = (error: Error): void => settle(error)

      cancel = () => settle(null)
      this.addEventListener('trackReady', handleTrackReady)
      this.addEventListener('error', handleError)
      this._pendingWorkerRejectors.add(handleDestroyed)
      this._pendingTrackReadyWaiters.set(requestId, handleSuperseded)
    })

    return { promise, cancel: () => cancel() }
  }

  /** @internal */
  private _cues(data: { time: number; entered: CueEvent[]; exited: CueEvent[] }): void {
    for (const cue of data.exited) {
      this._onCueExit?.(cue)
      this.dispatchEvent(new CustomEvent('cueExit', { detail: cue }))
    }
    for (const cue of data.entered) {
      this._onCueEnter?.(cue)
      this.dispatchEvent(new CustomEvent('cueEnter', { detail: cue }))
    }
  }

  /** @internal */
  private _renderInfo(data: {
    time: number
    cached: boolean
    renderTimeMs: number
    imageCount: number
    framesDropped: number
    pendingRenders: number
  }): void {
    const event: RenderEvent = {
      time: data.time,
      imageCount: data.imageCount,
      renderTimeMs: data.renderTimeMs,
      rendererType: this._rendererType,
      cached: data.cached
    }
    this._onRender?.(event)
    this.dispatchEvent(new CustomEvent('render', { detail: event }))
    this._emitPerformanceWarnings({
      renderTimeMs: data.renderTimeMs,
      droppedDelta: data.framesDropped,
      pendingRenders: Math.max(data.pendingRenders, this._pendingDemandTimes.length)
    })
  }

  /** @internal */
  private _emitPerformanceWarnings(sample: {
    renderTimeMs?: number
    droppedDelta?: number
    pendingRenders?: number
  }): void {
    const warnings = classifyPerformanceWarnings({
      ...sample,
      maxPendingRenders: AkariSub.MAX_PENDING_DEMANDS
    })
    for (const warning of warnings) {
      this._emitPerformanceWarning(warning)
    }
  }

  /** @internal */
  private _emitPerformanceWarning(warning: PerformanceWarning): void {
    this._onPerformanceWarning?.(warning)
    this.dispatchEvent(new CustomEvent('performanceWarning', { detail: warning }))
  }

  /** @internal */
  private _onmessage(event: MessageEvent): void {
    const target = event.data.target
    if (target === 'error') {
      this._error(event.data.error || 'Unknown worker error')
      return
    }
    const handler = (this as any)['_' + target]
    if (handler) {
      handler.call(this, event.data)
    }
  }

  /** @internal */
  private _error(err: Error | Event | string): Error {
    const errorEvent = err instanceof ErrorEvent ? err : null
    const error =
      err instanceof Error
        ? err
        : errorEvent
          ? errorEvent.error instanceof Error
            ? errorEvent.error
            : new Error(
                `${errorEvent.message || 'Worker error'}${errorEvent.filename ? ` (${errorEvent.filename}${errorEvent.lineno ? `:${errorEvent.lineno}:${errorEvent.colno}` : ''})` : ''}`
              )
          : err instanceof Event
            ? new Error(err.type === 'error' ? 'Worker error' : `${err.type} event`)
          : new Error(String(err))

    const event = new ErrorEvent(err instanceof Event ? err.type : 'error', {
      error,
      message: error.message,
      filename: errorEvent?.filename,
      lineno: errorEvent?.lineno,
      colno: errorEvent?.colno
    })

    this.dispatchEvent(event)
    console.error(error)

    return error
  }

  /** @internal */
  private _removeListeners(): void {
    this._cancelPendingResize()
    this._cancelRVFC()
    this._cancelColorSpaceRVFC()

    if (this._video) {
      if (this._ro) this._ro.unobserve(this._video)
      if (this._ctx) this._ctx.filter = 'none'

      this._video.removeEventListener('timeupdate', this._boundTimeUpdate)
      this._video.removeEventListener('play', this._boundTimeUpdate)
      this._video.removeEventListener('pause', this._boundTimeUpdate)
      this._video.removeEventListener('ended', this._boundTimeUpdate)
      this._video.removeEventListener('waiting', this._boundTimeUpdate)
      this._video.removeEventListener('stalled', this._boundTimeUpdate)
      this._video.removeEventListener('seeking', this._boundTimeUpdate)
      this._video.removeEventListener('seeked', this._boundTimeUpdate)
      this._video.removeEventListener('playing', this._boundTimeUpdate)
      this._video.removeEventListener('ratechange', this._boundSetRate)
      this._video.removeEventListener('resize', this._boundResize)
      this._video.removeEventListener('loadedmetadata', this._boundUpdateColorSpace)
    }
  }

  /**
   * Tear down the overlay, GPU renderer, and worker.
   *
   * @param err Optional error to report through the `error` event.
   * @returns The same error object when `err` was passed, otherwise `undefined`.
   */
  destroy(err?: Error | string): Error | undefined {
    const error = err ? this._error(err) : undefined

    if (this._destroyed) return error

    this._cancelPendingResize()
    this._ro?.disconnect?.()
    this._stopRefreshSampling()
    this._detachRefreshListeners()
    this._clearPendingGPURender()
    this._pendingOffscreenCanvas = null
    this._gpuRecoveryOwner?.destroy()
    this._recoveryCanvas?.remove()
    this._recoveryCanvas = null
    this._recoveryCtx = null
    this._clearPreparedFrames(false)
    this._presentationOwner?.destroy()
    this._clearStagePools()
    this._dirtyRects?.invalidate()

    if (this._video && this._canvasParent) {
      this._video.parentNode?.removeChild(this._canvasParent)
    }

    if (this._gpuRenderer) {
      this._gpuRenderer.destroy()
      this._gpuRenderer = null
    }
    this._workerRawAssGpuActive = null
    this._rendererType = 'canvas2d'

    for (const snapshotCanvas of this._gpuSnapshotPool) {
      snapshotCanvas.width = 0
      snapshotCanvas.height = 0
    }
    this._gpuSnapshotPool.length = 0
    if (this._bufferCanvas) {
      this._bufferCanvas.width = 0
      this._bufferCanvas.height = 0
    }

    this._destroyed = true
    this._resolveDestroyed?.()
    const destroyedError = new Error('Renderer was destroyed before the worker request completed')
    for (const rejectPending of [...this._pendingWorkerRejectors]) rejectPending(destroyedError)
    this._removeListeners()
    if (this._workerReady) {
      this._postWorkerMessage('destroy')
      this._workerReady = false
    }
    this._worker?.terminate()

    return error
  }
}
