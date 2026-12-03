// The wire shapes of a guest's report (#530; row 1.18): a fixed reason set, no free text, and an
// answer with nothing in it that could state a time.
import { newId } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  SONG_REPORT_REASONS,
  SONG_REPORT_REFUSALS,
  SONG_REPORT_REPLY_MAX,
  SONG_REPORT_STATES,
  SongGuestReportSchema,
  SongReportReplySchema,
  SongReportRequestSchema,
  songReportRefusalOf,
  songReportRefusalText,
} from './song-report'
import { stringsFor } from './strings'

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

describe('SongGuestReportSchema', () => {
  const report = (over: Record<string, unknown> = {}) => ({
    state: 'open',
    reason: 'song',
    reply: null,
    ...over,
  })

  it('carries the three states, the four reasons and a reply within the one limit', () => {
    for (const state of SONG_REPORT_STATES) {
      expect(SongGuestReportSchema.safeParse(report({ state })).success).toBe(true)
    }
    for (const reason of SONG_REPORT_REASONS) {
      expect(SongGuestReportSchema.safeParse(report({ reason })).success).toBe(true)
    }
    expect(
      SongGuestReportSchema.safeParse(
        report({ state: 'closed', reply: 'x'.repeat(SONG_REPORT_REPLY_MAX) }),
      ).success,
    ).toBe(true)
    expect(
      SongGuestReportSchema.safeParse(
        report({ state: 'closed', reply: 'x'.repeat(SONG_REPORT_REPLY_MAX + 1) }),
      ).success,
    ).toBe(false)
    for (const bad of [{ state: 'answered' }, { reason: 'other things' }, { reply: 7 }]) {
      expect(SongGuestReportSchema.safeParse(report(bad)).success).toBe(false)
    }
  })

  it('has no field that could state a time, a deadline or another guest', () => {
    for (const extra of [{ respondBy: 5 }, { repliedAt: '2026-12-03T00:00:00Z' }, { by: 'ann' }]) {
      expect(SongGuestReportSchema.safeParse(report(extra)).success).toBe(false)
    }
  })
})

describe('the sentence a refused report reads', () => {
  it('is Menu design’s own, and takes none from the song screen that would be untrue', () => {
    for (const locale of ['en_US', 'bg_BG'] as const) {
      const words = stringsFor(locale)
      // Already reported: the one sentence about this request, from the report's own words.
      expect(songReportRefusalText('report_open', locale)).toBe(words.songs.report.alreadyReported)
      // The screen's own two lines, which say the same thing for a report as for an ask.
      expect(songReportRefusalText('rate_limited', locale)).toBe(words.songs.refusal.rate_limited)
      expect(songReportRefusalText('unavailable', locale)).toBe(words.songs.refusal.unavailable)
      // The three whose nearest song-screen line would be untrue of a report: a request that ended
      // is exactly what he reports, a reason that cannot apply is no connection problem, and a
      // report types nothing to check. They take the guest surface's general refusal.
      for (const code of ['request_missing', 'reason_not_applicable', 'invalid_request'] as const) {
        expect(songReportRefusalText(code, locale)).toBe(words.services.refusedOther)
        expect(songReportRefusalText(code, locale)).not.toBe(words.songs.refusal.request_settled)
        expect(songReportRefusalText(code, locale)).not.toBe(words.songs.refusal.invalid_request)
      }
      // Every code of the list has a sentence, and none of them says when an answer comes (row
      // 1.18, D165). `rate_limited` is read past the check on purpose: its own line names the
      // minute before he may tap again, which is his next tap and not the venue's answer — and it
      // is the song screen's existing sentence either way, not this ticket's to reword.
      for (const code of SONG_REPORT_REFUSALS) {
        const said = songReportRefusalText(code, locale)
        expect(said.length, code).toBeGreaterThan(0)
        if (code === 'rate_limited') continue
        expect(said, code).not.toMatch(/soon|shortly|within|minute|hour|скоро|минут|час/i)
      }
    }
  })
})
