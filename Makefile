BASE_DIR:=$(dir $(realpath $(firstword $(MAKEFILE_LIST))))
DIST_DIR:=$(BASE_DIR)build/prefix

# Keep generated archives and linker inputs stable across hosts.
export LC_ALL := C
export TZ := UTC
export SOURCE_DATE_EPOCH ?= 0

# WASM feature flags - targeting modern browsers (Chrome 114+, Firefox 120+, Safari 16.4+)
WASM_FEATURES = \
	-msimd128 \
	-mnontrapping-fptoint \
	-mbulk-memory \
	-msign-ext \
	-mmutable-globals \
	-mtail-call \
	-mextended-const \
	-mreference-types

# -fno-unwind-tables/-fno-asynchronous-unwind-tables: no exceptions = no need for unwind info
BASE_CFLAGS = -O3 -flto -fno-exceptions -fno-unwind-tables -fno-asynchronous-unwind-tables -fno-math-errno -ffast-math \
	-ffile-prefix-map=$(BASE_DIR)=/src/akarisub/ \
	-fmacro-prefix-map=$(BASE_DIR)=/src/akarisub/ \
	-fdebug-prefix-map=$(BASE_DIR)=/src/akarisub/

export CFLAGS = $(BASE_CFLAGS) $(WASM_FEATURES)
SIZE_CFLAGS := $(patsubst -O3,-Os,$(CFLAGS))
export CXXFLAGS = $(CFLAGS)
export PKG_CONFIG_PATH = $(DIST_DIR)/lib/pkgconfig
export EM_PKG_CONFIG_PATH = $(PKG_CONFIG_PATH)

WORKER_NAME = akarisub
WORKER_ARGS = \
	$(WASM_FEATURES)

all: akarisub
akarisub: dist

.PHONY: all akarisub dist

include functions.mk

build/lib/fribidi/configure: lib/fribidi $(wildcard $(BASE_DIR)build/patches/fribidi/*.patch)
	$(call PREPARE_SRC_PATCHED,fribidi)
	cd build/lib/fribidi && $(RECONF_AUTO)

$(DIST_DIR)/lib/libfribidi.a: build/lib/fribidi/configure
	cd build/lib/fribidi && \
	$(call CONFIGURE_AUTO) --disable-debug && \
	$(JSO_MAKE) -C lib/ fribidi-unicode-version.h && \
	$(JSO_MAKE) -C lib/ install && \
	$(JSO_MAKE) install-pkgconfigDATA

build/lib/expat/configured: lib/expat
	$(call PREPARE_SRC_VPATH,expat)
	touch build/lib/expat/configured

$(DIST_DIR)/lib/libexpat.a $(DIST_DIR)/lib/libbrotlicommon.a $(DIST_DIR)/lib/libfreetype.a $(DIST_DIR)/lib/libfribidi.a: private CFLAGS = $(SIZE_CFLAGS)
$(DIST_DIR)/lib/libexpat.a: build/lib/expat/configured
	cd build/lib/expat && \
	$(call CONFIGURE_CMAKE,$(BASE_DIR)lib/expat/expat) \
		-DEXPAT_BUILD_DOCS=off \
		-DEXPAT_SHARED_LIBS=off \
		-DEXPAT_BUILD_EXAMPLES=off \
		-DEXPAT_BUILD_FUZZERS=off \
		-DEXPAT_BUILD_TESTS=off \
		-DEXPAT_BUILD_TOOLS=off \
	&& \
	$(JSO_MAKE) install

build/lib/brotli/configured: lib/brotli $(wildcard $(BASE_DIR)build/patches/brotli/*.patch)
	$(call PREPARE_SRC_PATCHED,brotli)
	touch build/lib/brotli/configured

$(DIST_DIR)/lib/libbrotlidec.a: $(DIST_DIR)/lib/libbrotlicommon.a
$(DIST_DIR)/lib/libbrotlicommon.a: build/lib/brotli/configured
	cd build/lib/brotli && \
	$(call CONFIGURE_CMAKE) && \
	$(JSO_MAKE) install
	# Normalise static lib names (Only if they exist)
	cd $(DIST_DIR)/lib/ && \
	for lib in *-static.a ; do \
		if [ -f "$$lib" ]; then \
			mv "$$lib" "$${lib%-static.a}.a" ; \
		fi \
	done || true

build/lib/freetype/configure: lib/freetype $(wildcard $(BASE_DIR)build/patches/freetype/*.patch)
	$(call PREPARE_SRC_PATCHED,freetype)
	cd build/lib/freetype && $(RECONF_AUTO)

# libass brings its own glyph callbacks and only shapes, so leave out the parts
# of HarfBuzz that draw, serialize, or describe fonts.
HB_DEFINES = $(addprefix -DHB_NO_,ATEXIT BITMAP BUFFER_MESSAGE BUFFER_SERIALIZE BUFFER_VERIFY \
	COLOR DRAW ERRNO FACE_COLLECT_UNICODES GETENV LAYOUT_COLLECT_GLYPHS \
	LAYOUT_FEATURE_PARAMS LAYOUT_RARELY_USED LAYOUT_UNUSED MATH META METRICS MMAP \
	NAME OPEN OT_FETCH OT_FONT_GLYPH_NAMES PAINT SETLOCALE STYLE SVG VAR_COMPOSITES)

# @arg1: build directory; @arg2: install prefix; @arg3: extra flags
define BUILD_HARFBUZZ
	cd build/lib/harfbuzz && \
	mkdir -p $(1) && \
	cd $(1) && \
	CFLAGS="$(3) $(HB_DEFINES) $(SIZE_CFLAGS)" \
	CXXFLAGS="$(3) $(HB_DEFINES) $(SIZE_CFLAGS)" \
	emcmake cmake -S ".." \
		-DCMAKE_INSTALL_PREFIX="$(2)" \
		-DCMAKE_BUILD_TYPE=None \
		-DHB_HAVE_FREETYPE=OFF \
		-DHB_BUILD_TESTS=OFF \
		-DHB_BUILD_UTILS=OFF \
		-DHB_BUILD_SUBSET=OFF \
		-DHB_BUILD_RASTER=OFF \
		-DHB_BUILD_VECTOR=OFF \
		-DHB_BUILD_GPU=OFF \
	&& \
	emmake make -j "$(AKARISUB_BUILD_JOBS)" install
endef

build/lib/harfbuzz/configured: lib/harfbuzz $(wildcard $(BASE_DIR)build/patches/harfbuzz/*.patch)
	$(call PREPARE_SRC_PATCHED,harfbuzz)
	touch build/lib/harfbuzz/configured

$(DIST_DIR)/lib/libharfbuzz.a: build/lib/harfbuzz/configured
	$(call BUILD_HARFBUZZ,build_cmake,$(DIST_DIR),-DHB_NO_MT)

# libass shapes events on several threads in the pthread build, so HarfBuzz
# needs its atomics and locks there.
$(DIST_DIR)/lib/libharfbuzz-mt.a: build/lib/harfbuzz/configured
	$(call BUILD_HARFBUZZ,build_cmake_mt,$(BASE_DIR)build/lib/harfbuzz/dist_mt,-pthread)
	mkdir -p "$(DIST_DIR)/lib"
	cp "$(BASE_DIR)build/lib/harfbuzz/dist_mt/lib/libharfbuzz.a" "$@"

# libass never asks FreeType to hint or rasterize, see build/patches/freetype.
# HarfBuzz would only serve its autohinter.
$(DIST_DIR)/lib/libfreetype.a: $(DIST_DIR)/lib/libbrotlidec.a build/lib/freetype/configure
	cd build/lib/freetype && \
	EM_PKG_CONFIG_PATH=$(PKG_CONFIG_PATH) \
	$(call CONFIGURE_AUTO) \
		--with-brotli=yes \
		--without-harfbuzz \
		--without-zlib \
		--without-bzip2 \
		--without-png \
	&& \
	$(JSO_MAKE) install

build/lib/fontconfig/configured: lib/fontconfig $(wildcard $(BASE_DIR)build/patches/fontconfig/*.patch)
	$(call PREPARE_SRC_PATCHED,fontconfig)
	touch build/lib/fontconfig/configured

# Functions that Emscripten only has as stubs, or that Fontconfig would use on
# files that cannot exist in MEMFS
FONTCONFIG_MISSING = fstatfs fstatvfs link lstat mkostemp mmap posix_fadvise random_r readlink symlink

comma := ,
empty :=
space := $(empty) $(empty)
# @arg1: words; result: 'a', 'b'
MESON_LIST = $(subst $(space),$(comma) ,$(foreach word,$(1),'$(word)'))

define FONTCONFIG_CROSS
[binaries]
c = 'emcc'
ar = 'emar'
ranlib = 'emranlib'
pkg-config = 'pkg-config'

[properties]
pkg_config_libdir = '$(DIST_DIR)/lib/pkgconfig'
$(foreach function,$(FONTCONFIG_MISSING),has_function_$(function) = false
)
[built-in options]
c_args = [$(call MESON_LIST,$(SIZE_CFLAGS))]
c_link_args = [$(call MESON_LIST,$(SIZE_CFLAGS))]

[host_machine]
system = 'emscripten'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
endef
export FONTCONFIG_CROSS

$(DIST_DIR)/lib/libfontconfig.a: $(DIST_DIR)/lib/libfreetype.a $(DIST_DIR)/lib/libexpat.a build/lib/fontconfig/configured
	cd build/lib/fontconfig && \
	rm -rf build && \
	printf '%s\n' "$$FONTCONFIG_CROSS" > cross.ini && \
	env -u CFLAGS -u CXXFLAGS -u LDFLAGS meson setup build \
		--cross-file cross.ini \
		--prefix="$(DIST_DIR)" \
		--libdir=lib \
		--buildtype=plain \
		--default-library=static \
		--prefer-static \
		--wrap-mode=nofallback \
		-Ddoc=disabled \
		-Dnls=disabled \
		-Dtests=disabled \
		-Dtools=disabled \
		-Dcache-build=disabled \
		-Dxml-backend=expat \
		-Ddefault-fonts-dirs=/fonts \
		-Dadditional-fonts-dirs= \
		-Dbaseconfig-dir=/etc/fonts \
		-Dconfig-dir=/etc/fonts/conf.d \
		-Dtemplate-dir=/etc/fonts/conf.avail \
		-Dcache-dir=/var/cache/fontconfig \
	&& \
	meson compile -C build -j "$(AKARISUB_BUILD_JOBS)" fontconfig && \
	mkdir -p "$(DIST_DIR)/lib/pkgconfig" "$(DIST_DIR)/include/fontconfig" && \
	cp build/meson-private/fontconfig.pc "$(DIST_DIR)/lib/pkgconfig/" && \
	cp fontconfig/fcfreetype.h fontconfig/fcprivate.h build/fontconfig/fontconfig.h "$(DIST_DIR)/include/fontconfig/" && \
	cp build/libfontconfig.a "$@"

build/lib/libass/configured: lib/libass
	cd lib/libass && $(RECONF_AUTO)
	$(call PREPARE_SRC_VPATH,libass)
	touch build/lib/libass/configured

$(DIST_DIR)/lib/libass.a: $(DIST_DIR)/lib/libharfbuzz.a $(DIST_DIR)/lib/libfribidi.a $(DIST_DIR)/lib/libfreetype.a $(DIST_DIR)/lib/libbrotlidec.a $(DIST_DIR)/lib/libfontconfig.a $(DIST_DIR)/lib/libexpat.a build/lib/libass/configured
	# Remove broken .la files that contain invalid paths from previous steps
	rm -f $(DIST_DIR)/lib/*.la
	cd build/lib/libass && \
	EM_PKG_CONFIG_PATH=$(PKG_CONFIG_PATH) \
	FREETYPE_CFLAGS="-I$(DIST_DIR)/include/freetype2" \
	FREETYPE_LIBS="-L$(DIST_DIR)/lib -lfreetype" \
	FRIBIDI_CFLAGS="-I$(DIST_DIR)/include/fribidi" \
	FRIBIDI_LIBS="-L$(DIST_DIR)/lib -lfribidi" \
	HARFBUZZ_CFLAGS="-I$(DIST_DIR)/include/harfbuzz" \
	HARFBUZZ_LIBS="-L$(DIST_DIR)/lib -lharfbuzz" \
	FONTCONFIG_CFLAGS="-I$(DIST_DIR)/include" \
	FONTCONFIG_LIBS="-L$(DIST_DIR)/lib -lfontconfig -lexpat" \
	$(call CONFIGURE_AUTO,../../../lib/libass) \
		--prefix="$(DIST_DIR)" \
		--host=wasm32-unknown-emscripten \
		--enable-static \
		--disable-shared \
		--disable-debug \
		--enable-optimize \
		--enable-large-tiles \
		--enable-fontconfig \
		--disable-require-system-font-provider \
	&& \
	$(JSO_MAKE) install

build/lib/libass-mt/configured: build/lib/libass/configured
	$(call PREPARE_SRC_VPATH,libass-mt)
	touch build/lib/libass-mt/configured

$(DIST_DIR)/lib/libass-mt.a: $(DIST_DIR)/lib/libharfbuzz.a $(DIST_DIR)/lib/libfribidi.a $(DIST_DIR)/lib/libfreetype.a $(DIST_DIR)/lib/libbrotlidec.a $(DIST_DIR)/lib/libfontconfig.a $(DIST_DIR)/lib/libexpat.a build/lib/libass-mt/configured
	rm -f $(DIST_DIR)/lib/*.la
	cd build/lib/libass-mt && \
	EM_PKG_CONFIG_PATH=$(PKG_CONFIG_PATH) \
	FREETYPE_CFLAGS="-I$(DIST_DIR)/include/freetype2" \
	FREETYPE_LIBS="-L$(DIST_DIR)/lib -lfreetype" \
	FRIBIDI_CFLAGS="-I$(DIST_DIR)/include/fribidi" \
	FRIBIDI_LIBS="-L$(DIST_DIR)/lib -lfribidi" \
	HARFBUZZ_CFLAGS="-I$(DIST_DIR)/include/harfbuzz" \
	HARFBUZZ_LIBS="-L$(DIST_DIR)/lib -lharfbuzz" \
	FONTCONFIG_CFLAGS="-I$(DIST_DIR)/include" \
	FONTCONFIG_LIBS="-L$(DIST_DIR)/lib -lfontconfig -lexpat" \
	CFLAGS="$(CFLAGS) -pthread" \
	CXXFLAGS="$(CXXFLAGS) -pthread" \
	LDFLAGS="-pthread" \
	CC=emcc CXX=em++ \
	emconfigure sh ../../../lib/libass/configure \
		--prefix="$(DIST_DIR)" \
		--host=wasm32-unknown-emscripten \
		--enable-static \
		--disable-shared \
		--disable-debug \
		--enable-optimize \
		--enable-large-tiles \
		--enable-fontconfig \
		--disable-require-system-font-provider \
	&& \
	$(JSO_MAKE) libass/libass.la && \
	cp libass/.libs/libass.a "$(DIST_DIR)/lib/libass-mt.a"

LIBASS_COMMON_DEPS = \
	$(DIST_DIR)/lib/libfribidi.a \
	$(DIST_DIR)/lib/libbrotlicommon.a \
	$(DIST_DIR)/lib/libbrotlidec.a \
	$(DIST_DIR)/lib/libfreetype.a \
	$(DIST_DIR)/lib/libexpat.a \
	$(DIST_DIR)/lib/libfontconfig.a

LIBASS_DEPS = \
	$(LIBASS_COMMON_DEPS) \
	$(DIST_DIR)/lib/libharfbuzz.a \
	$(DIST_DIR)/lib/libass.a

LIBASS_MT_DEPS = \
	$(LIBASS_COMMON_DEPS) \
	$(DIST_DIR)/lib/libharfbuzz-mt.a \
	$(DIST_DIR)/lib/libass-mt.a

dist: $(LIBASS_DEPS) $(LIBASS_MT_DEPS) pkg/$(WORKER_NAME).js pkg/$(WORKER_NAME)-mt.js

# Dist Files https://github.com/emscripten-core/emscripten/blob/main/src/settings.js

PERFORMANCE_ARGS = \
		-s INVOKE_RUN=0 \
		-s TEXTDECODER=2 \
		-s SUPPORT_LONGJMP=1 \
		-s MALLOC=dlmalloc \
		-ffast-math

SIZE_ARGS = \
		-s POLYFILL=0 \
		-s NO_FILESYSTEM=0 \
		-s HTML5_SUPPORT_DEFERRING_USER_SENSITIVE_REQUESTS=0 \
		-s INCOMING_MODULE_JS_API="[]" \
		-s USE_SDL=0 \
		-s MINIMAL_RUNTIME=1 \
		-s MINIMAL_RUNTIME_STREAMING_WASM_INSTANTIATION=1 \
		-s ASSERTIONS=0 \
		-s STACK_OVERFLOW_CHECK=0 \
		-s DYNAMIC_EXECUTION=0 \
		-s EVAL_CTORS=0 \
		-s IGNORE_MISSING_MAIN=1 \
		-s STRICT=1

# Modern browser targets: Chrome 114+, Safari 16.4+ (for all WASM features)
COMPAT_ARGS = \
		-s EXPORTED_FUNCTIONS="['_malloc','_free','_akarisub_create','_akarisub_destroy','_akarisub_set_log_level','_akarisub_set_drop_animations','_akarisub_set_adaptive_blend_layouts','_akarisub_set_blend_threads','_akarisub_get_blend_threads','_akarisub_create_track_mem','_akarisub_get_static_until','_akarisub_remove_track','_akarisub_new_track','_akarisub_process_data','_akarisub_process_codec_private','_akarisub_process_chunk','_akarisub_flush_events','_akarisub_prune_events','_akarisub_configure_prune','_akarisub_set_check_readorder','_akarisub_resize_canvas','_akarisub_add_font','_akarisub_add_font_file','_akarisub_reload_fonts','_akarisub_set_default_font','_akarisub_set_fallback_fonts','_akarisub_set_use_fontconfig_provider','_akarisub_set_memory_limits','_akarisub_get_event_count','_akarisub_alloc_event','_akarisub_remove_event','_akarisub_get_style_count','_akarisub_alloc_style','_akarisub_remove_style','_akarisub_style_override_index','_akarisub_disable_style_override','_akarisub_get_track_color_space','_akarisub_event_get_int','_akarisub_event_set_int','_akarisub_event_get_str','_akarisub_event_set_str','_akarisub_pack_events','_akarisub_style_get_num','_akarisub_style_set_num','_akarisub_style_get_str','_akarisub_style_set_str','_akarisub_get_event_time_range','_akarisub_get_empty_window','_akarisub_render_blend_collect','_akarisub_render_image_collect','_akarisub_render_raw_collect','_akarisub_render_atlas_collect','_akarisub_atlas_reset']" \
		-s EXPORTED_RUNTIME_METHODS="['FS_createPath', 'FS_createDataFile']" \
		-s IMPORTED_MEMORY=1 \
		-s MIN_CHROME_VERSION=114 \
		-s MIN_SAFARI_VERSION=160400

pkg/$(WORKER_NAME).js: src/AkariSub.cpp src/pre-worker.js src/pre-worker-readbinary.js src/post-worker.js $(LIBASS_DEPS)
	mkdir -p pkg
	em++ src/AkariSub.cpp $(LIBASS_DEPS) \
		-O3 \
		-I$(DIST_DIR)/include/freetype2 \
		-flto \
		-std=c++17 \
		-fno-rtti -fno-exceptions -DEMSCRIPTEN_HAS_UNBOUND_TYPE_NAMES=0 \
		$(WORKER_ARGS) \
		$(PERFORMANCE_ARGS) \
		$(SIZE_ARGS) \
		$(COMPAT_ARGS) \
		--closure=1 \
		--pre-js src/pre-worker.js \
		--pre-js src/pre-worker-readbinary.js \
		--post-js src/post-worker.js \
		-s ENVIRONMENT=worker \
		-s EXIT_RUNTIME=0 \
		-s WASM_BIGINT=1 \
		-s ALLOW_MEMORY_GROWTH=1 \
		-s MEMORY_GROWTH_GEOMETRIC_STEP=0.20 \
		-s MEMORY_GROWTH_GEOMETRIC_CAP=96MB \
		-s INITIAL_MEMORY=16MB \
		-s MODULARIZE=1 \
		-s EXPORT_ES6=1 \
		-o $@

# Pthread SIMD build. MINIMAL_RUNTIME and IMPORTED_MEMORY are incompatible with
# emscripten pthreads, so this variant uses the default runtime and shared memory.
# Keep Emscripten's conditional UTF-8 decoder so shared heap views are copied
# before browsers pass them to TextDecoder. Accept mainScriptUrlOrBlob so a
# bundler-renamed glue module can spawn pthread workers from its hashed URL.
pkg/$(WORKER_NAME)-mt.js: src/AkariSub.cpp src/pre-worker.js src/post-worker.js $(LIBASS_MT_DEPS)
	mkdir -p pkg
	em++ src/AkariSub.cpp $(LIBASS_MT_DEPS) \
		-O3 \
		-pthread \
		-I$(DIST_DIR)/include/freetype2 \
		-flto \
		-std=c++17 \
		-fno-rtti -fno-exceptions -DEMSCRIPTEN_HAS_UNBOUND_TYPE_NAMES=0 \
		$(WORKER_ARGS) \
		$(PERFORMANCE_ARGS) \
		-s TEXTDECODER=1 \
		-s POLYFILL=0 \
		-s NO_FILESYSTEM=0 \
		-s HTML5_SUPPORT_DEFERRING_USER_SENSITIVE_REQUESTS=0 \
		-s INCOMING_MODULE_JS_API="['mainScriptUrlOrBlob']" \
		-s USE_SDL=0 \
		-s ASSERTIONS=0 \
		-s STACK_OVERFLOW_CHECK=0 \
		-s DYNAMIC_EXECUTION=0 \
		-s EVAL_CTORS=0 \
		-s IGNORE_MISSING_MAIN=1 \
		-s STRICT=1 \
		$(COMPAT_ARGS) \
		-s IMPORTED_MEMORY=0 \
		--closure=1 \
		--pre-js src/pre-worker.js \
		--post-js src/post-worker.js \
		-s ENVIRONMENT=worker \
		-s EXIT_RUNTIME=0 \
		-s MALLOC=mimalloc \
		-s WASM_BIGINT=1 \
		-s PTHREAD_POOL_SIZE="Math.max(1,Math.min(8,navigator.hardwareConcurrency-1)-1)" \
		-s PTHREAD_POOL_SIZE_STRICT=0 \
		-s ALLOW_MEMORY_GROWTH=1 \
		-s MEMORY_GROWTH_GEOMETRIC_STEP=0.20 \
		-s MEMORY_GROWTH_GEOMETRIC_CAP=96MB \
		-s INITIAL_MEMORY=32MB \
		-s MODULARIZE=1 \
		-s EXPORT_ES6=1 \
		-o $@

.PHONY: worker worker-mt workers

worker: pkg/akarisub.js
worker-mt: pkg/akarisub-mt.js
workers: worker worker-mt

clean: clean-dist clean-libs clean-akarisub

clean-dist:
	rm -frv build/prefix/*
	rm -frv pkg
clean-libs:
	rm -frv build/prefix build/lib
clean-akarisub:
	cd src && git clean -fdX

git-checkout:
	git submodule sync --recursive && \
	git submodule update --init --recursive

SUBMODULES := brotli expat fontconfig freetype fribidi harfbuzz libass
git-smreset: $(addprefix git-, $(SUBMODULES))

$(foreach subm, $(SUBMODULES), $(eval $(call TR_GIT_SM_RESET,$(subm))))

server: # Node http server npm i -g http-server
	http-server

.PHONY: clean clean-dist clean-libs clean-akarisub git-checkout git-smreset server
