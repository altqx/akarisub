/** Largest texture-array allocation any compositor may request. */
export const MAX_GPU_TEXTURE_ARRAY_BYTES = 256 * 1024 * 1024

/** Soft VRAM ceiling below which speculative extra layers are kept for headroom. */
export const SOFT_GPU_TEXTURE_HEADROOM_BYTES = 16 * 1024 * 1024

/** Round up to a multiple of 64, matching the renderers' allocation granularity. */
export const roundTextureDim = (n: number): number => (Math.max(n, 64) + 63) & ~63

/**
 * Layers that fit the byte budget when every layer is `width` x `height`
 * (rounded as allocated). Zero means even one layer is over budget and the
 * caller must refuse the frame before allocating.
 */
export const textureArrayLayerCap = (
  width: number,
  height: number,
  bytesPerPixel: number,
  hardLayerLimit: number
): number => {
  const layerBytes = roundTextureDim(width) * roundTextureDim(height) * bytesPerPixel
  if (!Number.isFinite(layerBytes) || layerBytes <= 0) return 0
  return Math.min(hardLayerLimit, Math.floor(MAX_GPU_TEXTURE_ARRAY_BYTES / layerBytes))
}

export interface TextureArrayPlan {
  /** Whether a new texture array must be allocated. */
  reallocate: boolean
  width: number
  height: number
  layers: number
  /** Maximum layers usable in a single batch. */
  layerCap: number
}

function targetTextureArrayLayers(
  width: number,
  height: number,
  needed: number,
  currentLayers: number,
  cap: number,
  hardLayerLimit: number
): number {
  const clamped = Math.min(Math.max(needed, 1), cap)
  const layerBytes = width * height * 4
  const softMax = Math.floor(SOFT_GPU_TEXTURE_HEADROOM_BYTES / layerBytes)
  // Large textures (e.g. 720p/1080p/4K bitmaps) get exact layer counts instead
  // of rounding up to 8 or preserving 16 prior layers (which turned 1x 4K into
  // 8x 4K = 267 MiB VRAM).
  if (softMax < 8 || clamped >= softMax) return clamped
  const rounded = Math.min((Math.max(clamped, 8) + 7) & ~7, hardLayerLimit)
  const preserved = Math.min(currentLayers, 16)
  return Math.min(cap, softMax, Math.max(clamped, rounded, preserved))
}

/**
 * Plan an RGBA8 texture-array resize for {@linkcode WebGPURenderer} and
 * {@linkcode WebGL2Renderer}.
 *
 * Prevents large full-frame bitmaps from over-allocating speculative layers or
 * permanently pinning huge dimensions that collapse `layerCap` on subsequent
 * multi-bitmap frames. Returns `null` when even one layer exceeds the budget.
 */
export function planTextureArrayResize(
  currentWidth: number,
  currentHeight: number,
  currentLayers: number,
  maxWidth: number,
  maxHeight: number,
  count: number,
  hardLayerLimit: number
): TextureArrayPlan | null {
  const frameW = roundTextureDim(maxWidth)
  const frameH = roundTextureDim(maxHeight)
  const frameCap = textureArrayLayerCap(frameW, frameH, 4, hardLayerLimit)
  if (frameCap === 0) return null

  const hasCurrent = currentWidth > 0 && currentHeight > 0 && currentLayers > 0
  if (hasCurrent && maxWidth <= currentWidth && maxHeight <= currentHeight) {
    const currentCap = textureArrayLayerCap(currentWidth, currentHeight, 4, hardLayerLimit)
    const usable = Math.min(currentCap, currentLayers)
    if (count <= usable || (usable >= frameCap && frameCap <= currentCap)) {
      return {
        reallocate: false,
        width: currentWidth,
        height: currentHeight,
        layers: currentLayers,
        layerCap: usable
      }
    }
  }

  const unionW = Math.max(currentWidth, frameW)
  const unionH = Math.max(currentHeight, frameH)
  const unionCap = textureArrayLayerCap(unionW, unionH, 4, hardLayerLimit)

  const unionExceedsBatch = count > unionCap && frameCap > unionCap
  const unionBloatsVram =
    unionW * unionH > frameW * frameH * 4 &&
    unionW * unionH * 4 * Math.min(count, Math.max(unionCap, 1)) > SOFT_GPU_TEXTURE_HEADROOM_BYTES

  const useFrameOnly = unionCap === 0 || unionExceedsBatch || unionBloatsVram
  const width = useFrameOnly ? frameW : unionW
  const height = useFrameOnly ? frameH : unionH
  const cap = useFrameOnly ? frameCap : unionCap
  const layers = targetTextureArrayLayers(width, height, count, useFrameOnly ? 0 : currentLayers, cap, hardLayerLimit)

  return {
    reallocate: true,
    width,
    height,
    layers,
    layerCap: Math.min(cap, layers)
  }
}
