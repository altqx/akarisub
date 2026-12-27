export interface FontAdmissionApi {
  addFontFile: (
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
}

export interface FontAdmissionResult {
  accepted: boolean
  retainedBytes: number
}

/**
 * Admit a font into libass and persist it into its own immutable MEMFS
 * subdirectory (`${parentDir}/${subDir}/font`).
 *
 * Admission, optional single-face WOFF2 SFNT retention (bounded by
 * `maxRetainedBytes`), and MEMFS persistence run atomically in C++ via
 * `api.addFontFile`, returning the exact retained byte count so callers can
 * charge `runtimeFontBytes` accurately.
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
    return { accepted: false, retainedBytes: 0 }
  }
  if (maxRetainedBytes > 0 && uint8.byteLength > maxRetainedBytes) {
    return { accepted: false, retainedBytes: 0 }
  }

  const fontDir = `${parentDir}/${subDir}`
  const ptr = runtime.malloc(uint8.length)
  if (!ptr) {
    onWarn?.(`Failed to allocate memory for embedded font: ${fontName}`)
    return { accepted: false, retainedBytes: 0 }
  }

  let handedToNative = false
  let retainedBytes = 0
  try {
    runtime.writeBytes(uint8, ptr)
    retainedBytes = runtime.withCString(fontName, (namePtr) =>
      runtime.withCString(fontDir, (dirPtr) => {
        if (!namePtr || !dirPtr) return 0
        handedToNative = true
        return runtime.api.addFontFile(runtime.handle, namePtr, dirPtr, ptr, uint8.length, maxRetainedBytes)
      })
    )
  } catch (error) {
    onWarn?.(`Failed to add embedded font: ${fontName}`, error)
    return { accepted: false, retainedBytes: 0 }
  } finally {
    if (!handedToNative) runtime.free(ptr)
  }

  if (retainedBytes <= 0) {
    return { accepted: false, retainedBytes: 0 }
  }

  return { accepted: true, retainedBytes }
}
