// Every reason core can store for a payment's ending has approved words, in both languages and for
// every kind of payment (#1290, point 9). The lists walked here are core's own, so a new code fails
// this file until it has its word or is named below with why it has no line. The full sentences are
// `log-sentence.test.ts`'s.
import { PAYMENT_REFUSAL_CODES } from '@restro/core'
import {
  NOT_ENDED_CODES,
  PAYMENT_END_REASONS,
  PREPAYMENT_END_REASONS,
  PROVIDER_REFUSAL_REASONS,
  SONG_MONEY_REASONS,
} from '@restro/core/service'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import { payWhyText, type WhySpeaker } from '@/service/payment-why'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'
import { notEndedWord, type PayWhyInput, type PayWhyOf, paymentWhy, TABLE_WHY } from './payment-why'

const speaker = (locale: 'en' | 'bg'): WhySpeaker => {
  const t = createTranslator({ locale, messages: locale === 'bg' ? bg : en, namespace: 'tonight' })
  return {
    say: (key, values) => t(key as never, values as never),
    source: 'Till',
    who: () => 'Maria',
  }
}
const LOCALES = ['en', 'bg'] as const

/** An ending of each kind that says why, whatever the reason. */
const ENDED: Readonly<Record<PayWhyOf, string>> = {
  table: 'released',
  card: 'released',
  song: 'released',
  greeting: 'released',
  booking: 'not_held',
}
const REASONS: Readonly<Record<PayWhyOf, readonly string[]>> = {
  table: PAYMENT_END_REASONS,
  card: PAYMENT_END_REASONS,
  song: SONG_MONEY_REASONS,
  greeting: SONG_MONEY_REASONS,
  booking: PREPAYMENT_END_REASONS,
}
/**
 * The reasons that have no line, and never show as a code. A greeting has no song to have been
 * played or to be missing from the DJ's library. `share_short` says what a payment waits for now, and
 * a Log entry is read long after that wait. `charged_before` is in the line's own sentence.
 */
const NO_LINE: Readonly<Record<PayWhyOf, readonly string[]>> = {
  table: ['share_short'],
  card: ['share_short'],
  song: [],
  greeting: ['played_recently', 'not_in_library'],
  booking: ['charged_before'],
}
/** The words approved last, exactly: the kinds that show them, the reason, English, Bulgarian. */
const APPROVED: readonly (readonly [readonly PayWhyOf[], string, string, string])[] = [
  [
    ['table', 'card', 'song', 'greeting', 'booking'],
    'hold_refused',
    "the card payment couldn't be started",
    'плащането с карта не можа да започне',
  ],
  [
    ['song', 'greeting'],
    'hold_unknown',
    "the card payment couldn't be started",
    'плащането с карта не можа да започне',
  ],
  [
    ['table', 'card', 'song', 'greeting', 'booking'],
    'capture_refused',
    "the card couldn't be charged",
    'картата не можа да бъде таксувана',
  ],
  [
    ['table', 'card'],
    'share_refunded',
    'the group payment stopped before it was finished',
    'груповото плащане спря, преди да завърши',
  ],
  [['table', 'card'], 'price_changed', 'a price changed', 'променена цена'],
  [['song', 'greeting'], 'not_my_set', "didn't fit the set", 'не пасва на сета'],
  [['song'], 'played_recently', 'the song was played recently', 'песента е пускана наскоро'],
  [['song', 'greeting'], 'not_for_tonight', 'not for tonight', 'не е за тази вечер'],
  [['song'], 'not_in_library', "not in the DJ's library", 'диджеят няма тази песен'],
  [['song', 'greeting'], 'greeting_refused', 'the greeting was refused', 'поздравът беше отказан'],
  [['booking'], 'paid_card', 'paid by card at the venue instead', 'платено е с карта на място'],
  [['booking'], 'paid_bank_transfer', 'paid by bank transfer instead', 'платено е с банков превод'],
  [
    ['booking'],
    'changed',
    'the prepayment was changed or requested again',
    'предплащането беше променено или поискано отново',
  ],
  [['booking'], 'cancelled', 'the booking was cancelled', 'резервацията беше отменена'],
  [
    ['booking'],
    'declined',
    'the booking request was declined',
    'заявката за резервация беше отказана',
  ],
  [['booking'], 'no_show', "the guests didn't come", 'гостите не дойдоха'],
  [['booking'], 'not_seated', "the guests weren't seated", 'гостите не бяха настанени'],
  [['booking'], 'finished', 'the booking had ended', 'резервацията беше приключила'],
  [['booking'], 'deleted', 'the booking was deleted', 'резервацията беше изтрита'],
]
const KINDS = ['table', 'card', 'song', 'greeting', 'booking'] as const satisfies PayWhyOf[]

/** Who cancelled a table's payment is known here; what shows where it is not has its own test. */
const why = (fields: Partial<PayWhyInput>) =>
  paymentWhy({
    of: 'table',
    state: 'released',
    reason: null,
    provider: 'Stripe',
    cancelledBy: 'guest',
    ...fields,
  })
const said = (fields: Partial<PayWhyInput>, locale: 'en' | 'bg' = 'en') => {
  const found = why(fields)
  return found === null ? null : payWhyText(found, speaker(locale))
}
/** Whole words: no placeholder, no message key, no raw code. */
const isWords = (text: string | null, code: string) => {
  expect(text).toMatch(/\S{2}/)
  expect(text).not.toMatch(/[{}]|\b(pr|pw|pn|lg|tonight)[_.]/)
  if (code.includes('_')) expect(text).not.toContain(code)
}

describe('every reason core stores for an ending', () => {
  it.each(KINDS)('has its words in both languages, for a %s payment', (of) => {
    const missing = REASONS[of].filter((reason) => why({ of, state: ENDED[of], reason }) === null)
    expect(missing).toEqual(NO_LINE[of])
    for (const reason of REASONS[of].filter((code) => !missing.includes(code))) {
      for (const locale of LOCALES) isWords(said({ of, state: ENDED[of], reason }, locale), reason)
    }
  })

  it.each(APPROVED)('says for a %s payment, %s: %s', (kinds, reason, english, bulgarian) => {
    // Nobody is named, whoever the entry knows: the night's end sets some of these by itself.
    const by = { who: { kind: 'person', name: 'Maria' }, telegram: false } as const
    for (const of of kinds) {
      const ended = { of, state: ENDED[of], reason, by }
      expect(said(ended)).toBe(`Why: ${english}`)
      expect(said(ended, 'bg')).toBe(`Причина: ${bulgarian}`)
    }
  })

  it('says a guest withdrew from a song request, which other guests may still ask for', () => {
    const ended = { of: 'song', state: 'released', reason: 'guest_withdrew' } as const
    expect(said(ended)).toBe('Why (the guest): the guest withdrew from the request')
    expect(said(ended, 'bg')).toBe('Причина (гостът): гостът се отказа от заявката')
  })

  it('names Restro where Restro turned prepayments off', () => {
    const ended = { of: 'booking', state: 'not_held', reason: 'prepayments_closed' } as const
    expect(said(ended)).toBe('Why (Restro): Restro turned prepayments off')
    expect(said(ended, 'bg')).toBe('Причина (Restro): Restro спря предплащанията')
  })

  it('never says on an entry that a payment still waits for a card: the wait ends, the entry stays', () => {
    expect(en.tonight.pw_share_short).toBe("still waiting for one guest's new card")
    expect(bg.tonight.pw_share_short).toBe('още се чака нова карта от един гост')
    expect(TABLE_WHY.share_short).toEqual({ key: 'pw_share_short', who: null })
    const states = ['isolated', 'checked', 'released', 'not_charged', 'unconfirmed', 'captured']
    for (const of of ['table', 'card'] as const) {
      for (const state of states) {
        for (const stuck of [false, true]) {
          expect(why({ of, state, reason: 'share_short', stuck })).toBeNull()
        }
      }
    }
  })

  it('has no line for a greeting where the words name a song, stuck or not', () => {
    for (const reason of NO_LINE.greeting) {
      expect(why({ of: 'greeting', state: 'cancelling', reason, stuck: true })).toBeNull()
      expect(why({ of: 'song', state: 'cancelling', reason, stuck: true })).not.toBeNull()
    }
  })

  it.each(KINDS)('of not ending by itself has its words, for a %s payment', (of) => {
    // A song, a greeting and a booking have no bill to close and no items to move.
    const missing = NOT_ENDED_CODES.filter((code) => notEndedWord(code, of) === null)
    expect(missing).toEqual(of === 'table' ? [] : ['close_attempted', 'lines_moving'])
    for (const code of NOT_ENDED_CODES) {
      const key = notEndedWord(code, of)
      if (key === null) continue
      for (const locale of LOCALES) {
        isWords(speaker(locale).say(key, { provider: 'Stripe', source: 'Till' }), code)
      }
    }
    expect(notEndedWord('a_new_code', of)).toBeNull()
    expect(notEndedWord('toString', of)).toBeNull()
  })

  it('is the provider’s own code only where the card was to be charged and was not', () => {
    for (const code of PAYMENT_REFUSAL_CODES) {
      for (const locale of LOCALES) {
        const table = said({ state: 'capture_failed', reason: code }, locale)
        expect(table).toMatch(/\S{2}/)
        expect(table).not.toMatch(/[{}]/)
        expect(said({ of: 'booking', state: 'not_taken', reason: code }, locale)).not.toBeNull()
      }
    }
    expect(said({ state: 'capture_failed', reason: 'amount_too_small' })).toBe(
      'Why (Stripe): Stripe refused, code amount_too_small',
    )
    expect(said({ state: 'released', reason: 'amount_too_small' })).toBeNull()
    // Whatever else is stored there never reaches a person.
    expect(said({ state: 'capture_failed', reason: 'req_hidden' })).toBeNull()
    expect(said({ state: 'capture_failed', reason: 'constructor' })).toBeNull()
  })
})

describe('who let a payment go', () => {
  const by = { who: { kind: 'person', name: 'Maria' }, telegram: false } as const

  it.each([
    ['table', 'paying_paused'],
    ['card', 'paying_paused'],
    ['song', 'paying_unavailable'],
    ['greeting', 'paying_unavailable'],
    ['booking', 'paying_paused'],
  ] as const)('is told apart by the stop its entry names, for a %s payment', (of, reason) => {
    const stop = { of, state: 'released', reason } as const
    expect(said({ ...stop, pausedBy: 'paying' })).toBe('Why (Restro): Restro paused card payments')
    expect(said({ ...stop, pausedBy: 'ordering', by })).toBe('Why (Maria): ordering was paused')
    // Unknown is said as unknown: no one is named, and neither stop is claimed.
    expect(said(stop)).toBe(`Why: ${en.tonight.pr_paying_paused}`)
    expect(why({ ...stop, pausedBy: 'ordering' })?.by).toBeUndefined()
  })

  it.each(['table', 'card'] as const)(
    'is told apart by who cancelled, for a %s payment, and nobody is named where that is not known',
    (of) => {
      const cancelled = { of, state: 'released', reason: 'cancelled' } as const
      expect(said({ ...cancelled, cancelledBy: 'guest' })).toBe(
        'Why (the guest): the guest cancelled',
      )
      const venue = { ...cancelled, cancelledBy: 'staff' } as const
      expect(said({ ...venue, by })).toBe(
        'Why (Maria): the group payment was cancelled by the venue',
      )
      expect(said({ ...venue, by }, 'bg')).toBe(
        'Причина (Maria): груповото плащане беше отменено от заведението',
      )
      expect(said(venue)).toBe('Why: the group payment was cancelled by the venue')
      for (const unknown of [null, undefined]) {
        expect(why({ ...cancelled, cancelledBy: unknown, by })).toBeNull()
        expect(why({ ...cancelled, cancelledBy: unknown, stuck: true })).toBeNull()
      }
    },
  )

  it('is never said for a payment that went well, one that is not over, or one with no reason', () => {
    expect(why({ state: 'captured', reason: 'expired' })).toBeNull()
    expect(why({ state: 'held', reason: 'expired' })).toBeNull()
    expect(why({ state: 'released', reason: null })).toBeNull()
    expect(why({ state: 'held', reason: 'busy', stuck: true })?.key).toBe('pr_busy')
  })

  // A card charged after it was let go keeps why it was let go, and nobody knows what happened to one
  // whose outcome is not known. Only what stays true of a charged card is said there.
  it('says of a charged payment, or one nobody knows of, only what stays true of it', () => {
    const every = new Set([
      ...KINDS.flatMap((of) => REASONS[of]),
      ...PAYMENT_REFUSAL_CODES,
      ...['access_removed', 'access_removed_on_till', 'a_later_reason', 'constructor'],
    ])
    for (const reason of [
      'expired',
      'hold_expired',
      'hold_refused',
      'capture_refused',
      'not_held',
    ]) {
      expect(every, reason).toContain(reason)
      for (const of of KINDS) {
        for (const state of ['captured', 'outcome_unknown']) {
          expect(why({ of, state, reason }), `${of} ${state} ${reason}`).toBeNull()
        }
      }
    }
    const drawn = (of: PayWhyOf, state: string, stuck: boolean) =>
      [...every].filter((reason) => why({ of, state, reason, stuck }) !== null).sort()
    const access = ['access_refused', 'access_removed', 'access_removed_on_till']
    const stop = [...access, 'paying_paused']
    const table = [...access, 'cancelled', 'paying_paused', 'withdrawn']
    expect(drawn('table', 'outcome_unknown', false)).toEqual(table)
    expect(drawn('card', 'outcome_unknown', false)).toEqual(table)
    expect(drawn('card', 'captured', false)).toEqual(table)
    for (const of of ['song', 'greeting', 'booking'] as const) {
      expect(drawn(of, 'outcome_unknown', false), of).toEqual(stop)
    }
    // A payment that went well has no line. A stuck one says why it was being let go.
    for (const of of ['table', 'song', 'greeting', 'booking'] as const) {
      expect(drawn(of, 'captured', false), of).toEqual([])
    }
    const stuck = { table, card: table, song: stop, greeting: stop }
    for (const of of ['table', 'card', 'song', 'greeting'] as const) {
      for (const state of ['captured', 'outcome_unknown']) {
        expect(drawn(of, state, true), `${of} ${state}`).toEqual(stuck[of])
      }
    }
    const booking = [...access, 'cancelled', 'paying_paused']
    expect(drawn('booking', 'captured', true)).toEqual(booking)
    expect(drawn('booking', 'outcome_unknown', true)).toEqual(stop)
  })

  it('says a payment that ended by itself was not completed', () => {
    for (const of of KINDS) {
      const reason = of === 'song' || of === 'greeting' ? 'hold_expired' : 'expired'
      const released = { of, state: 'released', reason } as const
      expect(said(released), of).toBe("Why: the card payment wasn't completed")
      expect(said(released, 'bg'), of).toBe('Причина: плащането с карта не беше завършено')
    }
  })

  // Core lets a held card go for these, each true of the booking whatever the provider answers. A
  // hold that ended by itself is `expired` or `hold_expired`, however it ended. Core lets no card go
  // for the rest.
  it('says why a booking’s card was let go, only for what is sure to be true', () => {
    const booking = { of: 'booking', state: 'released' } as const
    const drawn = PREPAYMENT_END_REASONS.filter((reason) => why({ ...booking, reason }) !== null)
    expect(drawn).toEqual([
      'paying_paused',
      'expired',
      'hold_expired',
      'capture_refused',
      'access_removed',
      'paid_cash',
      'paid_card',
      'paid_bank_transfer',
      'cancelled',
      'declined',
      'deleted',
    ])
    for (const reason of drawn) {
      for (const locale of LOCALES) {
        const text = said({ ...booking, reason }, locale)
        isWords(text, reason)
        expect(text).toBe(said({ ...booking, state: 'not_held', reason }, locale))
      }
    }
    for (const reason of ['expired', 'hold_expired']) {
      expect(said({ ...booking, reason })).toBe("Why: the card payment wasn't completed")
      expect(said({ ...booking, reason }, 'bg')).toBe(
        'Причина: плащането с карта не беше завършено',
      )
    }
    for (const reason of [null, 'released', 'amount_too_small']) {
      expect(why({ ...booking, reason })).toBeNull()
    }
  })

  it('says why a booking’s card was not charged only for a stop or lost access', () => {
    for (const state of ['not_charged', 'outcome_unknown']) {
      const booking = { of: 'booking', state } as const
      const drawn = PREPAYMENT_END_REASONS.filter((reason) => why({ ...booking, reason }) !== null)
      expect(drawn).toEqual(['paying_paused', 'access_removed'])
    }
  })
})

// The service path imports no connector (core's `no-outbound.test.ts`), so it keeps its own list of
// the refusal codes it stores. This file may read both: a code added to the contract alone would be
// stored with no name in the service.
describe('the refusal codes the service stores', () => {
  it('are the ones of the connector contract, one for one', () => {
    expect([...PROVIDER_REFUSAL_REASONS]).toEqual([...PAYMENT_REFUSAL_CODES])
  })
})
