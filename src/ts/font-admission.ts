export interface FontAdmissionApi {
  addFont: (handle: number, namePtr: number, dataPtr: number, dataSize: number) => number
  addFontFile?: (
    handle: number,
    namePtr: number,
    dirPathPtr: number,
    dataPtr: number,
    dataSize: number,
    maxRetainedBytes: number
  ) => number
}

export interface FontAdmissionRuntime {
  api: FontAdmissionApi
  handle: number
  malloc: (size: number) => number
  free: (ptr: number) => void
  writeBytes: (bytes: Uint8Array, ptr: number) => void
  withCString: <T>(input: string, callback: (ptr: number) => T) => T
  createPath: (parent: string, path: string, canRead: boolean, canWrite: boolean) => void
  createDataFile: (
    parent: string,
    name: string,
    data: Uint8Array,
    canRead: boolean,
    canWrite: boolean,
    canOwn: boolean
  ) => void
}

export interface FontAdmissionResult {
  accepted: boolean
  retainedBytes: number
  persisted: boolean
}

/**
 * Admit a font into libass and persist it into its own immutable MEMFS
 * subdirectory (`${parentDir}/${subDir}/font`).
 *
 * When `api.addFontFile` is exported by the WASM build, admission, optional
 * single-face WOFF2 SFNT retention (bounded by `maxRetainedBytes`), and MEMFS
 * persistence run atomically in C++, returning the exact retained byte count so
 * callers can charge `runtimeFontBytes` accurately. Older WASM binaries without
 * `addFontFile` fall back to `addFont` + `FS_createPath` + `FS_createDataFile`.
 */
export const admitAndPersistFontBytes = (
  runtime: FontAdmissionRuntime,
  uint8: Uint8Array,
  parentDir: string,
  subDir: string,
  fontName: string,
  maxFontBytes: number,
  maxRetainedBytes: number = 0,
  onWarn?: (message: string, cause?: unknown) => void
): FontAdmissionResult => {
  if (uint8.byteLength === 0 || uint8.byteLength > maxFontBytes) {
    return { accepted: false, retainedBytes: 0, persisted: false }
  }
  if (maxRetainedBytes > 0 && uint8.byteLength > maxRetainedBytes) {
    return { accepted: false, retainedBytes: 0, persisted: false }
  }

  const fontDir = `${parentDir}/${subDir}`
  const ptr = runtime.malloc(uint8.length)
  if (!ptr) {
    onWarn?.(`Failed to allocate memory for embedded font: ${fontName}`)
    return { accepted: false, retainedBytes: 0, persisted: false }
  }

  let handedToNative = false
  let retainedBytes = 0
  let persisted = false
  try {
    runtime.writeBytes(uint8, ptr)
    if (runtime.api.addFontFile) {
      const addFontFile = runtime.api.addFontFile
      retainedBytes = runtime.withCString(fontName, (namePtr) =>
        runtime.withCString(fontDir, (dirPtr) => {
          if (!namePtr || !dirPtr) return 0
          handedToNative = true
          return addFontFile(runtime.handle, namePtr, dirPtr, ptr, uint8.length, maxRetainedBytes)
        })
      )
      persisted = retainedBytes > 0
    } else {
      const accepted = runtime.withCString(fontName, (namePtr) => {
        if (!namePtr) return false
        handedToNative = true
        return runtime.api.addFont(runtime.handle, namePtr, ptr, uint8.length) === 1
      })
      retainedBytes = accepted ? uint8.byteLength : 0
    }
  } catch (error) {
    onWarn?.(`Failed to add embedded font: ${fontName}`, error)
    return { accepted: false, retainedBytes: 0, persisted: false }
  } finally {
    if (!handedToNative) runtime.free(ptr)
  }

  if (retainedBytes <= 0) {
    return { accepted: false, retainedBytes: 0, persisted: false }
  }

  if (!persisted) {
    try {
      runtime.createPath(parentDir, subDir, true, true)
      runtime.createDataFile(fontDir, 'font', uint8, true, true, true)
      persisted = true
    } catch (error) {
      onWarn?.(`Failed to write font to filesystem: ${fontDir}/font`, error)
    }
  }

  return { accepted: true, retainedBytes, persisted }
}

export interface PrewarmRenderApi {
  renderRawCollect?: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
  renderBlendCollect: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
  renderImageCollect: (handle: number, time: number, force: number, outPtr: number, maxItems: number) => number
}

/**
 * Populate libass shaping, outline, glyph, and bitmap caches for `time` using
 * `renderRawCollect` when available (avoiding wasted RGBA float blending and
 * unpremultiplication), falling back to `renderBlendCollect` / `renderImageCollect`
 * on older WASM builds.
 */
export const runPrewarmRender = (
  api: PrewarmRenderApi,
  handle: number,
  time: number,
  blendMode: 'js' | 'wasm',
  bufPtr: number,
  bufCapacity: number,
  headerInts: number
): void => {
  if (api.renderRawCollect) {
    api.renderRawCollect(handle, time, 0, bufPtr, headerInts)
  } else if (blendMode === 'wasm') {
    api.renderBlendCollect(handle, time, 0, bufPtr, bufCapacity)
  } else {
    api.renderImageCollect(handle, time, 0, bufPtr, bufCapacity)
  }
}
