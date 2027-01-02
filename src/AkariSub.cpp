#include "../lib/libass/libass/ass.h"
#include <ft2build.h>
#include FT_FREETYPE_H
#include <atomic>
#include <cmath>
#include <cstdint>
#include <limits>
#include <stdarg.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <string>
#include <vector>

#include <emscripten.h>
#include <wasm_simd128.h>

#ifdef __EMSCRIPTEN_PTHREADS__
#include <pthread.h>
#define AKARISUB_HAS_PTHREADS 1
#else
#define AKARISUB_HAS_PTHREADS 0
#endif

int log_level = 1;

class ReusableBuffer {
private:
  void *buffer;
  size_t lessen_counter;

public:
  size_t size;
  ReusableBuffer() : buffer(NULL), size(0), lessen_counter(0) {}

  ~ReusableBuffer() { free(buffer); }

  void clear() {
    free(buffer);
    buffer = NULL;
    size = 0;
    lessen_counter = 0;
  }

  // Returned memory is uninitialized unless zero is true; callers reusing a
  // zeroed buffer must clear any regions they modified back to zero before returning.
  void *take(size_t new_size, bool zero = false) {
    if (size >= new_size) {
      if (size >= 1.3 * new_size) {
        lessen_counter++;
      } else {
        lessen_counter = 0;
      }
      if (lessen_counter < 128) {
        return buffer;
      }
    }

    free(buffer);
    buffer = zero ? calloc(1, new_size) : malloc(new_size);
    if (buffer) {
      size = new_size;
    } else
      size = 0;
    lessen_counter = 0;
    return buffer;
  }

  void *takeZeroed(size_t new_size) { return take(new_size, true); }
};

void msg_callback(int level, const char *fmt, va_list va, void *data) {
  if (level > log_level) // 6 for verbose
    return;

  const int ERR_LEVEL = 1;
  FILE *stream = level <= ERR_LEVEL ? stderr : stdout;

  fprintf(stream, "AkariSub: ");
  vfprintf(stream, fmt, va);
  fprintf(stream, "\n");
}

static const size_t MAX_RENDER_IMAGES = 65536;
// Total mask pixels libass may hand over for one frame. Overlapping signs add
// up quickly: real typesetting exceeds 45 MiPx at 4K, and the masks exist
// already, so this only guards the arithmetic behind it against absurd frames.
static const size_t MAX_RENDER_PIXELS = 1024 * 1024 * 1024;
// Blended output pixels of one frame, each part is at most the canvas.
static const size_t MAX_BLEND_PIXELS = 64 * 1024 * 1024;
static const size_t MAX_RENDER_BUFFER_BYTES = 256 * 1024 * 1024;
static const size_t MAX_BLEND_PART_PIXELS =
    MAX_RENDER_BUFFER_BYTES / sizeof(unsigned int);
// Blending works on bands of this many rows. The scratch of a band stays
// in the CPU cache, and threads share the bands of all parts.
static const int BLEND_BAND_ROWS = 32;
static const int MIN_BLEND_BAND_ROWS = 4;
// Bands per thread, as they do not all take the same time
static const int BLEND_BANDS_PER_THREAD = 4;
// Use all threads from this many output pixels, or mask pixels, as signs can
// stack hundreds of layers on a small area.
static const size_t MIN_PARALLEL_BLEND_PIXELS = 64 * 1024;
static const size_t MIN_PARALLEL_MASK_PIXELS = 256 * 1024;
static const int EVENT_BLOCK_SHIFT = 6;
static const int EVENT_BLOCK_SIZE = 1 << EVENT_BLOCK_SHIFT;
// Cap decompressed WOFF2 SFNT retention to 8 MiB and 8x compressed size
// so WOFF2 expansion cannot inflate memory or bypass runtime budgets.
static const size_t MAX_ADMITTED_SFNT_BYTES = 8 * 1024 * 1024;
static const size_t MAX_WOFF2_EXPANSION_RATIO = 8;

static void releaseFontData(void *opaque) {
  free(opaque);
}

#if defined(LIBASS_HAS_MEMORY_FONTS_FIRST) && defined(LIBASS_HAS_ADD_FONT_REF)
#define AKARISUB_LAZY_FONT_FILES 1
#endif

// Create `dir_path`. Its parent must exist.
static bool makeFontDir(const char *dir_path, bool *created) {
  *created = mkdir(dir_path, 0777) == 0;
  return *created || errno == EEXIST;
}

// Write `dir_path`/font, leaving nothing behind on failure.
static bool writeFontFile(const char *dir_path, const char *data, size_t size) {
  bool created_dir;
  if (!makeFontDir(dir_path, &created_dir))
    return false;
  std::string file_path = std::string(dir_path) + "/font";
  FILE *f = fopen(file_path.c_str(), "wb");
  bool write_ok = false;
  if (f) {
    size_t written = fwrite(data, 1, size, f);
    bool closed = (fclose(f) == 0);
    write_ok = (written == size) && closed;
  }
  if (!write_ok) {
    remove(file_path.c_str());
    if (created_dir)
      rmdir(dir_path);
  }
  return write_ok;
}

// Accept only normalized absolute POSIX directory paths (no empty/relative
// paths, no backslashes, no trailing slash, and no "." or ".." segments).
static bool isSafeFontDirPath(const char *path) {
  if (!path || path[0] != '/')
    return false;
  const char *p = path + 1;
  if (*p == '\0')
    return false;
  while (*p != '\0') {
    const char *seg_start = p;
    while (*p != '\0' && *p != '/') {
      unsigned char ch = static_cast<unsigned char>(*p);
      if (ch < 0x20 || ch == '\\')
        return false;
      ++p;
    }
    size_t seg_len = static_cast<size_t>(p - seg_start);
    if (seg_len == 0)
      return false;
    if ((seg_len == 1 && seg_start[0] == '.') ||
        (seg_len == 2 && seg_start[0] == '.' && seg_start[1] == '.'))
      return false;
    if (*p == '/') {
      ++p;
      if (*p == '\0')
        return false;
    }
  }
  return true;
}

struct EventBlockSummary {
  long long min_start;
  long long max_end;
};

static inline long long eventEndMs(const ASS_Event *evt) {
  const long long start = evt->Start;
  const long long dur = evt->Duration > 0 ? evt->Duration : 0;
  if (dur > 0 && start > std::numeric_limits<long long>::max() - dur)
    return std::numeric_limits<long long>::max();
  return start + dur;
}

static inline int clampToInt(long long value) {
  if (value > std::numeric_limits<int>::max())
    return std::numeric_limits<int>::max();
  if (value < std::numeric_limits<int>::min())
    return std::numeric_limits<int>::min();
  return static_cast<int>(value);
}

// libass accepts integer milliseconds and treats event ranges as
// Start <= now < Start + Duration. JavaScript seconds that came from an exact
// integer millisecond can land one floating-point step below that integer after
// multiplication (for example, 1.001 * 1000). Snap only that round-off error,
// then floor genuine fractional timestamps so they cannot activate a cue early.
// Keep the full 64-bit range expected by ass_render_frame instead of narrowing
// long media timelines to int.
static long long toLibassTimestampMs(double seconds) {
  // Inspect IEEE-754 bits directly so NaN/Inf handling is not optimized away
  // under -ffast-math (-ffinite-math-only).
  uint64_t bits = 0;
  static_assert(sizeof(bits) == sizeof(seconds), "IEEE-754 double expected");
  memcpy(&bits, &seconds, sizeof(bits));
  if ((bits & 0x7ff0000000000000ULL) == 0x7ff0000000000000ULL) {
    if ((bits & 0x000fffffffffffffULL) != 0)
      return 0;
    return (bits & 0x8000000000000000ULL) != 0
               ? std::numeric_limits<long long>::min()
               : std::numeric_limits<long long>::max();
  }

  const double max_timestamp =
      static_cast<double>(std::numeric_limits<long long>::max());
  const double min_timestamp =
      static_cast<double>(std::numeric_limits<long long>::min());
  if (seconds >= max_timestamp / 1000.0)
    return std::numeric_limits<long long>::max();
  if (seconds <= min_timestamp / 1000.0)
    return std::numeric_limits<long long>::min();

  const double raw_milliseconds = seconds * 1000.0;
  const double nearest_millisecond = std::round(raw_milliseconds);
  const double magnitude =
      std::abs(raw_milliseconds) > 1.0 ? std::abs(raw_milliseconds) : 1.0;
  const double round_off_tolerance =
      magnitude * std::numeric_limits<double>::epsilon() * 4.0;
  const double milliseconds =
      std::abs(raw_milliseconds - nearest_millisecond) <= round_off_tolerance
          ? nearest_millisecond
          : std::floor(raw_milliseconds);

  if (milliseconds >= max_timestamp)
    return std::numeric_limits<long long>::max();
  if (milliseconds <= min_timestamp)
    return std::numeric_limits<long long>::min();
  return static_cast<long long>(milliseconds);
}

typedef struct RenderResult {
public:
  int x = 0, y = 0, w = 0, h = 0;
  size_t image = 0;
  RenderResult *next = NULL;
} RenderResult;

// maximum blend regions among adaptive layouts below (4x4)
#define MAX_BLEND_STORAGES (4 * 4)
struct RenderBlendStorage {
  RenderResult next;
  ReusableBuffer buf;
  bool taken = false;
};

#define MIN(x, y) (((x) < (y)) ? (x) : (y))
#define MAX(x, y) (((x) > (y)) ? (x) : (y))

class BoundingBox {
public:
  int min_x, max_x, min_y, max_y;
  bool initialized;

  BoundingBox() : min_x(0), max_x(0), min_y(0), max_y(0), initialized(false) {}

  bool empty() const { return !initialized; }

  void add(int x1, int y1, int w, int h) {
    int x2 = x1 + w - 1, y2 = y1 + h - 1;
    if (!initialized) {
      min_x = x1;
      min_y = y1;
      max_x = x2;
      max_y = y2;
      initialized = true;
    } else {
      min_x = MIN(min_x, x1);
      min_y = MIN(min_y, y1);
      max_x = MAX(max_x, x2);
      max_y = MAX(max_y, y2);
    }
  }

  bool intersects(const BoundingBox &other) const {
    return !(other.min_x > max_x || other.max_x < min_x ||
             other.min_y > max_y || other.max_y < min_y);
  }

  bool tryMerge(BoundingBox &other) {
    if (!intersects(other))
      return false;

    min_x = MIN(min_x, other.min_x);
    min_y = MIN(min_y, other.min_y);
    max_x = MAX(max_x, other.max_x);
    max_y = MAX(max_y, other.max_y);
    return true;
  }

  void clear() { initialized = false; }
};

/**
 * \brief Overwrite tag with whitespace to nullify its effect
 * Boundaries are inclusive at both ends.
 */
static void _remove_tag(char *begin, char *end) {
  if (end < begin)
    return;
  memset(begin, ' ', end - begin + 1);
}

/**
 * \param begin point to the first character of the tag name (after backslash)
 * \param end   last character that can be read; at least the name itself
                and the following character if any must be included
 * \return true if tag may cause animations, false if it will definitely not
 */
static bool _is_animated_tag(char *begin, char *end, bool strict_complex) {
  while (begin <= end && (*begin == ' ' || *begin == '\t'))
    ++begin;
  if (end < begin)
    return false;

  size_t length = static_cast<size_t>(end - begin + 1);

#define check_simple_tag(tag)                                                  \
  (sizeof(tag) - 1 < length && !strncmp(begin, tag, sizeof(tag) - 1))
#define check_complex_tag(tag)                                                 \
  (check_simple_tag(tag) &&                                                    \
   (begin[sizeof(tag) - 1] == '(' || begin[sizeof(tag) - 1] == ' ' ||          \
    begin[sizeof(tag) - 1] == '\t' ||                                          \
    (!strict_complex &&                                                        \
     memchr(begin + sizeof(tag) - 1, '(', length - (sizeof(tag) - 1)) !=       \
         NULL)))
  switch (begin[0]) {
  case 'k': //-fallthrough
  case 'K':
    // Karaoke: k, kf, ko, K and kt ; no other valid ASS-tag starts with k/K
    return true;
  case 't':
    // Animated transform: no other valid tag begins with t
    // non-nested t-tags have to be complex tags even in single argument
    // form, but nested t-tags (which act like independent t-tags) are allowed
    // to be simple-tags without parentheses due to VSF-parsing quirk. Since all
    // valid simple t-tags require the existence of a complex t-tag, we only
    // check for complex tags to avoid false positives from invalid simple
    // t-tags. This makes animation-dropping somewhat incorrect but as animation
    // detection remains accurate, we consider this to be "good enough"
    return check_complex_tag("t");
  case 'm':
    // Movement: complex tag; again no other valid tag begins with m
    return check_complex_tag("move");
  case 'f':
    // Fade: \fad and Fade (complex): \fade; both complex
    // there are several other valid tags beginning with f
    return check_complex_tag("fad") || check_complex_tag("fade");
  }

  return false;
#undef check_complex_tag
#undef check_simple_tag
}

/**
 * \param start First character after { (optionally spaces can be dropped)
 * \param end   Last character before } (optionally spaces can be dropped)
 * \param drop_animations If true animation tags will be discarded
 * \return true if after processing the event may contain animations
           (i.e. when dropping animations this is always false)
 */
static bool _is_block_animated(char *start, char *end, bool drop_animations) {
  char *tag_start = NULL; // points to beginning backslash
  for (char *p = start; p <= end; p++) {
    if (*p == '\\') {
      // It is safe to go one before and beyond unconditionally
      // because the text passed in must be surronded by { }
      if (tag_start &&
          _is_animated_tag(tag_start + 1, p - 1, drop_animations)) {
        if (!drop_animations)
          return true;
        // For \t transforms this will assume the final state
        _remove_tag(tag_start, p - 1);
      }
      tag_start = p;
    }
  }

  if (tag_start && _is_animated_tag(tag_start + 1, end, drop_animations)) {
    if (!drop_animations)
      return true;
    _remove_tag(tag_start, end);
  }

  return false;
}

/**
 * \param event ASS event to be processed
 * \param drop_animations If true animation tags will be discarded
 * \return true if after processing the event may contain animations
           (i.e. when dropping animations this is always false)
 */
static bool _is_event_animated(ASS_Event *event, bool drop_animations) {
  if (event->Effect && event->Effect[0] != '\0') {
    if (!drop_animations)
      return true;
    event->Effect[0] = '\0';
  }

  // Only closed {...}-blocks are parsed by VSFilters and libass
  if (!event->Text)
    return false;
  char *block_start = NULL; // points to opening {
  for (char *p = event->Text; *p != '\0'; p++) {
    switch (*p) {
    case '{':
      // Escaping the opening curly bracket to not start an override block is
      // a VSFilter-incompatible libass extension. When checking for static
      // frame safety (!drop_animations), conservatively inspect any '{' so
      // '\{...}' cannot hide an animated tag.
      if (!block_start &&
          (!drop_animations || p == event->Text || *(p - 1) != '\\'))
        block_start = p;
      break;
    case '}':
      if (block_start && p - block_start > 2 &&
          _is_block_animated(block_start + 1, p - 1, drop_animations))
        return true;
      block_start = NULL;
      break;
    default:
      break;
    }
  }

  return false;
}

static char *copyString(const std::string &str) {
  size_t len = str.size();
  char *result = (char *)malloc(len + 1);
  if (!result)
    return NULL;
  memcpy(result, str.c_str(), len + 1);
  return result;
}

static std::string getPrimaryFallbackFamily(const std::string &fonts) {
  size_t start = 0;

  while (start < fonts.size()) {
    size_t end = fonts.find(',', start);
    if (end == std::string::npos)
      end = fonts.size();

    size_t family_start = fonts.find_first_not_of(" \t\r\n", start);
    if (family_start != std::string::npos && family_start < end) {
      size_t family_end = fonts.find_last_not_of(" \t\r\n", end - 1);
      if (family_end != std::string::npos && family_end >= family_start)
        return fonts.substr(family_start, family_end - family_start + 1);
    }

    if (end == fonts.size())
      break;
    start = end + 1;
  }

  return std::string();
}

#if AKARISUB_HAS_PTHREADS
class PersistentPool {
public:
  // Up to 7 persistent workers + caller thread = 8 total threads. The worker
  // sizes the pthread pool for the number of threads it asks for.
  static constexpr int MAX_WORKERS = 7;
  typedef void (*TaskFn)(void *ctx, unsigned index);

private:
  struct WorkerArg {
    PersistentPool *pool;
    int id;
    uint64_t initialGen;
  };

  pthread_mutex_t m_mutex;
  pthread_cond_t m_workCond;
  pthread_cond_t m_doneCond;
  pthread_t m_threads[MAX_WORKERS];
  WorkerArg m_workerArgs[MAX_WORKERS];
  int m_startedWorkers;
  bool m_shutdown;
  bool m_initialized;
  bool m_inDispatch;

  TaskFn m_taskFn;
  void *m_taskCtx;
  unsigned m_taskCount;
  std::atomic<unsigned> m_nextIndex;
  int m_activeWorkers;
  int m_remainingWorkers;
  uint64_t m_generation;

  static void *workerEntry(void *rawArg) {
    WorkerArg *arg = static_cast<WorkerArg *>(rawArg);
    arg->pool->workerLoop(arg->id, arg->initialGen);
    return NULL;
  }

  void workerLoop(int id, uint64_t seenGen) {
    pthread_mutex_lock(&m_mutex);
    for (;;) {
      while (!m_shutdown && m_generation == seenGen) {
        pthread_cond_wait(&m_workCond, &m_mutex);
      }
      if (m_shutdown)
        break;
      seenGen = m_generation;
      if (id >= m_activeWorkers)
        continue;

      TaskFn fn = m_taskFn;
      void *ctx = m_taskCtx;
      unsigned count = m_taskCount;
      pthread_mutex_unlock(&m_mutex);

      for (;;) {
        unsigned idx = m_nextIndex.fetch_add(1, std::memory_order_relaxed);
        if (idx >= count)
          break;
        fn(ctx, idx);
      }

      pthread_mutex_lock(&m_mutex);
      if (--m_remainingWorkers == 0) {
        pthread_cond_signal(&m_doneCond);
      }
    }
    pthread_mutex_unlock(&m_mutex);
  }

  void ensureWorkersLocked(int neededWorkers) {
    if (neededWorkers > MAX_WORKERS)
      neededWorkers = MAX_WORKERS;
    while (m_startedWorkers < neededWorkers) {
      int id = m_startedWorkers;
      m_workerArgs[id].pool = this;
      m_workerArgs[id].id = id;
      m_workerArgs[id].initialGen = m_generation;
      if (pthread_create(&m_threads[id], NULL, workerEntry, &m_workerArgs[id]) != 0)
        break;
      m_startedWorkers++;
    }
  }

public:
  PersistentPool()
      : m_startedWorkers(0),
        m_shutdown(false),
        m_initialized(false),
        m_inDispatch(false),
        m_taskFn(NULL),
        m_taskCtx(NULL),
        m_taskCount(0),
        m_nextIndex(0),
        m_activeWorkers(0),
        m_remainingWorkers(0),
        m_generation(0) {
    if (pthread_mutex_init(&m_mutex, NULL) != 0)
      return;
    if (pthread_cond_init(&m_workCond, NULL) != 0) {
      pthread_mutex_destroy(&m_mutex);
      return;
    }
    if (pthread_cond_init(&m_doneCond, NULL) != 0) {
      pthread_cond_destroy(&m_workCond);
      pthread_mutex_destroy(&m_mutex);
      return;
    }
    m_initialized = true;
  }

  ~PersistentPool() {
    shutdown();
    if (m_initialized) {
      pthread_cond_destroy(&m_doneCond);
      pthread_cond_destroy(&m_workCond);
      pthread_mutex_destroy(&m_mutex);
      m_initialized = false;
    }
  }

  PersistentPool(const PersistentPool &) = delete;
  PersistentPool &operator=(const PersistentPool &) = delete;

  int dispatch(TaskFn fn, void *ctx, unsigned count, int maxThreads) {
    if (!fn || count == 0)
      return 0;
    if (!m_initialized || m_inDispatch || maxThreads <= 1 || count <= 1) {
      for (unsigned i = 0; i < count; ++i)
        fn(ctx, i);
      return 0;
    }

    int desiredWorkers = maxThreads - 1;
    if (desiredWorkers > MAX_WORKERS)
      desiredWorkers = MAX_WORKERS;
    if (static_cast<unsigned>(desiredWorkers) > count - 1)
      desiredWorkers = static_cast<int>(count - 1);

    pthread_mutex_lock(&m_mutex);
    if (m_shutdown) {
      pthread_mutex_unlock(&m_mutex);
      for (unsigned i = 0; i < count; ++i)
        fn(ctx, i);
      return 0;
    }

    ensureWorkersLocked(desiredWorkers);
    int workersToUse = MIN(m_startedWorkers, desiredWorkers);
    if (workersToUse <= 0) {
      pthread_mutex_unlock(&m_mutex);
      for (unsigned i = 0; i < count; ++i)
        fn(ctx, i);
      return 0;
    }

    m_inDispatch = true;
    m_taskFn = fn;
    m_taskCtx = ctx;
    m_taskCount = count;
    m_nextIndex.store(0, std::memory_order_relaxed);
    m_activeWorkers = workersToUse;
    m_remainingWorkers = workersToUse;
    m_generation++;
    pthread_cond_broadcast(&m_workCond);
    pthread_mutex_unlock(&m_mutex);

    for (;;) {
      unsigned idx = m_nextIndex.fetch_add(1, std::memory_order_relaxed);
      if (idx >= count)
        break;
      fn(ctx, idx);
    }

    pthread_mutex_lock(&m_mutex);
    while (m_remainingWorkers > 0) {
      pthread_cond_wait(&m_doneCond, &m_mutex);
    }
    m_taskFn = NULL;
    m_taskCtx = NULL;
    m_taskCount = 0;
    m_activeWorkers = 0;
    m_inDispatch = false;
    pthread_mutex_unlock(&m_mutex);
    return 0;
  }

  void shutdown() {
    if (!m_initialized)
      return;
    pthread_mutex_lock(&m_mutex);
    while (m_remainingWorkers > 0) {
      pthread_cond_wait(&m_doneCond, &m_mutex);
    }
    int count = m_startedWorkers;
    if (count == 0) {
      pthread_mutex_unlock(&m_mutex);
      return;
    }
    m_shutdown = true;
    pthread_cond_broadcast(&m_workCond);
    pthread_mutex_unlock(&m_mutex);

    for (int i = 0; i < count; ++i) {
      pthread_join(m_threads[i], NULL);
    }

    pthread_mutex_lock(&m_mutex);
    m_startedWorkers = 0;
    m_shutdown = false;
    pthread_mutex_unlock(&m_mutex);
  }
};
#endif

class AkariSub {
private:
  ReusableBuffer m_buffer;
  ReusableBuffer m_blendScratch[MAX_BLEND_STORAGES];
  RenderBlendStorage m_blendParts[MAX_BLEND_STORAGES];
  bool drop_animations;
  bool adaptive_blend_layouts;
  int blend_threads;

  // One region of the blended output, its bands can be rendered in any order.
  struct BlendPart {
    const BoundingBox *rect;
    int x, y, width, height;
    unsigned int *result;
    int storageIndex;
  };

#if AKARISUB_HAS_PTHREADS
  PersistentPool m_pool;

  struct BlendBatch {
    AkariSub *self;
    const BlendPart *parts;
    int partCount;
    ASS_Image *img;
    int bandRows;
    std::atomic<int> nextBand;
    std::atomic<bool> rendered;
  };

  static void blendBatchJobEntry(void *ctx, unsigned index) {
    BlendBatch *batch = static_cast<BlendBatch *>(ctx);
    // One thread that gets its scratch is enough, it renders all bands left
    if (batch->self->renderBlendBands(batch->parts, batch->partCount, batch->img,
                                      batch->bandRows, batch->nextBand, static_cast<int>(index)))
      batch->rendered.store(true, std::memory_order_relaxed);
  }

#ifdef LIBASS_HAS_FRAME_DISPATCH
  static int frameDispatchCallback(void *opaque, ASS_FrameJob job,
                                   void *jobs, unsigned count) {
    AkariSub *self = static_cast<AkariSub *>(opaque);
    if (!self || !job || count == 0)
      return 0;
    if (self->blend_threads <= 1 || count <= 1) {
      for (unsigned i = 0; i < count; ++i)
        job(jobs, i);
      return 0;
    }
    return self->m_pool.dispatch(job, jobs, count, self->blend_threads);
  }
#endif
#endif

  void syncFrameDispatch() {
#if AKARISUB_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
    if (!ass_renderer)
      return;
    if (blend_threads > 1) {
      ass_set_frame_dispatch(ass_renderer, frameDispatchCallback, this);
#ifdef LIBASS_HAS_FRAME_THREADS
      ass_set_frame_threads(ass_renderer, blend_threads);
#endif
    } else {
      ass_set_frame_dispatch(ass_renderer, NULL, NULL);
    }
#endif
  }
  int scanned_events; // next unscanned event index
  ASS_Library *ass_library;
  ASS_Renderer *ass_renderer;
  FT_Library ft_library;
  bool debug;

  int canvas_w;
  int canvas_h;

  const char *defaultFont;
  std::string fallbackFonts; // comma-separated list of fallback font families
  bool useFontconfigProvider;
#ifdef AKARISUB_LAZY_FONT_FILES
  // Fonts that Fontconfig has not been given yet. libass owns the data, and
  // keeps it as long as the library.
  struct FontFile {
    std::string dir;
    const char *data;
    size_t size;
  };
  std::vector<FontFile> pending_font_files;
  bool fontconfig_started = false;

  // libass asks for the files when a glyph or name lookup needs Fontconfig.
  static void writePendingFontFiles(void *opaque) {
    AkariSub *self = static_cast<AkariSub *>(opaque);
    self->fontconfig_started = true;
    for (const FontFile &file : self->pending_font_files) {
      if (!writeFontFile(file.dir.c_str(), file.data, file.size))
        fprintf(stderr, "AkariSub: failed to write font file in %s\n", file.dir.c_str());
    }
    std::vector<FontFile>().swap(self->pending_font_files);
  }
#endif

  EventBlockSummary *event_blocks;
  int event_blocks_capacity;
  int event_blocks_n_events;
  int event_blocks_dirty_from;

  uint8_t *event_animated;
  int event_animated_capacity;
  int event_animated_size;

  bool static_valid;
  long long static_from_ms;
  long long static_until_ms;
  ASS_Image *last_images;
  bool last_images_checked;
  bool last_images_valid;
  bool last_render_from_static_cache;
  long long prune_delay_ms;
#ifdef LIBASS_HAS_FRAME_ATLAS
  const ASS_Atlas *last_atlas;
  ASS_Image *last_atlas_img;
  int last_atlas_max_size;
  int last_atlas_max_pages;
  bool last_atlas_valid;
#endif

  void rebuildEventBlock(int b) {
    const int start_i = b << EVENT_BLOCK_SHIFT;
    const int end_i = MIN(start_i + EVENT_BLOCK_SIZE, track->n_events);
    long long bmin = track->events[start_i].Start;
    long long bmax = eventEndMs(track->events + start_i);
    for (int i = start_i + 1; i < end_i; i++) {
      const ASS_Event *evt = track->events + i;
      const long long s = evt->Start;
      const long long e = eventEndMs(evt);
      if (s < bmin)
        bmin = s;
      if (e > bmax)
        bmax = e;
    }
    event_blocks[b].min_start = bmin;
    event_blocks[b].max_end = bmax;
  }

  bool ensureEventBlocks() {
    if (!track || track->n_events <= 0) {
      event_blocks_n_events = 0;
      event_blocks_dirty_from = 0;
      return true;
    }
    const int n_events = track->n_events;
    if (event_blocks && event_blocks_n_events == n_events &&
        event_blocks_dirty_from >= n_events) {
      return true;
    }

    const int n_blocks =
        (n_events + EVENT_BLOCK_SIZE - 1) >> EVENT_BLOCK_SHIFT;
    if (n_blocks > event_blocks_capacity) {
      int next_cap = event_blocks_capacity > 0 ? event_blocks_capacity * 2 : 64;
      if (next_cap < n_blocks)
        next_cap = n_blocks;
      EventBlockSummary *grown = (EventBlockSummary *)realloc(
          event_blocks,
          static_cast<size_t>(next_cap) * sizeof(EventBlockSummary));
      if (!grown)
        return false;
      event_blocks = grown;
      event_blocks_capacity = next_cap;
    }

    int dirty_from = event_blocks_dirty_from;
    if (event_blocks_n_events < dirty_from)
      dirty_from = event_blocks_n_events;
    if (n_events < dirty_from)
      dirty_from = n_events;
    if (dirty_from < 0)
      dirty_from = 0;

    int start_block = dirty_from >> EVENT_BLOCK_SHIFT;
    if (event_blocks_n_events > 0 && n_events < event_blocks_n_events) {
      int last_block = (n_events - 1) >> EVENT_BLOCK_SHIFT;
      if (last_block < start_block)
        start_block = last_block;
    }

    for (int b = start_block; b < n_blocks; b++) {
      rebuildEventBlock(b);
    }

    event_blocks_n_events = n_events;
    event_blocks_dirty_from = n_events;
    return true;
  }

  bool isEventAnimated(int index) {
    if (!track || index < 0 || index >= track->n_events)
      return false;
    if (index >= event_animated_size) {
      const int needed = track->n_events;
      if (needed > event_animated_capacity) {
        int next_cap =
            event_animated_capacity > 0 ? event_animated_capacity * 2 : 256;
        if (next_cap < needed)
          next_cap = needed;
        uint8_t *grown = (uint8_t *)realloc(
            event_animated, static_cast<size_t>(next_cap));
        if (!grown)
          return _is_event_animated(track->events + index, false);
        event_animated = grown;
        event_animated_capacity = next_cap;
      }
      memset(event_animated + event_animated_size, 0,
             static_cast<size_t>(needed - event_animated_size));
      event_animated_size = needed;
    }
    uint8_t state = event_animated[index];
    if (state == 0) {
      state = _is_event_animated(track->events + index, false) ? 2 : 1;
      event_animated[index] = state;
    }
    return state == 2;
  }

  // Pruning only deletes expired events and compacts survivors left; when
  // every event up to previous_n_events was already scanned, all survivors
  // were already stripped so clamping avoids O(N^2) rescanning.
  void onEventsPruned(int previous_n_events) {
    invalidateAllTrackCaches();
    if (!track) {
      scanned_events = 0;
      return;
    }
    if (scanned_events >= previous_n_events) {
      scanned_events = track->n_events;
    } else {
      scanned_events = 0;
      if (drop_animations)
        scanAnimations(0);
    }
  }

  void updateStaticWindow(long long now_ms, ASS_Image *img) {
    static_valid = false;
    last_images = img;
    if (!track || canvas_w <= 0 || canvas_h <= 0)
      return;

    const int n_events = track->n_events;
    long long from_ms = std::numeric_limits<long long>::min();
    long long until_ms = std::numeric_limits<long long>::max();

    if (n_events > 0) {
      auto scanRange = [&](int start_i, int end_i) -> bool {
        for (int i = start_i; i < end_i; i++) {
          const ASS_Event *evt = track->events + i;
          const long long start = evt->Start;
          const long long end = eventEndMs(evt);
          if (start <= now_ms && now_ms < end) {
            if (isEventAnimated(i))
              return false;
            if (start > from_ms)
              from_ms = start;
            if (end < until_ms)
              until_ms = end;
          } else if (start > now_ms) {
            if (start < until_ms)
              until_ms = start;
          } else if (evt->Duration > 0 && end > from_ms) {
            from_ms = end;
          }
        }
        return true;
      };

      if (ensureEventBlocks()) {
        const int n_blocks =
            (n_events + EVENT_BLOCK_SIZE - 1) >> EVENT_BLOCK_SHIFT;
        for (int b = 0; b < n_blocks; b++) {
          const EventBlockSummary &blk = event_blocks[b];
          if (blk.max_end <= now_ms) {
            if (blk.max_end > from_ms)
              from_ms = blk.max_end;
            continue;
          }
          if (blk.min_start > now_ms) {
            if (blk.min_start < until_ms)
              until_ms = blk.min_start;
            continue;
          }
          const int start_i = b << EVENT_BLOCK_SHIFT;
          const int end_i = MIN(start_i + EVENT_BLOCK_SIZE, n_events);
          if (!scanRange(start_i, end_i))
            return;
        }
      } else if (!scanRange(0, n_events)) {
        return;
      }
    }

    static_from_ms = from_ms;
    static_until_ms = until_ms;
    static_valid = true;
  }

public:
  ASS_Track *track;

  int trackColorSpace = YCBCR_DEFAULT;
  int changed = 0;
  int count = 0;
  int time = 0;
  AkariSub(int canvas_w, int canvas_h, const std::string &df, bool debug) {
    ass_library = NULL;
    ass_renderer = NULL;
    ft_library = nullptr;
    track = NULL;
    this->canvas_w = canvas_w;
    this->canvas_h = canvas_h;
    drop_animations = false;
    adaptive_blend_layouts = true;
    blend_threads = AKARISUB_HAS_PTHREADS ? 4 : 1;
    scanned_events = 0;
    this->debug = debug;
    log_level = debug ? 3 : 1;
    // Disabled until the worker writes fonts into MEMFS (avoids empty fontconfig scan).
    useFontconfigProvider = false;
    event_blocks = NULL;
    event_blocks_capacity = 0;
    event_blocks_n_events = 0;
    event_blocks_dirty_from = 0;
    event_animated = NULL;
    event_animated_capacity = 0;
    event_animated_size = 0;
    static_valid = false;
    static_from_ms = 0;
    static_until_ms = 0;
    last_images = NULL;
    last_images_checked = false;
    last_images_valid = false;
    last_render_from_static_cache = false;
    prune_delay_ms = -1;
#ifdef LIBASS_HAS_FRAME_ATLAS
    last_atlas = NULL;
    last_atlas_img = NULL;
    last_atlas_max_size = 0;
    last_atlas_max_pages = 0;
    last_atlas_valid = false;
#endif
    defaultFont = copyString(df);
    ass_library = ass_library_init();
    if (!ass_library) {
      fprintf(stderr, "AkariSub: ass_library_init failed!\n");
      exit(2);
    }

    ass_set_message_cb(ass_library, msg_callback, NULL);
#ifdef AKARISUB_LAZY_FONT_FILES
    ass_set_memory_fonts_first(ass_library, 1, writePendingFontFiles, this);
#endif

    ass_renderer = ass_renderer_init(ass_library);
    if (!ass_renderer) {
      fprintf(stderr, "AkariSub: ass_renderer_init failed!\n");
      exit(3);
    }
    ass_set_extract_fonts(ass_library, true);
    syncFrameDispatch();

    resizeCanvas(canvas_w, canvas_h, canvas_w, canvas_h);

    reloadFonts();
  }

  ~AkariSub() { quitLibrary(); }

  void invalidateStaticFrame() {
    static_valid = false;
    static_from_ms = 0;
    static_until_ms = 0;
    last_images = NULL;
    last_images_checked = false;
    last_images_valid = false;
    last_render_from_static_cache = false;
#ifdef LIBASS_HAS_FRAME_ATLAS
    last_atlas = NULL;
    last_atlas_img = NULL;
    last_atlas_valid = false;
#endif
  }

  void markEventBlocksDirtyFrom(int index) {
    if (index < 0)
      index = 0;
    if (index < event_blocks_dirty_from)
      event_blocks_dirty_from = index;
  }

  void invalidateAllTrackCaches() {
    invalidateStaticFrame();
    event_blocks_n_events = 0;
    event_blocks_dirty_from = 0;
    event_animated_size = 0;
  }

  void onEventTimingModified(int index) {
    invalidateStaticFrame();
    if (event_blocks && track && event_blocks_n_events == track->n_events &&
        event_blocks_dirty_from >= track->n_events && index >= 0 &&
        index < track->n_events) {
      rebuildEventBlock(index >> EVENT_BLOCK_SHIFT);
    } else {
      markEventBlocksDirtyFrom(index);
    }
  }

  void onEventContentModified(int index) {
    invalidateStaticFrame();
    if (index >= 0 && index < event_animated_size)
      event_animated[index] = 0;
    if (!track || index < 0 || index >= track->n_events)
      return;
    if (drop_animations) {
      _is_event_animated(track->events + index, true);
    } else if (index < scanned_events) {
      scanned_events = index;
    }
  }

  void setDropAnimations(int value) {
    drop_animations = !!value;
    invalidateStaticFrame();
    if (drop_animations) {
      scanAnimations(scanned_events);
      event_animated_size = 0;
    }
  }

  void setAdaptiveBlendLayouts(int value) {
    adaptive_blend_layouts = !!value;
    invalidateStaticFrame();
  }

  void setBlendThreads(int value) {
    if (value < 1)
      value = 1;
#if AKARISUB_HAS_PTHREADS
    constexpr int maxThreads =
        (PersistentPool::MAX_WORKERS + 1) < MAX_BLEND_STORAGES
            ? (PersistentPool::MAX_WORKERS + 1)
            : MAX_BLEND_STORAGES;
    if (value > maxThreads)
      value = maxThreads;
#else
    value = 1;
#endif
    blend_threads = value;
    invalidateStaticFrame();
    if (blend_threads <= 1) {
      for (int i = 1; i < MAX_BLEND_STORAGES; i++) {
        m_blendScratch[i].clear();
      }
    }
    syncFrameDispatch();
  }

  int getBlendThreads() const { return blend_threads; }

  /*
   * \brief Scan events starting at index i for animations
   * and discard animated tags when found.
   * Note that once animated tags were dropped they cannot be restored.
   * Updates the class member scanned_events to last scanned index.
   */
  void scanAnimations(int i) {
    if (!track)
      return;
    for (; i < track->n_events; i++) {
      _is_event_animated(track->events + i, drop_animations);
    }
    scanned_events = i;
  }

  // libass ass_configure_prune deletes events inside ass_render_frame.
  // scanned_events is an index into that array, so it has to be updated when
  // the list shrinks or later appends skip animation stripping.
  ASS_Image *renderFrame(double tm, int *changed_out, int force = 0) {
    if (!track) {
      if (changed_out)
        *changed_out = 0;
      return NULL;
    }
    const long long now_ms = toLibassTimestampMs(tm);
    if (force == 0 && static_valid && now_ms >= static_from_ms &&
        now_ms < static_until_ms) {
      bool pruned = false;
      if (prune_delay_ms >= 0 &&
          now_ms >= std::numeric_limits<long long>::min() + prune_delay_ms) {
        const int prev_n = track->n_events;
        ass_prune_events(track, now_ms - prune_delay_ms);
        if (track->n_events != prev_n) {
          onEventsPruned(prev_n);
          pruned = true;
        }
      }
      if (!pruned) {
        last_render_from_static_cache = true;
        if (changed_out)
          *changed_out = 0;
        return last_images;
      }
    }

    last_render_from_static_cache = false;
    last_images_checked = false;
    last_images_valid = false;
#ifdef LIBASS_HAS_FRAME_ATLAS
    last_atlas = NULL;
    last_atlas_img = NULL;
    last_atlas_valid = false;
#endif
    const int previous_n_events = track->n_events;
    ASS_Image *img =
        ass_render_frame(ass_renderer, track, now_ms, changed_out);
    if (track->n_events < previous_n_events) {
      onEventsPruned(previous_n_events);
    } else if (scanned_events > track->n_events) {
      scanned_events = track->n_events;
    }
    updateStaticWindow(now_ms, img);
    return img;
  }

  // Time in ms until which the last rendered frame stays the same: 0 if it is
  // animated, 1e300 if nothing follows.
  double staticUntil() const {
    if (!static_valid)
      return 0;
    return static_until_ms == std::numeric_limits<long long>::max()
               ? 1e300
               : static_cast<double>(static_until_ms);
  }

  // ass_read_memory copies the buffer internally, so the caller's heap
  // pointer can be passed straight through without intermediate copies.
  void createTrackMem(const char *data, size_t size) {
    removeTrack();
    track = ass_read_memory(ass_library, (char *)data, size, NULL);
    if (!track) {
      fprintf(stderr, "AkariSub: Failed to start a track\n");
      scanned_events = 0;
      return;
    }

    if (drop_animations) {
      scanAnimations(0);
    } else {
      scanned_events = 0;
    }

    trackColorSpace = track->YCbCrMatrix;
  }

  void removeTrack() {
    invalidateAllTrackCaches();
    prune_delay_ms = -1;
    trackColorSpace = YCBCR_DEFAULT;
    changed = 0;
    count = 0;
    if (track != NULL) {
      ass_free_track(track);
      track = NULL;
    }
  }

  void resizeCanvas(int canvas_w, int canvas_h, int video_w, int video_h) {
    invalidateStaticFrame();
    ass_set_storage_size(ass_renderer, video_w, video_h);
    ass_set_frame_size(ass_renderer, canvas_w, canvas_h);
    this->canvas_h = canvas_h;
    this->canvas_w = canvas_w;
  }
  // Shared admission check for every compositor path: bounded image count and
  // total pixels, with overflow-safe arithmetic.
  static bool validateImageList(ASS_Image *img, size_t *outPixels = NULL,
                                size_t *outImages = NULL) {
    size_t pixels = 0;
    size_t images = 0;
    for (ASS_Image *tmp = img; tmp; tmp = tmp->next) {
      if (tmp->w < 0 || tmp->h < 0)
        return false;
      if (tmp->w == 0 || tmp->h == 0)
        continue;
      if (++images > MAX_RENDER_IMAGES)
        return false;
      const size_t width = static_cast<size_t>(tmp->w);
      const size_t height = static_cast<size_t>(tmp->h);
      if (width > std::numeric_limits<size_t>::max() / height)
        return false;
      const size_t imagePixels = width * height;
      if (imagePixels > MAX_RENDER_PIXELS ||
          pixels > MAX_RENDER_PIXELS - imagePixels)
        return false;
      pixels += imagePixels;
    }
    if (outPixels)
      *outPixels = pixels;
    if (outImages)
      *outImages = images;
    return true;
  }
  static bool getBufferSize(ASS_Image *img, size_t *outSize) {
    size_t pixels = 0;
    size_t images = 0;
    if (!validateImageList(img, &pixels, &images))
      return false;
    if (pixels > MAX_RENDER_BUFFER_BYTES / sizeof(uint32_t))
      return false;
    const size_t pixelBytes = pixels * sizeof(uint32_t);
    if (images > (MAX_RENDER_BUFFER_BYTES - pixelBytes) / sizeof(RenderResult))
      return false;
    *outSize = pixelBytes + images * sizeof(RenderResult);
    return true;
  }
  RenderResult *processImages(ASS_Image *img) {
    RenderResult *renderResult = NULL;
    size_t bufferSize = 0;
    if (!getBufferSize(img, &bufferSize)) {
      fprintf(stderr, "AkariSub: render output exceeds safety limit\n");
      return NULL;
    }
    if (bufferSize == 0) {
      return NULL;
    }
    char *rawbuffer = (char *)m_buffer.take(bufferSize);
    if (rawbuffer == NULL) {
      fprintf(stderr, "AkariSub: cannot allocate buffer for rendering\n");
      return NULL;
    }
    for (RenderResult *tmp = renderResult; img; img = img->next) {
      int w = img->w, h = img->h;
      if (w <= 0 || h <= 0)
        continue;

      int opacity = 255 - (img->color & 255);
      if (opacity == 0)
        continue;

      size_t datasize = sizeof(uint32_t) * static_cast<size_t>(w) *
                        static_cast<size_t>(h);
      uint32_t *data = (uint32_t *)rawbuffer;
      decodeBitmap(opacity, data, img, w, h);
      RenderResult *result = (RenderResult *)(rawbuffer + datasize);
      result->w = w;
      result->h = h;
      result->x = img->dst_x;
      result->y = img->dst_y;
      result->image = (size_t)data;
      result->next = NULL;

      if (tmp) {
        tmp->next = result;
      } else {
        renderResult = result;
      }
      tmp = result;

      rawbuffer += datasize + sizeof(RenderResult);
      ++count;
    }
    return renderResult;
  }

  void decodeBitmap(int opacity, uint32_t *out, ASS_Image *img, int w, int h) {
    const uint32_t color = ((img->color << 8) & 0xff0000) |
                           ((img->color >> 8) & 0xff00) |
                           ((img->color >> 24) & 0xff);
    const uint8_t *bitmap = img->bitmap;
    const int stride = img->stride;
    const uint32_t op = static_cast<uint32_t>(opacity);

#ifdef __wasm_simd128__
    const v128_t v_zero = wasm_i32x4_splat(0);
    const v128_t v_opacity = wasm_i16x8_splat(static_cast<int16_t>(opacity));
    const v128_t v_128 = wasm_i16x8_splat(128);
    const v128_t v_color = wasm_i32x4_splat(static_cast<int32_t>(color));
#endif

    for (int y = 0; y < h; ++y) {
      const uint8_t *row = bitmap + y * stride;
      uint32_t *out_row = out + y * w;
      int x = 0;

#ifdef __wasm_simd128__
      for (; x + 16 <= w; x += 16) {
        v128_t m16 = wasm_v128_load(row + x);
        if (!wasm_v128_any_true(m16)) {
          wasm_v128_store(out_row + x, v_zero);
          wasm_v128_store(out_row + x + 4, v_zero);
          wasm_v128_store(out_row + x + 8, v_zero);
          wasm_v128_store(out_row + x + 12, v_zero);
          continue;
        }

        // Exact u16x8 division by 255 with rounding:
        // t = m * opacity + 128; a = (t + (t >> 8)) >> 8 (max 65407 <= 65535,
        // 0 diffs against (m * opacity + 127) / 255 across all 65,536 pairs).
        v128_t m_lo = wasm_u16x8_extend_low_u8x16(m16);
        v128_t m_hi = wasm_u16x8_extend_high_u8x16(m16);

        v128_t t_lo = wasm_i16x8_add(wasm_i16x8_mul(m_lo, v_opacity), v_128);
        v128_t a_lo =
            wasm_u16x8_shr(wasm_i16x8_add(t_lo, wasm_u16x8_shr(t_lo, 8)), 8);

        v128_t t_hi = wasm_i16x8_add(wasm_i16x8_mul(m_hi, v_opacity), v_128);
        v128_t a_hi =
            wasm_u16x8_shr(wasm_i16x8_add(t_hi, wasm_u16x8_shr(t_hi, 8)), 8);

        v128_t a16 = wasm_u8x16_narrow_i16x8(a_lo, a_hi);
        v128_t p0 = wasm_i8x16_shuffle(v_color, a16, 0, 1, 2, 16, 0, 1, 2, 17,
                                       0, 1, 2, 18, 0, 1, 2, 19);
        v128_t p1 = wasm_i8x16_shuffle(v_color, a16, 0, 1, 2, 20, 0, 1, 2, 21,
                                       0, 1, 2, 22, 0, 1, 2, 23);
        v128_t p2 = wasm_i8x16_shuffle(v_color, a16, 0, 1, 2, 24, 0, 1, 2, 25,
                                       0, 1, 2, 26, 0, 1, 2, 27);
        v128_t p3 = wasm_i8x16_shuffle(v_color, a16, 0, 1, 2, 28, 0, 1, 2, 29,
                                       0, 1, 2, 30, 0, 1, 2, 31);

        if (!wasm_i8x16_all_true(m16)) {
          v128_t nz16 = wasm_i8x16_ne(m16, v_zero);
          p0 = wasm_v128_and(p0, wasm_i8x16_shuffle(nz16, nz16, 0, 0, 0, 0,
                                                    1, 1, 1, 1, 2, 2, 2, 2,
                                                    3, 3, 3, 3));
          p1 = wasm_v128_and(p1, wasm_i8x16_shuffle(nz16, nz16, 4, 4, 4, 4,
                                                    5, 5, 5, 5, 6, 6, 6, 6,
                                                    7, 7, 7, 7));
          p2 = wasm_v128_and(p2, wasm_i8x16_shuffle(nz16, nz16, 8, 8, 8, 8,
                                                    9, 9, 9, 9, 10, 10, 10, 10,
                                                    11, 11, 11, 11));
          p3 = wasm_v128_and(p3, wasm_i8x16_shuffle(nz16, nz16, 12, 12, 12, 12,
                                                    13, 13, 13, 13, 14, 14, 14,
                                                    14, 15, 15, 15, 15));
        }

        wasm_v128_store(out_row + x, p0);
        wasm_v128_store(out_row + x + 4, p1);
        wasm_v128_store(out_row + x + 8, p2);
        wasm_v128_store(out_row + x + 12, p3);
      }
#endif

      for (; x < w; ++x) {
        const uint32_t m = row[x];
        if (m == 0) {
          out_row[x] = 0;
        } else {
          const uint32_t t = m * op + 128u;
          const uint32_t a = (t + (t >> 8)) >> 8;
          out_row[x] = (a << 24) | color;
        }
      }
    }
  }

  RenderResult *renderImage(double tm, int force) {
    time = 0;
    count = 0;

    ASS_Image *imgs = renderFrame(tm, &changed, force);
    if (imgs == NULL || (changed == 0 && !force))
      return NULL;

    if (debug)
      time = emscripten_get_now();

    // Too many pixels for one RGBA buffer per image: blend them together, which
    // only needs memory for the canvas.
    size_t bufferSize;
    if (!getBufferSize(imgs, &bufferSize))
      return blendImages(imgs);
    return processImages(imgs);
  }

  // Renders the frame for the raw GPU paths and always returns the current
  // image list, also when libass reports it unchanged.
  ASS_Image *renderRawFrame(double tm, int force = 0) {
    time = 0;
    count = 0;

    ASS_Image *imgs = renderFrame(tm, &changed, force);
    if (debug)
      time = emscripten_get_now();
    return imgs;
  }

  bool validateCachedImageList(ASS_Image *img) {
    if (last_render_from_static_cache && last_images_checked &&
        img == last_images) {
      return last_images_valid;
    }
    const bool valid = validateImageList(img);
    if (img == last_images) {
      last_images_checked = true;
      last_images_valid = valid;
    }
    return valid;
  }

#ifdef LIBASS_HAS_FRAME_ATLAS
  // padding 0: the WebGL2 shader reads masks with texelFetch, so no texel
  // ever samples a neighbouring image.
  const ASS_Atlas *packAtlas(ASS_Image *imgs, int max_size, int max_pages,
                             bool *reused_cached = NULL) {
    if (reused_cached)
      *reused_cached = false;
    if (last_render_from_static_cache && last_atlas_valid && last_atlas &&
        last_atlas_img == imgs && last_atlas_max_size == max_size &&
        last_atlas_max_pages == max_pages) {
      if (reused_cached)
        *reused_cached = true;
      return last_atlas;
    }
    const ASS_Atlas *atlas =
        ass_frame_pack_atlas(ass_renderer, imgs, max_size, 0, max_pages);
    if (atlas) {
      last_atlas = atlas;
      last_atlas_img = imgs;
      last_atlas_max_size = max_size;
      last_atlas_max_pages = max_pages;
      last_atlas_valid = true;
    } else {
      last_atlas = NULL;
      last_atlas_img = NULL;
      last_atlas_valid = false;
    }
    return atlas;
  }

  void resetAtlas() {
    last_atlas = NULL;
    last_atlas_img = NULL;
    last_atlas_valid = false;
    ass_frame_atlas_reset(ass_renderer);
  }
#endif

  void quitLibrary() {
    removeTrack();
    if (ass_renderer) {
#if AKARISUB_HAS_PTHREADS && defined(LIBASS_HAS_FRAME_DISPATCH)
      ass_set_frame_dispatch(ass_renderer, NULL, NULL);
#endif
      ass_renderer_done(ass_renderer);
      ass_renderer = NULL;
    }
    if (ass_library) {
      ass_library_done(ass_library);
      ass_library = NULL;
    }
    if (ft_library) {
      FT_Done_FreeType(ft_library);
      ft_library = nullptr;
    }
#if AKARISUB_HAS_PTHREADS
    m_pool.shutdown();
#endif
    m_buffer.clear();
    for (int i = 0; i < MAX_BLEND_STORAGES; i++) {
      m_blendScratch[i].clear();
      m_blendParts[i].buf.clear();
    }
    free(event_blocks);
    event_blocks = NULL;
    event_blocks_capacity = 0;
    event_blocks_n_events = 0;
    event_blocks_dirty_from = 0;
    free(event_animated);
    event_animated = NULL;
    event_animated_capacity = 0;
    event_animated_size = 0;
    free((void *)defaultFont);
    defaultFont = NULL;
  }

  void setDefaultFont(const std::string &name) {
    free((void *)defaultFont);
    defaultFont = copyString(name);
    reloadFonts();
  }

  // Comma-separated list; first is primary, rest are fontconfig fallbacks.
  void setFallbackFonts(const std::string &fonts) {
    fallbackFonts = fonts;
    reloadFonts();
  }

  void setUseFontconfigProvider(int enabled) {
    bool next = !!enabled;
    invalidateStaticFrame();
    if (useFontconfigProvider == next)
      return;
    useFontconfigProvider = next;
    reloadFonts();
  }

  void reloadFonts() {
    invalidateStaticFrame();
    // libass expects a single fallback family here. Passing a comma-separated
    // list makes fontconfig treat the whole string as the default family and
    // can skew glyph metrics when no requested font matches.
    std::string fontFamilyStorage = getPrimaryFallbackFamily(fallbackFonts);
    const char *fontFamily = fontFamilyStorage.empty() ? defaultFont : fontFamilyStorage.c_str();
    if (useFontconfigProvider) {
      ass_set_fonts(ass_renderer, NULL, fontFamily, ASS_FONTPROVIDER_FONTCONFIG, "/assets/fonts.conf", 1);
    } else {
      ass_set_fonts(ass_renderer, NULL, fontFamily, ASS_FONTPROVIDER_NONE, NULL, 1);
    }
  }

  // Returns retained byte size (> 0) on admission, or 0 on rejection/failure.
  // Takes ownership of `data` on every path (accepted or rejected).
  int addFont(const std::string &name, int data, unsigned long data_size,
              bool require_dir = false, const char *dir_path = nullptr,
              unsigned long max_retained_bytes = 0) {
    char *raw_data = reinterpret_cast<char *>(static_cast<uintptr_t>(data));
    if (!ass_library || !raw_data || data_size == 0 ||
        data_size > static_cast<unsigned long>(std::numeric_limits<int>::max())) {
      free(raw_data);
      return 0;
    }
    if (max_retained_bytes > 0 && data_size > max_retained_bytes) {
      free(raw_data);
      return 0;
    }
    if (require_dir && !isSafeFontDirPath(dir_path)) {
      free(raw_data);
      return 0;
    }

    if (!ft_library && FT_Init_FreeType(&ft_library) != 0) {
      ft_library = nullptr;
      free(raw_data);
      return 0;
    }

    FT_Face face = nullptr;
    if (FT_New_Memory_Face(ft_library,
                           reinterpret_cast<const FT_Byte *>(raw_data),
                           static_cast<FT_Long>(data_size), 0, &face) != 0) {
      if (face)
        FT_Done_Face(face);
      free(raw_data);
      return 0;
    }

    char *embedded_data = raw_data;
    size_t embedded_size = static_cast<size_t>(data_size);

    // Single-face WOFF2 fonts are already Brotli-decompressed into an
    // in-memory SFNT stream by FreeType during validation. Retain that SFNT
    // when it fits within MAX_ADMITTED_SFNT_BYTES, MAX_WOFF2_EXPANSION_RATIO,
    // and the caller's remaining memory budget so reloadFonts(), Fontconfig,
    // and ass_face_open() skip repeated Brotli decompression. Multi-face
    // WOFF2 collections and oversized expansions fall back to the compressed
    // input buffer.
    size_t sfnt_cap = MAX_ADMITTED_SFNT_BYTES;
    if (max_retained_bytes > 0 &&
        static_cast<size_t>(max_retained_bytes) < sfnt_cap) {
      sfnt_cap = static_cast<size_t>(max_retained_bytes);
    }
    if (face->num_faces == 1 && face->stream && face->stream->base &&
        face->stream->base != reinterpret_cast<const unsigned char *>(raw_data) &&
        face->stream->size > 0 && face->stream->size <= sfnt_cap &&
        embedded_size <= std::numeric_limits<size_t>::max() / MAX_WOFF2_EXPANSION_RATIO &&
        face->stream->size <= embedded_size * MAX_WOFF2_EXPANSION_RATIO) {
      char *sfnt = static_cast<char *>(malloc(face->stream->size));
      if (sfnt) {
        memcpy(sfnt, face->stream->base, face->stream->size);
        embedded_data = sfnt;
        embedded_size = face->stream->size;
      }
    }
    FT_Done_Face(face);

    if (embedded_data != raw_data)
      free(raw_data);

    if (require_dir) {
#ifdef AKARISUB_LAZY_FONT_FILES
      if (!fontconfig_started) {
        bool created_dir;
        if (!makeFontDir(dir_path, &created_dir)) {
          free(embedded_data);
          return 0;
        }
        pending_font_files.push_back({dir_path, embedded_data, embedded_size});
      } else
#endif
      if (!writeFontFile(dir_path, embedded_data, embedded_size)) {
        free(embedded_data);
        return 0;
      }
    }

    invalidateStaticFrame();
#ifdef LIBASS_HAS_ADD_FONT_REF
    ass_add_font_ref(ass_library, name.c_str(), embedded_data, embedded_size,
                     releaseFontData, embedded_data);
#else
    ass_add_font(ass_library, name.c_str(), embedded_data,
                 static_cast<int>(embedded_size));
    free(embedded_data);
#endif
    return static_cast<int>(embedded_size);
  }

  bool ensureTrack() {
    if (track)
      return true;
    invalidateAllTrackCaches();
    prune_delay_ms = -1;
    track = ass_new_track(ass_library);
    if (!track) {
      fprintf(stderr, "AkariSub: Failed to allocate a track\n");
      scanned_events = 0;
      trackColorSpace = YCBCR_DEFAULT;
      return false;
    }
    scanned_events = 0;
    trackColorSpace = track->YCbCrMatrix;
    return true;
  }

  void afterProcessTrack(int previous_n_events) {
    if (!track)
      return;
    invalidateStaticFrame();
    if (track->n_events < previous_n_events) {
      invalidateAllTrackCaches();
    } else if (track->n_events > previous_n_events) {
      markEventBlocksDirtyFrom(previous_n_events);
    }
    if (drop_animations)
      scanAnimations(scanned_events);
    trackColorSpace = track->YCbCrMatrix;
  }

  void newTrack() {
    removeTrack();
    ensureTrack();
  }

  void processCodecPrivate(const char *data, int size) {
    if (!ensureTrack() || !data || size <= 0)
      return;
    const int previous_n_events = track->n_events;
    ass_process_codec_private(track, data, size);
    afterProcessTrack(previous_n_events);
  }

  void processData(const char *data, int size) {
    if (!ensureTrack() || !data || size <= 0)
      return;
    const int previous_n_events = track->n_events;
    ass_process_data(track, data, size);
    afterProcessTrack(previous_n_events);
  }

  void processChunk(const char *data, int size, double timecode_ms, double duration_ms) {
    if (!ensureTrack() || !data || size <= 0)
      return;
    const int previous_n_events = track->n_events;
    ass_process_chunk(track, data, size, static_cast<long long>(timecode_ms),
                      static_cast<long long>(duration_ms));
    afterProcessTrack(previous_n_events);
  }

  void flushEvents() {
    if (!track)
      return;
    invalidateAllTrackCaches();
    ass_flush_events(track);
    scanned_events = 0;
  }

  void pruneEvents(double deadline_ms) {
    if (!track)
      return;
    const int previous_n_events = track->n_events;
    ass_prune_events(track, static_cast<long long>(deadline_ms));
    if (track->n_events != previous_n_events) {
      onEventsPruned(previous_n_events);
    } else if (scanned_events > track->n_events) {
      scanned_events = track->n_events;
    }
  }

  void configurePrune(double delay_ms) {
    if (!ensureTrack())
      return;
    prune_delay_ms = static_cast<long long>(delay_ms);
    invalidateStaticFrame();
    ass_configure_prune(track, prune_delay_ms);
  }

  void setCheckReadOrder(int check) {
    if (!ensureTrack())
      return;
    invalidateStaticFrame();
    ass_set_check_readorder(track, check);
  }

  int getEventCount() const { return track ? track->n_events : 0; }

  int allocEvent() {
    if (!ensureTrack())
      return -1;
    const int previous_n_events = track->n_events;
    const int eid = ass_alloc_event(track);
    if (eid >= 0) {
      invalidateStaticFrame();
      markEventBlocksDirtyFrom(previous_n_events);
    }
    return eid;
  }

  void removeEvent(int eid) {
    if (!track || eid < 0 || eid >= track->n_events) {
      return;
    }

    invalidateStaticFrame();
    markEventBlocksDirtyFrom(eid);
    if (eid < event_animated_size)
      event_animated_size = eid;

    ass_free_event(track, eid);
    if (eid + 1 < track->n_events) {
      memmove(&track->events[eid], &track->events[eid + 1],
              (track->n_events - eid - 1) * sizeof(ASS_Event));
    }
    memset(&track->events[track->n_events - 1], 0, sizeof(ASS_Event));
    track->n_events--;
    if (eid < scanned_events)
      scanned_events--;
    if (scanned_events > track->n_events)
      scanned_events = track->n_events;
  }

  int getStyleCount() const { return track ? track->n_styles : 0; }

  int allocStyle() {
    if (!ensureTrack())
      return -1;
    invalidateStaticFrame();
    int sid = ass_alloc_style(track);
    if (sid >= 0) {
      // ass_types.h requires Name and FontName to be non-NULL freeable strings.
      track->styles[sid].Name = copyString("");
      track->styles[sid].FontName = copyString("");
    }
    return sid;
  }

  void removeStyle(int sid) {
    if (!track || sid < 0 || sid >= track->n_styles) {
      return;
    }

    invalidateStaticFrame();
    ass_free_style(track, sid);
    if (sid + 1 < track->n_styles) {
      memmove(&track->styles[sid], &track->styles[sid + 1],
              (track->n_styles - sid - 1) * sizeof(ASS_Style));
    }
    memset(&track->styles[track->n_styles - 1], 0, sizeof(ASS_Style));
    track->n_styles--;

    if (track->default_style > sid) {
      track->default_style--;
    } else if (track->default_style == sid) {
      track->default_style = 0;
    }
    if (track->default_style < 0 || track->default_style >= track->n_styles) {
      track->default_style = 0;
    }

    const int fallback_style = track->n_styles > 0 ? track->default_style : -1;
    for (int i = 0; i < track->n_events; i++) {
      if (track->events[i].Style > sid) {
        track->events[i].Style--;
      } else if (track->events[i].Style == sid) {
        track->events[i].Style = fallback_style;
      }
    }
#ifdef LIBASS_HAS_TRACK_SPLICE_EVENTS
    ass_track_reset_layout_state(track);
#endif
  }

  void setMemoryLimits(int glyph_limit, int bitmap_cache_limit) {
    invalidateStaticFrame();
    if (log_level >= 3) {
      printf("AkariSub: setting total libass memory limits to: glyph=%d MiB, "
             "bitmap cache=%d MiB\n",
             glyph_limit, bitmap_cache_limit);
    }
    ass_set_cache_limits(ass_renderer, glyph_limit, bitmap_cache_limit);
  }

  RenderResult *renderBlend(double tm, int force) {
    time = 0;
    count = 0;

    ASS_Image *img = renderFrame(tm, &changed, force);
    if (img == NULL || (changed == 0 && !force))
      return NULL;
    return blendImages(img);
  }

  RenderResult *blendImages(ASS_Image *img) {
    size_t maskPixels = 0;
    if (!validateImageList(img, &maskPixels)) {
      fprintf(stderr, "AkariSub: render output exceeds safety limit\n");
      return NULL;
    }

    if (debug)
      time = emscripten_get_now();
    for (int i = 0; i < MAX_BLEND_STORAGES; i++) {
      m_blendParts[i].taken = false;
    }

    // Try a small set of output-equivalent partition layouts and pick the one
    // with the lowest estimated blend/upload cost for this frame. This keeps
    // animated/karaoke frames from using overly large regions while letting
    // sparse vector/blur frames collapse into fewer, cheaper planes.
    struct BlendLayout {
      int grid_x;
      int grid_y;
    };
    const BlendLayout layouts[] = {{1, 2}, {2, 2}, {2, 1}, {1, 4}, {4, 1},
                                   {2, 4}, {4, 2}, {4, 4}, {1, 1}};
    constexpr int LAYOUT_COUNT = sizeof(layouts) / sizeof(layouts[0]);
    const size_t PLANE_OVERHEAD_PIXELS = 4096;
    BoundingBox layoutBoxes[LAYOUT_COUNT][MAX_BLEND_STORAGES];
    int bestLayout = -1;
    size_t bestCost = (size_t)-1;

    const int layoutLimit = adaptive_blend_layouts ? LAYOUT_COUNT : 1;
    for (int layoutIndex = 0; layoutIndex < layoutLimit; ++layoutIndex) {
      const int grid_x = layouts[layoutIndex].grid_x;
      const int grid_y = layouts[layoutIndex].grid_y;
      const int boxCount = grid_x * grid_y;
      BoundingBox *candidate = layoutBoxes[layoutIndex];

      for (ASS_Image *cur = img; cur != NULL; cur = cur->next) {
        if (cur->w == 0 || cur->h == 0)
          continue;
        int middle_x = cur->dst_x + (cur->w >> 1);
        int middle_y = cur->dst_y + (cur->h >> 1);
        int cell_x = canvas_w > 0 ? (middle_x * grid_x) / canvas_w : 0;
        int cell_y = canvas_h > 0 ? (middle_y * grid_y) / canvas_h : 0;
        if (cell_x < 0)
          cell_x = 0;
        else if (cell_x >= grid_x)
          cell_x = grid_x - 1;
        if (cell_y < 0)
          cell_y = 0;
        else if (cell_y >= grid_y)
          cell_y = grid_y - 1;
        int index = cell_y * grid_x + cell_x;
        candidate[index].add(cur->dst_x, cur->dst_y, cur->w, cur->h);
      }

      for (;;) {
        bool merged = false;
        for (int box1 = 0; box1 < boxCount - 1; box1++) {
          if (candidate[box1].empty())
            continue;
          for (int box2 = box1 + 1; box2 < boxCount; box2++) {
            if (candidate[box2].empty())
              continue;
            if (candidate[box1].tryMerge(candidate[box2])) {
              candidate[box2].clear();
              merged = true;
            }
          }
        }
        if (!merged)
          break;
      }

      size_t cost = 0;
      int parts = 0;
      for (int box = 0; box < boxCount; box++) {
        if (candidate[box].empty())
          continue;
        int min_x = MAX(candidate[box].min_x, 0);
        int min_y = MAX(candidate[box].min_y, 0);
        int max_x = MIN(candidate[box].max_x, canvas_w - 1);
        int max_y = MIN(candidate[box].max_y, canvas_h - 1);
        int w = max_x - min_x + 1;
        int h = max_y - min_y + 1;
        if (w <= 0 || h <= 0)
          continue;
        cost += (size_t)w * (size_t)h;
        parts++;
      }
      if (parts == 0)
        continue;
      cost += (size_t)parts * PLANE_OVERHEAD_PIXELS;
      if (bestLayout < 0 || cost < bestCost) {
        bestLayout = layoutIndex;
        bestCost = cost;
      }
    }

    BoundingBox boxes[MAX_BLEND_STORAGES];
    if (bestLayout >= 0) {
      const int boxCount = layouts[bestLayout].grid_x * layouts[bestLayout].grid_y;
      for (int i = 0; i < boxCount; ++i)
        boxes[i] = layoutBoxes[bestLayout][i];
    }

    int jobBoxes[MAX_BLEND_STORAGES];
    int jobCount = 0;
    size_t blendPixels = 0;
    for (int box = 0; box < MAX_BLEND_STORAGES; box++) {
      if (boxes[box].empty())
        continue;
      const int w = MIN(boxes[box].max_x, canvas_w - 1) - MAX(boxes[box].min_x, 0) + 1;
      const int h = MIN(boxes[box].max_y, canvas_h - 1) - MAX(boxes[box].min_y, 0) + 1;
      if (w > 0 && h > 0) {
        const size_t partPixels = static_cast<size_t>(w) * static_cast<size_t>(h);
        if (partPixels > MAX_BLEND_PART_PIXELS ||
            blendPixels > MAX_BLEND_PIXELS - partPixels) {
          fprintf(stderr, "AkariSub: blend output exceeds safety limit\n");
          return NULL;
        }
        blendPixels += partPixels;
      }
      jobBoxes[jobCount++] = box;
    }

    BlendPart parts[MAX_BLEND_STORAGES];
    int partCount = 0;
    int rowCount = 0;
    for (int i = 0; i < jobCount; i++) {
      if (!prepareBlendPart(boxes[jobBoxes[i]], jobBoxes[i], &parts[partCount]))
        continue;
      rowCount += parts[partCount].height;
      partCount++;
    }

    bool blended;
#if AKARISUB_HAS_PTHREADS
    if (blend_threads > 1 && (blendPixels >= MIN_PARALLEL_BLEND_PIXELS ||
                              maskPixels >= MIN_PARALLEL_MASK_PIXELS)) {
      const int bandRows = MAX(MIN_BLEND_BAND_ROWS,
          MIN(BLEND_BAND_ROWS, rowCount / (blend_threads * BLEND_BANDS_PER_THREAD)));
      int bandCount = 0;
      for (int i = 0; i < partCount; i++)
        bandCount += (parts[i].height + bandRows - 1) / bandRows;
      BlendBatch batch = {this, parts, partCount, img, bandRows, {0}, {false}};
      m_pool.dispatch(blendBatchJobEntry, &batch,
                      static_cast<unsigned>(MIN(bandCount, blend_threads)),
                      blend_threads);
      blended = batch.rendered.load(std::memory_order_relaxed);
    } else
#endif
    {
      std::atomic<int> nextBand(0);
      blended = renderBlendBands(parts, partCount, img, BLEND_BAND_ROWS, nextBand, 0);
    }
    if (!blended) {
      fprintf(stderr, "AkariSub: cannot allocate buffer for blending\n");
      return NULL;
    }

    RenderResult *renderResult = NULL;
    for (int i = partCount - 1; i >= 0; i--) {
      RenderResult *part = &m_blendParts[parts[i].storageIndex].next;
      part->next = renderResult;
      renderResult = part;
      ++count;
    }

    return renderResult;
  }

  bool prepareBlendPart(const BoundingBox &rect, int storageIndex, BlendPart *part) {
    const int min_x = MAX(rect.min_x, 0);
    const int min_y = MAX(rect.min_y, 0);
    const int width = MIN(rect.max_x, canvas_w - 1) - min_x + 1;
    const int height = MIN(rect.max_y, canvas_h - 1) - min_y + 1;
    if (width <= 0 || height <= 0)
      return false;

    const size_t part_pixels = static_cast<size_t>(width) * static_cast<size_t>(height);
    if (part_pixels > MAX_BLEND_PART_PIXELS)
      return false;
    RenderBlendStorage *storage =
        storageIndex >= 0 && storageIndex < MAX_BLEND_STORAGES
            ? &m_blendParts[storageIndex]
            : NULL;
    if (storage == NULL || storage->taken) {
      printf("AkariSub: cannot get a buffer for rendering part!\n");
      return false;
    }

    unsigned int *result = (unsigned int *)storage->buf.take(sizeof(unsigned int) * part_pixels);
    if (result == NULL) {
      printf("AkariSub: cannot make a buffer for rendering part!\n");
      return false;
    }
    storage->taken = true;
    storage->next.x = min_x;
    storage->next.y = min_y;
    storage->next.w = width;
    storage->next.h = height;
    storage->next.image = (size_t)result;
    storage->next.next = NULL;

    *part = {&rect, min_x, min_y, width, height, result, storageIndex};
    return true;
  }

  // Render bands of the parts until nextBand runs out. Threads call this at the
  // same time, each with its own scratchIndex.
  bool renderBlendBands(const BlendPart *parts, int partCount, ASS_Image *img,
                        int bandRows, std::atomic<int> &nextBand, int scratchIndex) {
    int maxWidth = 0;
    for (int i = 0; i < partCount; i++)
      maxWidth = MAX(maxWidth, parts[i].width);
    uint16_t *buf = (uint16_t *)m_blendScratch[scratchIndex].takeZeroed(
        static_cast<size_t>(maxWidth) * bandRows * 4 * sizeof(uint16_t));
    if (buf == NULL)
      return false;

    for (int i = 0, first = 0, band = nextBand.fetch_add(1, std::memory_order_relaxed);
         i < partCount; i++) {
      const int bands = (parts[i].height + bandRows - 1) / bandRows;
      for (; band < first + bands; band = nextBand.fetch_add(1, std::memory_order_relaxed))
        renderBlendBand(parts[i], img, (band - first) * bandRows, bandRows, buf);
      first += bands;
    }
    return true;
  }

  // Blending uses premultiplied RGBA with 16 bits per channel, where BLEND_ONE
  // stands for 1. That is 7 bits more than the output has, so rounding does not
  // show even with hundreds of layers, and a vector holds two pixels.
  static constexpr int BLEND_ONE = 32767;

  static inline int toBlendUnit(int value) {
    return (value << 7) + (value >> 1);
  }

  struct BlendColor {
    v128_t rgba;      // as in the buffer, of two pixels
    v128_t alpha;
    bool opaque;

    explicit BlendColor(uint32_t color) {
      const int a = 255 - (color & 0xFF);
      const int r = toBlendUnit(color >> 24), g = toBlendUnit((color >> 16) & 0xFF),
                b = toBlendUnit((color >> 8) & 0xFF);
      rgba = wasm_i16x8_make(r, g, b, BLEND_ONE, r, g, b, BLEND_ONE);
      alpha = wasm_i16x8_splat(toBlendUnit(a));
      opaque = a == 255;
    }
  };

  // Two pixels; mask has the value of each in all of its four lanes.
  static inline v128_t blendPixels2(v128_t dst, v128_t mask, const BlendColor &color) {
    v128_t alpha = wasm_i16x8_add(wasm_i16x8_shl(mask, 7), wasm_u16x8_shr(mask, 1));
    if (!color.opaque)
      alpha = wasm_i16x8_q15mulr_sat(alpha, color.alpha);
    // Subtracting leaves pixels with an empty mask exactly as they are
    return wasm_i16x8_add_sat(wasm_i16x8_sub(dst, wasm_i16x8_q15mulr_sat(dst, alpha)),
                              wasm_i16x8_q15mulr_sat(alpha, color.rgba));
  }

  static inline void blendMaskRow(uint16_t *dst, const unsigned char *mask, int width,
                                  const BlendColor &color) {
    int x = 0;
    while (x + 4 <= width) {
      uint32_t mask4;
      memcpy(&mask4, mask + x, sizeof(mask4));
      if (mask4 == 0) {
        x += 4;
        while (x + 16 <= width && !wasm_v128_any_true(wasm_v128_load(mask + x)))
          x += 16;
        continue;
      }
      uint16_t *px = dst + (static_cast<size_t>(x) << 2);
      if (mask4 == 0xFFFFFFFF && color.opaque) {
        wasm_v128_store(px, color.rgba);
        wasm_v128_store(px + 8, color.rgba);
      } else {
        const v128_t m = wasm_i32x4_splat(static_cast<int>(mask4));
        const v128_t zero = wasm_i8x16_const_splat(0);
        const v128_t low = wasm_i8x16_shuffle(m, zero, 0, 16, 0, 16, 0, 16, 0, 16,
                                              1, 16, 1, 16, 1, 16, 1, 16);
        const v128_t high = wasm_i8x16_shuffle(m, zero, 2, 16, 2, 16, 2, 16, 2, 16,
                                               3, 16, 3, 16, 3, 16, 3, 16);
        wasm_v128_store(px, blendPixels2(wasm_v128_load(px), low, color));
        wasm_v128_store(px + 8, blendPixels2(wasm_v128_load(px + 8), high, color));
      }
      x += 4;
    }
    for (; x < width; x++) {
      if (mask[x] == 0)
        continue;
      uint16_t *px = dst + (static_cast<size_t>(x) << 2);
      wasm_v128_store64_lane(
          px, blendPixels2(wasm_v128_load64_zero(px), wasm_i16x8_splat(mask[x]), color), 0);
    }
  }

  // One pixel with straight alpha and 8 bits per channel
  static inline uint32_t finishBlendPixel(v128_t px) {
    const int alpha = wasm_u16x8_extract_lane(px, 3);
    // Keep every contribution that rounds to a visible alpha. A higher cutoff
    // truncates the low-coverage edge of libass blur masks.
    if (alpha * 255 * 2 < BLEND_ONE)
      return 0;
    const float scale = 255.0f / alpha;
    v128_t v = wasm_f32x4_mul(wasm_f32x4_convert_i32x4(wasm_u32x4_extend_low_u16x8(px)),
                              wasm_f32x4_make(scale, scale, scale, 255.0f / BLEND_ONE));
    v = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_add(v, wasm_f32x4_const_splat(0.5f)));
    v = wasm_i16x8_narrow_i32x4(v, v);
    return static_cast<uint32_t>(wasm_i32x4_extract_lane(wasm_u8x16_narrow_i16x8(v, v), 0));
  }

  // Convert a row of the scratch for output, and set it back to zero.
  static inline void finishBlendRow(unsigned int *out, uint16_t *buf, int width) {
    const v128_t zero = wasm_i8x16_const_splat(0);
    int x = 0;
    for (; x + 4 <= width; x += 4) {
      uint16_t *px = buf + (static_cast<size_t>(x) << 2);
      const v128_t low = wasm_v128_load(px), high = wasm_v128_load(px + 8);
      if (!wasm_v128_any_true(wasm_v128_or(low, high))) {
        wasm_v128_store(out + x, zero);
        continue;
      }
      if (wasm_u16x8_extract_lane(low, 3) >= BLEND_ONE - 2 &&
          wasm_u16x8_extract_lane(low, 7) >= BLEND_ONE - 2 &&
          wasm_u16x8_extract_lane(high, 3) >= BLEND_ONE - 2 &&
          wasm_u16x8_extract_lane(high, 7) >= BLEND_ONE - 2) {
        const v128_t scale = wasm_i16x8_const_splat(255);
        wasm_v128_store(out + x, wasm_u8x16_narrow_i16x8(wasm_i16x8_q15mulr_sat(low, scale),
                                                         wasm_i16x8_q15mulr_sat(high, scale)));
      } else {
        out[x] = finishBlendPixel(low);
        out[x + 1] = finishBlendPixel(wasm_i64x2_shuffle(low, low, 1, 1));
        out[x + 2] = finishBlendPixel(high);
        out[x + 3] = finishBlendPixel(wasm_i64x2_shuffle(high, high, 1, 1));
      }
      wasm_v128_store(px, zero);
      wasm_v128_store(px + 8, zero);
    }
    for (; x < width; x++) {
      uint16_t *px = buf + (static_cast<size_t>(x) << 2);
      out[x] = finishBlendPixel(wasm_v128_load64_zero(px));
      memset(px, 0, 4 * sizeof(*px));
    }
  }

  // Blend the images of one band and write its rows of part.result. buf must be
  // zero, and is zero again afterwards.
  void renderBlendBand(const BlendPart &part, ASS_Image *img, int first_row, int max_rows, uint16_t *buf) {
    const BoundingBox &rect = *part.rect;
    const int width = part.width;
    const int height = MIN(max_rows, part.height - first_row);
    const int actual_min_x = part.x;
    const int actual_min_y = part.y + first_row;
    const int actual_max_x = actual_min_x + width - 1;
    const int actual_max_y = actual_min_y + height - 1;
    unsigned int *result = part.result + static_cast<size_t>(first_row) * static_cast<size_t>(width);

    int row_min_x[BLEND_BAND_ROWS];
    int row_max_x[BLEND_BAND_ROWS];
    for (int y = 0; y < height; ++y) {
      row_min_x[y] = width;
      row_max_x[y] = -1;
    }

    for (ASS_Image *cur = img; cur != NULL; cur = cur->next) {
      int curx_abs = cur->dst_x, cury_abs = cur->dst_y;
      int curw = cur->w, curh = cur->h;
      if (curw == 0 || curh == 0)
        continue; // skip empty images

      // Assign each image to exactly one region by its center point.
      int center_x = curx_abs + (curw >> 1);
      int center_y = cury_abs + (curh >> 1);
      if (center_x < rect.min_x || center_x > rect.max_x ||
          center_y < rect.min_y || center_y > rect.max_y)
        continue;

      int a = (255 - (cur->color & 0xFF));
      if (a == 0)
        continue; // skip transparent images

      int curs = (cur->stride >= curw) ? cur->stride : curw;

      int img_right = curx_abs + curw - 1;
      int img_bottom = cury_abs + curh - 1;

      int render_left = MAX(curx_abs, actual_min_x);
      int render_top = MAX(cury_abs, actual_min_y);
      int render_right = MIN(img_right, actual_max_x);
      int render_bottom = MIN(img_bottom, actual_max_y);

      int src_x_off = render_left - curx_abs;
      int src_y_off = render_top - cury_abs;
      int dst_x = render_left - actual_min_x;
      int dst_y = render_top - actual_min_y;
      int render_w = render_right - render_left + 1;
      int render_h = render_bottom - render_top + 1;

      if (render_w <= 0 || render_h <= 0)
        continue;

      const int span_end = dst_x + render_w - 1;
      for (int y = 0; y < render_h; ++y) {
        const int row = dst_y + y;
        if (dst_x < row_min_x[row])
          row_min_x[row] = dst_x;
        if (span_end > row_max_x[row])
          row_max_x[row] = span_end;
      }

      const BlendColor color(cur->color);
      for (int y = 0; y < render_h; y++) {
        blendMaskRow(buf + ((static_cast<size_t>(dst_y + y) * static_cast<size_t>(width) +
                             static_cast<size_t>(dst_x)) << 2),
                     cur->bitmap + static_cast<size_t>(src_y_off + y) * curs + src_x_off,
                     render_w, color);
      }
    }

    for (int y = 0; y < height; ++y) {
      unsigned int *out_row = result + static_cast<size_t>(y) * static_cast<size_t>(width);
      int min_x = row_min_x[y];
      int max_x = row_max_x[y];
      if (max_x < min_x) {
        memset(out_row, 0, static_cast<size_t>(width) * sizeof(unsigned int));
        continue;
      }

      if (min_x > 0) {
        memset(out_row, 0, static_cast<size_t>(min_x) * sizeof(unsigned int));
      }

      finishBlendRow(out_row + min_x,
                     buf + ((static_cast<size_t>(y) * static_cast<size_t>(width) + min_x) << 2),
                     max_x - min_x + 1);

      int tail = width - 1 - max_x;
      if (tail > 0) {
        memset(out_row + max_x + 1, 0, static_cast<size_t>(tail) * sizeof(unsigned int));
      }
    }

  }

  void styleOverride(ASS_Style style) {
    invalidateStaticFrame();
    // libass shallow-copies style->Name without duplicating or freeing it,
    // and unconditionally calls strdup(style->FontName). Use a static literal
    // for Name (matching ass_render.c) so it never dangles if the source style
    // or track is freed, and ensure FontName is non-NULL.
    style.Name = const_cast<char *>("OverrideStyle");
    if (!style.FontName)
      style.FontName = const_cast<char *>("");
    int set_force_flags =
        ASS_OVERRIDE_BIT_STYLE | ASS_OVERRIDE_BIT_SELECTIVE_FONT_SCALE;

    ass_set_selective_style_override_enabled(ass_renderer, set_force_flags);
    ass_set_selective_style_override(ass_renderer, &style);
    ass_set_font_scale(ass_renderer, 0.3);
  }

  void disableStyleOverride() {
    invalidateStaticFrame();
    ass_set_selective_style_override_enabled(ass_renderer, 0);
    ass_set_font_scale(ass_renderer, 1);
  }

  int getEventTimeRange(int *out) {
    if (!track || !out || track->n_events <= 0)
      return 0;

    const int n_events = track->n_events;
    long long min_start = track->events[0].Start;
    long long max_end = eventEndMs(track->events);

    if (ensureEventBlocks()) {
      const int n_blocks =
          (n_events + EVENT_BLOCK_SIZE - 1) >> EVENT_BLOCK_SHIFT;
      min_start = event_blocks[0].min_start;
      max_end = event_blocks[0].max_end;
      for (int b = 1; b < n_blocks; b++) {
        if (event_blocks[b].min_start < min_start)
          min_start = event_blocks[b].min_start;
        if (event_blocks[b].max_end > max_end)
          max_end = event_blocks[b].max_end;
      }
    } else {
      for (int i = 1; i < n_events; i++) {
        const ASS_Event *evt = track->events + i;
        const long long start = evt->Start;
        const long long end = eventEndMs(evt);
        if (start < min_start)
          min_start = start;
        if (end > max_end)
          max_end = end;
      }
    }

    out[0] = clampToInt(min_start);
    out[1] = clampToInt(max_end);
    return 1;
  }

  int getEmptyWindow(double tm, int *out) {
    if (!track || !out)
      return 0;

    const int n_events = track->n_events;
    if (n_events <= 0) {
      out[0] = -1;
      return 1;
    }

    const long long now = toLibassTimestampMs(tm);
    bool has_next = false;
    long long next_start = 0;

    auto scanRange = [&](int start_i, int end_i) -> bool {
      for (int i = start_i; i < end_i; i++) {
        const ASS_Event *evt = track->events + i;
        const long long start = evt->Start;
        const long long end = eventEndMs(evt);
        if (start <= now && now < end)
          return false;
        if (start > now && (!has_next || start < next_start)) {
          next_start = start;
          has_next = true;
        }
      }
      return true;
    };

    if (ensureEventBlocks()) {
      const int n_blocks =
          (n_events + EVENT_BLOCK_SIZE - 1) >> EVENT_BLOCK_SHIFT;
      for (int b = 0; b < n_blocks; b++) {
        const EventBlockSummary &blk = event_blocks[b];
        if (blk.max_end <= now)
          continue;
        if (blk.min_start > now) {
          if (!has_next || blk.min_start < next_start) {
            next_start = blk.min_start;
            has_next = true;
          }
          continue;
        }
        const int start_i = b << EVENT_BLOCK_SHIFT;
        const int end_i = MIN(start_i + EVENT_BLOCK_SIZE, n_events);
        if (!scanRange(start_i, end_i))
          return 0;
      }
    } else if (!scanRange(0, n_events)) {
      return 0;
    }

    if (!has_next) {
      out[0] = -1;
      return 1;
    }
    // The ABI reserves negative out[0] (-1) to mean "no further events"
    // (+Infinity), so decline to report a skip window when the next event
    // starts at a negative timestamp rather than colliding with the sentinel.
    if (next_start < 0)
      return 0;

    // Clamp distant events to INT_MAX so the window ends there and the next
    // render re-evaluates, rather than skipping them forever.
    out[0] = next_start > 0x7fffffff ? 0x7fffffff : (int)next_start;
    return 1;
  }
};

enum EventIntField {
  EVENT_START = 0,
  EVENT_DURATION = 1,
  EVENT_READ_ORDER = 2,
  EVENT_LAYER = 3,
  EVENT_STYLE = 4,
  EVENT_MARGIN_L = 5,
  EVENT_MARGIN_R = 6,
  EVENT_MARGIN_V = 7
};

enum EventStrField {
  EVENT_NAME = 0,
  EVENT_EFFECT = 1,
  EVENT_TEXT = 2
};

enum StyleNumField {
  STYLE_FONT_SIZE = 0,
  STYLE_PRIMARY_COLOUR = 1,
  STYLE_SECONDARY_COLOUR = 2,
  STYLE_OUTLINE_COLOUR = 3,
  STYLE_BACK_COLOUR = 4,
  STYLE_BOLD = 5,
  STYLE_ITALIC = 6,
  STYLE_UNDERLINE = 7,
  STYLE_STRIKEOUT = 8,
  STYLE_SCALE_X = 9,
  STYLE_SCALE_Y = 10,
  STYLE_SPACING = 11,
  STYLE_ANGLE = 12,
  STYLE_BORDER_STYLE = 13,
  STYLE_OUTLINE = 14,
  STYLE_SHADOW = 15,
  STYLE_ALIGNMENT = 16,
  STYLE_MARGIN_L = 17,
  STYLE_MARGIN_R = 18,
  STYLE_MARGIN_V = 19,
  STYLE_ENCODING = 20,
  STYLE_TREAT_FONTNAME_AS_PATTERN = 21,
  STYLE_BLUR = 22,
  STYLE_JUSTIFY = 23
};

enum StyleStrField {
  STYLE_NAME = 0,
  STYLE_FONT_NAME = 1
};

static ASS_Event *get_event_ptr(AkariSub *instance, int index) {
  if (!instance || !instance->track || index < 0 || index >= instance->track->n_events)
    return NULL;
  return &instance->track->events[index];
}

static ASS_Style *get_style_ptr(AkariSub *instance, int index) {
  if (!instance || !instance->track || index < 0 || index >= instance->track->n_styles)
    return NULL;
  return &instance->track->styles[index];
}

extern "C" {

EMSCRIPTEN_KEEPALIVE AkariSub *akarisub_create(int width, int height, const char *fallback_font, int debug) {
  std::string fallback = fallback_font ? fallback_font : "";
  return new AkariSub(width, height, fallback, !!debug);
}

EMSCRIPTEN_KEEPALIVE void akarisub_destroy(AkariSub *instance) {
  if (!instance)
    return;
  instance->quitLibrary();
  delete instance;
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_log_level(AkariSub *instance, int level) {
  (void)instance;
  log_level = level;
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_drop_animations(AkariSub *instance, int value) {
  if (instance)
    instance->setDropAnimations(value);
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_adaptive_blend_layouts(AkariSub *instance, int value) {
  if (instance)
    instance->setAdaptiveBlendLayouts(value);
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_blend_threads(AkariSub *instance, int value) {
  if (instance)
    instance->setBlendThreads(value);
}

EMSCRIPTEN_KEEPALIVE int akarisub_get_blend_threads(AkariSub *instance) {
  return instance ? instance->getBlendThreads() : 1;
}

EMSCRIPTEN_KEEPALIVE void akarisub_create_track_mem(AkariSub *instance, const char *content, int size) {
  if (instance)
    instance->createTrackMem(content, size > 0 ? size : content ? strlen(content) : 0);
}

EMSCRIPTEN_KEEPALIVE double akarisub_get_static_until(AkariSub *instance) {
  return instance ? instance->staticUntil() : 0;
}

EMSCRIPTEN_KEEPALIVE void akarisub_remove_track(AkariSub *instance) {
  if (instance)
    instance->removeTrack();
}

EMSCRIPTEN_KEEPALIVE void akarisub_new_track(AkariSub *instance) {
  if (instance)
    instance->newTrack();
}

EMSCRIPTEN_KEEPALIVE void akarisub_process_data(AkariSub *instance, const char *data, int size) {
  if (instance)
    instance->processData(data, size);
}

EMSCRIPTEN_KEEPALIVE void akarisub_process_codec_private(AkariSub *instance, const char *data, int size) {
  if (instance)
    instance->processCodecPrivate(data, size);
}

EMSCRIPTEN_KEEPALIVE void akarisub_process_chunk(AkariSub *instance, const char *data, int size,
                                                double timecode_ms, double duration_ms) {
  if (instance)
    instance->processChunk(data, size, timecode_ms, duration_ms);
}

EMSCRIPTEN_KEEPALIVE void akarisub_flush_events(AkariSub *instance) {
  if (instance)
    instance->flushEvents();
}

EMSCRIPTEN_KEEPALIVE void akarisub_prune_events(AkariSub *instance, double deadline_ms) {
  if (instance)
    instance->pruneEvents(deadline_ms);
}

EMSCRIPTEN_KEEPALIVE void akarisub_configure_prune(AkariSub *instance, double delay_ms) {
  if (instance)
    instance->configurePrune(delay_ms);
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_check_readorder(AkariSub *instance, int check) {
  if (instance)
    instance->setCheckReadOrder(check);
}

EMSCRIPTEN_KEEPALIVE void akarisub_resize_canvas(AkariSub *instance, int width, int height, int video_w, int video_h) {
  if (instance)
    instance->resizeCanvas(width, height, video_w, video_h);
}

EMSCRIPTEN_KEEPALIVE int akarisub_add_font(AkariSub *instance, const char *name, int data, unsigned long data_size) {
  if (!instance) {
    free(reinterpret_cast<char *>(static_cast<uintptr_t>(data)));
    return 0;
  }
  return instance->addFont(name ? std::string(name) : std::string(), data, data_size) > 0 ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int akarisub_add_font_file(AkariSub *instance, const char *name, const char *dir_path, int data, unsigned long data_size, unsigned long max_retained_bytes) {
  if (!instance) {
    free(reinterpret_cast<char *>(static_cast<uintptr_t>(data)));
    return 0;
  }
  return instance->addFont(name ? std::string(name) : std::string(), data, data_size, true, dir_path, max_retained_bytes);
}

EMSCRIPTEN_KEEPALIVE void akarisub_reload_fonts(AkariSub *instance) {
  if (instance)
    instance->reloadFonts();
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_default_font(AkariSub *instance, const char *name) {
  if (instance)
    instance->setDefaultFont(name ? std::string(name) : std::string());
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_fallback_fonts(AkariSub *instance, const char *fonts) {
  if (instance)
    instance->setFallbackFonts(fonts ? std::string(fonts) : std::string());
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_use_fontconfig_provider(AkariSub *instance, int enabled) {
  if (instance)
    instance->setUseFontconfigProvider(enabled);
}

EMSCRIPTEN_KEEPALIVE void akarisub_set_memory_limits(AkariSub *instance, int glyph_limit, int bitmap_cache_limit) {
  if (instance)
    instance->setMemoryLimits(glyph_limit, bitmap_cache_limit);
}

EMSCRIPTEN_KEEPALIVE int akarisub_get_event_count(AkariSub *instance) {
  return instance ? instance->getEventCount() : 0;
}

EMSCRIPTEN_KEEPALIVE int akarisub_alloc_event(AkariSub *instance) {
  return instance ? instance->allocEvent() : -1;
}

EMSCRIPTEN_KEEPALIVE void akarisub_remove_event(AkariSub *instance, int index) {
  if (instance)
    instance->removeEvent(index);
}

EMSCRIPTEN_KEEPALIVE int akarisub_get_style_count(AkariSub *instance) {
  return instance ? instance->getStyleCount() : 0;
}

EMSCRIPTEN_KEEPALIVE int akarisub_alloc_style(AkariSub *instance) {
  return instance ? instance->allocStyle() : -1;
}

EMSCRIPTEN_KEEPALIVE void akarisub_remove_style(AkariSub *instance, int index) {
  if (instance)
    instance->removeStyle(index);
}

EMSCRIPTEN_KEEPALIVE void akarisub_style_override_index(AkariSub *instance, int index) {
  ASS_Style *style = get_style_ptr(instance, index);
  if (instance && style)
    instance->styleOverride(*style);
}

EMSCRIPTEN_KEEPALIVE void akarisub_disable_style_override(AkariSub *instance) {
  if (instance)
    instance->disableStyleOverride();
}

EMSCRIPTEN_KEEPALIVE int akarisub_get_track_color_space(AkariSub *instance) {
  return instance ? instance->trackColorSpace : 0;
}

EMSCRIPTEN_KEEPALIVE int akarisub_event_get_int(AkariSub *instance, int index, int field) {
  ASS_Event *evt = get_event_ptr(instance, index);
  if (!evt)
    return 0;

  switch (field) {
  case EVENT_START:
    return evt->Start;
  case EVENT_DURATION:
    return evt->Duration;
  case EVENT_READ_ORDER:
    return evt->ReadOrder;
  case EVENT_LAYER:
    return evt->Layer;
  case EVENT_STYLE:
    return evt->Style;
  case EVENT_MARGIN_L:
    return evt->MarginL;
  case EVENT_MARGIN_R:
    return evt->MarginR;
  case EVENT_MARGIN_V:
    return evt->MarginV;
  default:
    return 0;
  }
}

EMSCRIPTEN_KEEPALIVE void akarisub_event_set_int(AkariSub *instance, int index, int field, int value) {
  ASS_Event *evt = get_event_ptr(instance, index);
  if (!evt)
    return;

  switch (field) {
  case EVENT_START:
    evt->Start = value;
#ifdef LIBASS_HAS_TRACK_EVENTS_MODIFIED
    // The fork skips events through a per-track timing summary, which has to
    // be told about in-place timing edits made after rendering started.
    ass_track_events_modified(instance->track, index);
#endif
    instance->onEventTimingModified(index);
    break;
  case EVENT_DURATION:
    evt->Duration = value;
#ifdef LIBASS_HAS_TRACK_EVENTS_MODIFIED
    ass_track_events_modified(instance->track, index);
#endif
    instance->onEventTimingModified(index);
    break;
  case EVENT_READ_ORDER:
    evt->ReadOrder = value;
    instance->invalidateStaticFrame();
    break;
  case EVENT_LAYER:
    evt->Layer = value;
    instance->invalidateStaticFrame();
    break;
  case EVENT_STYLE:
    evt->Style = value;
    instance->invalidateStaticFrame();
    break;
  case EVENT_MARGIN_L:
    evt->MarginL = value;
    instance->invalidateStaticFrame();
    break;
  case EVENT_MARGIN_R:
    evt->MarginR = value;
    instance->invalidateStaticFrame();
    break;
  case EVENT_MARGIN_V:
    evt->MarginV = value;
    instance->invalidateStaticFrame();
    break;
  }
}

EMSCRIPTEN_KEEPALIVE const char *akarisub_event_get_str(AkariSub *instance, int index, int field) {
  ASS_Event *evt = get_event_ptr(instance, index);
  if (!evt)
    return "";

  switch (field) {
  case EVENT_NAME:
    return evt->Name ? evt->Name : "";
  case EVENT_EFFECT:
    return evt->Effect ? evt->Effect : "";
  case EVENT_TEXT:
    return evt->Text ? evt->Text : "";
  default:
    return "";
  }
}

EMSCRIPTEN_KEEPALIVE void akarisub_event_set_str(AkariSub *instance, int index, int field, const char *value) {
  ASS_Event *evt = get_event_ptr(instance, index);
  if (!evt)
    return;
  const char *src = value ? value : "";

  switch (field) {
  case EVENT_NAME:
    free(evt->Name);
    evt->Name = copyString(src);
    instance->invalidateStaticFrame();
    break;
  case EVENT_EFFECT:
    free(evt->Effect);
    evt->Effect = copyString(src);
    instance->onEventContentModified(index);
    break;
  case EVENT_TEXT:
    free(evt->Text);
    evt->Text = copyString(src);
    instance->onEventContentModified(index);
    break;
  }
}

// Pack all events in a single WASM pass into two malloc'd flat buffers so the
// worker can transfer them to the main thread in one postMessage:
//   out_meta[0] = n_events
//   out_meta[1] = ints_ptr  (n_events * 8 int32s: Start, Duration, ReadOrder,
//                            Layer, Style, MarginL, MarginR, MarginV)
//   out_meta[2] = strs_ptr  (UTF-8 NUL-delimited Name\0Effect\0Text\0 per event;
//                            NULL when redact_strings != 0 or n_events == 0)
//   out_meta[3] = strs_len  (byte length of strs buffer)
// Caller owns ints_ptr and strs_ptr and must free() both when non-null.
// Returns 1 on success, 0 on failure.
EMSCRIPTEN_KEEPALIVE int akarisub_pack_events(AkariSub *instance, int redact_strings, int *out_meta) {
  if (!instance || !out_meta)
    return 0;

  out_meta[0] = 0;
  out_meta[1] = 0;
  out_meta[2] = 0;
  out_meta[3] = 0;

  ASS_Track *track = instance->track;
  if (!track || track->n_events <= 0)
    return 1;

  const int n = track->n_events;
  const size_t count = static_cast<size_t>(n);
  if (count > static_cast<size_t>(std::numeric_limits<int>::max()) / (8 * sizeof(int32_t)))
    return 0;

  int32_t *ints = (int32_t *)malloc(count * 8 * sizeof(int32_t));
  if (!ints)
    return 0;

  size_t total_str_bytes = 0;
  const size_t max_str_bytes = static_cast<size_t>(std::numeric_limits<int>::max());

  for (int i = 0; i < n; i++) {
    const ASS_Event *evt = &track->events[i];
    int32_t *dst = ints + static_cast<size_t>(i) * 8;
    dst[0] = static_cast<int32_t>(evt->Start);
    dst[1] = static_cast<int32_t>(evt->Duration);
    dst[2] = evt->ReadOrder;
    dst[3] = evt->Layer;
    dst[4] = evt->Style;
    dst[5] = evt->MarginL;
    dst[6] = evt->MarginR;
    dst[7] = evt->MarginV;

    if (!redact_strings) {
      const size_t nl = evt->Name ? strlen(evt->Name) : 0;
      const size_t el = evt->Effect ? strlen(evt->Effect) : 0;
      const size_t tl = evt->Text ? strlen(evt->Text) : 0;
      if (nl > max_str_bytes - 3 || el > max_str_bytes - 3 - nl ||
          tl > max_str_bytes - 3 - nl - el) {
        free(ints);
        return 0;
      }
      const size_t row_bytes = nl + el + tl + 3;
      if (row_bytes > max_str_bytes - total_str_bytes) {
        free(ints);
        return 0;
      }
      total_str_bytes += row_bytes;
    }
  }

  char *strs = NULL;
  if (!redact_strings && total_str_bytes > 0) {
    strs = (char *)malloc(total_str_bytes);
    if (!strs) {
      free(ints);
      return 0;
    }
    char *p = strs;
    for (int i = 0; i < n; i++) {
      const ASS_Event *evt = &track->events[i];
      if (evt->Name && evt->Name[0] != '\0') {
        const size_t len = strlen(evt->Name);
        memcpy(p, evt->Name, len);
        p += len;
      }
      *p++ = '\0';

      if (evt->Effect && evt->Effect[0] != '\0') {
        const size_t len = strlen(evt->Effect);
        memcpy(p, evt->Effect, len);
        p += len;
      }
      *p++ = '\0';

      if (evt->Text && evt->Text[0] != '\0') {
        const size_t len = strlen(evt->Text);
        memcpy(p, evt->Text, len);
        p += len;
      }
      *p++ = '\0';
    }
  }

  out_meta[0] = n;
  out_meta[1] = static_cast<int>(reinterpret_cast<uintptr_t>(ints));
  out_meta[2] = static_cast<int>(reinterpret_cast<uintptr_t>(strs));
  out_meta[3] = static_cast<int>(total_str_bytes);
  return 1;
}

EMSCRIPTEN_KEEPALIVE double akarisub_style_get_num(AkariSub *instance, int index, int field) {
  ASS_Style *style = get_style_ptr(instance, index);
  if (!style)
    return 0;

  switch (field) {
  case STYLE_FONT_SIZE:
    return style->FontSize;
  case STYLE_PRIMARY_COLOUR:
    return style->PrimaryColour;
  case STYLE_SECONDARY_COLOUR:
    return style->SecondaryColour;
  case STYLE_OUTLINE_COLOUR:
    return style->OutlineColour;
  case STYLE_BACK_COLOUR:
    return style->BackColour;
  case STYLE_BOLD:
    return style->Bold;
  case STYLE_ITALIC:
    return style->Italic;
  case STYLE_UNDERLINE:
    return style->Underline;
  case STYLE_STRIKEOUT:
    return style->StrikeOut;
  case STYLE_SCALE_X:
    return style->ScaleX;
  case STYLE_SCALE_Y:
    return style->ScaleY;
  case STYLE_SPACING:
    return style->Spacing;
  case STYLE_ANGLE:
    return style->Angle;
  case STYLE_BORDER_STYLE:
    return style->BorderStyle;
  case STYLE_OUTLINE:
    return style->Outline;
  case STYLE_SHADOW:
    return style->Shadow;
  case STYLE_ALIGNMENT:
    return style->Alignment;
  case STYLE_MARGIN_L:
    return style->MarginL;
  case STYLE_MARGIN_R:
    return style->MarginR;
  case STYLE_MARGIN_V:
    return style->MarginV;
  case STYLE_ENCODING:
    return style->Encoding;
  case STYLE_TREAT_FONTNAME_AS_PATTERN:
    return style->treat_fontname_as_pattern;
  case STYLE_BLUR:
    return style->Blur;
  case STYLE_JUSTIFY:
    return style->Justify;
  default:
    return 0;
  }
}

EMSCRIPTEN_KEEPALIVE void akarisub_style_set_num(AkariSub *instance, int index, int field, double value) {
  ASS_Style *style = get_style_ptr(instance, index);
  if (!style)
    return;

  instance->invalidateStaticFrame();
  switch (field) {
  case STYLE_FONT_SIZE:
    style->FontSize = value;
    break;
  case STYLE_PRIMARY_COLOUR:
    style->PrimaryColour = value;
    break;
  case STYLE_SECONDARY_COLOUR:
    style->SecondaryColour = value;
    break;
  case STYLE_OUTLINE_COLOUR:
    style->OutlineColour = value;
    break;
  case STYLE_BACK_COLOUR:
    style->BackColour = value;
    break;
  case STYLE_BOLD:
    style->Bold = value;
    break;
  case STYLE_ITALIC:
    style->Italic = value;
    break;
  case STYLE_UNDERLINE:
    style->Underline = value;
    break;
  case STYLE_STRIKEOUT:
    style->StrikeOut = value;
    break;
  case STYLE_SCALE_X:
    style->ScaleX = value;
    break;
  case STYLE_SCALE_Y:
    style->ScaleY = value;
    break;
  case STYLE_SPACING:
    style->Spacing = value;
    break;
  case STYLE_ANGLE:
    style->Angle = value;
    break;
  case STYLE_BORDER_STYLE:
    style->BorderStyle = value;
    break;
  case STYLE_OUTLINE:
    style->Outline = value;
    break;
  case STYLE_SHADOW:
    style->Shadow = value;
    break;
  case STYLE_ALIGNMENT:
    style->Alignment = value;
    break;
  case STYLE_MARGIN_L:
    style->MarginL = value;
    break;
  case STYLE_MARGIN_R:
    style->MarginR = value;
    break;
  case STYLE_MARGIN_V:
    style->MarginV = value;
    break;
  case STYLE_ENCODING:
    style->Encoding = value;
    break;
  case STYLE_TREAT_FONTNAME_AS_PATTERN:
    style->treat_fontname_as_pattern = value;
    break;
  case STYLE_BLUR:
    style->Blur = value;
    break;
  case STYLE_JUSTIFY:
    style->Justify = value;
    break;
  }
}

EMSCRIPTEN_KEEPALIVE const char *akarisub_style_get_str(AkariSub *instance, int index, int field) {
  ASS_Style *style = get_style_ptr(instance, index);
  if (!style)
    return "";

  switch (field) {
  case STYLE_NAME:
    return style->Name ? style->Name : "";
  case STYLE_FONT_NAME:
    return style->FontName ? style->FontName : "";
  default:
    return "";
  }
}

EMSCRIPTEN_KEEPALIVE void akarisub_style_set_str(AkariSub *instance, int index, int field, const char *value) {
  ASS_Style *style = get_style_ptr(instance, index);
  if (!style)
    return;
  const char *src = value ? value : "";

  instance->invalidateStaticFrame();
  switch (field) {
  case STYLE_NAME: {
    // Detach FontName and call ass_free_style() so libass frees the old Name
    // and invalidates its style lookup hash and MRU cache via public ass.h API.
    char *next_name = copyString(src);
    char *saved_font_name = style->FontName;
    style->FontName = NULL;
    ass_free_style(instance->track, index);
    style->Name = next_name;
    style->FontName = saved_font_name;
    break;
  }
  case STYLE_FONT_NAME:
    free(style->FontName);
    style->FontName = copyString(src);
    break;
  }
}

// Scan all events in one call and write [min start, max end] (in ms) to
// out[0..1]. Returns 1 if the track has events, 0 otherwise.
EMSCRIPTEN_KEEPALIVE int akarisub_get_event_time_range(AkariSub *instance, int *out) {
  return instance ? instance->getEventTimeRange(out) : 0;
}

// When no event is active at tm (seconds), writes the next event start time
// (ms; -1 if there are no further events) to out[0] and returns 1: render
// output is guaranteed empty until then, so render calls can be skipped.
// Returns 0 when an event is active at tm (it may animate, so every frame
// must be rendered) or when there is no track.
EMSCRIPTEN_KEEPALIVE int akarisub_get_empty_window(AkariSub *instance, double tm, int *out) {
  return instance ? instance->getEmptyWindow(tm, out) : 0;
}

// Writes RenderResult header metadata at out[0..2] (changed, count, render_time)
// and image rows starting at out[3] (5 ints per image: x, y, w, h, image_ptr).
static int collect_render_result(AkariSub *instance, RenderResult *result,
                                 int *out, int max_items) {
  out[0] = instance->changed;
  out[1] = instance->count;
  out[2] = instance->time;

  if (!result || instance->count == 0)
    return 0;

  int *img_out = out + 3;
  int written = 0;
  int img_max = (max_items - 3) / 5; // 5 ints per image
  if (img_max > instance->count)
    img_max = instance->count;

  RenderResult *cur = result;
  while (cur && written < img_max) {
    int base = written * 5;
    img_out[base + 0] = cur->x;
    img_out[base + 1] = cur->y;
    img_out[base + 2] = cur->w;
    img_out[base + 3] = cur->h;
    img_out[base + 4] = (int)(uintptr_t)cur->image;
    cur = cur->next;
    written++;
  }

  return written;
}

EMSCRIPTEN_KEEPALIVE int akarisub_render_blend_collect(
    AkariSub *instance, double tm, int force, int *out, int max_items) {
  if (!instance || !out || max_items < 3)
    return 0;
  return collect_render_result(instance, instance->renderBlend(tm, force), out,
                               max_items);
}

EMSCRIPTEN_KEEPALIVE int akarisub_render_image_collect(
    AkariSub *instance, double tm, int force, int *out, int max_items) {
  if (!instance || !out || max_items < 3)
    return 0;
  return collect_render_result(instance, instance->renderImage(tm, force), out,
                               max_items);
}

// Writes raw ASS_Image rows for the browser GPU compositor, 8 ints per image:
// dst_x, dst_y, w, h, bitmap_ptr, color (RRGGBBAA), stride, type.
static int write_raw_image_rows(ASS_Image *img, int *img_out, int img_max) {
  int written = 0;
  for (ASS_Image *cur = img; cur != NULL && written < img_max; cur = cur->next) {
    if ((255 - (cur->color & 0xFF)) == 0)
      continue;

    // libass already bounds each image. Uploading its zero mask pixels is
    // output-equivalent and avoids an O(total mask pixels) trimming scan on
    // every animated frame.
    if (cur->w <= 0 || cur->h <= 0 || !cur->bitmap)
      continue;

    int base = written * 8;
    img_out[base + 0] = cur->dst_x;
    img_out[base + 1] = cur->dst_y;
    img_out[base + 2] = cur->w;
    img_out[base + 3] = cur->h;
    img_out[base + 4] = (int)(uintptr_t)cur->bitmap;
    img_out[base + 5] = (int)cur->color;
    img_out[base + 6] = cur->stride > 0 ? cur->stride : cur->w;
    img_out[base + 7] = cur->type;
    written++;
  }
  return written;
}

// Raw libass ASS_Image collect path for browser GPU composition.
// Header: out[0] = changed, out[1] = image count, out[2] = render_time.
// Image rows follow at out[3], see write_raw_image_rows.
EMSCRIPTEN_KEEPALIVE int akarisub_render_raw_collect(
    AkariSub *instance, double tm, int force, int *out, int max_items) {
  if (!instance || !out || max_items < 3)
    return 0;

  ASS_Image *img = instance->renderRawFrame(tm, force);
  out[0] = instance->changed;
  out[1] = 0;
  out[2] = instance->time;

  if (!img || (instance->changed == 0 && !force))
    return 0;

  if (!AkariSub::validateImageList(img)) {
    fprintf(stderr, "AkariSub: raw render output exceeds safety limit\n");
    return 0;
  }

  int written = write_raw_image_rows(img, out + 3, (max_items - 3) / 8);
  instance->count = written;
  out[1] = written;
  return written;
}

// Frame atlas collect path for browser GPU composition: renders the frame and
// packs its masks with ass_frame_pack_atlas, so the compositor uploads one R8
// array texture volume and one instance buffer and draws once.
// out uses the raw collect header (changed, count, render_time); count is the
// instance count when the frame was packed.
// atlas_out (9 ints):
//   [0] status: 1 = packed; 0 = this libass has no frame atlas; -1 = the pack
//       failed (e.g. more than max_pages pages). For 0 and -1 the raw image
//       rows were written to out[3] as by akarisub_render_raw_collect.
//   [1] n_instances, [2] instances ptr (32-byte ASS_AtlasInstance records),
//   [3] page buffer ptr, [4] page width, [5] page height, [6] n_pages,
//   [7] pixels_changed, [8] instances_changed
// The atlas stays valid until the next atlas collect or akarisub_atlas_reset.
// Returns the number of instances, or of raw rows on fallback.
EMSCRIPTEN_KEEPALIVE int akarisub_render_atlas_collect(
    AkariSub *instance, double tm, int force, int *out, int max_items,
    int *atlas_out, int max_size, int max_pages) {
  if (!instance || !out || max_items < 3 || !atlas_out)
    return 0;

  for (int i = 0; i < 9; i++)
    atlas_out[i] = 0;

  // Unlike akarisub_render_raw_collect, keep the image list of unchanged
  // frames: they are packed too, which is a cheap pointer compare reporting
  // no changes, and the atlas stays the frame's current result.
  ASS_Image *img = instance->renderRawFrame(tm, force);
  if (img && !instance->validateCachedImageList(img)) {
    fprintf(stderr, "AkariSub: raw render output exceeds safety limit\n");
    img = NULL;
  }

  out[0] = instance->changed;
  out[1] = 0;
  out[2] = instance->time;

#ifdef LIBASS_HAS_FRAME_ATLAS
  bool reused_cached_atlas = false;
  const ASS_Atlas *atlas =
      instance->packAtlas(img, max_size, max_pages, &reused_cached_atlas);
  if (atlas) {
    atlas_out[0] = 1;
    atlas_out[1] = atlas->n_instances;
    atlas_out[2] = (int)(uintptr_t)atlas->instances;
    atlas_out[3] = (int)(uintptr_t)atlas->buffer;
    atlas_out[4] = atlas->width;
    atlas_out[5] = atlas->height;
    atlas_out[6] = atlas->n_pages;
    atlas_out[7] = reused_cached_atlas ? 0 : atlas->pixels_changed;
    atlas_out[8] = reused_cached_atlas ? 0 : atlas->instances_changed;
    instance->count = atlas->n_instances;
    out[1] = atlas->n_instances;
    return atlas->n_instances;
  }
  atlas_out[0] = -1;
#endif

  if (!img || (instance->changed == 0 && !force))
    return 0;

  int written = write_raw_image_rows(img, out + 3, (max_items - 3) / 8);
  instance->count = written;
  out[1] = written;
  return written;
}

// Drops the frame atlas and its memory; the next atlas collect packs from
// scratch and reports every page and instance as changed. Call it when the
// GPU copy of the atlas was lost.
EMSCRIPTEN_KEEPALIVE void akarisub_atlas_reset(AkariSub *instance) {
#ifdef LIBASS_HAS_FRAME_ATLAS
  if (instance)
    instance->resetAtlas();
#else
  (void)instance;
#endif
}

}
