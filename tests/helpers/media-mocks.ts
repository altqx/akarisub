export class FakeImageData {
  public readonly colorSpace: PredefinedColorSpace
  constructor(
    public readonly data: Uint8ClampedArray,
    public readonly width: number,
    public readonly height: number,
    settings?: { colorSpace?: PredefinedColorSpace }
  ) {
    this.colorSpace = settings?.colorSpace ?? 'srgb'
  }
}

export class MockImageBitmap {
  public closed = false
  private readonly _onClose?: () => void

  constructor(
    public readonly width = 0,
    public readonly height = 0,
    onClose?: () => void
  ) {
    this._onClose = onClose
  }

  close(): void {
    this.closed = true
    this._onClose?.()
  }
}

export class MockIBRC {
  public lastBitmap: ImageBitmap | null = null

  transferFromImageBitmap(bitmap: ImageBitmap | null): void {
    this.lastBitmap = bitmap
  }
}

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function withGlobals<T>(overrides: Record<string, unknown>, fn: () => T): T {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const key of Object.keys(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: overrides[key]
    })
  }

  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor)
      } else {
        Reflect.deleteProperty(globalThis, key)
      }
    }
  }

  try {
    const result = fn()
    if (result instanceof Promise) {
      return result.finally(restore) as T
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

export type MockEventListener = (event: any) => void

export interface EventTargetMockHandle {
  dispatch: (type: string, event?: Record<string, unknown> | Event) => void
  count: (type: string) => number
  removed: string[]
  listeners: Map<string, Set<MockEventListener>>
}

export function installEventTargetMock(target: Record<string, any>): EventTargetMockHandle {
  const listeners = new Map<string, Set<MockEventListener>>()
  const onceListeners = new WeakSet<MockEventListener>()
  const removed: string[] = []

  target.addEventListener = (
    type: string,
    listener: MockEventListener | { handleEvent: MockEventListener } | null,
    options?: boolean | AddEventListenerOptions
  ) => {
    if (!listener) return
    const fn: MockEventListener =
      typeof listener === 'function' ? listener : (ev) => listener.handleEvent(ev)
    let handlers = listeners.get(type)
    if (!handlers) listeners.set(type, (handlers = new Set()))
    handlers.add(fn)
    if (typeof options === 'object' && options?.once) {
      onceListeners.add(fn)
    }
  }

  target.removeEventListener = (type: string, listener?: MockEventListener | null) => {
    removed.push(type)
    if (listener) {
      listeners.get(type)?.delete(listener)
    } else {
      listeners.delete(type)
    }
  }

  target.dispatchEvent = (event: { type: string; [key: string]: unknown }) => {
    const handlers = listeners.get(event.type)
    if (!handlers) return true
    for (const listener of [...handlers]) {
      if (onceListeners.has(listener)) {
        handlers.delete(listener)
      }
      listener(event)
    }
    return true
  }

  return {
    dispatch(type: string, event: Record<string, unknown> | Event = {}) {
      const payload = event instanceof Event ? event : { type, ...event }
      target.dispatchEvent(payload)
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0
    },
    removed,
    listeners
  }
}
