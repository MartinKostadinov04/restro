// The wire shapes of a guest's report (#530; row 1.18): a fixed reason set, no free text, and an
// answer with nothing in it that could state a time.
import { newId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  SONG_REPORT_REASONS,
  SONG_REPORT_REFUSALS,
  SongReportReplySchema,
  SongReportRequestSchema,
  songReportRefusalOf,
} from './song-report'

const form = (over: Record<string, unknown> = {}) => ({
  organization: newId('tn'),
  venue: newId('vn'),
  actionId: crypto.randomUUID(),
  songRequestId: newId('sq'),
  reason: 'song',
  ...over,
})

describe('SongReportRequestSchema', () => {
  it('takes exactly the four reasons and nothing else', () => {
    expect([...SONG_REPORT_REASONS]).toEqual(['song', 'greeting', 'money', 'other'])
    for (const reason of SONG_REPORT_REASONS) {
      expect(SongReportRequestSchema.safeParse(form({ reason })).success).toBe(true)
    }
    for (const reason of ['', 'Song', 'it did not play', undefined]) {
      expect(SongReportRequestSchema.safeParse(form({ reason })).success).toBe(false)
    }
  })

  it('has no field for free text, a table or a time', () => {
    for (const extra of [{ note: 'x' }, { text: 'x' }, { tableId: newId('tb') }, { at: 1 }]) {
      expect(SongReportRequestSchema.safeParse(form(extra)).success).toBe(false)
    }
  })
})

describe('SongReportReplySchema', () => {
  it('carries the request and a state and no deadline, estimate or time', () => {
    const id = newId('sq')
    expect(SongReportReplySchema.parse({ ok: true, songRequestId: id, state: 'open' })).toEqual({
      ok: true,
      songRequestId: id,
      state: 'open',
    })
    expect(
      SongReportReplySchema.safeParse({ ok: true, songRequestId: id, state: 'open', respondBy: 5 })
        .success,
    ).toBe(false)
  })

  it('names a refusal only from its own list', () => {
    for (const refusal of SONG_REPORT_REFUSALS) {
      expect(SongReportReplySchema.safeParse({ ok: false, refusal }).success).toBe(true)
    }
    expect(SongReportReplySchema.safeParse({ ok: false, refusal: 'busy' }).success).toBe(false)
    expect(songReportRefusalOf('report_open')).toBe('report_open')
    expect(songReportRefusalOf('busy')).toBe('unavailable')
  })
})
