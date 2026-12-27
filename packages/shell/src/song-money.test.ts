// The guest's words about a song request's money (#523; D163, decision log row 1.18).
//
// The acceptance line this file answers: **a release and a refund give the guest different words.**
// A refund is money that left the card and is coming back (the bill's `paidRefund*` lines); a
// release is a hold that was never a charge, and the guest is told that nothing was taken. No
// release may borrow the refund words, in either language, or say that money is on its way back.
// One line does say refunded: a song that played, its payment taken and all of it given back since
// (#1388).
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { SONG_MONEY_OUTCOMES, songMoneyOutcome } from './song-money'
import { stringsFor } from './strings'

const EN = stringsFor('en_US')
const BG = stringsFor('bg_BG')
const LOCALES = [
  ['English', EN],
  ['Bulgarian', BG],
] as const

/** The release outcomes: every one of them is money nobody took. */
const RELEASES = [
  'notPlayed',
  'withdrawn',
  'notInTime',
  'nightEnded',
  'notCompleted',
  'playedNotTaken',
] as const

/** What a refund says, in both languages: "refund", "refunded", "връщане", "върнато". */
const REFUND_WORDS = [/refund/i, /връщ/i, /върна/i, /възстанов/i]

describe("the words for a song request's money", () => {
  it.each(LOCALES)('has a line for every outcome in %s', (_name, strings) => {
    for (const outcome of SONG_MONEY_OUTCOMES) {
      const line = strings.services.songMoney[outcome]
      expect(line.trim().length, outcome).toBeGreaterThan(0)
    }
    // Every line is its own: nothing says two different things with one sentence.
    const lines = SONG_MONEY_OUTCOMES.map((outcome) => strings.services.songMoney[outcome])
    expect(new Set(lines).size).toBe(lines.length)
  })

  it.each(LOCALES)('never says refund about a release in %s (row 1.18)', (_name, strings) => {
    for (const outcome of RELEASES) {
      const line = strings.services.songMoney[outcome]
      for (const refund of REFUND_WORDS) expect(line, `${outcome}: ${line}`).not.toMatch(refund)
    }
  })

  it.each(LOCALES)('differs from the bill’s refund words in %s', (_name, strings) => {
    const refunds = [
      strings.services.paying.paidRefundSending,
      strings.services.paying.paidRefunded,
      strings.services.paying.paidRefundFailed,
    ]
    // The refund words are about money coming back, so they do say so: the test is that they are
    // not the words a song's release uses.
    expect(refunds.some((line) => REFUND_WORDS.some((word) => word.test(line)))).toBe(true)
    for (const outcome of RELEASES) {
      expect(refunds).not.toContain(strings.services.songMoney[outcome])
    }
  })
})

describe('which line is true for a song request', () => {
  it('says refunded only of a payment that was taken (#1388)', () => {
    const request = { status: 'played', reason: null, refundedInFull: true } as const
    expect(songMoneyOutcome({ ...request, moneyState: 'captured' })).toBe('playedRefunded')
    for (const moneyState of ['held', 'capturing', 'released', 'capture_failed']) {
      expect(songMoneyOutcome({ ...request, moneyState }), moneyState).not.toBe('playedRefunded')
    }
  })

  const held = { status: 'with_dj', moneyState: 'held', reason: null }

  it('says the money is only held while the song waits', () => {
    expect(songMoneyOutcome(held)).toBe('held')
    expect(
      songMoneyOutcome({ status: 'waiting', moneyState: 'awaiting_guest', reason: null }),
    ).toBe('held')
  })

  it('says the money was taken only where it was, which is a captured payment alone (#752)', () => {
    expect(songMoneyOutcome({ status: 'played', moneyState: 'captured', reason: null })).toBe(
      'taken',
    )
    // Marked played, the capture not yet made: the guest is not told he paid.
    expect(songMoneyOutcome({ status: 'played', moneyState: 'held', reason: null })).toBe(
      'settling',
    )
    expect(songMoneyOutcome({ status: 'with_dj', moneyState: 'captured', reason: null })).toBe(
      'taken',
    )
  })

  it('reads the play-mark as settling and the capture that follows it as taken (#752)', () => {
    // The worker picks a request up by `status === 'played' && markedAt !== null`
    // (`apps/worker/src/jobs/song-holds.ts`), so every captured request passes through this pair.
    const marked = { status: 'played', moneyState: 'held', reason: null }
    expect(songMoneyOutcome(marked)).toBe('settling')
    expect(songMoneyOutcome({ ...marked, moneyState: 'captured' })).toBe('taken')
  })

  it('keeps "the payment wasn’t completed" for the holds that never stood (#752)', () => {
    // The ticket's second case. The two lines are pinned side by side rather than as one sequence:
    // a request that reached `played` can never read `notCompleted`, because the released branch
    // takes the status before the reason, so no sequence runs from `settling` into that line.
    expect(songMoneyOutcome({ status: 'played', moneyState: 'held', reason: null })).toBe(
      'settling',
    )
    for (const reason of ['card_not_completed', 'hold_refused', 'hold_expired', 'hold_unknown']) {
      expect(songMoneyOutcome({ status: 'waiting', moneyState: 'released', reason }), reason).toBe(
        'notCompleted',
      )
    }
  })

  it('never tells a guest he paid while his money is still in flight (D72, #752)', () => {
    // No money state short of `captured` may reach the paid line, whatever the request says.
    for (const moneyState of ['priced', 'awaiting_guest', 'held', 'cancelling']) {
      const outcome = songMoneyOutcome({ status: 'played', moneyState, reason: null })
      expect(outcome, moneyState).not.toBe('taken')
      expect(outcome, moneyState).toBe('settling')
    }
  })

  it('tells a played request whose capture was refused that nothing was taken (#752)', () => {
    // The whole way a refused capture travels: the hold stands, the provider refuses, the payment
    // is marked `cancelling` while the hold is let go, and only then is it `released`.
    const marked = { status: 'played', moneyState: 'held', reason: null }
    expect(songMoneyOutcome(marked)).toBe('settling')
    expect(
      songMoneyOutcome({ ...marked, moneyState: 'cancelling', reason: 'capture_refused' }),
    ).toBe('settling')
    expect(songMoneyOutcome({ ...marked, moneyState: 'released', reason: 'capture_refused' })).toBe(
      'playedNotTaken',
    )
  })

  it('reads a guest’s own withdrawal as theirs, even once the song played (#752)', () => {
    // Live today, not defensive: `core/service/songs/ask.ts` allows a withdrawal while the request
    // is `waiting` and drops the request only once every guest has gone, so a guest may take
    // their ask off a song other guests keep alive - and that song then plays. The true line is
    // his own act, not a venue that failed to take his money.
    expect(
      songMoneyOutcome({ status: 'played', moneyState: 'released', reason: 'guest_withdrew' }),
    ).toBe('withdrawn')
  })

  it('reads a refused same-card tap beside his own act, before the played check (#747)', () => {
    // The song then plays for the others: his own refused tap is still what he must read, not
    // "Played · nothing was taken", which tells him nothing about it.
    expect(
      songMoneyOutcome({ status: 'played', moneyState: 'released', reason: 'same_card' }),
    ).toBe('sameCard')
    // The hold is still being let go when the song plays: `settling` would be about money the
    // venue is taking, and nothing is being taken from him.
    expect(
      songMoneyOutcome({ status: 'played', moneyState: 'cancelling', reason: 'same_card' }),
    ).toBe('sameCard')
    expect(
      songMoneyOutcome({ status: 'waiting', moneyState: 'released', reason: 'same_card' }),
    ).toBe('sameCard')
    expect(songMoneyOutcome({ status: 'swept', moneyState: 'released', reason: 'same_card' })).toBe(
      'sameCard',
    )
  })

  it("says Menu design's two sentences, character for character (D105)", () => {
    expect(EN.services.songMoney.sameCard).toBe(
      'This song was already asked for with this card, so nothing was taken. To ask for it too, pay with another card.',
    )
    expect(BG.services.songMoney.sameCard).toBe(
      'С тази карта тази песен вече е поискана, затова нищо не е взето. За да я поискате и вие, платете с друга карта.',
    )
  })

  it('tells every played release nothing was taken, whatever the reason (property)', () => {
    const reasons = fc.oneof(
      fc.constantFrom(
        'capture_refused',
        'hold_expired',
        'hold_refused',
        'hold_unknown',
        'card_not_completed',
        'paying_unavailable',
        'not_played_in_time',
        'night_ended',
        'played_recently',
        'not_my_set',
      ),
      fc.string({ maxLength: 40 }),
    )
    fc.assert(
      fc.property(
        reasons.filter((reason) => reason !== 'guest_withdrew' && reason !== 'same_card'),
        (reason) => {
          expect(
            songMoneyOutcome({ status: 'played', moneyState: 'released', reason }),
            reason,
          ).toBe('playedNotTaken')
        },
      ),
    )
  })

  it('names each release by what happened, and never by a refund', () => {
    const cases = [
      [{ status: 'released', moneyState: 'released', reason: 'not_played_in_time' }, 'notInTime'],
      [{ status: 'swept', moneyState: 'released', reason: 'night_ended' }, 'nightEnded'],
      [{ status: 'withdrawn', moneyState: 'released', reason: 'guest_withdrew' }, 'withdrawn'],
      [{ status: 'refused', moneyState: 'released', reason: 'not_my_set' }, 'notPlayed'],
      [{ status: 'not_played', moneyState: 'released', reason: 'played_recently' }, 'notPlayed'],
      [{ status: 'waiting', moneyState: 'released', reason: 'card_not_completed' }, 'notCompleted'],
      [{ status: 'waiting', moneyState: 'released', reason: 'hold_expired' }, 'notCompleted'],
      // A refused capture is only reachable from a standing hold, which only a played request has
      // (`core/service/songs/money.ts` allows the reason from `held` alone), so the status is the
      // one that can occur: the song played and the money never moved.
      [{ status: 'played', moneyState: 'released', reason: 'capture_refused' }, 'playedNotTaken'],
    ] as const
    for (const [view, outcome] of cases) expect(songMoneyOutcome(view), outcome).toBe(outcome)
  })

  it('falls back to "nothing was taken" for a reason it does not know', () => {
    expect(
      songMoneyOutcome({ status: 'released', moneyState: 'released', reason: 'later_code' }),
    ).toBe('notPlayed')
    expect(songMoneyOutcome({ status: 'swept', moneyState: null, reason: null })).toBe('nightEnded')
  })

  it('has words in both languages for every outcome it can answer', () => {
    for (const outcome of SONG_MONEY_OUTCOMES) {
      expect(BG.services.songMoney[outcome]).not.toBe(EN.services.songMoney[outcome])
    }
  })
})

describe('a paid request whose hold never stood (#774)', () => {
  // The Log's word, not the payment's reason: the worker stamps the request's own reason onto a
  // payment when the request is settled before the card check runs.
  const never = { moneyWasHeld: false, ownFree: false } as const
  const stood = { moneyWasHeld: true, ownFree: false } as const

  it('reads "the payment wasn’t completed" whatever reason the release was written with', () => {
    for (const [status, reason] of [
      ['released', 'not_played_in_time'],
      ['swept', 'night_ended'],
      ['released', null],
      ['released', 'later_code'],
    ] as const) {
      expect(
        songMoneyOutcome({ status, moneyState: 'released', reason, ...never }),
        `${status} ${reason}`,
      ).toBe('notCompleted')
    }
  })

  it('keeps the waited-its-turn headline for a request whose hold really stood', () => {
    expect(
      songMoneyOutcome({
        status: 'released',
        moneyState: 'released',
        reason: 'not_played_in_time',
        ...stood,
      }),
    ).toBe('notInTime')
    expect(
      songMoneyOutcome({
        status: 'swept',
        moneyState: 'released',
        reason: 'night_ended',
        ...stood,
      }),
    ).toBe('nightEnded')
  })

  it('says nothing confident when the Log’s word is not given (D72)', () => {
    expect(
      songMoneyOutcome({
        status: 'released',
        moneyState: 'released',
        reason: 'not_played_in_time',
      }),
    ).toBe('notInTime')
    expect(
      songMoneyOutcome({
        status: 'swept',
        moneyState: 'released',
        reason: 'night_ended',
        ownFree: false,
      }),
    ).toBe('nightEnded')
  })

  it('never reaches a free request, which has no payment and so no hold (property)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('released', 'swept', 'played', 'withdrawn', 'not_played', 'refused'),
        fc.constantFrom('released', 'cancelling', null),
        fc.oneof(
          fc.constantFrom('not_played_in_time', 'night_ended', 'guest_withdrew', null),
          fc.string({ maxLength: 20 }),
        ),
        (status, moneyState, reason) => {
          const outcome = songMoneyOutcome({
            status,
            moneyState,
            reason,
            moneyWasHeld: false,
            ownFree: true,
          })
          // A free request reads what its own reason says: the new branch is not taken.
          expect(outcome).toBe(
            songMoneyOutcome({ status, moneyState, reason, moneyWasHeld: true, ownFree: true }),
          )
        },
      ),
    )
  })

  it('leaves his own withdrawal and a played song first, as they were', () => {
    expect(
      songMoneyOutcome({
        status: 'released',
        moneyState: 'released',
        reason: 'guest_withdrew',
        ...never,
      }),
    ).toBe('withdrawn')
    expect(
      songMoneyOutcome({ status: 'played', moneyState: 'released', reason: null, ...never }),
    ).toBe('playedNotTaken')
    expect(
      songMoneyOutcome({
        status: 'played',
        moneyState: 'released',
        reason: 'not_played_in_time',
        ...never,
      }),
    ).toBe('playedNotTaken')
  })

  it('keeps the five reasons that already said the hold never stood', () => {
    for (const reason of [
      'card_not_completed',
      'hold_refused',
      'hold_expired',
      'hold_unknown',
      'paying_unavailable',
    ]) {
      for (const flags of [never, stood, {}]) {
        expect(
          songMoneyOutcome({ status: 'waiting', moneyState: 'released', reason, ...flags }),
          reason,
        ).toBe('notCompleted')
      }
    }
  })
})

describe('a payment Restro lost access to (#1290)', () => {
  const stood = { ownFree: false, moneyWasHeld: true } as const
  const never = { ownFree: false, moneyWasHeld: false } as const
  const STATUSES = [
    'waiting',
    'with_dj',
    'released',
    'swept',
    'played',
    'withdrawn',
    'not_played',
    'refused',
  ]

  it('never says nothing was taken of a payment nobody can confirm, whatever the reason (property)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...STATUSES),
        fc.oneof(
          fc.constantFrom(
            'guest_withdrew',
            'same_card',
            'not_played_in_time',
            'night_ended',
            'hold_refused',
            null,
          ),
          fc.string({ maxLength: 20 }),
        ),
        fc.boolean(),
        (status, reason, moneyWasHeld) => {
          expect(
            songMoneyOutcome({
              status,
              moneyState: 'outcome_unknown',
              reason,
              ownFree: false,
              moneyWasHeld,
            }),
          ).toBe(status === 'played' ? 'playedUnconfirmed' : 'unconfirmed')
        },
      ),
    )
  })

  it('makes no claim about the money in the two unconfirmed lines', () => {
    const { playedUnconfirmed, unconfirmed } = stringsFor('en_US').services.songMoney
    for (const line of [playedUnconfirmed, unconfirmed])
      expect(line).not.toMatch(/nothing|paid|released/i)
    const bg = stringsFor('bg_BG').services.songMoney
    for (const line of [bg.playedUnconfirmed, bg.unconfirmed])
      expect(line).not.toMatch(/нищо|платено|освободен/i)
  })

  it.each([
    ['played', null, 'playedNotTaken'],
    ['played', 'not_played_in_time', 'playedNotTaken'],
    ['released', 'not_played_in_time', 'notInTime'],
    ['swept', 'night_ended', 'nightEnded'],
    ['swept', null, 'nightEnded'],
    ['withdrawn', 'guest_withdrew', 'withdrawn'],
    ['not_played', 'not_played', 'notPlayed'],
    ['refused', null, 'notPlayed'],
    ['waiting', 'same_card', 'sameCard'],
    // Ended because this was the last money behind it: the DJ refused nothing, so it never reads
    // as not played, whatever word the payment carries.
    ['released', null, 'notCompleted'],
    ['released', 'a_reason_written_later', 'notCompleted'],
  ] as const)('a hold that will never be charged: %s, %s is %s', (status, reason, outcome) => {
    expect(songMoneyOutcome({ status, moneyState: 'not_charged', reason, ...stood })).toBe(outcome)
  })

  it('says the payment was not completed where the hold never stood', () => {
    for (const status of ['waiting', 'with_dj', 'released', 'swept', 'not_played']) {
      expect(
        songMoneyOutcome({ status, moneyState: 'not_charged', reason: null, ...never }),
        status,
      ).toBe('notCompleted')
    }
  })
})
