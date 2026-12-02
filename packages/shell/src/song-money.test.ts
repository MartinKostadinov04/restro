// The guest's words about a song request's money (#523; D163, decision log row 1.18).
//
// The acceptance line this file answers: **a release and a refund give the guest different words.**
// A refund is money that left the card and is coming back (the bill's `paidRefund*` lines); a
// release is a hold that was never a charge, and the guest is told that nothing was taken. No
// line about a song may borrow the refund words, in either language, and no release may say that
// money is on its way back.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { SONG_MONEY_OUTCOMES, songMoneyOutcome, songMoneyWord } from './song-money'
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
  const held = { status: 'with_dj', moneyState: 'held', reason: null }

  it('says the money is only held while the song waits', () => {
    expect(songMoneyOutcome(held)).toBe('held')
    expect(songMoneyWord(EN, held)).toBe(EN.services.songMoney.held)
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
    expect(songMoneyOutcome({ ...marked, moneyState: 'cancelling', reason: 'capture_refused' })).toBe(
      'settling',
    )
    expect(songMoneyOutcome({ ...marked, moneyState: 'released', reason: 'capture_refused' })).toBe(
      'playedNotTaken',
    )
  })

  it('reads a supporter’s own withdrawal as his, even once the song played (#752)', () => {
    // Live today, not defensive: `core/service/songs/ask.ts` allows a withdrawal while the request
    // is `waiting` and drops the request only once every supporter has gone, so a guest may take
    // his support off a song other guests keep alive - and that song then plays. The true line is
    // his own act, not a venue that failed to take his money.
    expect(
      songMoneyOutcome({ status: 'played', moneyState: 'released', reason: 'guest_withdrew' }),
    ).toBe('withdrawn')
  })

  it('tells every played release that nothing was taken, whatever the reason (property, #752)', () => {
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
        reasons.filter((reason) => reason !== 'guest_withdrew'),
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
      const view = { status: 'released', moneyState: 'released', reason: null }
      expect(typeof songMoneyWord(BG, view)).toBe('string')
      expect(BG.services.songMoney[outcome]).not.toBe(EN.services.songMoney[outcome])
    }
  })
})
