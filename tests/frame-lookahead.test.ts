import { describe, expect, test } from 'bun:test'
import { FrameClock, FrameLookahead, LOOKAHEAD_HORIZON_MS, MAX_HELD_FRAMES } from '../src/ts/frame-lookahead'

const FPS = 24000 / 1001
/** rVFC media times are rounded to microseconds. */
const media = (n: number): number => Math.round((n / FPS) * 1e6) / 1e6
const toMs = (time: number): number => Math.floor(time * 1000 + 1e-6)

const setup = () => {
  const recycled: string[] = []
  const lookahead = new FrameLookahead<string>(toMs, (frame) => recycled.push(frame))
  /** Shows video frame n at its regular time. */
  const show = (n: number) => {
    lookahead.clock.observe(media(n), media(n) * 1000)
    return lookahead.match(media(n))
  }
  const warm = (from = 0) => {
    for (let n = from; n < from + 3; n++) show(n)
  }
  return { lookahead, recycled, show, warm }
}

describe('FrameClock', () => {
  test('predicts the exact millisecond of frames from rounded media times', () => {
    const clock = new FrameClock()
    for (let n = 0; n < 2000; n++) {
      clock.observe(media(n), 0)
      if (n < 20) continue
      expect(toMs(clock.mediaAt(1))).toBe(toMs(media(n + 1)))
      expect(toMs(clock.mediaAt(3))).toBe(toMs(media(n + 3)))
    }
  })

  test('keeps the interval over dropped frames and starts over after a seek', () => {
    const clock = new FrameClock()
    for (const n of [0, 1, 2, 3, 5]) clock.observe(media(n), 0)
    expect(clock.period).toBeCloseTo(1 / FPS, 4)
    for (let n = 7; n <= 21; n += 2) clock.observe(media(n), 0)
    expect(clock.period).toBeCloseTo(2 / FPS, 4)
    clock.observe(media(22), 0)
    expect(clock.period).toBeCloseTo(1 / FPS, 4)
    clock.observe(media(23), 0)
    expect(clock.period).toBeCloseTo(1 / FPS, 4)
    clock.observe(media(600), 0)
    expect(clock.period).toBe(0)
    expect(clock.mediaAt(1)).toBeNaN()
    clock.observe(media(10), 0)
    expect(clock.period).toBe(0)
  })
})

describe('FrameLookahead', () => {
  test('paints animated frames with the video frame they belong to', () => {
    const { lookahead, show, warm } = setup()
    warm()
    for (let n = 3; n < 50; n++) {
      const now = media(n - 1) * 1000 + 1
      expect(lookahead.next(now, 1)).toBeCloseTo(media(n), 5)
      expect(lookahead.next(now, 1)).toBeNull()
      lookahead.resolve(`frame ${n}`, 0, now + 4)
      expect(show(n)).toEqual({ kind: 'paint', payload: `frame ${n}`, exact: true })
    }
  })

  test('asks for nothing while the picture stays, then renders the change early', () => {
    const { lookahead, show, warm } = setup()
    warm()
    lookahead.noteShown(media(2), 2000)
    const changes = Math.ceil(2 * FPS)
    let asked = 0
    for (let n = 3; n < changes; n++) {
      expect(show(n).kind).toBe('shown')
      const next = lookahead.next(media(n) * 1000, 1)
      if (next === null) continue
      asked++
      expect(next).toBeCloseTo(media(changes), 5)
      expect(2000 - media(n) * 1000).toBeLessThan(LOOKAHEAD_HORIZON_MS + 1)
      lookahead.resolve('event', Number.POSITIVE_INFINITY, media(n) * 1000 + 30)
    }
    expect(asked).toBe(1)
    expect(show(changes)).toEqual({ kind: 'paint', payload: 'event', exact: true })
    expect(show(changes + 1).kind).toBe('shown')
    expect(lookahead.next(media(changes + 1) * 1000, 1)).toBeNull()
  })

  test('leaves the page alone while painting is slow', () => {
    const { lookahead, warm } = setup()
    warm()
    const now = media(2) * 1000 + 1
    for (let n = 0; n < 4; n++) lookahead.notePaint(20)
    expect(lookahead.next(now, 1)).toBeNull()
    lookahead.notePaint(1)
    expect(lookahead.next(now, 1)).toBeCloseTo(media(3), 5)
  })

  test('reports event changes behind a picture that stays the same', () => {
    const { lookahead, show, warm } = setup()
    warm()
    lookahead.noteShown(media(2), toMs(media(4)))
    lookahead.next(media(2) * 1000, 1)
    lookahead.resolve(null, 9000, media(2) * 1000 + 1)
    expect(show(3)).toEqual({ kind: 'shown', boundary: false })
    expect(show(4)).toEqual({ kind: 'shown', boundary: true })
    expect(show(5)).toEqual({ kind: 'shown', boundary: false })
  })

  test('holds a limited number of frames', () => {
    const { lookahead, warm } = setup()
    warm()
    const now = media(2) * 1000
    for (let i = 0; i < MAX_HELD_FRAMES; i++) {
      expect(lookahead.next(now, 1)).toBeCloseTo(media(3 + i), 5)
      lookahead.resolve(`${i}`, 0, now + 1)
    }
    expect(lookahead.next(now, 1)).toBeNull()
  })

  test('aims at later frames when rendering takes longer than a frame', () => {
    const { lookahead, recycled, show, warm } = setup()
    warm()
    const period = 1000 / FPS
    lookahead.next(media(2) * 1000, 1)
    lookahead.resolve('late', 0, media(2) * 1000 + 2.5 * period)
    // Frame 3 is over, but newer than what is shown
    expect(show(4)).toEqual({ kind: 'paint', payload: 'late', exact: false })
    const target = lookahead.next(media(4) * 1000, 1)!
    expect(Math.round(target * FPS)).toBeGreaterThanOrEqual(6)
    expect(show(5).kind).toBe('wait')
    lookahead.resolve('on time', 0, media(4) * 1000 + 2.5 * period)
    expect(show(Math.round(target * FPS))).toEqual({ kind: 'paint', payload: 'on time', exact: true })
    expect(recycled).toEqual([])
  })

  test('drops frames that were passed and everything after a change', () => {
    const { lookahead, recycled, show, warm } = setup()
    warm()
    const now = media(2) * 1000
    lookahead.next(now, 1)
    lookahead.resolve('a', 0, now + 1)
    lookahead.next(now, 1)
    lookahead.resolve('b', 0, now + 2)
    expect(show(4)).toEqual({ kind: 'paint', payload: 'b', exact: true })
    expect(recycled).toEqual(['a'])

    lookahead.next(media(4) * 1000, 1)
    lookahead.clear()
    expect(show(5).kind).toBe('miss')
    lookahead.resolve('old', 0, now + 3)
    expect(recycled).toEqual(['a', 'old'])
    expect(lookahead.takeForce()).toBe(true)
    expect(lookahead.takeForce()).toBe(false)
  })

  test('does not run without a rhythm or with reverse playback', () => {
    const { lookahead, show } = setup()
    show(0)
    show(1)
    expect(lookahead.next(0, 1)).toBeNull()
    show(2)
    expect(lookahead.next(media(2) * 1000, 0)).toBeNull()
    expect(lookahead.next(media(2) * 1000, -1)).toBeNull()
    expect(lookahead.next(media(2) * 1000, 2)).not.toBeNull()
  })
})
