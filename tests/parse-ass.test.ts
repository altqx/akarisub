import { describe, expect, test } from 'bun:test'
import { findEventsHeaderIndex, parseAss } from '../src/ts/utils'

describe('parseAss stopAtEvents slicing', () => {
  test('stops cleanly before [Events] across LF, CRLF, and CR line endings', () => {
    const base = [
      '[Script Info]',
      '; [Events] inside comment should not stop parsing',
      'Title: Sample',
      'PlayResX: 1920',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize',
      'Style: Default,Arial,48',
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Text',
      'Dialogue: 0,0:00:00.00,0:00:05.00,Default,Hello'
    ]

    for (const eol of ['\n', '\r\n', '\r']) {
      const ass = base.join(eol)
      const eventsIdx = findEventsHeaderIndex(ass)
      expect(eventsIdx).toBeGreaterThan(0)
      expect(ass.slice(eventsIdx).startsWith('[Events]')).toBe(true)

      const headerOnly = parseAss(ass, true)
      const full = parseAss(ass, false)
      expect(headerOnly.map((s) => s.name)).toEqual(['Script Info', 'V4+ Styles'])
      expect(full.map((s) => s.name)).toEqual(['Script Info', 'V4+ Styles', 'Events'])
      expect(headerOnly).toEqual(full.slice(0, 2))
      expect(headerOnly[1].body[1]).toEqual({
        key: 'Style',
        value: { Name: 'Default', Fontname: 'Arial', Fontsize: '48' }
      })
    }
  })

  test('handles [Events] at start, case-insensitively, or missing completely', () => {
    expect(parseAss('[Events]\nDialogue: 0,hi', true)).toEqual([])
    expect(parseAss('[Script Info]\nTitle: A\n[EVENTS]\nDialogue: 0,hi', true).map((s) => s.name)).toEqual([
      'Script Info'
    ])
    expect(parseAss('[Script Info]\nTitle: [Events]\n[Events] trailing\nKey: Val', true)).toEqual([
      {
        name: 'Script Info',
        body: [
          { key: 'Title', value: '[Events]' },
          { key: 'Key', value: 'Val' }
        ]
      }
    ])
    expect(findEventsHeaderIndex('[Script Info]\nTitle: No events')).toBe(-1)
  })
})
