import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT_DIR = resolve(import.meta.dir, '../..')
const PKG_DIR = join(ROOT_DIR, 'pkg')

export const WASM_PATHS = {
  rootDir: ROOT_DIR,
  pkgDir: PKG_DIR,
  stJs: join(PKG_DIR, 'akarisub.js'),
  stWasm: join(PKG_DIR, 'akarisub.wasm'),
  mtJs: join(PKG_DIR, 'akarisub-mt.js'),
  mtWasm: join(PKG_DIR, 'akarisub-mt.wasm'),
  defaultFont: join(ROOT_DIR, 'assets/default.woff2')
} as const

export interface WasmModule {
  _malloc(size: number): number
  _free(ptr: number): number
  _akarisub_create(width: number, height: number, defaultFontPtr: number, debug: number): number
  _akarisub_destroy(handle: number): void
  _akarisub_add_font(handle: number, namePtr: number, dataPtr: number, dataSize: number): number
  _akarisub_reload_fonts(handle: number): void
  _akarisub_create_track_mem(handle: number, dataPtr: number, size?: number): void
  FS_createPath?: (...args: unknown[]) => unknown
  FS_createDataFile?: (...args: unknown[]) => unknown
  [key: string]: any
}

export interface LoadedWasm {
  Module: WasmModule
  memory: WebAssembly.Memory
  getHeapU8: () => Uint8Array
  getHeap32: () => Int32Array
  getHeapU32: () => Uint32Array
}

export interface LoadWasmOptions {
  /** Bypass the cached module and instantiate a fresh WASM runtime (useful for isolated MEMFS tests). */
  fresh?: boolean
  /** Extra options forwarded to the Emscripten module factory. */
  moduleOptions?: Record<string, unknown>
}

export interface CreateWasmInstanceOptions {
  defaultFont?: string
  debug?: number
  attachDefaultFont?: boolean
}

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder()

let cachedStPromise: Promise<LoadedWasm> | null = null
let cachedMtPromise: Promise<LoadedWasm> | null = null
let cachedDefaultFontBytes: Uint8Array | null = null

export function hasBuiltWasm(variant: 'st' | 'mt' = 'st'): boolean {
  const jsPath = variant === 'mt' ? WASM_PATHS.mtJs : WASM_PATHS.stJs
  const wasmPath = variant === 'mt' ? WASM_PATHS.mtWasm : WASM_PATHS.stWasm
  return existsSync(jsPath) && existsSync(wasmPath) && existsSync(WASM_PATHS.defaultFont)
}

async function instantiateWasm(
  jsPath: string,
  wasmPath: string,
  moduleOptions?: Record<string, unknown>
): Promise<LoadedWasm> {
  if (!existsSync(jsPath) || !existsSync(wasmPath)) {
    throw new Error(`Built WASM artifact missing (expected ${jsPath} and ${wasmPath}); run \`bun run build:wasm\`.`)
  }

  const g = globalThis as Record<string, unknown>
  if (typeof g.self === 'undefined') {
    g.self = globalThis
  }
  if (!g.location) {
    g.location = { href: 'http://localhost/worker.js' }
  }

  const wasmBytes = readFileSync(wasmPath)
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith('.wasm')) {
      return new Response(wasmBytes, { headers: { 'content-type': 'application/wasm' } })
    }
    return origFetch(input, init)
  }) as unknown as typeof fetch

  try {
    const glue = await import(pathToFileURL(jsPath).href)
    const factory = glue.default as (opts?: Record<string, unknown>) => Promise<WasmModule>
    const Module = await factory(moduleOptions ?? {})
    const memory =
      (moduleOptions?.wasmMemory as WebAssembly.Memory | undefined) ?? (g.wasmMemory as WebAssembly.Memory)
    return {
      Module,
      memory,
      getHeapU8: () => new Uint8Array(memory.buffer),
      getHeap32: () => new Int32Array(memory.buffer),
      getHeapU32: () => new Uint32Array(memory.buffer)
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

export function loadStWasm(options: LoadWasmOptions = {}): Promise<LoadedWasm> {
  if (options.fresh || options.moduleOptions) {
    return instantiateWasm(WASM_PATHS.stJs, WASM_PATHS.stWasm, options.moduleOptions)
  }
  if (!cachedStPromise) {
    cachedStPromise = instantiateWasm(WASM_PATHS.stJs, WASM_PATHS.stWasm).catch((err) => {
      cachedStPromise = null
      throw err
    })
  }
  return cachedStPromise
}

export function loadMtWasm(options: LoadWasmOptions = {}): Promise<LoadedWasm> {
  if (options.fresh || options.moduleOptions) {
    return instantiateWasm(WASM_PATHS.mtJs, WASM_PATHS.mtWasm, options.moduleOptions)
  }
  if (!cachedMtPromise) {
    cachedMtPromise = instantiateWasm(WASM_PATHS.mtJs, WASM_PATHS.mtWasm).catch((err) => {
      cachedMtPromise = null
      throw err
    })
  }
  return cachedMtPromise
}

export function allocCString(loaded: LoadedWasm, str: string): number {
  const encoded = TEXT_ENCODER.encode(str)
  const ptr = loaded.Module._malloc(encoded.length + 1)
  if (!ptr) return 0
  const heap = loaded.getHeapU8()
  heap.set(encoded, ptr)
  heap[ptr + encoded.length] = 0
  return ptr
}

export function readCString(loaded: LoadedWasm, ptr: number): string {
  if (!ptr) return ''
  const heap = loaded.getHeapU8()
  let end = ptr
  while (heap[end] !== 0) end++
  return TEXT_DECODER.decode(heap.subarray(ptr, end))
}

export function withCString<T>(loaded: LoadedWasm, str: string, fn: (ptr: number) => T): T {
  const ptr = allocCString(loaded, str)
  if (!ptr) return fn(0)
  try {
    return fn(ptr)
  } finally {
    loaded.Module._free(ptr)
  }
}

function getDefaultFontBytes(): Uint8Array {
  if (!cachedDefaultFontBytes) {
    cachedDefaultFontBytes = new Uint8Array(readFileSync(WASM_PATHS.defaultFont))
  }
  return cachedDefaultFontBytes
}

export function createWasmInstance(
  loaded: LoadedWasm,
  width: number,
  height: number,
  options: CreateWasmInstanceOptions = {}
): number {
  const { defaultFont = 'Liberation Sans', debug = 0, attachDefaultFont = true } = options
  const handle = withCString(loaded, defaultFont, (fontPtr) =>
    loaded.Module._akarisub_create(width, height, fontPtr, debug)
  )

  if (attachDefaultFont) {
    const fontBytes = getDefaultFontBytes()
    const fontDataPtr = loaded.Module._malloc(fontBytes.length)
    loaded.getHeapU8().set(fontBytes, fontDataPtr)
    const accepted = withCString(loaded, 'default.woff2', (namePtr) =>
      loaded.Module._akarisub_add_font(handle, namePtr, fontDataPtr, fontBytes.length)
    )
    if (accepted !== 1) {
      loaded.Module._akarisub_destroy(handle)
      throw new Error(`_akarisub_add_font rejected default.woff2 (returned ${accepted})`)
    }
    loaded.Module._akarisub_reload_fonts(handle)
  }

  return handle
}

export function loadTrackMem(loaded: LoadedWasm, handle: number, ass: string): void {
  withCString(loaded, ass, (ptr) => {
    loaded.Module._akarisub_create_track_mem(handle, ptr)
  })
}

export function maxPixelDiff(
  a: Uint8Array | Uint8ClampedArray,
  b: Uint8Array | Uint8ClampedArray
): number {
  if (a.length !== b.length) {
    throw new Error(`Pixel buffer length mismatch: ${a.length} !== ${b.length}`)
  }
  let maxDiff = 0
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i] - b[i])
    if (diff > maxDiff) maxDiff = diff
  }
  return maxDiff
}
