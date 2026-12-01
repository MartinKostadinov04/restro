// The guest's song screen contract (#524): the wire shapes carry no table, a request's stage is a
// place or none and never a time, and the provider's brand mark stands with its link and its terms
// (D182 point 6). The mark's own file is checked by the web app's test of its public folder.
import { describe, expect, it } from 'vitest'

import {
  SONG_REFUSALS,
  SONG_SOURCE,
  SONG_SOURCE_MARKS,
  SongAskRequestSchema,
  SongGuestRequestSchema,
  SongPaymentReplySchema,
  SongsStateSchema,
  SongWithdrawRequestSchema,
  songRefusalOf,
  songSourceView,
  songStage,
} from './songs'

const ORG = 'tn_0123456789abcdefABCDEF'
const VENUE = 'vn_0123456789abcdefABCDEF'
const REQUEST = 'sq_0123456789abcdefABCDEF'

const asked = {
  organization: ORG,
  venue: VENUE,
  actionId: '6f1c0f0e-5c1c-4a64-9a43-0d0f3f7c9a11',
  providerRef: 'dQw4w9WgXcQ',
}

const request = (over: Record<string, unknown> = {}) =>
  SongGuestRequestSchema.parse({
    id: REQUEST,
    kind: 'song',
    title: 'Song',
    artist: 'Artist',
    isFree: false,
    status: 'waiting',
    place: 2,
    greeting: null,
    moneyState: 'held',
    reason: null,
    amountMinor: 500,
    currency: 'EUR',
    canWithdraw: true,
    withdrawn: false,
    ...over,
  })

describe('what a guest’s phone sends', () => {
  it('carries no table: a table, a sitting or a bill is refused, not ignored (D170, row 1.8)', () => {
    expect(SongAskRequestSchema.safeParse(asked).success).toBe(true)
    for (const extra of ['tableId', 'table', 'tableCode', 'sittingId', 'billId']) {
      expect(
        SongAskRequestSchema.safeParse({ ...asked, [extra]: 'tb_0123456789abcdefABCDEF' }).success,
      ).toBe(false)
      expect(
        SongWithdrawRequestSchema.safeParse({
          organization: ORG,
          venue: VENUE,
          songRequestId: REQUEST,
          [extra]: 'x',
        }).success,
      ).toBe(false)
    }
  })

  it('takes a name and a greeting only within the command’s own limits', () => {
    expect(SongAskRequestSchema.safeParse({ ...asked, guestName: 'A'.repeat(41) }).success).toBe(
      false,
    )
    expect(
      SongAskRequestSchema.safeParse({ ...asked, greetingText: 'x'.repeat(201) }).success,
    ).toBe(false)
    expect(
      SongAskRequestSchema.safeParse({ ...asked, guestName: 'Ana', greetingText: 'Hi' }).success,
    ).toBe(true)
  })

  it('never takes a price or an amount from the phone', () => {
    for (const extra of ['amountMinor', 'price', 'free']) {
      expect(SongAskRequestSchema.safeParse({ ...asked, [extra]: 1 }).success).toBe(false)
    }
  })
})

describe('what the phone reads back', () => {
  it('has no field that could hold a time, a table or another guest', () => {
    const keys = [
      ...Object.keys(SongGuestRequestSchema.shape),
      ...Object.keys(SongsStateSchema.shape),
      ...Object.keys(SongPaymentReplySchema.shape),
    ]
    for (const key of keys) {
      expect(key, key).not.toMatch(
        /^eta$|estimate|wait(ing)?(Time|Minutes|Seconds)|table|session|hash/i,
      )
    }
  })
})

describe('the stage of a request', () => {
  it('is the card step until the hold stands', () => {
    expect(songStage(request({ moneyState: 'priced' })).kind).toBe('card')
    expect(songStage(request({ moneyState: 'awaiting_guest' })).kind).toBe('card')
  })

  it('is a place once the hold stands, and the place is a fact', () => {
    expect(songStage(request())).toEqual({ kind: 'waiting', place: 2 })
  })

  it('has no place for a free request (D165)', () => {
    expect(songStage(request({ isFree: true, moneyState: null, place: 4 }))).toEqual({
      kind: 'waiting',
      place: null,
    })
  })

  it('is "with the DJ" once it reaches the set, with no place', () => {
    expect(songStage(request({ status: 'with_dj', place: null }))).toEqual({ kind: 'with_dj' })
  })

  it('is played once the money was taken, and only then', () => {
    expect(songStage(request({ status: 'played', moneyState: 'captured' })).kind).toBe('played')
    expect(songStage(request({ status: 'with_dj', moneyState: 'held' })).kind).toBe('with_dj')
  })

  it('names the release, never a refund, when the hold is let go', () => {
    expect(
      songStage(
        request({ status: 'released', moneyState: 'released', reason: 'not_played_in_time' }),
      ),
    ).toEqual({ kind: 'ended', outcome: 'notInTime' })
    expect(
      songStage(
        request({ status: 'released', moneyState: 'released', reason: 'card_not_completed' }),
      ),
    ).toEqual({ kind: 'ended', outcome: 'notCompleted' })
    expect(
      songStage(request({ withdrawn: true, status: 'withdrawn', reason: 'guest_withdrew' })),
    ).toEqual({ kind: 'ended', outcome: 'withdrawn' })
  })

  it('never throws on a word it does not know', () => {
    expect(() =>
      songStage(request({ status: 'something_new', moneyState: 'strange' })),
    ).not.toThrow()
  })
})

describe('refusals', () => {
  it('maps a command’s code to the screen’s words and anything else to "unavailable"', () => {
    expect(songRefusalOf('requests_closed')).toBe('not_taking')
    expect(songRefusalOf('requests_off')).toBe('not_taking')
    expect(songRefusalOf('song_on_cooldown')).toBe('song_on_cooldown')
    expect(songRefusalOf('no_payment_handle')).toBe('paying_unavailable')
    expect(songRefusalOf('something_unheard_of')).toBe('unavailable')
    for (const code of SONG_REFUSALS) expect(songRefusalOf(code)).toBe(code)
  })
})

describe('the provider’s brand mark (D182 point 6)', () => {
  const source = songSourceView()

  it('is one of the provider’s three published marks, served from this app, never a venue asset', () => {
    expect(SONG_SOURCE_MARKS).toContain(SONG_SOURCE.mark)
    expect(source.mark.src).toMatch(/^\/provider\/[a-z-]+\.svg$/)
    expect(source.mark.src).not.toMatch(/^\/a\/|as_/)
  })

  it('links back to the provider, and links to its terms, over https', () => {
    expect(source.markHref).toMatch(/^https:\/\/www\.youtube\.com\/?$/)
    expect(source.termsHref).toMatch(/^https:\/\/www\.youtube\.com\/t\/terms$/)
  })

  it('keeps the mark’s own proportions: no stretching', () => {
    expect(source.mark.width / source.mark.height).toBeCloseTo(154 / 24, 1)
  })
})
