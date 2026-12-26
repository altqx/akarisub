import { describe, expect, test } from 'bun:test'
import { getColorMatrix3 } from '../src/ts/color-space'
import { WebGL2Renderer, isWebGL2Supported } from '../src/ts/webgl2-renderer'

function createMockWebGL2(options: { linkOk?: boolean; parallelComplete?: boolean | null; contextLost?: boolean } = {}) {
  const { linkOk = true, parallelComplete = null } = options
  let contextLost = options.contextLost ?? false
  const calls: Array<{ name: string; args: unknown[] }> = []
  let nextId = 1
  const COMPLETION_STATUS_KHR = 0x91b1
  let currentParallelComplete = parallelComplete

  const gl: Record<string, any> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    TEXTURE0: 0x84c0,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLES: 0x0004,

    getExtension(name: string) {
      if (name === 'KHR_parallel_shader_compile' && currentParallelComplete !== null) {
        return { COMPLETION_STATUS_KHR }
      }
      if (name === 'WEBGL_lose_context') {
        return { loseContext: () => calls.push({ name: 'loseContext', args: [] }) }
      }
      return null
    },
    createShader(type: number) {
      return { id: nextId++, type }
    },
    shaderSource() {},
    compileShader(shader: object) {
      calls.push({ name: 'compileShader', args: [shader] })
    },
    getShaderParameter(shader: object, pname: number) {
      calls.push({ name: 'getShaderParameter', args: [shader, pname] })
      return linkOk
    },
    getShaderInfoLog() {
      return linkOk ? '' : 'syntax error'
    },
    deleteShader(shader: object) {
      calls.push({ name: 'deleteShader', args: [shader] })
    },
    createProgram() {
      return { id: nextId++ }
    },
    attachShader() {},
    linkProgram(program: object) {
      calls.push({ name: 'linkProgram', args: [program] })
    },
    getProgramParameter(program: object, pname: number) {
      calls.push({ name: 'getProgramParameter', args: [program, pname] })
      if (pname === COMPLETION_STATUS_KHR) return Boolean(currentParallelComplete)
      if (pname === 0x8b82) return linkOk
      return false
    },
    getProgramInfoLog() {
      return linkOk ? '' : 'link failed'
    },
    deleteProgram(program: object) {
      calls.push({ name: 'deleteProgram', args: [program] })
    },
    getUniformLocation(_program: object, name: string) {
      calls.push({ name: 'getUniformLocation', args: [name] })
      return { name }
    },
    getAttribLocation(_program: object, name: string) {
      calls.push({ name: 'getAttribLocation', args: [name] })
      return 0
    },
    useProgram(program: object | null) {
      calls.push({ name: 'useProgram', args: [program] })
    },
    uniform2f() {},
    uniform2i() {},
    uniformMatrix3fv(loc: unknown, transpose: boolean, value: Float32Array) {
      calls.push({ name: 'uniformMatrix3fv', args: [loc, transpose, Array.from(value)] })
    },
    createVertexArray: () => ({ id: nextId++ }),
    bindVertexArray() {},
    deleteVertexArray() {},
    createBuffer: () => ({ id: nextId++ }),
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer() {},
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    createTexture: () => ({ id: nextId++ }),
    bindTexture() {},
    deleteTexture() {},
    activeTexture() {},
    texStorage3D() {},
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
    isContextLost: () => contextLost
  }

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    calls,
    setParallelComplete: (v: boolean) => {
      currentParallelComplete = v
    },
    setContextLost: (v: boolean) => {
      contextLost = v
    }
  }
}

describe('WebGL2 context recovery', () => {
  test('caches isWebGL2Supported per document and reuses it in init()', async () => {
    const originalDocument = globalThis.document
    let contextCreations = 0
    let lostContexts = 0
    const fakeDocument = {
      createElement: () => ({
        getContext: (type: string) => {
          if (type !== 'webgl2') return null
          contextCreations++
          return {
            getExtension: (name: string) =>
              name === 'WEBGL_lose_context' ? { loseContext: () => lostContexts++ } : null
          }
        }
      })
    }

    try {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument })
      expect(isWebGL2Supported()).toBe(true)
      expect(isWebGL2Supported()).toBe(true)
      expect(isWebGL2Supported()).toBe(true)

      const renderer = new WebGL2Renderer()
      await renderer.init()
      expect(contextCreations).toBe(1)
      expect(lostContexts).toBe(1)
    } finally {
      if (originalDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
      else Object.defineProperty(globalThis, 'document', { configurable: true, value: originalDocument })
    }
  })

  test('avoids 4K over-allocation and recovers single-batch capacity on small bitmaps', () => {
    const allocations: Array<[number, number, number]> = []
    const gl = {
      TEXTURE_2D_ARRAY: 1,
      RGBA8: 2,
      TEXTURE_MIN_FILTER: 3,
      TEXTURE_MAG_FILTER: 4,
      TEXTURE_WRAP_S: 5,
      TEXTURE_WRAP_T: 6,
      NEAREST: 7,
      CLAMP_TO_EDGE: 8,
      createTexture: () => ({}),
      deleteTexture: () => undefined,
      bindTexture: () => undefined,
      texParameteri: () => undefined,
      texStorage3D: (_target: number, _levels: number, _fmt: number, w: number, h: number, l: number) =>
        allocations.push([w, h, l])
    }
    const renderer = new WebGL2Renderer() as any
    renderer._gl = gl
    renderer._allocateTextureArray(256, 256, 32)
    expect(allocations[0]).toEqual([256, 256, 32])

    // Single 4K bitmap allocates 1 layer (~32 MiB), not 8 layers (267 MiB).
    expect(renderer._ensureTextureArray(3840, 2160, 1)).toBe(1)
    expect(allocations[1]).toEqual([3840, 2176, 1])

    // Next frame with 50 small bitmaps shrinks back down and fits all 50 in one batch.
    const cap = renderer._ensureTextureArray(320, 64, 50)
    expect(cap).toBeGreaterThanOrEqual(50)
    expect(allocations[2][0]).toBe(320)
    expect(allocations[2][1]).toBe(64)
    expect(allocations[2][2]).toBeGreaterThanOrEqual(50)
  })

  test('prevents context loss and rebuilds resources after restoration', async () => {
    const listeners = new Map<string, EventListener>()
    const removed: string[] = []
    const gl = {
      viewportCalls: [] as number[][],
      viewport(...args: number[]) {
        this.viewportCalls.push(args)
      }
    }
    const canvas = {
      width: 0,
      height: 0,
      addEventListener: (type: string, listener: EventListener) => listeners.set(type, listener),
      removeEventListener: (type: string) => removed.push(type)
    } as unknown as HTMLCanvasElement
    const renderer = new WebGL2Renderer() as any
    let lost = 0
    let restored = 0
    renderer.init = async () => undefined
    renderer._initGL = () => {
      renderer._gl = gl
      renderer._initialized = true
    }
    renderer.onContextLost = () => lost++
    renderer.onContextRestored = (error?: unknown) => {
      expect(error).toBeUndefined()
      restored++
    }

    await renderer.setCanvas(canvas, 16, 9)
    let prevented = false
    listeners.get('webglcontextlost')!({ preventDefault: () => (prevented = true) } as Event)
    expect(prevented).toBe(true)
    expect(lost).toBe(1)
    expect(renderer.initialized).toBe(false)

    listeners.get('webglcontextrestored')!(new Event('webglcontextrestored'))
    expect(restored).toBe(1)
    expect(renderer.initialized).toBe(true)
    expect(gl.viewportCalls.at(-1)).toEqual([0, 0, 16, 9])

    renderer._canvas = canvas
    renderer._gl = null
    renderer.destroy()
    expect(removed).toEqual(['webglcontextlost', 'webglcontextrestored'])
  })
})

describe('WebGL2 cold-start deferred linking and cached support probe', () => {
  test('caches isWebGL2Supported so WebGL2Renderer.init creates zero duplicate probe contexts', async () => {
    const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    let probeContexts = 0
    let lostProbeContexts = 0
    const fakeDocument = {
      createElement: () => ({
        getContext: (kind: string) => {
          if (kind !== 'webgl2') return null
          probeContexts++
          return {
            getExtension: (ext: string) =>
              ext === 'WEBGL_lose_context' ? { loseContext: () => lostProbeContexts++ } : null
          }
        }
      })
    }
    Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDocument })
    try {
      expect(isWebGL2Supported()).toBe(true)
      expect(isWebGL2Supported()).toBe(true)
      const r1 = new WebGL2Renderer()
      await r1.init()
      const r2 = new WebGL2Renderer()
      await r2.init()
      expect(probeContexts).toBe(1)
      expect(lostProbeContexts).toBe(1)
      r1.destroy()
      r2.destroy()
    } finally {
      if (savedDoc) Object.defineProperty(globalThis, 'document', savedDoc)
      else delete (globalThis as any).document
    }
  })

  test('defers COMPILE_STATUS, LINK_STATUS, uniform and attrib queries until first draw', async () => {
    const { gl, calls, setParallelComplete } = createMockWebGL2({ linkOk: true, parallelComplete: false })
    const canvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
      addEventListener() {},
      removeEventListener() {}
    } as unknown as HTMLCanvasElement
    const renderer = new WebGL2Renderer() as any
    renderer.init = async () => undefined

    await renderer.setCanvas(canvas, 640, 360)
    expect(renderer.initialized).toBe(true)

    // Init kicked compile + link without any blocking GL status/location queries.
    expect(calls.filter((c) => c.name === 'compileShader')).toHaveLength(2)
    expect(calls.filter((c) => c.name === 'linkProgram')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'getShaderParameter')).toHaveLength(0)
    expect(calls.filter((c) => c.name === 'getProgramParameter')).toHaveLength(0)
    expect(calls.filter((c) => c.name === 'getUniformLocation')).toHaveLength(0)
    expect(calls.filter((c) => c.name === 'getAttribLocation')).toHaveLength(0)
    expect(calls.filter((c) => c.name === 'useProgram')).toHaveLength(0)

    // setColorManagement while parallel compile is still in progress does not query LINK_STATUS.
    renderer.setColorManagement(getColorMatrix3('BT601', 'BT709'), 'srgb')
    expect(calls.filter((c) => c.name === 'getProgramParameter' && c.args[1] === gl.LINK_STATUS)).toHaveLength(0)
    expect(calls.filter((c) => c.name === 'uniformMatrix3fv')).toHaveLength(0)

    // First draw validates LINK_STATUS once, uploads deferred colorMatrix, and draws.
    setParallelComplete(true)
    const ok = renderer.render([{ image: new Uint8Array(16), x: 0, y: 0, w: 2, h: 2 }], 640, 360)
    expect(ok).toBe(true)
    expect(calls.filter((c) => c.name === 'getProgramParameter' && c.args[1] === gl.LINK_STATUS)).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'uniformMatrix3fv')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'drawArraysInstanced')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'deleteShader')).toHaveLength(2)

    renderer.destroy()
  })

  test('fails gracefully on first draw when deferred shader/program link fails', async () => {
    const { gl, calls } = createMockWebGL2({ linkOk: false })
    const canvas = {
      width: 0,
      height: 0,
      getContext: (kind: string) => (kind === 'webgl2' ? gl : null),
      addEventListener() {},
      removeEventListener() {}
    } as unknown as HTMLCanvasElement
    const renderer = new WebGL2Renderer() as any
    renderer.init = async () => undefined

    const origError = console.error
    const errors: unknown[][] = []
    console.error = (...args: unknown[]) => errors.push(args)
    try {
      await renderer.setCanvas(canvas, 640, 360)
      expect(renderer.initialized).toBe(true)

      const ok = renderer.render([{ image: new Uint8Array(16), x: 0, y: 0, w: 2, h: 2 }], 640, 360)
      expect(ok).toBe(false)
      expect(renderer.initialized).toBe(false)
      expect(errors).toHaveLength(1)
      expect(calls.filter((c) => c.name === 'deleteProgram')).toHaveLength(1)
      expect(calls.filter((c) => c.name === 'drawArraysInstanced')).toHaveLength(0)
    } finally {
      console.error = origError
    }
    renderer.destroy()
  })
})
