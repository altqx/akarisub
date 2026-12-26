import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { IDENTITY_COLOR_MATRIX, colorMatrix3ColumnMajor, getColorMatrix3 } from '../src/ts/color-space'
import { RawASSImageWebGL2Renderer } from '../src/ts/raw-ass-webgl2'
import type { RawASSAtlasFrame } from '../src/ts/raw-ass-atlas'

function createMockWebGL2Context() {
  const calls: Array<{ name: string; args: unknown[] }> = []
  let nextId = 1
  const shaderSources = new Map<object, string>()
  const programShaders = new Map<object, string[]>()

  const gl: Record<string, any> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_ROW_LENGTH: 0x0cf2,
    UNPACK_IMAGE_HEIGHT: 0x806e,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    INT: 0x1404,
    UNSIGNED_INT: 0x1405,
    FLOAT: 0x1406,
    TEXTURE0: 0x84c0,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    R8: 0x8229,
    RED: 0x1903,
    UNSIGNED_BYTE: 0x1401,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,

    createShader(type: number) {
      const shader = { id: nextId++, type }
      calls.push({ name: 'createShader', args: [type] })
      return shader
    },
    shaderSource(shader: object, source: string) {
      shaderSources.set(shader, source)
    },
    compileShader() {},
    getShaderParameter() {
      return true
    },
    getShaderInfoLog() {
      return ''
    },
    deleteShader() {},
    createProgram() {
      const program = { id: nextId++ }
      programShaders.set(program, [])
      calls.push({ name: 'createProgram', args: [program] })
      return program
    },
    attachShader(program: object, shader: object) {
      programShaders.get(program)?.push(shaderSources.get(shader) ?? '')
    },
    linkProgram() {},
    getProgramParameter() {
      return true
    },
    getProgramInfoLog() {
      return ''
    },
    deleteProgram() {},
    useProgram(program: object | null) {
      calls.push({ name: 'useProgram', args: [program] })
    },
    getUniformLocation(program: object, name: string) {
      return { program, name }
    },
    getAttribLocation(_program: object, name: string) {
      return name === 'a_destRect' ? 0 : name === 'a_texInfo' ? 1 : 2
    },
    uniform1i() {},
    uniform2f() {},
    uniform4fv() {},
    uniformMatrix3fv(loc: { program: object; name: string }, transpose: boolean, value: Float32Array) {
      calls.push({ name: 'uniformMatrix3fv', args: [loc, transpose, Array.from(value)] })
    },
    createVertexArray() {
      return { id: nextId++ }
    },
    bindVertexArray() {},
    deleteVertexArray() {},
    createBuffer() {
      return { id: nextId++ }
    },
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribIPointer() {},
    vertexAttribDivisor() {},
    createTexture() {
      const tex = { id: nextId++ }
      calls.push({ name: 'createTexture', args: [tex] })
      return tex
    },
    bindTexture() {},
    deleteTexture() {},
    activeTexture() {},
    texStorage3D(...args: unknown[]) {
      calls.push({ name: 'texStorage3D', args })
    },
    texImage3D(...args: unknown[]) {
      calls.push({ name: 'texImage3D', args })
    },
    texSubImage3D() {},
    texParameteri() {},
    pixelStorei() {},
    enable() {},
    blendEquation() {},
    blendFunc() {},
    viewport() {},
    clearColor() {},
    clear() {},
    drawArraysInstanced(...args: unknown[]) {
      calls.push({ name: 'drawArraysInstanced', args })
    },
    getParameter(pname: number) {
      if (pname === 0x0d33) return 8192
      if (pname === 0x88ff) return 256
      return 0
    }
  }

  return { gl: gl as unknown as WebGL2RenderingContext, calls, programShaders }
}

function createMockOffscreenCanvas(gl: WebGL2RenderingContext) {
  const listeners = new Map<string, EventListener>()
  const canvas = {
    width: 0,
    height: 0,
    getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
    addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    dispatch: (type: string, event: Event) => listeners.get(type)?.(event)
  }
  return canvas
}

const atlasFrame = (): RawASSAtlasFrame => ({
  instanceCount: 1,
  instancesPtr: 256,
  bufferPtr: 1024,
  pageWidth: 64,
  pageHeight: 32,
  pages: 1,
  pixelsChanged: true,
  instancesChanged: true
})

const atlasHeap = () => {
  const buf = new ArrayBuffer(1024 + 64 * 32)
  new Int32Array(buf, 256, 8).set([10, 20, 4, 2, 0, 0, 0, 0xff000000 | 0])
  return new Uint8Array(buf)
}

describe('RawASSImageWebGL2Renderer lazy fallback and vertex-shader colorMatrix', () => {
  test('lazily skips per-image shader and mask array until a fallback frame draws', () => {
    const { gl, calls, programShaders } = createMockWebGL2Context()
    const canvas = createMockOffscreenCanvas(gl)
    const renderer = new RawASSImageWebGL2Renderer()

    expect(renderer.init(canvas as unknown as OffscreenCanvas, 640, 360)).toBe(true)
    expect(renderer.atlasAvailable).toBe(true)
    expect(renderer.hasPerImageProgram).toBe(false)
    // Only the atlas program was compiled; no per-image mask array texture allocated.
    expect(calls.filter((c) => c.name === 'createProgram')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'texImage3D')).toHaveLength(0)

    // Drawing atlas frames never compiles the fallback per-image shader.
    renderer.renderAtlas(atlasFrame(), atlasHeap(), 640, 360)
    expect(renderer.hasPerImageProgram).toBe(false)
    expect(calls.filter((c) => c.name === 'createProgram')).toHaveLength(1)

    // An empty fallback frame clears without compiling the per-image shader either.
    expect(renderer.renderRawAssMetadata(new Int32Array(8), 1, new Uint8Array(64), 640, 360)).toBe(0)
    expect(renderer.hasPerImageProgram).toBe(false)

    // First non-empty fallback frame lazily compiles the per-image shader and mask array.
    const meta = Int32Array.from([10, 20, 4, 2, 16, 0xff000000 | 0, 4, 0])
    expect(renderer.renderRawAssMetadata(meta, 1, new Uint8Array(64), 640, 360)).toBe(8)
    expect(renderer.hasPerImageProgram).toBe(true)
    expect(calls.filter((c) => c.name === 'createProgram')).toHaveLength(2)
    expect(calls.filter((c) => c.name === 'texImage3D')).toHaveLength(1)

    // Both vertex shaders declare uniform mat3 u_colorMatrix with clamp(...).
    for (const [vert] of programShaders.values()) {
      expect(vert).toContain('uniform mat3 u_colorMatrix')
      expect(vert).toContain('clamp(u_colorMatrix *')
    }

    renderer.destroy()
  })

  test('uploads u_colorMatrix to atlas and lazy per-image shaders and restores it after context loss', () => {
    const { gl, calls } = createMockWebGL2Context()
    const canvas = createMockOffscreenCanvas(gl)
    const renderer = new RawASSImageWebGL2Renderer()

    expect(renderer.init(canvas as unknown as OffscreenCanvas, 640, 360)).toBe(true)

    // Initial identity matrix upload on the atlas program.
    const initUploads = calls.filter((c) => c.name === 'uniformMatrix3fv')
    expect(initUploads).toHaveLength(1)
    expect(initUploads[0].args[2]).toEqual(Array.from(colorMatrix3ColumnMajor(IDENTITY_COLOR_MATRIX)))

    // Apply BT.601 -> BT.709 matrix; atlas gets it immediately, lazy fallback gets it on demand.
    const bt601To709 = getColorMatrix3('BT601', 'BT709')
    const expectedColMajor = Array.from(colorMatrix3ColumnMajor(bt601To709))
    calls.length = 0
    renderer.setColorMatrix(bt601To709)
    const atlasUploads = calls.filter((c) => c.name === 'uniformMatrix3fv')
    expect(atlasUploads).toHaveLength(1)
    expect(atlasUploads[0].args[2]).toEqual(expectedColMajor)

    // Triggering the lazy per-image fallback uploads the active matrix during setup.
    calls.length = 0
    const meta = Int32Array.from([0, 0, 2, 2, 8, 0x00ff0000, 2, 0])
    renderer.renderRawAssMetadata(meta, 1, new Uint8Array(64), 640, 360)
    const fallbackUploads = calls.filter((c) => c.name === 'uniformMatrix3fv')
    expect(fallbackUploads).toHaveLength(1)
    expect(fallbackUploads[0].args[2]).toEqual(expectedColMajor)

    // Context loss + restore re-uploads the active color matrix and keeps per-image lazy.
    calls.length = 0
    canvas.dispatch('webglcontextlost', { preventDefault: () => {} } as Event)
    expect(renderer.contextLost).toBe(true)
    canvas.dispatch('webglcontextrestored', new Event('webglcontextrestored'))
    expect(renderer.contextLost).toBe(false)
    expect(renderer.hasPerImageProgram).toBe(false)
    const restoredUploads = calls.filter((c) => c.name === 'uniformMatrix3fv')
    expect(restoredUploads).toHaveLength(1)
    expect(restoredUploads[0].args[2]).toEqual(expectedColMajor)

    renderer.destroy()
  })
})

describe('custom canvas YCbCr mismatch and video rawAssImageGpu selection', () => {
  test('custom canvas with rawAssImageGpu forwards colorMatrix instead of crashing in _detachOffscreen', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    const posted: Array<Record<string, unknown>> = []
    let detachCalls = 0
    Object.assign(renderer, {
      _destroyed: false,
      _offscreenRender: true,
      _rawAssImageGpu: true,
      _workerRawAssGpuActive: true,
      _lastWorkerColorMatrix: null,
      _ctx: false,
      _gpuRenderer: null,
      _canvasParent: undefined,
      _lastSubtitleColorSpace: null,
      _videoColorSpace: 'BT709',
      _videoColorProfile: { matrix: 'BT709', primaries: 'bt709', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false },
      _worker: {
        postMessage: (msg: Record<string, unknown>) => posted.push(msg)
      },
      _detachOffscreen: () => {
        detachCalls++
      }
    })

    expect(() => renderer._verifyColorSpace({ subtitleColorSpace: 'BT601', videoColorSpace: 'BT709' })).not.toThrow()
    expect(detachCalls).toBe(0)
    expect(posted).toEqual([{ target: 'colorMatrix', matrix: getColorMatrix3('BT601', 'BT709') }])

    // Switching to matching color space resets worker colorMatrix back to null (identity).
    renderer._verifyColorSpace({ subtitleColorSpace: 'BT709', videoColorSpace: 'BT709' })
    expect(posted.at(-1)).toEqual({ target: 'colorMatrix', matrix: null })
  })

  test('_detachOffscreen is a safe no-op on caller-owned canvases without _canvasParent', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    let removeCalled = false
    Object.assign(renderer, {
      _offscreenRender: true,
      _ctx: false,
      _canvasParent: undefined,
      _canvas: {
        remove: () => {
          removeCalled = true
        }
      }
    })

    expect(() => renderer._detachOffscreen()).not.toThrow()
    expect(removeCalled).toBe(false)
    expect(renderer._ctx).toBe(false)
  })

  test('workerRenderer message updates rendererType and isUsingGPURenderer for worker raw-ASS GPU', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    const changes: unknown[] = []
    const posted: Array<Record<string, unknown>> = []
    Object.assign(renderer, {
      _destroyed: false,
      _gpuRenderer: null,
      _rendererType: 'canvas2d',
      _rawAssImageGpu: true,
      _workerRawAssGpuActive: null,
      _lastWorkerColorMatrix: null,
      _offscreenRender: true,
      _ctx: false,
      _lastSubtitleColorSpace: 'BT601',
      _videoColorSpace: 'BT709',
      _videoColorProfile: { matrix: 'BT709', primaries: 'bt709', transfer: 'sdr', canvasColorSpace: 'srgb', hdr: false },
      _worker: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
      _onRendererChange: (event: unknown) => changes.push(event),
      dispatchEvent: () => true
    })

    expect(renderer.isUsingGPURenderer).toBe(false)
    expect(renderer.rendererType).toBe('canvas2d')

    renderer._onmessage({ data: { target: 'workerRenderer', renderer: 'webgl2' } } as MessageEvent)
    expect(renderer.rendererType).toBe('webgl2')
    expect(renderer.isUsingGPURenderer).toBe(true)
    expect(changes).toEqual([{ rendererType: 'webgl2', previous: 'canvas2d' }])
    expect(posted).toEqual([{ target: 'colorMatrix', matrix: getColorMatrix3('BT601', 'BT709') }])

    renderer._onmessage({ data: { target: 'workerRenderer', renderer: 'webgpu' } } as MessageEvent)
    expect(renderer.rendererType).toBe('webgpu')
    expect(renderer.isUsingGPURenderer).toBe(true)

    renderer._onmessage({ data: { target: 'workerRenderer', renderer: 'canvas2d' } } as MessageEvent)
    expect(renderer.rendererType).toBe('canvas2d')
    expect(renderer.isUsingGPURenderer).toBe(false)
  })

  test('video constructor honors rawAssImageGpu: true by transferring OffscreenCanvas instead of main-thread GPU', () => {
    const saved = new Map<string, PropertyDescriptor | undefined>()
    const install = (name: string, value: unknown) => {
      if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
      Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
    }

    const fakeOffscreen = { width: 1280, height: 720 }
    let transferred = 0
    let mainGpuInitCalled = false
    const workerMessages: unknown[] = []

    class FakeHTMLCanvasElement {
      width = 1280
      height = 720
      style: Record<string, string> = {}
      getContext(kind: string) {
        if (kind === '2d') {
          return {
            clearRect() {},
            putImageData() {},
            drawImage() {},
            getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 0]) }),
            getContextAttributes: () => ({ colorSpace: 'srgb' })
          }
        }
        if (kind === 'webgl2') return { getExtension: () => null }
        return null
      }
      transferControlToOffscreen() {
        transferred++
        return fakeOffscreen
      }
      remove() {}
    }

    class FakeHTMLVideoElement {
      paused = true
      ended = false
      currentTime = 0
      playbackRate = 1
      readyState = 0
      videoWidth = 1280
      videoHeight = 720
      parentNode = { removeChild() {} }
      insertAdjacentElement() {}
      addEventListener() {}
      removeEventListener() {}
      getBoundingClientRect() {
        return { top: 0, left: 0, width: 1280, height: 720 }
      }
    }

    class FakeWorker {
      onmessage: ((e: MessageEvent) => void) | null = null
      onerror: ((e: ErrorEvent) => void) | null = null
      postMessage(msg: unknown) {
        workerMessages.push(msg)
      }
      terminate() {}
    }

    const origInitGPU = (AkariSub.prototype as any)._initGPURenderer
    const origTest = (AkariSub as any)._test
    try {
      install('Worker', FakeWorker)
      install('HTMLCanvasElement', FakeHTMLCanvasElement)
      install('HTMLVideoElement', FakeHTMLVideoElement)
      install('window', globalThis)
      install('document', {
        createElement: (tag: string) => {
          if (tag === 'canvas') return new FakeHTMLCanvasElement()
          return {
            className: '',
            style: {},
            appendChild() {},
            getBoundingClientRect: () => ({ top: 0, left: 0, width: 1280, height: 720 })
          }
        }
      })
      ;(AkariSub.prototype as any)._initGPURenderer = () => {
        mainGpuInitCalled = true
      }
      ;(AkariSub as any)._test = () => Promise.resolve()

      const video = new FakeHTMLVideoElement() as unknown as HTMLVideoElement
      const sub = new AkariSub({ video, rawAssImageGpu: true, subContent: '[Script Info]\n[Events]\n' }) as any

      expect(sub._offscreenRender).toBe(true)
      expect(sub._rawAssImageGpu).toBe(true)
      expect(transferred).toBe(1)
      expect(mainGpuInitCalled).toBe(false)
      sub.destroy()

      // Default (rawAssImageGpu omitted) preserves main-thread GPU behavior.
      transferred = 0
      mainGpuInitCalled = false
      const subDefault = new AkariSub({ video, subContent: '[Script Info]\n[Events]\n' }) as any
      expect(subDefault._offscreenRender).toBe(false)
      expect(subDefault._rawAssImageGpu).toBe(false)
      expect(transferred).toBe(0)
      expect(mainGpuInitCalled).toBe(true)
      subDefault.destroy()

      // Explicit frameTimeline keeps main-thread GPU even when rawAssImageGpu is true.
      transferred = 0
      mainGpuInitCalled = false
      const subTimeline = new AkariSub({
        video,
        rawAssImageGpu: true,
        frameTimeline: [0, 0.04, 0.08],
        subContent: '[Script Info]\n[Events]\n'
      }) as any
      expect(subTimeline._offscreenRender).toBe(false)
      expect(mainGpuInitCalled).toBe(true)
      subTimeline.destroy()
    } finally {
      ;(AkariSub.prototype as any)._initGPURenderer = origInitGPU
      ;(AkariSub as any)._test = origTest
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else delete (globalThis as any)[name]
      }
    }
  })
})
