import { describe, expect, test } from 'bun:test'
import AkariSub from '../src/ts/akarisub'
import { computeCanvasSize } from '../src/ts/utils'

const withPixelRatio = (ratio: number, run: () => void): void => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio')
  try {
    Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value: ratio })
    run()
  } finally {
    if (original) Object.defineProperty(globalThis, 'devicePixelRatio', original)
    else Reflect.deleteProperty(globalThis, 'devicePixelRatio')
  }
}

describe('subtitle canvas pixel dimensions', () => {
  test('quantizes fractional device scaling to the canvas backing dimensions', () => {
    withPixelRatio(1.25, () => {
      expect(computeCanvasSize(854, 480, 1, 1080, 0)).toEqual({ width: 1067, height: 600 })
    })
  })

  test('quantizes after prescaling and preserves zero-sized canvases', () => {
    withPixelRatio(1, () => {
      expect(computeCanvasSize(100, 57, 0.5, 20, 0)).toEqual({ width: 50, height: 28 })
      expect(computeCanvasSize(0, 57, 1, 1080, 0)).toEqual({ width: 0, height: 0 })
      expect(computeCanvasSize(1920, 1080, 1, 1080, 720)).toEqual({ width: 1280, height: 720 })
    })
  })

  test('sends identical integer sizes to the canvas, GPU and worker and skips no-op repeated resize', () => {
    const renderer = Object.create(AkariSub.prototype) as any
    let width = 0
    let height = 0
    let epochs = 0
    let styleWrites = 0
    const styleBacking: Record<string, string> = {}
    const style = new Proxy(styleBacking, {
      set(target, prop: string, value: string) {
        styleWrites++
        target[prop] = value
        return true
      }
    })
    const canvas = {
      style,
      get width() {
        return width
      },
      set width(value: number) {
        width = Math.trunc(value)
      },
      get height() {
        return height
      },
      set height(value: number) {
        height = Math.trunc(value)
      }
    }
    const messages: any[] = []
    const gpuSizes: number[][] = []
    Object.assign(renderer, {
      _canvas: canvas,
      _canvasctrl: canvas,
      _gpuRenderer: { updateSize: (w: number, h: number) => gpuSizes.push([w, h]) },
      _videoWidth: 1920,
      _videoHeight: 1080,
      busy: false,
      _bumpRenderEpoch: () => epochs++,
      sendMessage: (target: string, data: unknown) => messages.push({ target, data })
    })

    // Fractional sizes observed with Windows display scaling/browser zoom.
    renderer.resize(1569.287640094757, 883.0136204957962, 2.5, 3.25, false)
    for (let i = 0; i < 49; i++) {
      renderer.resize(1569.287640094757, 883.0136204957962, 2.5, 3.25, false)
    }

    expect(epochs).toBe(1)
    expect([canvas.width, canvas.height]).toEqual([1569, 883])
    expect(gpuSizes).toEqual([[1569, 883]])
    expect(messages).toEqual([
      {
        target: 'canvas',
        data: { width: 1569, height: 883, videoWidth: 1920, videoHeight: 1080, force: false }
      }
    ])
    expect(styleBacking).toEqual({ top: '2.5px', left: '3.25px' })
    expect(styleWrites).toBe(2)
    expect(renderer._presentationOwner).toBeUndefined()

    // Explicit force=true still posts a canvas message without rewriting unchanged styles.
    renderer.resize(1569.287640094757, 883.0136204957962, 2.5, 3.25, true)
    expect(styleWrites).toBe(2)
    expect(gpuSizes).toEqual([
      [1569, 883],
      [1569, 883]
    ])
    expect(messages).toHaveLength(2)
    expect(messages[1].data.force).toBe(true)

    // Real size change updates canvas, GPU, and worker.
    renderer.busy = false
    renderer.resize(1280, 720, 4, 8, false)
    expect(epochs).toBe(2)
    expect([canvas.width, canvas.height]).toEqual([1280, 720])
    expect(styleBacking).toEqual({ top: '4px', left: '8px' })
    expect(messages).toHaveLength(3)
    expect(messages[2].data).toEqual({ width: 1280, height: 720, videoWidth: 1920, videoHeight: 1080, force: false })
  })

  test('supports explicit pixelRatio override without double-scaling decoded pixel dimensions', () => {
    withPixelRatio(2, () => {
      expect(computeCanvasSize(3840, 2160, 1, 1080, 0, 1)).toEqual({ width: 3840, height: 2160 })
      expect(computeCanvasSize(1920, 1080, 1, 1080, 0, 1)).toEqual({ width: 1920, height: 1080 })
      expect(computeCanvasSize(1920, 1080, 1, 1080, 720, 1)).toEqual({ width: 1280, height: 720 })
    })
  })
})
