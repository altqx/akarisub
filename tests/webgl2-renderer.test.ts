import { describe, expect, test } from 'bun:test'
import { WebGL2Renderer, isWebGL2Supported } from '../src/ts/webgl2-renderer'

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
