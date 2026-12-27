import { describe, expect, test } from 'bun:test'
import { withGlobals } from './helpers/media-mocks'

type WasmCapabilitiesModule = typeof import('../src/ts/wasm-capabilities')

const ALL_BINARY_OPTIONS = {
  wasmUrl: '/akarisub.wasm',
  glueUrl: '/akarisub.js',
  modernWasmUrl: '/akarisub-simd.wasm',
  modernGlueUrl: '/akarisub-simd.js',
  mtWasmUrl: '/akarisub-mt.wasm',
  mtGlueUrl: '/akarisub-mt.js'
}

let importNonce = 0
async function withCapabilities<T>(
  globals: Record<string, unknown>,
  fn: (mod: WasmCapabilitiesModule) => T
): Promise<T> {
  return withGlobals(globals, async () => {
    const mod = (await import(`../src/ts/wasm-capabilities?case=${++importNonce}`)) as WasmCapabilitiesModule
    return fn(mod)
  })
}

describe('WASM binary selection', () => {
  test('prefers the pthread binary when crossOriginIsolated, SharedArrayBuffer, Atomics, and SIMD are available', async () => {
    await withCapabilities({ crossOriginIsolated: true }, (mod) => {
      expect(mod.supportsWasmSimd()).toBe(true)
      expect(mod.supportsWasmThreads()).toBe(true)

      expect(mod.selectWasmBinary(ALL_BINARY_OPTIONS)).toEqual({
        wasmUrl: '/akarisub-mt.wasm',
        glueUrl: '/akarisub-mt.js',
        simd: true,
        threads: true
      })

      // Without mtWasmUrl, falls back to modern SIMD binary with threads=false
      expect(
        mod.selectWasmBinary({
          wasmUrl: '/akarisub.wasm',
          glueUrl: '/akarisub.js',
          modernWasmUrl: '/akarisub-simd.wasm',
          modernGlueUrl: '/akarisub-simd.js'
        })
      ).toEqual({
        wasmUrl: '/akarisub-simd.wasm',
        glueUrl: '/akarisub-simd.js',
        simd: true,
        threads: false
      })
    })
  })

  test.each([
    { label: 'crossOriginIsolated is undefined', globals: { crossOriginIsolated: undefined } },
    { label: 'crossOriginIsolated is false', globals: { crossOriginIsolated: false } },
    {
      label: 'crossOriginIsolated is true but SharedArrayBuffer is unavailable',
      globals: { crossOriginIsolated: true, SharedArrayBuffer: undefined }
    },
    {
      label: 'crossOriginIsolated is true but Atomics is unavailable',
      globals: { crossOriginIsolated: true, Atomics: undefined }
    }
  ])('disables threads and selects SIMD binary when $label', async ({ globals }) => {
    await withCapabilities(globals, (mod) => {
      expect(mod.supportsWasmThreads()).toBe(false)
      expect(mod.selectWasmBinary(ALL_BINARY_OPTIONS)).toEqual({
        wasmUrl: '/akarisub-simd.wasm',
        glueUrl: '/akarisub-simd.js',
        simd: true,
        threads: false
      })
    })
  })

  test('falls back to the default binary when WASM SIMD is unsupported, even on an isolated page', async () => {
    await withCapabilities(
      {
        crossOriginIsolated: true,
        WebAssembly: { validate: () => false }
      },
      (mod) => {
        expect(mod.supportsWasmSimd()).toBe(false)
        expect(mod.supportsWasmThreads()).toBe(true)
        expect(mod.selectWasmBinary(ALL_BINARY_OPTIONS)).toEqual({
          wasmUrl: '/akarisub.wasm',
          glueUrl: '/akarisub.js',
          simd: false,
          threads: false
        })
      }
    )
  })

  test('falls back to the default binary when no optional URLs are set', async () => {
    await withCapabilities({ crossOriginIsolated: true }, (mod) => {
      expect(
        mod.selectWasmBinary({
          wasmUrl: '/akarisub.wasm',
          glueUrl: '/akarisub.js'
        })
      ).toEqual({
        wasmUrl: '/akarisub.wasm',
        glueUrl: '/akarisub.js',
        simd: true,
        threads: false
      })
    })
  })
})
