// Every reason core can store for a payment's ending has approved words, in both languages and for
// every kind of payment (#1290, point 9). The lists walked here are core's own, so a new code fails
// this file until it has its word or is named below as having none yet. The full sentences are
// `log-sentence.test.ts`'s.
import { PAYMENT_REFUSAL_CODES } from '@restro/core'
import {
  NOT_ENDED_CODES,
  PAYMENT_END_REASONS,
  PREPAYMENT_END_REASONS,
  SONG_MONEY_REASONS,
} from '@restro/core/service'
import { createTranslator } from 'next-intl'
import { describe, expect, it } from 'vitest'

import { payWhyText, type WhySpeaker } from '@/service/payment-why'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'
import { notEndedWord, type PayWhyInput, type PayWhyOf, paymentWhy } from './payment-why'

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
/** The reasons no words are approved for yet: no line is drawn, and never the code. */
const NO_WORD_YET: Readonly<Record<PayWhyOf, readonly string[]>> = {
  table: ['share_refunded', 'share_short'],
  card: ['share_refunded', 'share_short'],
  song: ['not_my_set', 'played_recently', 'not_for_tonight', 'not_in_library', 'greeting_refused'],
  greeting: [
    'not_my_set',
    'played_recently',
    'not_for_tonight',
    'not_in_library',
    'greeting_refused',
  ],
  booking: [
    'prepayments_closed',
    'paid_card',
    'paid_bank_transfer',
    'changed',
    'cancelled',
    'declined',
    'no_show',
    'not_seated',
    'finished',
    'deleted',
  ],
}
const KINDS = ['table', 'card', 'song', 'greeting', 'booking'] as const satisfies PayWhyOf[]

const why = (fields: Partial<PayWhyInput>) =>
  paymentWhy({ of: 'table', state: 'released', reason: null, provider: 'Stripe', ...fields })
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
    expect(missing).toEqual(NO_WORD_YET[of])
    for (const reason of REASONS[of].filter((code) => !missing.includes(code))) {
      for (const locale of LOCALES) isWords(said({ of, state: ENDED[of], reason }, locale), reason)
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

  it('is the provider’s own code only where the provider refused to take the money', () => {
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

  it('is never said for a payment that went well, one that is not over, or one with no reason', () => {
    expect(why({ state: 'captured', reason: 'expired' })).toBeNull()
    expect(why({ state: 'held', reason: 'expired' })).toBeNull()
    expect(why({ state: 'released', reason: null })).toBeNull()
    expect(why({ state: 'held', reason: 'busy', stuck: true })?.key).toBe('pr_busy')
  })

  it('is said on a booking let go or not taken only where a stop or lost access did it', () => {
    const booking = { of: 'booking', state: 'released' } as const
    expect(why({ ...booking, reason: 'cancelled' })).toBeNull()
    expect(why({ ...booking, reason: 'hold_expired' })).toBeNull()
    expect(why({ ...booking, reason: 'access_removed' })?.key).toBe('pw_access_removed')
  })
})
