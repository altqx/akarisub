import { describe, expect, test } from 'bun:test'
import { WebGPURenderer, isSoftwareWebGPUAdapter } from '../src/ts/webgpu-renderer'
import { deferred, withGlobals } from './helpers/media-mocks'

interface MockWebGPUHarness {
  device: any
  createdTextures: Array<{ size: number[]; usage: number }>
  externalCopies: Array<{ source: unknown; destination: unknown; size: unknown }>
  textureWrites: Array<{ destination: unknown; data: Uint8Array; layout: unknown; size: unknown }>
  draws: Array<[number, number]>
  get encoders(): number
  get renderPasses(): number
  get submits(): number
  loseDevice: (info: GPUDeviceLostInfo) => void
}

interface MockWebGPUOptions {
  adapter?: Record<string, unknown> | null
  copyExternalImageToTexture?: (...args: unknown[]) => void
}

async function withMockWebGPU<T>(
  fn: (gpu: MockWebGPUHarness) => Promise<T> | T,
  options: MockWebGPUOptions = {}
): Promise<T> {
  const lost = deferred<GPUDeviceLostInfo>()
  const createdTextures: Array<{ size: number[]; usage: number }> = []
  const externalCopies: Array<{ source: unknown; destination: unknown; size: unknown }> = []
  const textureWrites: Array<{ destination: unknown; data: Uint8Array; layout: unknown; size: unknown }> = []
  const draws: Array<[number, number]> = []
  let encoders = 0
  let renderPasses = 0
  let submits = 0

  const texture = {
    createView: () => ({}),
    destroy: () => undefined
  }
  const device = {
    lost: lost.promise,
    queue: {
      writeBuffer: () => undefined,
      copyExternalImageToTexture: (source: unknown, destination: unknown, size: unknown) => {
        if (options.copyExternalImageToTexture) {
          options.copyExternalImageToTexture(source, destination, size)
        }
        externalCopies.push({ source, destination, size })
      },
      writeTexture: (destination: unknown, data: Uint8Array, layout: unknown, size: unknown) =>
        textureWrites.push({ destination, data, layout, size }),
      submit: () => submits++
    },
    createShaderModule: () => ({}),
    createBuffer: () => ({ destroy: () => undefined }),
    createTexture: (desc: { size: number[]; usage: number }) => {
      createdTextures.push({ size: [...desc.size], usage: desc.usage })
      return texture
    },
    createBindGroupLayout: () => ({}),
    createBindGroup: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipeline: () => ({}),
    createCommandEncoder: () => {
      encoders++
      return {
        beginRenderPass: () => {
          renderPasses++
          return {
            setPipeline: () => undefined,
            setBindGroup: () => undefined,
            draw: (vertices: number, instances: number) => draws.push([vertices, instances]),
            end: () => undefined
          }
        },
        finish: () => ({})
      }
    },
    destroy: () => undefined
  }

  const gpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu')
  Object.defineProperty(navigator, 'gpu', {
    configurable: true,
    value: {
      requestAdapter: async () =>
        options.adapter === undefined ? { requestDevice: async () => device } : options.adapter,
      getPreferredCanvasFormat: () => 'bgra8unorm'
    }
  })

  try {
    return await withGlobals(
      {
        GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2, STORAGE: 4 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
        GPUTextureUsage: { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 }
      },
      () =>
        fn({
          device,
          createdTextures,
          externalCopies,
          textureWrites,
          draws,
          get encoders() {
            return encoders
          },
          get renderPasses() {
            return renderPasses
          },
          get submits() {
            return submits
          },
          loseDevice: (info) => lost.resolve(info)
        })
    )
  } finally {
    if (gpuDescriptor) Object.defineProperty(navigator, 'gpu', gpuDescriptor)
    else Reflect.deleteProperty(navigator, 'gpu')
  }
}

describe('WebGPU bitmap uploads', () => {
  test('reports device.lost and marks the renderer unavailable', async () => {
    await withMockWebGPU(async ({ loseDevice }) => {
      const renderer = new WebGPURenderer()
      let lossInfo: GPUDeviceLostInfo | undefined
      renderer.onDeviceLost = (info) => {
        lossInfo = info
      }
      await renderer.init()
      expect(renderer.initialized).toBe(true)

      const info = { reason: 'unknown', message: 'test device loss' } as GPUDeviceLostInfo
      loseDevice(info)
      await Promise.resolve()
      await Promise.resolve()

      expect(lossInfo).toBe(info)
      expect(renderer.initialized).toBe(false)
      renderer.destroy()
    })
  })

  test('configures, renders, and releases prepared-frame WebGPU canvases', async () => {
    await withMockWebGPU(async (gpu) => {
      const configured: unknown[] = []
      let unconfigured = 0
      const canvas = {
        width: 0,
        height: 0,
        getContext(type: string) {
          if (type !== 'webgpu') return null
          return {
            configure: (options: unknown) => configured.push(options),
            unconfigure: () => unconfigured++,
            getCurrentTexture: () => ({ width: canvas.width, height: canvas.height, createView: () => ({}) })
          }
        }
      }
      const bitmap = { width: 16, height: 9 } as ImageBitmap
      const renderer = new WebGPURenderer()
      await renderer.init()

      expect(renderer.renderBitmapToCanvas(canvas as unknown as HTMLCanvasElement, bitmap, 16, 9)).toBe(true)
      expect(canvas.width).toBe(16)
      expect(canvas.height).toBe(9)
      expect(configured).toEqual([{ device: gpu.device, format: 'bgra8unorm', alphaMode: 'premultiplied' }])
      expect(gpu.externalCopies).toHaveLength(1)
      expect(gpu.externalCopies[0].source).toEqual({ source: bitmap, flipY: false })
      expect(gpu.externalCopies[0].size).toEqual({ width: 16, height: 9 })
      expect(gpu.draws).toEqual([[6, 1]])
      expect(gpu.submits).toBe(1)

      renderer.releaseCanvas(canvas as unknown as HTMLCanvasElement)
      expect(unconfigured).toBe(1)

      // After release, rendering to the same canvas configures a fresh WebGPU context.
      expect(renderer.renderBitmapToCanvas(canvas as unknown as HTMLCanvasElement, bitmap, 16, 9)).toBe(true)
      expect(configured).toHaveLength(2)
      expect(gpu.submits).toBe(2)

      renderer.destroy()
      expect(unconfigured).toBe(2)
    })
  })

  test('does not execute clear render passes on init or texture array growth', async () => {
    await withMockWebGPU(async (gpu) => {
      const renderer = new WebGPURenderer() as any
      await renderer.init()
      expect(gpu.encoders).toBe(0)
      expect(gpu.renderPasses).toBe(0)
      expect(gpu.submits).toBe(0)
      // Keeps RENDER_ATTACHMENT required by copyExternalImageToTexture.
      expect(gpu.createdTextures[0]).toEqual({ size: [256, 256, 32], usage: 1 | 2 | 4 })

      // 1x 4K frame allocates 1 layer (~32 MiB), NOT 8 layers (267 MiB), with 0 clear passes.
      expect(renderer.ensureTextureArray(3840, 2160, 1)).toBe(1)
      expect(gpu.createdTextures[1].size).toEqual([3840, 2176, 1])
      expect(gpu.encoders).toBe(0)
      expect(gpu.renderPasses).toBe(0)
      expect(gpu.submits).toBe(0)

      // Subsequent 50 small bitmaps recover full single-batch capacity instead of collapsing to 8.
      const batchCap = renderer.ensureTextureArray(320, 64, 50)
      expect(batchCap).toBeGreaterThanOrEqual(50)
      expect(gpu.createdTextures[2].size[0]).toBe(320)
      expect(gpu.createdTextures[2].size[1]).toBe(64)
      expect(gpu.createdTextures[2].size[2]).toBeGreaterThanOrEqual(50)
      expect(gpu.encoders).toBe(0)

      renderer.destroy()
    })
  })

  test('guards canvas width and height reassignment in renderBitmapToCanvas', async () => {
    await withMockWebGPU(async ({ draws }) => {
      let widthWrites = 0
      let heightWrites = 0
      let width = 0
      let height = 0
      const context = {
        configure: () => undefined,
        unconfigure: () => undefined,
        getCurrentTexture: () => ({ width, height, createView: () => ({}) })
      }
      const canvas = {
        get width() {
          return width
        },
        set width(value: number) {
          widthWrites++
          width = value
        },
        get height() {
          return height
        },
        set height(value: number) {
          heightWrites++
          height = value
        },
        getContext: (type: string) => (type === 'webgpu' ? context : null)
      } as unknown as HTMLCanvasElement
      const bitmap = { width: 1920, height: 1080 } as ImageBitmap
      const renderer = new WebGPURenderer()
      await renderer.init()

      expect(renderer.renderBitmapToCanvas(canvas, bitmap, 1920, 1080)).toBe(true)
      expect(widthWrites).toBe(1)
      expect(heightWrites).toBe(1)

      // Repeated same-size renders must not trigger backing-store reallocation.
      expect(renderer.renderBitmapToCanvas(canvas, bitmap, 1920, 1080)).toBe(true)
      expect(renderer.renderBitmapToCanvas(canvas, bitmap, 1920, 1080)).toBe(true)
      expect(widthWrites).toBe(1)
      expect(heightWrites).toBe(1)

      // Dimension change updates only the changed dimension.
      expect(renderer.renderBitmapToCanvas(canvas, bitmap, 3840, 1080)).toBe(true)
      expect(widthWrites).toBe(2)
      expect(heightWrites).toBe(1)
      expect(draws).toHaveLength(4)

      renderer.destroy()
    })
  })

  test('falls back to RGBA writeTexture when Chromium rejects an external image', async () => {
    const draws: unknown[] = []
    const originalWarn = console.warn

    class TestOffscreenCanvas {
      width: number
      height: number

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }

      getContext() {
        return {
          clearRect: () => undefined,
          drawImage: (image: unknown) => draws.push(image),
          getImageData: () => ({ data: new Uint8ClampedArray([1, 2, 3, 4, 5, 6, 7, 8]) })
        }
      }
    }

    try {
      console.warn = () => undefined
      await withGlobals({ OffscreenCanvas: TestOffscreenCanvas }, () =>
        withMockWebGPU(
          async ({ textureWrites }) => {
            const renderer = new WebGPURenderer() as any
            await renderer.init()
            const bitmap = { width: 2, height: 1 }

            expect(renderer.uploadImageBitmap(2, bitmap, 2, 1)).toBe(true)
            expect(draws).toEqual([bitmap])
            expect([...textureWrites[0].data]).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
            expect(textureWrites[0].destination).toEqual({
              texture: renderer.textureArray,
              origin: [0, 0, 2]
            })
            expect(textureWrites[0].layout).toEqual({ bytesPerRow: 8 })
            expect(textureWrites[0].size).toEqual({ width: 2, height: 1 })
            renderer.destroy()
          },
          {
            copyExternalImageToTexture: () => {
              throw new TypeError('Failed to copy content from external image')
            }
          }
        )
      )
    } finally {
      console.warn = originalWarn
    }
  })

  test('rejects software and fallback WebGPU adapters during init()', async () => {
    expect(isSoftwareWebGPUAdapter({ isFallbackAdapter: true } as unknown as GPUAdapter)).toBe(true)
    expect(isSoftwareWebGPUAdapter({ info: { isFallbackAdapter: true } } as unknown as GPUAdapter)).toBe(true)
    expect(
      isSoftwareWebGPUAdapter({ info: { architecture: 'swiftshader', description: '' } } as unknown as GPUAdapter)
    ).toBe(true)
    expect(
      isSoftwareWebGPUAdapter({ info: { description: 'llvmpipe (LLVM 17.0, 256 bits)' } } as unknown as GPUAdapter)
    ).toBe(true)
    expect(isSoftwareWebGPUAdapter({ info: { description: 'lavapipe' } } as unknown as GPUAdapter)).toBe(true)
    expect(
      isSoftwareWebGPUAdapter({ info: { description: 'Microsoft Basic Render Driver' } } as unknown as GPUAdapter)
    ).toBe(true)
    expect(
      isSoftwareWebGPUAdapter({
        isFallbackAdapter: false,
        info: { isFallbackAdapter: false, architecture: 'rdna3', description: 'AMD Radeon RX 7900' }
      } as unknown as GPUAdapter)
    ).toBe(false)
    expect(isSoftwareWebGPUAdapter({} as unknown as GPUAdapter)).toBe(false)

    let requestedDevice = false
    await withMockWebGPU(
      async () => {
        const renderer = new WebGPURenderer()
        await expect(renderer.init()).rejects.toThrow(/software\/fallback/i)
        expect(requestedDevice).toBe(false)
        expect(renderer.initialized).toBe(false)
      },
      {
        adapter: {
          isFallbackAdapter: false,
          info: { description: 'Google SwiftShader', architecture: '' },
          requestDevice: async () => {
            requestedDevice = true
            return {}
          }
        }
      }
    )
  })
})
