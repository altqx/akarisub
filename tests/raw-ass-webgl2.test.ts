import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { IDENTITY_COLOR_MATRIX, colorMatrix3ColumnMajor, getColorMatrix3 } from '../src/ts/color-space'
import { RawASSImageWebGL2Renderer } from '../src/ts/raw-ass-webgl2'
import type { RawASSAtlasFrame } from '../src/ts/raw-ass-atlas'
import { withGlobals } from './helpers/media-mocks'
import { createMockWebGL2Canvas, createMockWebGL2Context } from './helpers/webgl2-mock'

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
    const canvas = createMockWebGL2Canvas(gl)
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
    const canvas = createMockWebGL2Canvas(gl)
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
  test('custom canvas with rawAssImageGpu forwards colorMatrix on YCbCr mismatch', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    const posted: Array<Record<string, unknown>> = []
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
      }
    })

    expect(() => renderer._verifyColorSpace({ subtitleColorSpace: 'BT601', videoColorSpace: 'BT709' })).not.toThrow()
    expect(posted).toEqual([{ target: 'colorMatrix', matrix: getColorMatrix3('BT601', 'BT709') }])

    // Switching to matching color space resets worker colorMatrix back to null (identity).
    renderer._verifyColorSpace({ subtitleColorSpace: 'BT709', videoColorSpace: 'BT709' })
    expect(posted.at(-1)).toEqual({ target: 'colorMatrix', matrix: null })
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

  test('video constructor honors rawAssImageGpu: true by transferring OffscreenCanvas instead of main-thread GPU', async () => {
    const fakeOffscreen = { width: 1280, height: 720 }
    let transferred = 0
    let mainGpuInitCalled = false
    const workerMessages: Array<{ msg: Record<string, unknown>; transfer?: unknown[] }> = []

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
      postMessage(msg: Record<string, unknown>, transfer?: unknown[]) {
        workerMessages.push({ msg, transfer })
      }
      terminate() {}
    }

    const flushMicrotasks = async () => {
      await Promise.resolve()
      await Promise.resolve()
    }

    const origInitGPU = (AkariSub.prototype as any)._initGPURenderer
    const origTest = (AkariSub as any)._test
    try {
      await withGlobals(
        {
          Worker: FakeWorker,
          HTMLCanvasElement: FakeHTMLCanvasElement,
          HTMLVideoElement: FakeHTMLVideoElement,
          window: globalThis,
          document: {
            createElement: (tag: string) => {
              if (tag === 'canvas') return new FakeHTMLCanvasElement()
              return {
                className: '',
                style: {},
                appendChild() {},
                getBoundingClientRect: () => ({ top: 0, left: 0, width: 1280, height: 720 })
              }
            }
          }
        },
        async () => {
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
          await flushMicrotasks()
          const offscreenPost = workerMessages.find((m) => m.msg.target === 'offscreenCanvas')
          expect(offscreenPost).toBeDefined()
          expect(offscreenPost!.msg.rawAssImageGpu).toBe(true)
          expect(offscreenPost!.msg.transferable).toEqual([fakeOffscreen])
          expect(offscreenPost!.transfer).toEqual([fakeOffscreen])
          sub.destroy()

          // Default (rawAssImageGpu omitted) preserves main-thread GPU behavior.
          workerMessages.length = 0
          transferred = 0
          mainGpuInitCalled = false
          const subDefault = new AkariSub({ video, subContent: '[Script Info]\n[Events]\n' }) as any
          expect(subDefault._offscreenRender).toBe(false)
          expect(subDefault._rawAssImageGpu).toBe(false)
          expect(transferred).toBe(0)
          expect(mainGpuInitCalled).toBe(true)
          await flushMicrotasks()
          expect(workerMessages.some((m) => m.msg.target === 'offscreenCanvas')).toBe(false)
          subDefault.destroy()

          // Explicit frameTimeline keeps main-thread GPU even when rawAssImageGpu is true.
          workerMessages.length = 0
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
          await flushMicrotasks()
          expect(workerMessages.some((m) => m.msg.target === 'offscreenCanvas')).toBe(false)
          subTimeline.destroy()
        }
      )
    } finally {
      ;(AkariSub.prototype as any)._initGPURenderer = origInitGPU
      ;(AkariSub as any)._test = origTest
    }
  })
})
