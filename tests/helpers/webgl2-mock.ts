import { installEventTargetMock, type EventTargetMockHandle } from './media-mocks'

export interface WebGL2MockCall {
  name: string
  args: unknown[]
}

export interface MockWebGL2Overrides {
  linkOk?: boolean
  parallelComplete?: boolean | null
  contextLost?: boolean
  [key: string]: unknown
}

export interface MockWebGL2Context {
  gl: WebGL2RenderingContext
  calls: WebGL2MockCall[]
  programShaders: Map<object, string[]>
  setParallelComplete: (value: boolean) => void
  setContextLost: (value: boolean) => void
}

export function createMockWebGL2Context(overrides: MockWebGL2Overrides = {}): MockWebGL2Context {
  const {
    linkOk = true,
    parallelComplete = null,
    contextLost: initialContextLost = false,
    ...glOverrides
  } = overrides

  let contextLost = initialContextLost
  let currentParallelComplete = parallelComplete
  let nextId = 1

  const COMPLETION_STATUS_KHR = 0x91b1
  const calls: WebGL2MockCall[] = []
  const shaderSources = new Map<object, string>()
  const programShaders = new Map<object, string[]>()

  const gl: Record<string, any> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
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
    RGBA8: 0x8058,
    RGBA: 0x1908,
    R8: 0x8229,
    RED: 0x1903,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_ROW_LENGTH: 0x0cf2,
    UNPACK_IMAGE_HEIGHT: 0x806e,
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
      const shader = { id: nextId++, type }
      calls.push({ name: 'createShader', args: [type] })
      return shader
    },
    shaderSource(shader: object, source: string) {
      shaderSources.set(shader, source)
    },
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
      const program = { id: nextId++ }
      programShaders.set(program, [])
      calls.push({ name: 'createProgram', args: [program] })
      return program
    },
    attachShader(program: object, shader: object) {
      programShaders.get(program)?.push(shaderSources.get(shader) ?? '')
    },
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
    useProgram(program: object | null) {
      calls.push({ name: 'useProgram', args: [program] })
    },
    getUniformLocation(program: object, name: string) {
      calls.push({ name: 'getUniformLocation', args: [name] })
      return { program, name }
    },
    getAttribLocation(_program: object, name: string) {
      calls.push({ name: 'getAttribLocation', args: [name] })
      return name === 'a_destRect' ? 0 : name === 'a_texInfo' ? 1 : 2
    },
    uniform1i() {},
    uniform2f() {},
    uniform2i() {},
    uniform4fv() {},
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
    viewport(...args: unknown[]) {
      calls.push({ name: 'viewport', args })
    },
    clearColor() {},
    clear() {},
    drawArraysInstanced(...args: unknown[]) {
      calls.push({ name: 'drawArraysInstanced', args })
    },
    getParameter(pname: number) {
      if (pname === 0x0d33) return 8192
      if (pname === 0x88ff) return 256
      return 0
    },
    isContextLost: () => contextLost,
    ...glOverrides
  }

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    calls,
    programShaders,
    setParallelComplete: (value: boolean) => {
      currentParallelComplete = value
    },
    setContextLost: (value: boolean) => {
      contextLost = value
    }
  }
}

export interface MockWebGL2Canvas {
  width: number
  height: number
  style: Record<string, string>
  getContext: (kind: string) => WebGL2RenderingContext | null
  addEventListener: (...args: any[]) => void
  removeEventListener: (...args: any[]) => void
  dispatchEvent: (event: any) => boolean
  dispatch: EventTargetMockHandle['dispatch']
  listenerCount: EventTargetMockHandle['count']
  removedEvents: string[]
}

export function createMockWebGL2Canvas(gl?: WebGL2RenderingContext | null): MockWebGL2Canvas {
  const resolvedGl = gl === undefined ? createMockWebGL2Context().gl : gl
  const canvas: Record<string, any> = {
    width: 0,
    height: 0,
    style: {} as Record<string, string>,
    getContext: (kind: string) => (kind === 'webgl2' ? resolvedGl : null)
  }
  const events = installEventTargetMock(canvas)
  canvas.dispatch = events.dispatch
  canvas.listenerCount = events.count
  canvas.removedEvents = events.removed
  return canvas as MockWebGL2Canvas
}
