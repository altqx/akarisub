import { describe, expect, test } from 'bun:test'
import { getColorMatrix3 } from '../src/ts/color-space'
import { WebGL2Renderer, isWebGL2Supported } from '../src/ts/webgl2-renderer'
import { withGlobals } from './helpers/media-mocks'
import { createMockWebGL2Canvas, createMockWebGL2Context } from './helpers/webgl2-mock'

describe('WebGL2 context recovery', () => {
  test('avoids 4K over-allocation and recovers single-batch capacity on small bitmaps', async () => {
    const { gl, calls } = createMockWebGL2Context()
    const canvas = createMockWebGL2Canvas(gl)
    const renderer = new WebGL2Renderer() as any
    renderer.init = async () => undefined
    await renderer.setCanvas(canvas as unknown as HTMLCanvasElement, 256, 256)

    const allocations = () => calls.filter((c) => c.name === 'texStorage3D').map((c) => c.args.slice(3))
    expect(allocations()[0]).toEqual([256, 256, 32])

    // Single 4K bitmap allocates 1 layer (~32 MiB), not 8 layers (267 MiB).
    expect(renderer._ensureTextureArray(3840, 2160, 1)).toBe(1)
    expect(allocations()[1]).toEqual([3840, 2176, 1])

    // Next frame with 50 small bitmaps shrinks back down and fits all 50 in one batch.
    const cap = renderer._ensureTextureArray(320, 64, 50)
    expect(cap).toBeGreaterThanOrEqual(50)
    expect(allocations()[2][0]).toBe(320)
    expect(allocations()[2][1]).toBe(64)
    expect(allocations()[2][2]).toBeGreaterThanOrEqual(50)

    renderer.destroy()
  })

  test('prevents context loss and rebuilds resources after restoration', async () => {
    const { gl, calls } = createMockWebGL2Context()
    const canvas = createMockWebGL2Canvas(gl)
    const renderer = new WebGL2Renderer() as any
    let lost = 0
    let restored = 0
    renderer.init = async () => undefined
    renderer.onContextLost = () => lost++
    renderer.onContextRestored = (error?: unknown) => {
      expect(error).toBeUndefined()
      restored++
    }

    await renderer.setCanvas(canvas as unknown as HTMLCanvasElement, 16, 9)
    expect(renderer.initialized).toBe(true)

    let prevented = false
    canvas.dispatch('webglcontextlost', { preventDefault: () => (prevented = true) })
    expect(prevented).toBe(true)
    expect(lost).toBe(1)
    expect(renderer.initialized).toBe(false)

    calls.length = 0
    canvas.dispatch('webglcontextrestored', new Event('webglcontextrestored'))
    expect(restored).toBe(1)
    expect(renderer.initialized).toBe(true)
    expect(calls.filter((c) => c.name === 'compileShader')).toHaveLength(2)
    expect(calls.filter((c) => c.name === 'linkProgram')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'texStorage3D')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'viewport').at(-1)?.args).toEqual([0, 0, 16, 9])

    calls.length = 0
    renderer.destroy()
    expect(renderer.initialized).toBe(false)
    expect(calls.filter((c) => c.name === 'deleteProgram')).toHaveLength(1)
    expect(calls.filter((c) => c.name === 'deleteShader')).toHaveLength(2)
    expect(canvas.removedEvents).toEqual(['webglcontextlost', 'webglcontextrestored'])
    expect(canvas.listenerCount('webglcontextlost')).toBe(0)
    expect(canvas.listenerCount('webglcontextrestored')).toBe(0)
  })
})

describe('WebGL2 cold-start deferred linking and cached support probe', () => {
  test('caches isWebGL2Supported so WebGL2Renderer.init creates zero duplicate probe contexts', async () => {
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

    await withGlobals({ document: fakeDocument }, async () => {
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
    })
  })

  test('defers COMPILE_STATUS, LINK_STATUS, uniform and attrib queries until first draw', async () => {
    const { gl, calls, setParallelComplete } = createMockWebGL2Context({ linkOk: true, parallelComplete: false })
    const canvas = createMockWebGL2Canvas(gl)
    const renderer = new WebGL2Renderer() as any
    renderer.init = async () => undefined

    await renderer.setCanvas(canvas as unknown as HTMLCanvasElement, 640, 360)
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
    const { gl, calls } = createMockWebGL2Context({ linkOk: false })
    const canvas = createMockWebGL2Canvas(gl)
    const renderer = new WebGL2Renderer() as any
    renderer.init = async () => undefined

    const origError = console.error
    const errors: unknown[][] = []
    console.error = (...args: unknown[]) => errors.push(args)
    try {
      await renderer.setCanvas(canvas as unknown as HTMLCanvasElement, 640, 360)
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
