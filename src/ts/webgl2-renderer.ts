import type { RenderImage } from './types'
import {
  applyWebGL2ColorSpace,
  colorMatrix3ColumnMajor,
  IDENTITY_COLOR_MATRIX,
  type CanvasColorSpace,
  type ColorMatrix3
} from './color-space'
import { planTextureArrayResize, roundTextureDim, textureArrayLayerCap } from './gpu-budget'

const MAX_IMAGES_PER_BATCH = 256
const MAX_TEXTURE_ARRAY_LAYERS = 256

const VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec4 a_destRect;
layout(location = 1) in vec4 a_texInfo;

uniform vec2 u_resolution;

out vec2 v_uv;
flat out int v_texIndex;
flat out vec2 v_texSize;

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

  // Convert CSS pixel coords (y=0 top) to GL clip space (y=1 top)
  vec2 clip = (pixelPos / u_resolution) * 2.0 - 1.0;
  clip.y = -clip.y;

  gl_Position = vec4(clip, 0.0, 1.0);
  v_uv = qp;
  v_texIndex = int(a_texInfo.z);
  v_texSize = a_texInfo.xy;
}
`

const FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler2DArray;

uniform sampler2DArray u_texArray;
uniform ivec2 u_texArraySize;
uniform mat3 u_colorMatrix;

in vec2 v_uv;
flat in int v_texIndex;
flat in vec2 v_texSize;

out vec4 fragColor;

void main() {
  vec2 normalizedCoord = v_uv * v_texSize / vec2(u_texArraySize);
  vec4 color = texture(u_texArray, vec3(normalizedCoord, float(v_texIndex)));
  vec3 rgb = clamp(u_colorMatrix * color.rgb, 0.0, 1.0) * color.a;
  fragColor = vec4(rgb, color.a);
}
`

const webgl2SupportCache = new WeakMap<Document, boolean>()

/** True when a WebGL2 context can be created. Cached per document. */
export function isWebGL2Supported(): boolean {
  if (typeof document === 'undefined') return false
  const cached = webgl2SupportCache.get(document)
  if (cached !== undefined) return cached
  let supported = false
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    supported = gl !== null
    gl?.getExtension?.('WEBGL_lose_context')?.loseContext()
  } catch {
    supported = false
  }
  webgl2SupportCache.set(document, supported)
  return supported
}

function isArrayBufferView(value: unknown): value is Uint8Array | Uint8ClampedArray {
  return value instanceof Uint8Array || value instanceof Uint8ClampedArray
}

function kickCompileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('WebGL2 shader creation failed')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  return shader
}

interface KHRParallelShaderCompile {
  readonly COMPLETION_STATUS_KHR: number
}

/** Premultiplied-alpha WebGL2 compositor for subtitle bitmaps. */
export class WebGL2Renderer {
  private _gl: WebGL2RenderingContext | null = null
  private _canvas: HTMLCanvasElement | null = null
  private _program: WebGLProgram | null = null
  private _vertShader: WebGLShader | null = null
  private _fragShader: WebGLShader | null = null
  private _parallelCompileExt: KHRParallelShaderCompile | null = null
  private _programLinked = false
  private _programFailed = false
  private _colorMatrixDirty = true
  private _vao: WebGLVertexArrayObject | null = null
  private _instanceBuffer: WebGLBuffer | null = null
  private _texArray: WebGLTexture | null = null

  private _texWidth = 0
  private _texHeight = 0
  private _texLayers = 0

  private _resolutionLoc: WebGLUniformLocation | null = null
  private _texArraySizeLoc: WebGLUniformLocation | null = null
  private _colorMatrixLoc: WebGLUniformLocation | null = null
  private readonly _instanceData: Float32Array
  private _colorMatrix: ColorMatrix3 = IDENTITY_COLOR_MATRIX
  private _canvasColorSpace: CanvasColorSpace = 'srgb'

  private _lastCanvasWidth = 0
  private _lastCanvasHeight = 0
  private _initialized = false
  private _initPromise: Promise<void> | null = null

  /** Invoked after the browser reports that the WebGL context was lost. */
  onContextLost?: () => void
  /** Invoked after GPU resources were rebuilt, or with the rebuild error. */
  onContextRestored?: (error?: unknown) => void

  private readonly _boundContextLost = (event: Event): void => {
    event.preventDefault()
    this._initialized = false
    this.onContextLost?.()
  }

  private readonly _boundContextRestored = (): void => {
    this._dropGLResourceReferences()
    this._gl = null
    try {
      this._initGL()
      const gl = this._gl as WebGL2RenderingContext | null
      if (gl && this._lastCanvasWidth > 0 && this._lastCanvasHeight > 0) {
        gl.viewport(0, 0, this._lastCanvasWidth, this._lastCanvasHeight)
      }
      this.onContextRestored?.()
    } catch (error) {
      this.onContextRestored?.(error)
    }
  }

  /** Allocate instance buffers. Call {@linkcode init} before rendering. */
  constructor() {
    this._instanceData = new Float32Array(MAX_IMAGES_PER_BATCH * 8)
  }

  /** Compile shaders after {@linkcode setCanvas} is first called. */
  async init(): Promise<void> {
    if (this._initPromise) return this._initPromise
    this._initPromise = this._checkSupport()
    return this._initPromise
  }

  /** @internal */
  private async _checkSupport(): Promise<void> {
    if (typeof document === 'undefined') throw new Error('WebGL2 requires a DOM environment')
    if (!isWebGL2Supported()) throw new Error('WebGL2 not supported')
  }

  /** @internal */
  private _initGL(): void {
    if (!this._canvas) throw new Error('Canvas not set before _initGL')
    if (this._gl) return // already initialised

    const gl = this._canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false })
    if (!gl) throw new Error('Failed to create WebGL2 context')

    let vert: WebGLShader | null = null
    let frag: WebGLShader | null = null
    let program: WebGLProgram | null = null
    let vao: WebGLVertexArrayObject | null = null
    let instanceBuffer: WebGLBuffer | null = null

    try {
      this._gl = gl
      applyWebGL2ColorSpace(gl, this._canvasColorSpace)

      this._parallelCompileExt =
        (gl.getExtension?.('KHR_parallel_shader_compile') as KHRParallelShaderCompile | null) ?? null

      // Kick compilation and linking asynchronously without querying COMPILE_STATUS,
      // LINK_STATUS, or uniform/attribute locations during init so the driver can
      // compile shaders in parallel with WASM startup instead of stalling main thread.
      vert = kickCompileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
      frag = kickCompileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
      program = gl.createProgram()
      if (!program) throw new Error('Failed to create WebGL2 program')
      gl.attachShader(program, vert)
      gl.attachShader(program, frag)
      gl.linkProgram(program)

      vao = gl.createVertexArray()
      if (!vao) throw new Error('Failed to create WebGL2 vertex array')
      gl.bindVertexArray(vao)

      instanceBuffer = gl.createBuffer()
      if (!instanceBuffer) {
        gl.bindVertexArray(null)
        throw new Error('Failed to create WebGL2 instance buffer')
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, MAX_IMAGES_PER_BATCH * 32, gl.DYNAMIC_DRAW)

      // Explicit layout locations in VERTEX_SHADER avoid blocking getAttribLocation calls.
      // stride = 32 bytes (8 × float)
      gl.enableVertexAttribArray(0)
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
      gl.vertexAttribDivisor(0, 1)

      gl.enableVertexAttribArray(1)
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
      gl.vertexAttribDivisor(1, 1)

      gl.bindVertexArray(null)

      this._vertShader = vert
      this._fragShader = frag
      this._program = program
      this._programLinked = false
      this._programFailed = false
      this._colorMatrixDirty = true
      this._resolutionLoc = null
      this._texArraySizeLoc = null
      this._colorMatrixLoc = null
      this._vao = vao
      this._instanceBuffer = instanceBuffer

      this._allocateTextureArray(256, 256, 32)

      gl.enable(gl.BLEND)
      gl.blendEquation(gl.FUNC_ADD)
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)

      this._initialized = true
    } catch (error) {
      if (this._texArray) gl.deleteTexture(this._texArray)
      if (instanceBuffer) gl.deleteBuffer(instanceBuffer)
      if (vao) gl.deleteVertexArray(vao)
      if (program) gl.deleteProgram(program)
      if (vert) gl.deleteShader(vert)
      if (frag) gl.deleteShader(frag)
      this._gl = null
      this._dropGLResourceReferences()
      throw error
    }
  }

  /**
   * Finalize deferred shader compilation and program linking. When `allowBlocking`
   * is false, only checks status if `KHR_parallel_shader_compile` reports completion.
   * @internal
   */
  private _tryFinalizeProgram(allowBlocking: boolean): boolean {
    if (this._programLinked) return true
    if (this._programFailed || !this._gl || !this._program) return false
    const gl = this._gl
    const program = this._program

    if (!allowBlocking) {
      if (!this._parallelCompileExt) return false
      if (!gl.getProgramParameter(program, this._parallelCompileExt.COMPLETION_STATUS_KHR)) {
        return false
      }
    }

    const linked = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS))
    if (!linked) {
      if (gl.isContextLost()) return false
      const reasons: string[] = []
      if (this._vertShader && !gl.getShaderParameter(this._vertShader, gl.COMPILE_STATUS)) {
        reasons.push(`vertex: ${gl.getShaderInfoLog(this._vertShader)}`)
      }
      if (this._fragShader && !gl.getShaderParameter(this._fragShader, gl.COMPILE_STATUS)) {
        reasons.push(`fragment: ${gl.getShaderInfoLog(this._fragShader)}`)
      }
      const programLog = gl.getProgramInfoLog(program)
      if (programLog) reasons.push(`program: ${programLog}`)
      console.error(`[AkariSub] WebGL2 program link failed: ${reasons.join('; ') || 'unknown error'}`)
      if (this._vertShader) gl.deleteShader(this._vertShader)
      if (this._fragShader) gl.deleteShader(this._fragShader)
      gl.deleteProgram(program)
      this._vertShader = null
      this._fragShader = null
      this._program = null
      this._programFailed = true
      this._initialized = false
      return false
    }

    if (this._vertShader) {
      gl.deleteShader(this._vertShader)
      this._vertShader = null
    }
    if (this._fragShader) {
      gl.deleteShader(this._fragShader)
      this._fragShader = null
    }

    this._resolutionLoc = gl.getUniformLocation(program, 'u_resolution')
    this._texArraySizeLoc = gl.getUniformLocation(program, 'u_texArraySize')
    this._colorMatrixLoc = gl.getUniformLocation(program, 'u_colorMatrix')
    this._programLinked = true
    if (this._colorMatrixDirty) {
      this._uploadColorMatrix()
    }
    return true
  }

  /** @internal */
  private _dropGLResourceReferences(): void {
    this._program = null
    this._vertShader = null
    this._fragShader = null
    this._parallelCompileExt = null
    this._programLinked = false
    this._programFailed = false
    this._colorMatrixDirty = true
    this._vao = null
    this._instanceBuffer = null
    this._texArray = null
    this._resolutionLoc = null
    this._texArraySizeLoc = null
    this._colorMatrixLoc = null
    this._texWidth = 0
    this._texHeight = 0
    this._texLayers = 0
    this._initialized = false
  }

  /** Apply YCbCr mangling and the compositor canvas color space. */
  setColorManagement(matrix: ColorMatrix3, colorSpace: CanvasColorSpace): void {
    this._colorMatrix = matrix
    this._canvasColorSpace = colorSpace
    this._colorMatrixDirty = true
    if (this._gl) applyWebGL2ColorSpace(this._gl, colorSpace)
    this._uploadColorMatrix()
  }

  /** @internal */
  private _uploadColorMatrix(): void {
    if (!this._gl || !this._program) return
    if (!this._programLinked && !this._tryFinalizeProgram(false)) return
    if (!this._colorMatrixLoc) return
    this._gl.useProgram(this._program)
    this._gl.uniformMatrix3fv(this._colorMatrixLoc, false, colorMatrix3ColumnMajor(this._colorMatrix))
    this._colorMatrixDirty = false
  }

  /** @internal */
  private _releaseGLResources(): void {
    const gl = this._gl
    if (gl) {
      if (this._vertShader) gl.deleteShader(this._vertShader)
      if (this._fragShader) gl.deleteShader(this._fragShader)
      gl.deleteProgram(this._program)
      gl.deleteVertexArray(this._vao)
      gl.deleteBuffer(this._instanceBuffer)
      gl.deleteTexture(this._texArray)
    }
    this._gl = null
    this._dropGLResourceReferences()
  }

  /** @internal */
  private _allocateTextureArray(width: number, height: number, layers: number): void {
    const gl = this._gl!
    const w = roundTextureDim(width)
    const h = roundTextureDim(height)
    const cap = textureArrayLayerCap(w, h, 4, MAX_TEXTURE_ARRAY_LAYERS)
    const l = Math.max(1, Math.min(layers, cap))

    const tex = gl.createTexture()
    if (!tex) throw new Error('Failed to create WebGL2 texture array')
    if (this._texArray) gl.deleteTexture(this._texArray)
    this._texArray = tex
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._texArray)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, w, h, l)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)

    this._texWidth = w
    this._texHeight = h
    this._texLayers = l
  }

  /**
   * Ensure the array fits `count` layers of `maxW` x `maxH` without
   * over-allocating large textures or permanently collapsing `layerCap`.
   * Returns how many layers one batch may use, or 0 when a single layer
   * exceeds the GPU budget.
   * @internal
   */
  private _ensureTextureArray(maxW: number, maxH: number, count: number): number {
    const plan = planTextureArrayResize(
      this._texWidth,
      this._texHeight,
      this._texLayers,
      maxW,
      maxH,
      count,
      MAX_TEXTURE_ARRAY_LAYERS
    )
    if (!plan) return 0
    if (plan.reallocate) {
      this._allocateTextureArray(plan.width, plan.height, plan.layers)
    }
    return plan.layerCap
  }

  /** Bind `canvas` as the GL surface and size the viewport. */
  async setCanvas(canvas: HTMLCanvasElement, width: number, height: number): Promise<void> {
    await this.init()
    if (width <= 0 || height <= 0) return
    if (this._canvas !== canvas) {
      this._releaseGLResources()
      this._lastCanvasWidth = 0
      this._lastCanvasHeight = 0
      this._canvas?.removeEventListener('webglcontextlost', this._boundContextLost)
      this._canvas?.removeEventListener('webglcontextrestored', this._boundContextRestored)
      canvas.addEventListener('webglcontextlost', this._boundContextLost)
      canvas.addEventListener('webglcontextrestored', this._boundContextRestored)
      this._canvas = canvas
    }
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    this._initGL()
    this._gl!.viewport(0, 0, width, height)
    this._lastCanvasWidth = width
    this._lastCanvasHeight = height
  }

  /** Resize the GL viewport to match the canvas. */
  updateSize(width: number, height: number): void {
    if (!this._gl || !this._canvas || width <= 0 || height <= 0) return
    const canvasResized = this._canvas.width !== width || this._canvas.height !== height
    if (!canvasResized && width === this._lastCanvasWidth && height === this._lastCanvasHeight) return
    if (this._canvas.width !== width) this._canvas.width = width
    if (this._canvas.height !== height) this._canvas.height = height
    this._gl.viewport(0, 0, width, height)
    this._lastCanvasWidth = width
    this._lastCanvasHeight = height
  }

  /** Composite ImageBitmap planes onto the bound canvas. */
  renderBitmaps(
    images: { image: ImageBitmap; x: number; y: number }[],
    canvasWidth: number,
    canvasHeight: number
  ): boolean {
    if (!this._gl || !this._initialized || this._gl.isContextLost()) return false
    if (!(canvasWidth > 0) || !(canvasHeight > 0)) return false

    if (this._canvas) {
      this.updateSize(canvasWidth, canvasHeight)
    } else if (canvasWidth !== this._lastCanvasWidth || canvasHeight !== this._lastCanvasHeight) {
      this._gl.viewport(0, 0, canvasWidth, canvasHeight)
      this._lastCanvasWidth = canvasWidth
      this._lastCanvasHeight = canvasHeight
    }

    const len = images.length
    if (len === 0) {
      return this.clear()
    }
    if (!this._tryFinalizeProgram(true)) return false

    let maxW = 0,
      maxH = 0
    for (let i = 0; i < len; i++) {
      const { image } = images[i]
      if (image.width > maxW) maxW = image.width
      if (image.height > maxH) maxH = image.height
    }

    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(len, MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) return false

    const gl = this._gl
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this._program)
    gl.uniform2f(this._resolutionLoc, canvasWidth, canvasHeight)
    gl.uniform2i(this._texArraySizeLoc, this._texWidth, this._texHeight)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._texArray)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)

    const instanceData = this._instanceData
    let imageIndex = 0

    while (imageIndex < len) {
      let count = 0
      while (imageIndex < len && count < layerCap) {
        const img = images[imageIndex++]
        const w = img.image.width,
          h = img.image.height
        if (w <= 0 || h <= 0) continue
        gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, count, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, img.image)
        const off = count << 3
        instanceData[off] = img.x
        instanceData[off + 1] = img.y
        instanceData[off + 2] = w
        instanceData[off + 3] = h
        instanceData[off + 4] = w
        instanceData[off + 5] = h
        instanceData[off + 6] = count
        instanceData[off + 7] = 0
        count++
      }
      if (count === 0) continue
      gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData, 0, count << 3)
      gl.bindVertexArray(this._vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)
      gl.bindVertexArray(null)
    }
    return !gl.isContextLost()
  }

  /** Composite {@linkcode RenderImage} planes onto the bound canvas. */
  render(images: RenderImage[], canvasWidth: number, canvasHeight: number): boolean {
    if (!this._gl || !this._initialized || this._gl.isContextLost()) return false
    if (!(canvasWidth > 0) || !(canvasHeight > 0)) return false

    if (this._canvas) {
      this.updateSize(canvasWidth, canvasHeight)
    } else if (canvasWidth !== this._lastCanvasWidth || canvasHeight !== this._lastCanvasHeight) {
      this._gl.viewport(0, 0, canvasWidth, canvasHeight)
      this._lastCanvasWidth = canvasWidth
      this._lastCanvasHeight = canvasHeight
    }

    const len = images.length
    if (len === 0) {
      return this.clear()
    }
    if (!this._tryFinalizeProgram(true)) return false

    let maxW = 0,
      maxH = 0
    for (let i = 0; i < len; i++) {
      const { w, h } = images[i]
      if (w > maxW) maxW = w
      if (h > maxH) maxH = h
    }

    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(len, MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) return false

    const gl = this._gl
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(this._program)
    gl.uniform2f(this._resolutionLoc, canvasWidth, canvasHeight)
    gl.uniform2i(this._texArraySizeLoc, this._texWidth, this._texHeight)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this._texArray)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)

    const instanceData = this._instanceData
    let imageIndex = 0

    while (imageIndex < len) {
      let count = 0
      while (imageIndex < len && count < layerCap) {
        const img = images[imageIndex++]
        const w = img.w,
          h = img.h
        if (w <= 0 || h <= 0) continue
        const imgData = img.image
        if (typeof ImageBitmap !== 'undefined' && imgData instanceof ImageBitmap) {
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, count, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, imgData)
        } else if (imgData instanceof ArrayBuffer || isArrayBufferView(imgData)) {
          const uploadData = imgData instanceof ArrayBuffer ? new Uint8Array(imgData) : imgData
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, count, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, uploadData)
        } else {
          continue
        }
        const off = count << 3
        instanceData[off] = img.x
        instanceData[off + 1] = img.y
        instanceData[off + 2] = w
        instanceData[off + 3] = h
        instanceData[off + 4] = w
        instanceData[off + 5] = h
        instanceData[off + 6] = count
        instanceData[off + 7] = 0
        count++
      }
      if (count === 0) continue
      gl.bindBuffer(gl.ARRAY_BUFFER, this._instanceBuffer)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData, 0, count << 3)
      gl.bindVertexArray(this._vao)
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count)
      gl.bindVertexArray(null)
    }
    return !gl.isContextLost()
  }

  /** Clear the bound canvas to transparent black. */
  clear(): boolean {
    if (!this._gl || !this._initialized || this._gl.isContextLost()) return false
    this._gl.clearColor(0, 0, 0, 0)
    this._gl.clear(this._gl.COLOR_BUFFER_BIT)
    return !this._gl.isContextLost()
  }

  /** True after {@linkcode init} has completed successfully. */
  get initialized(): boolean {
    return this._initialized
  }

  /** Delete GL objects and drop the context. */
  destroy(): void {
    this._canvas?.removeEventListener('webglcontextlost', this._boundContextLost)
    this._canvas?.removeEventListener('webglcontextrestored', this._boundContextRestored)
    this._releaseGLResources()
    this._lastCanvasWidth = 0
    this._lastCanvasHeight = 0
    this._canvas = null
    this._initPromise = null
  }
}
