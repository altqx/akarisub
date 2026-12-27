/* eslint-disable no-global-assign, no-unused-vars, prefer-const */
/* global out, err, wasmMemory */

function assert(c, m) {
  if (!c) throw m
}

let asm = null

;(function () {
  if (typeof WebAssembly === 'undefined') return
  if (typeof globalThis !== 'undefined' && globalThis.name === 'em-pthread') return
  var _origStreaming = WebAssembly.instantiateStreaming
  var _sentinel = '__akarisubStreamingFallback'
  if (typeof _origStreaming !== 'function' || _origStreaming[_sentinel]) return

  var _wrappedStreaming = function (source, importObject) {
    var clonedForFallback = null
    var responsePromise = Promise.resolve(source).then(function (response) {
      if (response && response.ok && typeof response.clone === 'function') {
        clonedForFallback = response.clone()
      }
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
        var fallback = clonedForFallback
        clonedForFallback = null
        if (
          !fallback ||
          (typeof WebAssembly.CompileError === 'function' && e instanceof WebAssembly.CompileError) ||
          (typeof WebAssembly.LinkError === 'function' && e instanceof WebAssembly.LinkError)
        ) {
          if (fallback && fallback.body) {
            fallback.body.cancel().catch(function () {})
          }
          throw e
        }
        console.warn('[AkariSub] instantiateStreaming failed, using ArrayBuffer fallback:', (e && e.message) || e)
        return fallback.arrayBuffer().then(function (bytes) {
          return WebAssembly.instantiate(bytes, importObject)
        })
      }
    )
  }
  _wrappedStreaming[_sentinel] = true
  WebAssembly.instantiateStreaming = _wrappedStreaming
})()

// Suppress expected fontconfig warnings/errors in console
var _akarisubOut = (text) => {
  if (
    typeof text === 'string' &&
    (text === 'AkariSub: No usable fontconfig configuration file found, using fallback.' ||
      text.trim() === '')
  ) {
    console.debug(text)
  } else {
    console.log(text)
  }
}

var _akarisubErr = (text) => {
  if (
    typeof text === 'string' &&
    (text === 'Fontconfig error: Cannot load default config file: No such file: (null)' ||
      text === 'Fontconfig error: Cannot load default config file: File not found' ||
      text === 'Fontconfig error: No writable cache directories' ||
      text.startsWith('Unable to revert mtime:') ||
      text.includes('/var/cache/fontconfig') ||
      text.includes('/.cache/fontconfig') ||
      text.includes('/.local/share/fonts'))
  ) {
    console.debug(text)
  } else {
    console.error(text)
  }
}

// In default-runtime builds (akarisub-mt.js), Emscripten hoists `var out` / `var err`
// and assigns `console.log.bind(console)` / `console.error.bind(console)` immediately
// after --pre-js executes. Re-apply our handlers on the microtask turn before any
// WASM or Fontconfig initialization runs.
var _needsDeferredLogAssign = typeof out === 'undefined'
out = _akarisubOut
err = _akarisubErr
if (_needsDeferredLogAssign) {
  Promise.resolve().then(function () {
    out = _akarisubOut
    err = _akarisubErr
  })
}