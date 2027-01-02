/**
 * Rendering ahead of the video clock.
 *
 * Video frames come at regular media times, so the worker can render the next
 * ones while it would be idle. A frame that is ready when the video shows its
 * media time is painted in the same callback instead of one round trip later.
 * libass also tells how long a frame stays as it is; until then there is nothing
 * to render at all.
 */

/** Rendered frames that wait to be shown, at most. Each can be as large as the canvas. */
export const MAX_HELD_FRAMES = 2
/** How far ahead of time, in ms, the next change is rendered. */
export const LOOKAHEAD_HORIZON_MS = 1000
/** A larger step between two frames is a seek or a stall, in seconds. */
const MAX_FRAME_STEP = 0.25
/** Callbacks that must all skip frames before the skipped ones are left out. */
const STEP_MEMORY = 8
/** One slow frame must not skip the next: the best of this many counts. */
const COST_MEMORY = 4
/**
 * With full frames at 4K, the page is busy uploading for longer than this, in ms.
 * Frames are then rendered on request only, which leaves it more time.
 */
const MAX_PAINT_MS = 8
/**
 * Media times are rounded to microseconds. Predictions aim this much later, in
 * seconds, so that a frame on a cue boundary does not end up before it.
 */
const MEDIA_ROUNDING = 2e-6
/** Media times closer than this are the same frame, in seconds. */
const SAME_FRAME = 1e-5

interface HeldFrame<T> {
  media: number
  fromMs: number
  untilMs: number
  payload: T
}

export type LookaheadMatch<T> =
  /** Paint this; `exact` is false for a frame of the past that is newer than what is shown. */
  | { kind: 'paint'; payload: T; exact: boolean }
  /** What is shown is right; `boundary` if the events behind it changed. */
  | { kind: 'shown'; boundary: boolean }
  /** This or a later frame is on its way; more requests would only delay it. */
  | { kind: 'wait' }
  | { kind: 'miss' }

/** Frame interval of the video, learned from the media times of its frames. */
export class FrameClock {
  private firstMedia = 0
  private frames = 0
  private steps: number[] = []
  private interval = 0
  mediaTime = Number.NaN
  wallTime = 0

  reset(): void {
    this.mediaTime = Number.NaN
    this.frames = 0
    this.interval = 0
    this.steps.length = 0
  }

  observe(mediaTime: number, wallTime: number): void {
    const delta = mediaTime - this.mediaTime
    this.wallTime = wallTime
    if (delta === 0) return
    this.mediaTime = mediaTime
    if (!(delta > 0 && delta <= MAX_FRAME_STEP)) {
      this.frames = 0
      this.interval = 0
      this.steps.length = 0
      return
    }
    const steps = this.interval > 0 ? Math.round(delta / this.interval) : 0
    if (steps >= 1 && Math.abs(delta - steps * this.interval) <= Math.max(0.0006, this.interval * 0.02)) {
      // Measuring over many frames makes up for rounded media times
      this.frames += steps
      this.interval = (mediaTime - this.firstMedia) / this.frames
      this.steps.push(steps)
      if (this.steps.length > STEP_MEMORY) this.steps.shift()
      return
    }
    this.firstMedia = mediaTime - delta
    this.frames = 1
    this.interval = delta
    this.steps.length = 0
  }

  /**
   * Frames from one callback to the next. A callback that came late skips some,
   * and the next one may not, so only a steady rhythm counts.
   */
  private get step(): number {
    return this.steps.length < STEP_MEMORY ? 1 : Math.min(...this.steps)
  }

  /** Media time of the nth next callback, or NaN while the rhythm is unknown. */
  mediaAt(n: number): number {
    return this.frames >= 2 ? this.mediaTime + n * this.step * this.interval + MEDIA_ROUNDING : Number.NaN
  }

  /** Seconds of media between two callbacks; 0 while unknown. */
  get period(): number {
    return this.frames >= 2 ? this.step * this.interval : 0
  }
}

/** Keeps the frames rendered ahead, and picks the next one to render. */
export class FrameLookahead<T> {
  readonly clock = new FrameClock()
  private held: HeldFrame<T>[] = []
  private shownFromMs = 0
  private shownUntilMs = 0
  private pendingMs = Number.NaN
  private pendingMedia = Number.NaN
  private pendingSince = 0
  private abandoned = false
  private costs: number[] = []
  private paintCosts: number[] = []
  /** Times of frames that looked like the one before them. */
  private marks: number[] = []
  /** The worker compares with a frame that was never shown: its next one must be complete. */
  private baselineLost = false

  constructor(
    private readonly toMs: (mediaTime: number) => number,
    private readonly recycle: (payload: T) => void
  ) {}

  get pending(): boolean {
    return !Number.isNaN(this.pendingMs)
  }

  get heldFrames(): number {
    return this.held.length
  }

  /** Forget all frames, as the subtitles, the canvas or the clock changed. */
  clear(): void {
    if (this.pending) this.abandoned = true
    if (this.pending || this.held.length > 0) this.baselineLost = true
    for (const frame of this.held) this.recycle(frame.payload)
    this.held.length = 0
    this.marks.length = 0
    this.shownFromMs = this.shownUntilMs = 0
  }

  /** A frame that the worker rendered did not reach the canvas. */
  loseBaseline(): void {
    this.baselineLost = true
  }

  /** True if the next request has to ask for a complete frame; the caller then does. */
  takeForce(): boolean {
    const force = this.baselineLost
    this.baselineLost = false
    return force
  }

  /** A frame rendered on request is on the canvas. */
  noteShown(mediaTime: number, untilMs: number): void {
    const ms = this.toMs(mediaTime)
    this.shownFromMs = ms
    this.shownUntilMs = Math.max(ms + 1, untilMs)
  }

  /** Time in ms from a request to its answer. */
  noteCost(ms: number): void {
    this.costs.push(ms)
    if (this.costs.length > COST_MEMORY) this.costs.shift()
  }

  /** Time in ms that painting a frame blocked the page. */
  notePaint(ms: number): void {
    this.paintCosts.push(ms)
    if (this.paintCosts.length > COST_MEMORY) this.paintCosts.shift()
  }

  /** What to do for a video frame at mediaTime. */
  match(mediaTime: number): LookaheadMatch<T> {
    const ms = this.toMs(mediaTime)
    const held = this.held
    const due = (frame: HeldFrame<T>): boolean => frame.fromMs <= ms || frame.media - mediaTime < SAME_FRAME
    while (held.length > 1 && due(held[1])) this.recycle(held.shift()!.payload)
    if (held.length > 0 && due(held[0])) {
      const { fromMs, untilMs, payload } = held.shift()!
      this.shownFromMs = fromMs
      this.shownUntilMs = untilMs
      this.passMarks(ms)
      return { kind: 'paint', payload, exact: ms < untilMs }
    }
    if (ms >= this.shownFromMs && ms < this.shownUntilMs) {
      return { kind: 'shown', boundary: this.passMarks(ms) }
    }
    const nextMs = held.length > 0 ? held[0].fromMs : this.abandoned ? Number.NaN : this.pendingMs
    if (nextMs >= ms && nextMs - ms < LOOKAHEAD_HORIZON_MS) return { kind: 'wait' }
    return { kind: 'miss' }
  }

  private passMarks(ms: number): boolean {
    let passed = 0
    while (passed < this.marks.length && this.marks[passed] <= ms) passed++
    if (passed > 0) this.marks.splice(0, passed)
    return passed > 0
  }

  /**
   * Media time of the next frame that is worth rendering, or null. The caller
   * has to request it and report the outcome with resolve().
   */
  next(now: number, rate: number): number | null {
    const { clock } = this
    if (this.paintCosts.length > 0 && Math.min(...this.paintCosts) > MAX_PAINT_MS) return null
    if (this.pending || this.held.length >= MAX_HELD_FRAMES || !(rate > 0) || !(clock.period > 0)) return null

    const last = this.held[this.held.length - 1]
    const knownUntilMs = last ? last.untilMs : this.shownUntilMs
    if (knownUntilMs > Number.MAX_SAFE_INTEGER) return null

    const periodMs = (clock.period / rate) * 1000
    // Frames that cannot be ready in time are left out
    const cost = this.costs.length > 0 ? Math.min(...this.costs) : 0
    let n = Math.max(1, Math.ceil((now - clock.wallTime + cost) / periodMs - 0.25))
    const baseMs = this.toMs(clock.mediaTime)
    if (knownUntilMs > baseMs) n = Math.max(n, Math.floor((knownUntilMs - baseMs) / (clock.period * 1000)) - 1)
    while (this.toMs(clock.mediaAt(n)) < knownUntilMs) n++
    if (clock.wallTime + n * periodMs - now > LOOKAHEAD_HORIZON_MS) return null

    this.pendingMedia = clock.mediaAt(n)
    this.pendingMs = this.toMs(this.pendingMedia)
    this.pendingSince = now
    this.abandoned = false
    return this.pendingMedia
  }

  /** The worker could not render the last request. */
  fail(): void {
    this.pendingMs = this.pendingMedia = Number.NaN
    this.abandoned = false
    this.baselineLost = true
  }

  /**
   * The worker answered the last request.
   * @param payload null if the frame looks like the one before it
   * @param untilMs time of the next change, if known
   */
  resolve(payload: T | null, untilMs: number, now: number): void {
    const fromMs = this.pendingMs
    const media = this.pendingMedia
    this.noteCost(now - this.pendingSince)
    this.pendingMs = this.pendingMedia = Number.NaN
    if (this.abandoned) {
      this.abandoned = false
      if (payload !== null) this.recycle(payload)
      return
    }
    const until = Math.max(fromMs + 1, untilMs)
    if (payload !== null) {
      this.held.push({ media, fromMs, untilMs: until, payload })
      return
    }
    this.marks.push(fromMs)
    const last = this.held[this.held.length - 1]
    if (last) last.untilMs = until
    else this.shownUntilMs = until
  }
}
