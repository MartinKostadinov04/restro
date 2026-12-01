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
  songAmountText,
  songFormEndsText,
  songRefusalOf,
  songSourceView,
  songStage,
  songStringsFor,
  songTotalMinor,
} from './songs'
import { stringsFor } from './strings'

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
    ahead: null,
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

  it('takes a greeting on its own with no song, and refuses an ask that names neither', () => {
    const { providerRef: _song, ...noSong } = asked
    expect(SongAskRequestSchema.safeParse({ ...noSong, greetingText: 'Hi Ana' }).success).toBe(true)
    expect(SongAskRequestSchema.safeParse(noSong).success).toBe(false)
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

// ─── The screen's words (#524, copy fixes of the move into the shell) ──────────────────────────────

describe('the song screen words', () => {
  const locales = ['en_US', 'bg_BG'] as const

  it('speaks of the money as held at the decision, on the waiting screen and in the release', () => {
    const words = {
      en_US: { held: /held/, forbidden: /frozen|freez/i },
      bg_BG: { held: /запазена|запазен/, forbidden: /блокиран|замразен/i },
    }
    for (const locale of locales) {
      const songs = songStringsFor(locale)
      const rule = songs.hold.rule(90)
      expect(rule).toMatch(words[locale].held)
      expect(rule).toContain('90')
      expect(songs.mine.released).toMatch(words[locale].held)
      expect(songs.card.text).toMatch(words[locale].held)
      for (const line of [rule, songs.mine.released, songs.card.text]) {
        expect(line).not.toMatch(words[locale].forbidden)
      }
    }
  })

  it('writes the Bulgarian for the DJ in words, with a lowercase "ви"', () => {
    const all = JSON.stringify(songStringsFor('bg_BG'), (_key, value) =>
      typeof value === 'function' ? value('x', 'y') : value,
    )
    expect(all).not.toMatch(/DJ-/)
    expect(all).not.toMatch(/(^|[^А-Яа-я])Ви(?![А-Яа-я])/)
    expect(songStringsFor('bg_BG').decide.change).toBe('Избери друга песен')
    expect(songStringsFor('bg_BG').mine.another).toBe('Заяви друга песен')
  })

  it('has the entry and a word for every refusal, in both languages', () => {
    expect(songStringsFor('en_US').entry).toBe('Ask for a song')
    expect(songStringsFor('bg_BG').entry).toBe('Поискай песен')
    for (const locale of locales) {
      for (const refusal of SONG_REFUSALS) {
        expect(songStringsFor(locale).refusal[refusal].length).toBeGreaterThan(0)
      }
    }
    expect(songStringsFor('en_US').refusal.already_supporting).toBe(
      'You already support this request. Choose another song.',
    )
    expect(songStringsFor('bg_BG').refusal.already_supporting).toBe(
      'Вече подкрепяте тази заявка. Изберете друга песен.',
    )
    // The subject "заявки" is plural.
    const plural = 'В момента плащането не е налично, затова не могат да се приемат заявки.'
    expect(songStringsFor('bg_BG').cannotPay).toBe(plural)
    expect(songStringsFor('bg_BG').refusal.paying_unavailable).toBe(plural)
    expect(songStringsFor('bg_BG').refusal.already_with_dj).toBe(
      'Вече е при диджея, затова не може да се оттегли.',
    )
    expect(songStringsFor('en_US').cannotPay).toBe(
      'Paying isn’t available here right now, so requests can’t be taken.',
    )
  })

  it('promises no time anywhere but the venue’s own release rule', () => {
    const PROMISE = /\b(about|around|approx|roughly|eta|soon|shortly)\b|около|приблизително|скоро/i
    for (const locale of locales) {
      const songs = songStringsFor(locale)
      const lines = [
        songs.mine.waiting,
        songs.mine.withDj,
        songs.mine.place(3),
        songs.mine.played,
        songs.intro,
      ]
      for (const line of lines) {
        expect(line).not.toMatch(PROMISE)
        expect(line).not.toMatch(/\d+\s*(min|мин|sec|сек)/i)
      }
    }
  })
})

describe('the money is taken, never charged (GLOSSARY "Taken")', () => {
  it('says taken in every line about a song request’s money, in both languages', () => {
    for (const locale of ['en_US', 'bg_BG'] as const) {
      const songs = songStringsFor(locale)
      const lines = [
        songs.hold.rule(90),
        songs.mine.releasedNotInTime(90),
        songs.mine.released,
        ...Object.values(stringsFor(locale).services.songMoney),
      ]
      for (const line of lines) expect(line).not.toMatch(/charged|удържа|удържан/i)
    }
    expect(songStringsFor('en_US').mine.released).toBe(
      'The money was only held, never taken, and it has been released.',
    )
    expect(songStringsFor('bg_BG').mine.released).toBe(
      'Сумата беше само запазена, не е взета, и вече е освободена.',
    )
  })

  it('announces the number of songs found, as a numeral', () => {
    expect(songStringsFor('en_US').search.found(1)).toBe('1 song found')
    expect(songStringsFor('en_US').search.found(3)).toBe('3 songs found')
    expect(songStringsFor('bg_BG').search.found(1)).toBe('Намерена е 1 песен')
    expect(songStringsFor('bg_BG').search.found(12)).toBe('Намерени са 12 песни')
    expect(songStringsFor('en_US').search.placeholder).toBe('Song or artist…')
    expect(songStringsFor('bg_BG').search.placeholder).toBe('Песен или изпълнител…')
  })
})

describe('the card deadline', () => {
  it('is written in the venue’s zone, and null for a zone or an instant that is not one', () => {
    expect(songFormEndsText('2026-11-26T20:30:00Z', 'Europe/Sofia', 'en_US')).toBe('22:30')
    expect(songFormEndsText('2026-11-26T20:30:00Z', 'UTC', 'en_US')).toBe('20:30')
    expect(songFormEndsText('2026-11-26T20:30:00Z', 'Not/AZone', 'en_US')).toBeNull()
    expect(songFormEndsText('not a time', 'UTC', 'bg_BG')).toBeNull()
  })

  it('is part of what the phone reads: the venue’s time zone', () => {
    expect(Object.keys(SongsStateSchema.shape)).toContain('timeZone')
  })
})

describe('what the host binds', () => {
  it('adds the greeting’s own price in integer minor units, never a float', () => {
    const price = { requestMinor: 500, tiedGreetingMinor: 250 }
    expect(songTotalMinor(price, false)).toBe(500)
    expect(songTotalMinor(price, true)).toBe(750)
    expect(songTotalMinor({ requestMinor: 500, tiedGreetingMinor: null }, true)).toBe(500)
  })

  it('writes an amount in the guest’s language', () => {
    expect(songAmountText(750, 'EUR', 'en_US')).toMatch(/7\.50/)
    expect(songAmountText(750, 'EUR', 'bg_BG')).toMatch(/7,50/)
  })
})
