import {
  IDENTITY_COLOR_MATRIX,
  applyWebGL2ColorSpace,
  colorMatrix3ColumnMajor,
  type CanvasColorSpace,
  type ColorMatrix3
} from './color-space'
import { MAX_GPU_TEXTURE_ARRAY_BYTES, textureArrayLayerCap } from './gpu-budget'
import {
  RAW_ASS_ATLAS_INSTANCE_BYTES,
  RAW_ASS_ATLAS_INSTANCE_INTS,
  assertAtlasInHeap,
  atlasInstancePixels,
  atlasLayerLimit,
  atlasPackLimits,
  growAtlasTexture,
  growInstanceCapacity,
  rawAssByteUnitTable,
  type RawASSAtlasFrame,
  type RawASSAtlasStats
} from './raw-ass-atlas'
import type { RawASSImage } from './types'

const RAW_RRC_IMG_STRIDE = 8
const RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS = 128
const RAW_ASS_INSTANCE_FLOATS = 12

const RAW_ASS_VERTEX_SHADER = `#version 300 es
precision highp float;

in vec4 a_destRect;
in vec4 a_texInfo;
in vec4 a_color;

uniform vec2 u_resolution;
uniform mat3 u_colorMatrix;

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
  v_color = vec4(clamp(u_colorMatrix * a_color.rgb, 0.0, 1.0), a_color.a);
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
uniform mat3 u_colorMatrix;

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
  vec3 rawRgb = vec3(
    byteUnit((a_color >> 24u) & 255u),
    byteUnit((a_color >> 16u) & 255u),
    byteUnit((a_color >> 8u) & 255u)
  );
  v_color = vec4(
    clamp(u_colorMatrix * rawRgb, 0.0, 1.0),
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
  let frag: WebGLShader | null = null
  let program: WebGLProgram | null = null
  try {
    frag = compileRawAssShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
    program = gl.createProgram()
    if (!program) throw new Error('Failed to create WebGL2 program')
    gl.attachShader(program, vert)
    gl.attachShader(program, frag)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(program)
      throw new Error(`Raw ASS WebGL2 program link failed: ${info}`)
    }
    return program
  } catch (error) {
    if (program) gl.deleteProgram(program)
    throw error
  } finally {
    gl.deleteShader(vert)
    if (frag) gl.deleteShader(frag)
  }
}

/**
 * Worker-side raw ASS_Image compositor on an OffscreenCanvas WebGL2 context.
 * Draws packed libass frame atlases with one instanced draw call and lazily
 * compiles the per-image fallback program only when a frame cannot pack.
 */
export class RawASSImageWebGL2Renderer {
  readonly kind = 'webgl2' as const
  private _canvas: OffscreenCanvas | null = null
  private _gl: WebGL2RenderingContext | null = null
  private _program: WebGLProgram | null = null
  private _vao: WebGLVertexArrayObject | null = null
  private _instanceBuffer: WebGLBuffer | null = null
  private _maskArray: WebGLTexture | null = null
  private _resolutionLoc: WebGLUniformLocation | null = null
  private _colorMatrixLoc: WebGLUniformLocation | null = null
  private _texWidth = 0
  private _texHeight = 0
  private _texLayers = 0
  private _lastWidth = 0
  private _lastHeight = 0
  private _colorSpace: CanvasColorSpace = 'srgb'
  private _colorMatrix: ColorMatrix3 = IDENTITY_COLOR_MATRIX
  private readonly _instanceData = new Float32Array(RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS * RAW_ASS_INSTANCE_FLOATS)

  // Frame atlas path; a separate program, VAO and texture so the per-image
  // path above stays intact as the fallback.
  private _atlasProgram: WebGLProgram | null = null
  private _atlasVao: WebGLVertexArrayObject | null = null
  private _atlasInstanceBuffer: WebGLBuffer | null = null
  private _atlasTexture: WebGLTexture | null = null
  private _atlasResolutionLoc: WebGLUniformLocation | null = null
  private _atlasColorMatrixLoc: WebGLUniformLocation | null = null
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

  init(canvas: OffscreenCanvas, width: number, height: number, colorSpace: CanvasColorSpace = 'srgb'): boolean {
    this._canvas = canvas
    this._colorSpace = colorSpace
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
        this._contextLost = true
        this._markAtlasDirty()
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

  /** (Re)creates core GPU state; used at init and after a context restore. */
  private _setupGL(width: number, height: number): void {
    const gl = this._gl!
    applyWebGL2ColorSpace(gl, this._colorSpace)

    // Per-image fallback resources are lazily compiled on first non-atlas draw.
    this._program = null
    this._vao = null
    this._instanceBuffer = null
    this._maskArray = null
    this._resolutionLoc = null
    this._colorMatrixLoc = null
    this._texWidth = 0
    this._texHeight = 0
    this._texLayers = 0

    this._maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
    this._maxArrayLayers = gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number
    this._setupAtlasGL()

    gl.enable(gl.BLEND)
    gl.blendEquation(gl.FUNC_ADD)
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)

    // If the atlas program failed to build, validate the fallback program up
    // front so a broken WebGL2 context fails init cleanly instead of at draw.
    if (!this._atlasProgram) {
      this._ensurePerImageGL()
    }

    this._lastWidth = 0
    this._lastHeight = 0
    this.updateSize(width, height)
  }

  /** Lazily builds the per-image fallback shader, VAO, buffer, and mask array. */
  private _ensurePerImageGL(): boolean {
    if (this._program && this._vao && this._instanceBuffer && this._maskArray) return true
    const gl = this._gl
    if (!gl || this._contextLost) return false

    const program = linkRawAssProgram(gl, RAW_ASS_VERTEX_SHADER, RAW_ASS_FRAGMENT_SHADER)
    const vao = gl.createVertexArray()
    const instanceBuffer = gl.createBuffer()
    if (!vao || !instanceBuffer) {
      gl.deleteProgram(program)
      if (vao) gl.deleteVertexArray(vao)
      if (instanceBuffer) gl.deleteBuffer(instanceBuffer)
      throw new Error('Failed to create WebGL2 buffers')
    }

    this._program = program
    this._resolutionLoc = gl.getUniformLocation(program, 'u_resolution')
    this._colorMatrixLoc = gl.getUniformLocation(program, 'u_colorMatrix')
    gl.useProgram(program)
    gl.uniform1i(gl.getUniformLocation(program, 'u_maskArray'), 0)
    if (this._colorMatrixLoc) {
      gl.uniformMatrix3fv(this._colorMatrixLoc, false, colorMatrix3ColumnMajor(this._colorMatrix))
    }
    gl.useProgram(null)

    this._vao = vao
    this._instanceBuffer = instanceBuffer
    gl.bindVertexArray(vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer)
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

    this._maskArray = null
    this._allocateTextureArray(256, 256, 8)
    return true
  }

  /** Atlas program and VAO; the atlas path stays off if they fail to build. */
  private _setupAtlasGL(): void {
    const gl = this._gl!
    this._atlasProgram = null
    this._atlasVao = null
    this._atlasInstanceBuffer = null
    this._atlasTexture = null
    this._altAtlasTexture = null
    this._altAtlasTexWidth = 0
    this._altAtlasTexHeight = 0
    this._altAtlasTexLayers = 0
    this._atlasResolutionLoc = null
    this._atlasColorMatrixLoc = null
    this._atlasTexWidth = 0
    this._atlasTexHeight = 0
    this._atlasTexLayers = 0
    this._altAtlasTexture = null
    this._altAtlasTexWidth = 0
    this._altAtlasTexHeight = 0
    this._altAtlasTexLayers = 0
    this._atlasInstanceCapacity = 0
    this._markAtlasDirty()
    let program: WebGLProgram | null = null
    let vao: WebGLVertexArrayObject | null = null
    let buffer: WebGLBuffer | null = null
    try {
      program = linkRawAssProgram(gl, RAW_ASS_ATLAS_VERTEX_SHADER, RAW_ASS_ATLAS_FRAGMENT_SHADER)
      vao = gl.createVertexArray()
      buffer = gl.createBuffer()
      if (!vao || !buffer) throw new Error('Failed to create WebGL2 atlas buffers')
      const colorMatrixLoc = gl.getUniformLocation(program, 'u_colorMatrix')
      gl.useProgram(program)
      gl.uniform4fv(gl.getUniformLocation(program, 'u_byteUnit'), rawAssByteUnitTable())
      gl.uniform1i(gl.getUniformLocation(program, 'u_atlas'), 0)
      if (colorMatrixLoc) {
        gl.uniformMatrix3fv(colorMatrixLoc, false, colorMatrix3ColumnMajor(this._colorMatrix))
      }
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
      this._atlasColorMatrixLoc = colorMatrixLoc
    } catch (error) {
      if (program) gl.deleteProgram(program)
      if (vao) gl.deleteVertexArray(vao)
      if (buffer) gl.deleteBuffer(buffer)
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

  /** True once the lazy per-image fallback shader and mask array were built. */
  get hasPerImageProgram(): boolean {
    return this._program !== null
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

  /** Apply a 3x3 row-major YCbCr color-conversion matrix in the vertex shaders. */
  setColorMatrix(matrix: ColorMatrix3): void {
    this._colorMatrix = matrix
    const gl = this._gl
    if (!gl || this._contextLost) return
    const colMajor = colorMatrix3ColumnMajor(matrix)
    if (this._atlasProgram && this._atlasColorMatrixLoc) {
      gl.useProgram(this._atlasProgram)
      gl.uniformMatrix3fv(this._atlasColorMatrixLoc, false, colMajor)
    }
    if (this._program && this._colorMatrixLoc) {
      gl.useProgram(this._program)
      gl.uniformMatrix3fv(this._colorMatrixLoc, false, colMajor)
    }
    gl.useProgram(null)
  }

  /** Grow-only R8 array texture holding at least width x height x layers, with a budget-bounded secondary slot. */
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
    const frameCap = textureArrayLayerCap(maxW, maxH, 1, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS)
    if (frameCap === 0) return 0

    const unionW = Math.max(this._texWidth, maxW)
    const unionH = Math.max(this._texHeight, maxH)
    const unionCap = textureArrayLayerCap(unionW, unionH, 1, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS)
    if (unionCap === 0) {
      this._allocateTextureArray(maxW, maxH, Math.min(count, frameCap))
      return Math.min(frameCap, this._texLayers)
    }

    const c = Math.min(count, unionCap)
    if (maxW <= this._texWidth && maxH <= this._texHeight && c <= this._texLayers) {
      return Math.min(unionCap, this._texLayers)
    }
    this._allocateTextureArray(unionW, unionH, Math.max(this._texLayers, c))
    return Math.min(unionCap, this._texLayers)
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
    const gl = this._gl
    if (!gl || this._contextLost) return
    this.updateSize(width, height)
    if (!images.length) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      return
    }
    if (!this._ensurePerImageGL()) return

    let maxW = 0
    let maxH = 0
    for (const img of images) {
      if (img.w > maxW) maxW = img.w
      if (img.h > maxH) maxH = img.h
    }
    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(images.length, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) throw new Error('Raw ASS masks exceed the GPU texture budget')

    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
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
    const gl = this._gl
    if (!gl || this._contextLost) return 0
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

    if (validImages === 0) {
      gl.clearColor(0, 0, 0, 0)
      gl.clear(gl.COLOR_BUFFER_BIT)
      return 0
    }
    if (!this._ensurePerImageGL()) return 0

    const layerCap = this._ensureTextureArray(maxW, maxH, Math.min(validImages, RAW_ASS_MAX_TEXTURE_ARRAY_LAYERS))
    if (layerCap === 0) throw new Error('Raw ASS masks exceed the GPU texture budget')

    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)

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
    this._colorSpace = colorSpace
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
    this._gl = null
    this._canvas = null
    this._program = null
    this._vao = null
    this._instanceBuffer = null
    this._maskArray = null
    this._resolutionLoc = null
    this._colorMatrixLoc = null
    this._atlasProgram = null
    this._atlasVao = null
    this._atlasInstanceBuffer = null
    this._atlasTexture = null
    this._altAtlasTexture = null
    this._altAtlasTexWidth = 0
    this._altAtlasTexHeight = 0
    this._altAtlasTexLayers = 0
    this._atlasResolutionLoc = null
    this._atlasColorMatrixLoc = null
  }
}
