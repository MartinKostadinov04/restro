// The guest's song screen contract (#524): the wire shapes carry no table, a request's stage is a
// place or none and never a time, and the provider's brand mark stands with its link and its terms
// (D182 point 6). The mark's own file is checked by the web app's test of its public folder.
import { describe, expect, it } from 'vitest'
import {
  type DrawableSongSourceMark,
  GUEST_SONG_REFUSALS,
  guestSongRefusalOf,
  SONG_SOURCE,
  SONG_SOURCE_MARKS,
  SongAskRequestSchema,
  SongGuestRequestSchema,
  SongOrderGreetingRequestSchema,
  SongPaymentReplySchema,
  SongSupportReplySchema,
  SongSupportRequestSchema,
  SongsStateSchema,
  SongWithdrawRequestSchema,
  songAmountText,
  songFormEndsText,
  songQueueViewOf,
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
    // Their own ask, which the request's kind is not once another guest has paid for the same song
    // (D199). It follows `isFree` unless a case sets it, so every case below reads as it did.
    ownFree: over.isFree ?? false,
    status: 'waiting',
    place: 2,
    attachedToId: null,
    ahead: null,
    moneyState: 'held',
    reason: null,
    amountMinor: 500,
    currency: 'EUR',
    canWithdraw: true,
    withdrawn: false,
    moneyWasHeld: true,
    report: null,
    canReport: false,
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

  it('takes a name only within the command’s own limits', () => {
    expect(SongAskRequestSchema.safeParse({ ...asked, guestName: 'A'.repeat(41) }).success).toBe(
      false,
    )
    expect(SongAskRequestSchema.safeParse({ ...asked, guestName: 'Ana' }).success).toBe(true)
  })

  // A greeting is its own order on its own route (D203): the ask carries a song and no words, and
  // the order carries words and at most one song of theirs to be read with.
  it('refuses a greeting on the ask, and an ask with no song', () => {
    expect(SongAskRequestSchema.safeParse({ ...asked, greetingText: 'Hi Ana' }).success).toBe(false)
    const { providerRef: _song, ...noSong } = asked
    expect(SongAskRequestSchema.safeParse(noSong).success).toBe(false)
  })

  it('takes a greeting’s words only within the command’s own limits', () => {
    const order = { ...asked, greetingText: 'Hi Ana' }
    expect(SongOrderGreetingRequestSchema.safeParse(order).success).toBe(false)
    const { providerRef: _song, ...words } = order
    expect(SongOrderGreetingRequestSchema.safeParse(words).success).toBe(true)
    expect(
      SongOrderGreetingRequestSchema.safeParse({ ...words, greetingText: 'x'.repeat(201) }).success,
    ).toBe(false)
    expect(SongOrderGreetingRequestSchema.safeParse({ ...words, greetingText: '' }).success).toBe(
      false,
    )
  })

  // The attachment is one of their own song requests and nothing else: never a provider's ref,
  // never another kind of id, and never a price or an amount (D203).
  it('takes the song a greeting is read with as one of our own request ids, or none', () => {
    const { providerRef: _song, ...words } = { ...asked, greetingText: 'Hi Ana' }
    expect(
      SongOrderGreetingRequestSchema.safeParse({ ...words, attachedToId: REQUEST }).success,
    ).toBe(true)
    for (const wrong of ['dQw4w9WgXcQ', 'sb_0123456789abcdefABCDEF', VENUE, 'sq_']) {
      expect(
        SongOrderGreetingRequestSchema.safeParse({ ...words, attachedToId: wrong }).success,
        wrong,
      ).toBe(false)
    }
    for (const extra of ['amountMinor', 'price', 'free']) {
      expect(
        SongOrderGreetingRequestSchema.safeParse({ ...words, [extra]: 1 }).success,
        extra,
      ).toBe(false)
    }
  })

  it('never takes a price or an amount from the phone', () => {
    for (const extra of ['amountMinor', 'price']) {
      expect(SongAskRequestSchema.safeParse({ ...asked, [extra]: 1 }).success).toBe(false)
    }
  })

  // The second door (D162, #992): the phone may say it chose a free request, and only that. The
  // venue's permission is the command's to check, so the wire takes the flag as a yes or no and
  // nothing else, and only on a song: a greeting has no second door of its own (D203).
  it('takes the guest’s choice of a free song request as a plain yes, and nothing else', () => {
    expect(SongAskRequestSchema.safeParse({ ...asked, free: true }).success).toBe(true)
    expect(SongAskRequestSchema.safeParse({ ...asked, free: false }).success).toBe(true)
    expect(SongAskRequestSchema.safeParse({ ...asked, free: 1 }).success).toBe(false)
    expect(SongAskRequestSchema.safeParse({ ...asked, free: 'true' }).success).toBe(false)
  })

  it('takes no free choice on a greeting order', () => {
    const { providerRef: _song, ...words } = { ...asked, greetingText: 'Hi Ana' }
    expect(SongOrderGreetingRequestSchema.safeParse({ ...words, free: true }).success).toBe(false)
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
  it('reads a refused same-card tap as ended while the hold is still being let go (#747)', () => {
    // `songStage` substitutes `released` for a `cancelling` payment; pinned against a later edit.
    expect(
      songStage(request({ status: 'waiting', moneyState: 'cancelling', reason: 'same_card' })),
    ).toMatchObject({ kind: 'ended', outcome: 'sameCard' })
  })

  it('is the card step until the hold stands', () => {
    expect(songStage(request({ moneyState: 'priced' })).kind).toBe('card')
    expect(songStage(request({ moneyState: 'awaiting_guest' })).kind).toBe('card')
  })

  it('is the card step for a guest whose own hold does not stand, whoever asked (#747)', () => {
    // The row a guest's phone gets is built from their own `song_supports` row's payment, so the
    // gate reads that guest's state and never the asker's: a lost answer leaves them on the card
    // form.
    const mine = { status: 'waiting', canWithdraw: true, withdrawn: false }
    for (const moneyState of ['priced', 'awaiting_guest']) {
      expect(songStage(request({ ...mine, moneyState, place: null })).kind, moneyState).toBe('card')
    }
    expect(songStage(request({ ...mine, moneyState: 'held' })).kind).toBe('waiting')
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

  // **The two kinds are not the same one** (D199): a guest asked for this song free and a later
  // guest paid for it, so the request is paid and this guest still owes nothing. They are asked for
  // no card — the thing that would otherwise happen, because the gate read the request's kind — and
  // the place number the paid block gives the song is the one change they see.
  it('asks a free asker for no card once another guest has paid for their song (D199)', () => {
    const theirs = { isFree: false, ownFree: true, moneyState: null, moneyWasHeld: false }
    expect(songStage(request({ ...theirs, place: 3 }))).toEqual({ kind: 'waiting', place: 3 })
    // And nothing about money is said when it ends, either: the money that went was not theirs.
    expect(songStage(request({ ...theirs, status: 'played', place: null }))).toEqual({
      kind: 'played',
      outcome: null,
    })
  })

  it('is "with the DJ" once it reaches the set, with no place', () => {
    expect(songStage(request({ status: 'with_dj', place: null }))).toEqual({ kind: 'with_dj' })
  })

  it('is played once the money was taken, and only then', () => {
    expect(songStage(request({ status: 'played', moneyState: 'captured' })).kind).toBe('played')
    expect(songStage(request({ status: 'with_dj', moneyState: 'held' })).kind).toBe('with_dj')
  })

  it('carries the played stage’s own money answer, and none for a free request (#762)', () => {
    const played = { status: 'played', canWithdraw: false }
    expect(songStage(request({ ...played, moneyState: 'captured' }))).toEqual({
      kind: 'played',
      outcome: 'taken',
    })
    expect(songStage(request({ ...played, moneyState: 'held' }))).toEqual({
      kind: 'played',
      outcome: 'settling',
    })
    expect(
      songStage(request({ ...played, moneyState: 'released', reason: 'capture_refused' })),
    ).toEqual({ kind: 'played', outcome: 'playedNotTaken' })
    // A free request has a null payment, which songMoneyOutcome would answer as 'settling'.
    expect(songStage(request({ ...played, isFree: true, moneyState: null }))).toEqual({
      kind: 'played',
      outcome: null,
    })
  })

  it('names the release, never a refund, when the hold is let go', () => {
    expect(
      songStage(
        request({ status: 'released', moneyState: 'released', reason: 'not_played_in_time' }),
      ),
    ).toEqual({ kind: 'ended', outcome: 'notInTime', release: 'done' })
    expect(
      songStage(
        request({ status: 'released', moneyState: 'released', reason: 'card_not_completed' }),
      ),
    ).toEqual({ kind: 'ended', outcome: 'notCompleted', release: 'done' })
    expect(
      songStage(request({ withdrawn: true, status: 'withdrawn', reason: 'guest_withdrew' })),
    ).toEqual({ kind: 'ended', outcome: 'withdrawn', release: 'pending' })
  })

  it('the payment reply names a hold being let go apart from one let go (#770)', () => {
    const reply = (state: string) =>
      SongPaymentReplySchema.safeParse({ state, reason: null, form: null }).success
    expect(reply('releasing')).toBe(true)
    expect(reply('released')).toBe(true)
  })

  it('answers the release once: pending while held or cancelling, done once released (#770)', () => {
    const ended = { status: 'released', reason: 'not_played_in_time' }
    const release = (over: Record<string, unknown>) => {
      const stage = songStage(request({ ...ended, ...over }))
      return stage.kind === 'ended' ? stage.release : stage.kind
    }
    expect(release({ moneyState: 'held' })).toBe('pending')
    expect(release({ moneyState: 'cancelling' })).toBe('pending')
    expect(release({ moneyState: 'released' })).toBe('done')
    expect(release({ isFree: true, moneyState: null })).toBe('none')
    // Nothing was held while the card step was open: no release to speak of, so a new payment state
    // cannot quietly become `done`.
    for (const moneyState of ['awaiting_guest', 'priced', 'requested', null]) {
      expect(release({ moneyState }), String(moneyState)).toBe('none')
    }
    // `released` and `cancelling` are the worker's answer to an abandoned card form too: only the
    // Log's word that a hold stood makes them a release.
    expect(release({ moneyState: 'released', moneyWasHeld: false })).toBe('none')
    expect(release({ moneyState: 'cancelling', moneyWasHeld: false })).toBe('none')
    expect(release({ moneyState: 'held', moneyWasHeld: false })).toBe('pending')
    // A hold being let go with the request not yet marked ended is pending too.
    expect(songStage(request({ status: 'waiting', moneyState: 'cancelling' }))).toMatchObject({
      kind: 'ended',
      release: 'pending',
    })
  })

  it('answers the headline from the Log, in step with the release sub-line (#774)', () => {
    const ended = { status: 'released', moneyState: 'released', reason: 'not_played_in_time' }
    // The hold never stood: the headline and the sub-line both say so, and cannot disagree.
    expect(songStage(request({ ...ended, moneyWasHeld: false }))).toEqual({
      kind: 'ended',
      outcome: 'notCompleted',
      release: 'none',
    })
    expect(
      songStage(
        request({
          status: 'swept',
          moneyState: 'released',
          reason: 'night_ended',
          moneyWasHeld: false,
        }),
      ),
    ).toEqual({ kind: 'ended', outcome: 'notCompleted', release: 'none' })
    // A hold that did stand keeps its waited-its-turn headline.
    expect(songStage(request({ ...ended, moneyWasHeld: true }))).toEqual({
      kind: 'ended',
      outcome: 'notInTime',
      release: 'done',
    })
    // An abandoned form being let go reads the same pair.
    expect(
      songStage(request({ status: 'waiting', moneyState: 'cancelling', moneyWasHeld: false })),
    ).toMatchObject({ kind: 'ended', outcome: 'notCompleted', release: 'none' })
  })

  it('never gives a free request the payment line (#774, #767)', () => {
    for (const reason of ['not_played_in_time', 'night_ended', null]) {
      const stage = songStage(
        request({
          isFree: true,
          moneyState: null,
          moneyWasHeld: false,
          status: reason === 'night_ended' ? 'swept' : 'released',
          reason,
        }),
      )
      expect(stage, String(reason)).not.toMatchObject({ outcome: 'notCompleted' })
    }
  })

  it('never throws on a word it does not know', () => {
    expect(() =>
      songStage(request({ status: 'something_new', moneyState: 'strange' })),
    ).not.toThrow()
  })
})

describe('refusals', () => {
  it('maps a command’s code to the screen’s words and anything else to "unavailable"', () => {
    expect(guestSongRefusalOf('requests_closed')).toBe('not_taking')
    expect(guestSongRefusalOf('requests_off')).toBe('not_taking')
    expect(guestSongRefusalOf('song_on_cooldown')).toBe('song_on_cooldown')
    expect(guestSongRefusalOf('no_payment_handle')).toBe('paying_unavailable')
    expect(guestSongRefusalOf('something_unheard_of')).toBe('unavailable')
    // A greeting order's own refusals are named, never a generic error (D203, #1087): the guest
    // is told what cannot be picked, or that they already have as many greetings waiting as they may.
    for (const code of [
      'attachment_not_yours',
      'attachment_not_a_song',
      'attachment_settled',
      'greeting_limit_reached',
    ])
      expect(guestSongRefusalOf(code), code).toBe(code)
    for (const code of GUEST_SONG_REFUSALS) expect(guestSongRefusalOf(code)).toBe(code)
  })
})

describe('the provider’s brand mark (D182 point 6)', () => {
  const source = songSourceView()

  it('is one of the provider’s three published marks, served from this app, never a venue asset', () => {
    expect(SONG_SOURCE_MARKS).toContain(SONG_SOURCE.mark)
    expect(source.mark.src).toMatch(/^\/provider\/[a-z-]+\.png$/)
    expect(source.mark.srcDark).toMatch(/^\/provider\/[a-z-]+\.png$/)
    expect(source.mark.src).not.toMatch(/^\/a\/|as_/)
  })

  it('makes a mark whose files are not in the repo a compile error', () => {
    // @ts-expect-error the provider publishes `logo`, but its files are not in this repo
    const undrawable: DrawableSongSourceMark = 'logo'
    // Published, so the licence context keeps it; undrawable, so the type refuses it as `mark`.
    expect(SONG_SOURCE_MARKS).toContain(undrawable)
    expect(Object.keys(SONG_SOURCE.markFiles)).toEqual(['developed_with'])
    // This test is also checked by `tsc`: remove the directive above and typecheck fails.
  })

  it('gives each scheme the file whose ink reads on it: light gets -dark.png, dark gets -light.png', () => {
    expect(source.mark.src).toMatch(/-dark\.png$/)
    expect(source.mark.srcDark).toMatch(/-light\.png$/)
  })

  it('links back to the provider, and links to its terms, over https', () => {
    expect(source.markHref).toMatch(/^https:\/\/www\.youtube\.com\/?$/)
    expect(source.termsHref).toMatch(/^https:\/\/www\.youtube\.com\/t\/terms$/)
  })

  it('draws the mark 227 by 81, over the brand site’s 20 dp minimum', () => {
    expect(source.mark.width).toBe(227)
    expect(source.mark.height).toBe(81)
  })

  it('keeps the mark’s own proportions: no stretching', () => {
    expect(source.mark.width / source.mark.height).toBeCloseTo(700 / 250, 1)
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
      for (const refusal of GUEST_SONG_REFUSALS) {
        expect(songStringsFor(locale).refusal[refusal].length).toBeGreaterThan(0)
      }
    }
    expect(songStringsFor('en_US').refusal.already_supporting).toBe(
      'You already asked for this song. Choose another one.',
    )
    expect(songStringsFor('bg_BG').refusal.already_supporting).toBe(
      'Вече поискахте тази песен. Изберете друга.',
    )
    // The subject "заявки" is plural.
    const plural = 'В момента плащането не е налично, затова не могат да се приемат заявки.'
    expect(songStringsFor('bg_BG').cannotPay).toBe(plural)
    expect(songStringsFor('bg_BG').refusal.paying_unavailable).toBe(
      'В момента плащането не е налично, затова не могат да се приемат платени заявки.',
    )
    expect(songStringsFor('en_US').refusal.paying_unavailable).toBe(
      'Paying isn’t available here right now, so paid requests can’t be taken.',
    )
    expect(songStringsFor('bg_BG').decide.songCannotPay).toBe(
      'В момента плащането не е налично, затова тази песен не може да се заяви. Изберете друга.',
    )
    expect(songStringsFor('en_US').decide.songCannotPay).toBe(
      'Paying isn’t available here right now, so this song can’t be asked for. Choose another one.',
    )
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

describe('the money is taken, never charged (GLOSSARY "Captured")', () => {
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
  it('prices one order at a time in integer minor units, never a float (D203)', () => {
    const price = { requestMinor: 500, greetingMinor: 250 }
    expect(songTotalMinor(price, 'song')).toBe(500)
    expect(songTotalMinor(price, 'greeting')).toBe(250)
    // A greeting is its own order: a song's amount never carries a greeting's price with it.
    expect(songTotalMinor({ requestMinor: 500, greetingMinor: null }, 'greeting')).toBe(0)
  })

  it('writes an amount in the guest’s language', () => {
    expect(songAmountText(750, 'EUR', 'en_US')).toMatch(/7\.50/)
    expect(songAmountText(750, 'EUR', 'bg_BG')).toMatch(/7,50/)
  })
})

// Popularity (#528): the wire of a second ask, and tonight's queue as the screen draws it.

describe('what a guest’s phone sends to add an ask to a request (#528)', () => {
  const support = {
    organization: ORG,
    venue: VENUE,
    actionId: asked.actionId,
    songRequestId: REQUEST,
  }

  it('names the request and sends no money: there is one price and no bidding (row 1.3)', () => {
    expect(SongSupportRequestSchema.safeParse(support).success).toBe(true)
    for (const money of ['amountMinor', 'amount', 'priceMinor', 'tier', 'bidMinor']) {
      expect(SongSupportRequestSchema.safeParse({ ...support, [money]: 500 }).success).toBe(false)
    }
  })

  it('carries no table either (D170, row 1.8)', () => {
    for (const extra of ['tableId', 'table', 'tableCode', 'sittingId', 'billId']) {
      expect(
        SongSupportRequestSchema.safeParse({ ...support, [extra]: 'tb_0123456789abcdefABCDEF' })
          .success,
      ).toBe(false)
    }
  })

  it('needs an action id, which is what makes a lost answer tapped again cost once (D58)', () => {
    const { actionId: _id, ...without } = support
    expect(SongSupportRequestSchema.safeParse(without).success).toBe(false)
    expect(SongSupportRequestSchema.safeParse({ ...support, actionId: 'nope' }).success).toBe(false)
  })

  it('answers with his own card step, or with a refusal the screen words', () => {
    expect(
      SongSupportReplySchema.safeParse({
        ok: true,
        songRequestId: REQUEST,
        payment: { handle: 'A'.repeat(22) },
      }).success,
    ).toBe(true)
    expect(
      SongSupportReplySchema.safeParse({ ok: true, songRequestId: REQUEST, payment: null }).success,
    ).toBe(true)
    expect(
      SongSupportReplySchema.safeParse({ ok: false, refusal: 'already_supporting' }).success,
    ).toBe(true)
    // No amount comes back either: nothing on this wire says what anybody paid.
    expect(
      SongSupportReplySchema.safeParse({
        ok: true,
        songRequestId: REQUEST,
        payment: null,
        amountMinor: 500,
      }).success,
    ).toBe(false)
  })
})

describe('tonight’s queue as the screen draws it (#528)', () => {
  const OTHER = 'sq_0123456789abcdefABCDEG'
  const entry = (over: Record<string, unknown> = {}) => ({
    id: REQUEST,
    title: 'Song',
    artist: 'Artist',
    supporters: 1,
    place: 1,
    name: null,
    ...over,
  })
  const file = {
    venue_id: VENUE,
    service_date: '2026-12-01',
    with_dj: [entry({ id: OTHER, place: null, supporters: 3 })],
    waiting: [entry({ supporters: 2, place: 1 })],
    waiting_total: 7,
  } as Parameters<typeof songQueueViewOf>[0]

  it('marks the requests this phone already asked for, and no others (D166)', () => {
    const view = songQueueViewOf(file, [{ id: REQUEST, withdrawn: false }])
    expect(view.waiting[0]?.mine).toBe(true)
    expect(view.withDj[0]?.mine).toBe(false)
    expect(view.waitingTotal).toBe(7)
  })

  it('counts a second ask they took back as none of theirs: they may ask for it again', () => {
    const view = songQueueViewOf(file, [{ id: REQUEST, withdrawn: true }])
    expect(view.waiting[0]?.mine).toBe(false)
  })

  it('carries a place and the number of guests, and no amount at all (rows 1.3, 1.5)', () => {
    const view = songQueueViewOf(file, [])
    expect(view.waiting[0]).toEqual({
      id: REQUEST,
      title: 'Song',
      artist: 'Artist',
      supporters: 2,
      place: 1,
      name: null,
      mine: false,
    })
    // With the DJ there is no place: that set has no order inside it (D164).
    expect(view.withDj[0]?.place).toBeNull()
    expect(JSON.stringify(view)).not.toMatch(/amount|currency|minor|price/i)
  })
})

describe('the queue’s words (#528)', () => {
  const locales = ['en_US', 'bg_BG'] as const

  it('count people and never money, in both languages', () => {
    for (const locale of locales) {
      const queue = songStringsFor(locale).queue
      for (const line of [queue.wanted(1), queue.wanted(4), queue.place(2), queue.more(3)]) {
        expect(line).not.toMatch(/€|лв|EUR|BGN/i)
      }
      expect(queue.wanted(1)).not.toBe(queue.wanted(4))
      expect(queue.support.length).toBeGreaterThan(0)
      expect(queue.mine.length).toBeGreaterThan(0)
    }
  })

  // The price moved from the line above the list to the button of each paid row (#992, D197): it is
  // still said once, and now on the control the guest taps. Same intent, new home.
  it('says tonight’s price once, on the button they are about to commit with (D162, D197)', () => {
    expect(songStringsFor('en_US').queue.supportPaid('€5.00')).toContain('€5.00')
    expect(songStringsFor('bg_BG').queue.supportPaid('5,00 €')).toContain('5,00 €')
  })

  it('asks in the imperative and explains in the polite plural (the 12-01 ruling)', () => {
    const bg = songStringsFor('bg_BG').queue
    expect(bg.support).toBe('Поискай я')
    expect(bg.mine).toBe('Вече поискахте тази песен.')
  })

  it('says the fact they already asked for it in the same words as the refusal (copy rule 3)', () => {
    for (const locale of locales) {
      const words = songStringsFor(locale)
      expect(words.refusal.already_supporting.startsWith(words.queue.mine)).toBe(true)
    }
  })

  it('counts in numerals, one included (copy rule 6)', () => {
    expect(songStringsFor('en_US').queue.wanted(1)).toBe('1 guest wants it.')
    expect(songStringsFor('bg_BG').queue.wanted(1)).toBe('1 гост я иска.')
  })
})

describe('the stage of a request while card payments are stopped (#1290, D214 number 7)', () => {
  const stopped = (over: Record<string, unknown> = {}) =>
    songStage(request({ moneyState: 'held', moneyWasHeld: true, ...over }))

  it('is over once the stop is recorded, with the bank’s line only where a hold was made', () => {
    expect(stopped({ stopped: 'uncharged_held' })).toEqual({
      kind: 'ended',
      outcome: null,
      release: 'none',
      note: 'pausedHeld',
    })
    expect(stopped({ stopped: 'uncharged', moneyState: 'awaiting_guest' })).toMatchObject({
      kind: 'ended',
      note: 'paused',
    })
  })

  it('is being checked until then, and is never the card step', () => {
    expect(stopped({ stopped: 'checking' })).toMatchObject({
      kind: 'waiting',
      note: 'beingChecked',
    })
    expect(stopped({ stopped: 'checking', moneyState: 'awaiting_guest' })).toEqual({
      kind: 'checking',
      note: 'beingChecked',
    })
    expect(stopped({ stopped: 'checking', status: 'played' })).toEqual({
      kind: 'played',
      outcome: null,
      note: 'beingChecked',
    })
  })

  it('leaves a guest’s own free ask as it is, whoever else’s card is stopped', () => {
    const free = { isFree: false, ownFree: true, moneyState: null }
    expect(stopped({ ...free, stopped: 'checking' })).toEqual(stopped(free))
  })
})

describe('the stage of a request whose payment Restro lost access to (#1290)', () => {
  const lost = (over: Record<string, unknown> = {}) =>
    songStage(request({ moneyState: 'not_charged', moneyWasHeld: true, ...over }))

  it('keeps its place and says the card will not be charged', () => {
    expect(lost()).toEqual({ kind: 'waiting', place: 2, note: 'notCharged' })
    expect(lost({ status: 'with_dj' })).toEqual({ kind: 'with_dj', note: 'notCharged' })
  })

  it('is never the card step, in any status', () => {
    for (const moneyState of ['not_charged', 'outcome_unknown']) {
      for (const moneyWasHeld of [true, false]) {
        for (const status of ['waiting', 'with_dj', 'played', 'released', 'swept', 'not_played']) {
          expect(songStage(request({ moneyState, moneyWasHeld, status })).kind).not.toBe('card')
        }
      }
    }
  })

  it('is over where the hold never stood, with nothing for a bank to let go', () => {
    expect(lost({ moneyWasHeld: false })).toEqual({
      kind: 'ended',
      outcome: 'notCompleted',
      release: 'none',
    })
  })

  it('is over for a refused second tap on the same card, though the song goes on', () => {
    // The Log never says `held` for this tap: the hold is read at the provider and handed straight to
    // the release. It did stand, so the bank still has something to let go.
    expect(lost({ reason: 'same_card', moneyWasHeld: false })).toEqual({
      kind: 'ended',
      outcome: 'sameCard',
      release: 'none',
      note: 'bankReleases',
    })
  })

  it('leaves the bank to let the hold go once it is over, and claims no release of ours', () => {
    expect(lost({ status: 'played' })).toEqual({
      kind: 'played',
      outcome: 'playedNotTaken',
      note: 'bankReleases',
    })
    expect(lost({ status: 'released', reason: 'not_played_in_time' })).toEqual({
      kind: 'ended',
      outcome: 'notInTime',
      release: 'none',
      note: 'bankReleases',
    })
    expect(lost({ status: 'withdrawn', withdrawn: true, reason: 'guest_withdrew' })).toEqual({
      kind: 'ended',
      outcome: 'withdrawn',
      release: 'none',
      note: 'bankReleases',
    })
  })

  it('sends a payment nobody can confirm to the staff, played or not', () => {
    expect(lost({ status: 'played', moneyState: 'outcome_unknown' })).toEqual({
      kind: 'played',
      outcome: 'playedUnconfirmed',
      note: 'askStaff',
    })
    for (const status of ['waiting', 'with_dj', 'released', 'swept', 'not_played', 'withdrawn']) {
      expect(lost({ status, moneyState: 'outcome_unknown' }), status).toEqual({
        kind: 'ended',
        outcome: 'unconfirmed',
        release: 'none',
        note: 'askStaff',
      })
    }
  })

  it('says nothing of money to a guest whose own ask was free', () => {
    const free = { ownFree: true, moneyState: null, moneyWasHeld: false }
    expect(lost({ ...free, status: 'played' })).toEqual({ kind: 'played', outcome: null })
    expect(lost(free)).toEqual({ kind: 'waiting', place: 2 })
  })

  it('reads both endings in the payment reply', () => {
    for (const state of ['not_charged', 'outcome_unknown']) {
      expect(SongPaymentReplySchema.safeParse({ state, reason: null, form: null }).success).toBe(
        true,
      )
    }
  })
})
