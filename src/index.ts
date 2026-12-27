/**
 * AkariSub — ASS/SSA subtitle renderer for the browser.
 *
 * Renders libass subtitles with a WebAssembly worker and an optional WebGPU or
 * WebGL2 compositor.
 *
 * @example
 * ```ts
 * import AkariSub from '@altq/akarisub'
 *
 * const renderer = new AkariSub({
 *   video: document.querySelector('video')!,
 *   subUrl: '/subtitles/example.ass'
 * })
 *
 * renderer.destroy()
 * ```
 *
 * @module
 */

export { default } from './ts/akarisub'
export { default as AkariSub } from './ts/akarisub'

export type {
  ASSEvent,
  ASSStyle,
  AkariSubOptions,
  CueEvent,
  FontBytes,
  FontFamilySource,
  FontSubsetSource,
  FrameTimeline,
  PerformanceStats,
  PerformanceWarning,
  PreloadedTrack,
  PreloadTrackSource,
  PresentVideoFrameOptions,
  RenderEvent,
  RendererChangeEvent,
  RendererRecoveryReason,
  RendererType,
  StreamingTrackFormat,
  StreamingTrackOptions,
  ASSEventCallback,
  ASSStyleCallback,
  PerformanceStatsCallback,
  ResetStatsCallback,
  RenderImage,
  RenderTimes,
  VideoFrameCallbackMetadata,
  VideoFrameLike,
  SubtitleColorSpace,
  WebYCbCrColorSpace,
  EncryptedSubtitleContent
} from './ts/types'
export type { CanvasColorSpace, VideoColorProfile, VideoPrimaries, VideoTransfer } from './ts/color-space'

export type { ASSSection, ASSBodyEntry } from './ts/utils'

export {
  webYCbCrMap,
  colorMatrixConversionMap,
  libassYCbCrMap,
  getColorSpaceFilterUrl,
  getColorMatrix3,
  applyColorMatrixToRgba,
  isIdentityColorMatrix,
  colorMatrix3ColumnMajor
} from './ts/color-space'

export {
  computeCanvasSize,
  getVideoPosition,
  fixAlpha,
  parseAss,
  dropBlur,
  fixPlayRes,
  testImageBugs,
  runFeatureTests,
  getAlphaBug,
  getBitmapBug
} from './ts/utils'

export { getWasmUrl, getWasmGlueUrl, getMtWasmUrl, getMtWasmGlueUrl, getDefaultFontUrl } from './ts/wasm'
export { supportsWasmSimd, supportsWasmThreads } from './ts/wasm-capabilities'

export { WebGPURenderer, isWebGPUSupported } from './ts/webgpu-renderer'
export { WebGL2Renderer, isWebGL2Supported } from './ts/webgl2-renderer'

export {
  VIDEO_FRAME_TIMESTAMP_SECONDS,
  frameTimelineFromTimestamps,
  frameTimelineFromVideoFrames,
  isVideoFrameLike,
  isWebCodecsVideoFrameSupported,
  videoFrameCallbackMetadata,
  videoFrameColorSpace,
  videoFrameMediaTime
} from './ts/video-frame'

export {
  CodepointIndex,
  collectUnicodeScripts,
  collectUnicodeScriptsFromAss,
  expandScriptAlias,
  parseUnicodeRange,
  stripAssOverrides
} from './ts/unicode-scripts'

export {
  collectNeededScripts,
  matchFontSubsets,
  normalizeFontFamilySource
} from './ts/font-subsets'

export { parseStreamingTrackOptions } from './ts/streaming'
