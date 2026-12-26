/**
 * Tracks previously painted rectangles on a 2D subtitle canvas so direct
 * `putImageData` paths (`blendMode === 'wasm'`, no canvas filter) only clear
 * the rects written by the previous frame instead of clearing the full canvas.
 *
 * Non-`putImageData` paths (`drawImage(ImageBitmap)` / `blendMode === 'js'`)
 * intentionally keep full-canvas `clearRect` so Chromium/Skia can apply
 * overdraw discard optimizations.
 */
export class Canvas2DDirtyRectTracker {
  private static readonly MAX_RECT_VALUES = 64 * 4
  private _rects: number[] = []
  private _dirtyArea = 0
  private _known = false
  private _width = 0
  private _height = 0

  /** Force a full-canvas clear on the next frame (resize, context swap, mode switch, external draw). */
  invalidate(): void {
    this._known = false
    this._rects.length = 0
    this._dirtyArea = 0
  }

  /**
   * Clear the target canvas before painting.
   *
   * @param useDirtyRects True only for direct `putImageData` frames without filters.
   */
  clear(
    ctx: Pick<CanvasRenderingContext2D, 'clearRect'>,
    width: number,
    height: number,
    useDirtyRects: boolean
  ): void {
    const sizeChanged = width !== this._width || height !== this._height
    this._width = width
    this._height = height

    if (!useDirtyRects) {
      ctx.clearRect(0, 0, width, height)
      this._known = false
      this._rects.length = 0
      this._dirtyArea = 0
      return
    }

    if (
      !this._known ||
      sizeChanged ||
      this._rects.length > Canvas2DDirtyRectTracker.MAX_RECT_VALUES ||
      this._dirtyArea >= width * height * 0.5
    ) {
      ctx.clearRect(0, 0, width, height)
      this._rects.length = 0
      this._dirtyArea = 0
      this._known = true
      return
    }

    const rects = this._rects
    for (let i = 0; i < rects.length; i += 4) {
      ctx.clearRect(rects[i], rects[i + 1], rects[i + 2], rects[i + 3])
    }
    rects.length = 0
    this._dirtyArea = 0
  }

  /** Record a rectangle written via direct `putImageData`. */
  record(x: number, y: number, w: number, h: number): void {
    if (!this._known || w <= 0 || h <= 0) return
    this._rects.push(x, y, w, h)
    this._dirtyArea += w * h
  }
}
