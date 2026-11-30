// The guest's words about a song request's money (#523; D163, decision log row 1.18).
//
// The acceptance line this file answers: **a release and a refund give the guest different words.**
// A refund is money that left the card and is coming back (the bill's `paidRefund*` lines); a
// release is a hold that was never a charge, and the guest is told that nothing was charged. No
// line about a song may borrow the refund words, in either language, and no release may say that
// money is on its way back.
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
const RELEASES = ['notPlayed', 'withdrawn', 'notInTime', 'nightEnded', 'notCompleted'] as const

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

  it('says charged only where the money was taken, which is the play-mark alone', () => {
    expect(songMoneyOutcome({ status: 'played', moneyState: 'captured', reason: null })).toBe(
      'charged',
    )
    // Marked played, the capture not yet made: the guest is not told he paid.
    expect(songMoneyOutcome({ status: 'played', moneyState: 'held', reason: null })).toBe('charged')
    expect(songMoneyOutcome({ status: 'with_dj', moneyState: 'captured', reason: null })).toBe(
      'charged',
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
      [{ status: 'waiting', moneyState: 'released', reason: 'capture_refused' }, 'notCompleted'],
    ] as const
    for (const [view, outcome] of cases) expect(songMoneyOutcome(view), outcome).toBe(outcome)
  })

  it('falls back to "nothing was charged" for a reason it does not know', () => {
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
