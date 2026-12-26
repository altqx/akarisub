/* eslint-disable no-global-assign, no-unused-vars, prefer-const */
/* global out, err, wasmMemory */

function assert(c, m) {
  if (!c) throw m
}

let asm = null

;(function () {
  var _origStreaming = typeof WebAssembly !== 'undefined' && WebAssembly.instantiateStreaming
  if (!_origStreaming) return

  WebAssembly.instantiateStreaming = function (source, importObject) {
    var clonedForFallback = null
    var responsePromise = Promise.resolve(source).then(function (response) {
      clonedForFallback = response.clone()
      return response
    })

    return _origStreaming.call(WebAssembly, responsePromise, importObject).then(
      function (result) {
        if (clonedForFallback && clonedForFallback.body) {
          clonedForFallback.body.cancel().catch(function () {})
        }
        clonedForFallback = null
        return result
      },
      function (e) {
        console.warn('[AkariSub] instantiateStreaming failed, using ArrayBuffer fallback:', e && e.message || e)
        if (!clonedForFallback) {
          throw e
        }
        var fallback = clonedForFallback
        clonedForFallback = null
        return fallback.arrayBuffer().then(function (bytes) {
          return WebAssembly.instantiate(bytes, importObject)
        })
      }
    )
  }
})()

// Suppress expected fontconfig warnings/errors in console
out = (text) => {
  if (text === 'AkariSub: No usable fontconfig configuration file found, using fallback.' ||
      text.startsWith('Unable to revert mtime:') ||
      text.trim() === '') {
    console.debug(text)
  } else {
    console.log(text)
  }
}

err = (text) => {
  if (text === 'Fontconfig error: Cannot load default config file: No such file: (null)' ||
      text === 'Fontconfig error: Cannot load default config file: File not found' ||
      text === 'Fontconfig error: No writable cache directories' ||
      text.includes('/var/cache/fontconfig') ||
      text.includes('/.cache/fontconfig') ||
      text.includes('/.local/share/fonts')) {
    console.debug(text)
  } else {
    console.error(text)
  }
}