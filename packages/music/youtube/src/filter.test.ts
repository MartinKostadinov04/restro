// The two fixes the MVP's filter was ported with (#522), tested as fixes and not only as code.
import { describe, expect, it } from 'vitest'

import { cleanText, durationMs, isRecording, isSongTitle } from './filter'

describe('fix 1: whole-word matching', () => {
  it('drops a title that names a spoken format, in English and in Bulgarian', () => {
    for (const title of [
      'Music Makers Podcast - 112',
      'The podcasts of 2026',
      'Музикален подкаст - епизод 7',
      'подкастът за музика',
      'Интервю с групата',
      'Interview with the band',
      'Audiobook - chapter one',
      'аудиокнига част 2',
      'Talk-show special',
      'ток шоу на живо',
      'Reaction - first time hearing this',
      'реакция на новия албум',
      'Guitar tutorial - how to play it',
      'урок по пиано',
    ]) {
      expect(isSongTitle(title), title).toBe(false)
    }
  })

  it('keeps a title whose word merely contains one of them', () => {
    for (const title of [
      'Podcasting Blues - The Signals',
      'Coldplay - Yellow',
      'Interviewer - The Session',
      'Tutorials of Love',
      'Реакциите - жива музика',
      'Разговорливата - ДжазБенд',
    ]) {
      expect(isSongTitle(title), title).toBe(true)
    }
  })

  it('reads a title normalised, so full-width or decomposed letters do not slip through', () => {
    expect(isSongTitle('Ｐｏｄｃａｓｔ - episode 1')).toBe(false)
  })
})

describe('fix 2: title-or-channel evidence that a result is a recording', () => {
  it('takes an "artist - title" title, with any of the dashes or a pipe', () => {
    // The artist side needs two characters at least, which is the MVP's `.{2,100}`: a one-letter
    // "A - B" is not evidence of anything.
    for (const title of ['Coldplay - Yellow', 'Галена – Ех, че си стока', 'AB | CD']) {
      expect(isRecording(title, 'Some Channel'), title).toBe(true)
    }
  })

  it('takes a release marker in the title', () => {
    for (const title of [
      'Yellow (Official Video)',
      'Yellow official music video',
      'Yellow lyrics',
      'Yellow visualizer',
      'Yellow visualiser',
      'Yellow (Remix)',
      'Yellow (Remastered)',
      'Yellow karaoke',
      'Жълто караоке',
      'Жълто официално видео',
      'Yellow audio',
      'Yellow cover',
    ]) {
      expect(isRecording(title, 'Some Channel'), title).toBe(true)
    }
  })

  it("takes the service's own music channels", () => {
    expect(isRecording('Yellow', 'Coldplay - Topic')).toBe(true)
    expect(isRecording('Yellow', 'ColdplayVEVO')).toBe(true)
  })

  it('refuses a bare title on a channel that says nothing', () => {
    expect(isRecording('Yellow', 'Some Channel')).toBe(false)
    expect(isRecording('a song about the weather', 'Uploads')).toBe(false)
  })
})

describe('the length and the text', () => {
  it('reads the length the service gives, and nothing it does not', () => {
    expect(durationMs('PT4M32S')).toBe(272_000)
    expect(durationMs('PT1H2M4S')).toBe(3_724_000)
    expect(durationMs('PT0S')).toBe(0)
    expect(durationMs('P1D')).toBe(0)
    expect(durationMs(undefined)).toBe(0)
    expect(durationMs(null)).toBe(0)
  })

  it('strips control characters and angle brackets, trims and cuts', () => {
    expect(cleanText('  <b>Yellow</b>\u0007  ', 180)).toBe('bYellow/b')
    expect(cleanText('x'.repeat(300), 180)).toHaveLength(180)
  })
})
