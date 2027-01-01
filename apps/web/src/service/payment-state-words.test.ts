// The words of a payment (#115): every state the database knows has one in both languages, and every
// release reason core writes either has a word or is on the list of codes still waiting for one (a
// code with no word is never drawn raw; a new code fails here until someone decides).
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  PAYMENT_FINAL_STATES,
  PAYMENT_HOLD_FINAL_STATES,
  PAYMENT_HOLD_STATES,
  PAYMENT_STATES,
} from '@restro/db'
import * as shell from '@restro/shell'
import { describe, expect, it } from 'vitest'

import { type PayWhyOf, paymentWhy } from '@/server/tonight/payment-why'

import {
  PAYMENT_ANSWER_WORDS,
  PAYMENT_RELEASE_REASONS,
  PAYMENT_STATE_WORDS,
  paymentStateKey,
  reconnectHelps,
  releaseReasonWord,
} from './payment-state-words'
import { payWhyText } from './payment-why'

const messages = (locale: 'en' | 'bg'): Record<string, string> =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../../messages/${locale}.json`, import.meta.url)), 'utf8'),
  ).tonight

/** The reasons core writes on a released payment, with their words or none yet (stop-and-ask). */
const CORE_RELEASE_REASONS = [
  'cancelled',
  'busy',
  'paying_paused',
  'paying_not_offered',
  'check_failed',
  'no_receipt',
  'not_on_till',
  'expired',
  'hold_refused',
  // D202: a capture refused before the close.
  'capture_refused',
  'access_refused',
  'below_minimum',
  // The lead's words, awaiting Martin 10-30.
  'item_unavailable',
  'enter_refused',
  'bill_changed',
  'ask_waiter_to_split',
  'isolate_refused',
]

describe('the payment state words', () => {
  it('has a word in both languages for every state', () => {
    for (const state of PAYMENT_STATES) {
      const key = PAYMENT_STATE_WORDS[state]
      expect(key, state).toBeDefined()
      for (const locale of ['en', 'bg'] as const) {
        expect(messages(locale)[key ?? ''], `${locale} ${state}`).toBeTruthy()
      }
    }
  })

  it('never says "moved to a payment table" of a payment that has none (D221)', () => {
    expect(paymentStateKey({ state: 'isolated', payTable: '90' })).toBe('ps_isolated')
    expect(paymentStateKey({ state: 'isolated', payTable: null })).toBe('ps_own_table')
    expect(paymentStateKey({ state: 'checked', payTable: null })).toBe('ps_checked')
    expect(messages('en').ps_own_table).toBe("bill stays on the guests' table")
    expect(messages('bg').ps_own_table).toBe('сметката остава на масата на гостите')
    expect(PAYMENT_STATE_WORDS.own_table).toBe('ps_own_table')
  })

  it("has the plan's words", () => {
    expect(messages('en').ps_held).toBe('on hold')
    expect(messages('bg').ps_captured).toBe('таксувано')
    expect(messages('en').ps_capture_failed).toBe('card not charged')
  })
})

// The guest's phone keeps its own copy of the states (`packages/shell` cannot read the database).
describe("the guest's phone and the database", () => {
  it('know the same states of a payment and of one card in a group payment', () => {
    expect([...shell.PAYMENT_STATES]).toEqual([...PAYMENT_STATES])
    expect([...shell.SHARE_HOLD_STATES]).toEqual([...PAYMENT_HOLD_STATES])
  })

  it('agree on what is over, an unconfirmed payment aside, which the phone reads on', () => {
    const over = PAYMENT_STATES.filter((state) =>
      shell.paymentIsFinal({ state } as Parameters<typeof shell.paymentIsFinal>[0]),
    )
    expect(over).toEqual(PAYMENT_FINAL_STATES.filter((state) => state !== 'unconfirmed'))
    expect(PAYMENT_HOLD_FINAL_STATES).toEqual(
      expect.arrayContaining(['not_charged', 'outcome_unknown']),
    )
  })
})

describe('the release reasons', () => {
  it('words every code core writes, in both languages', () => {
    const wordless = CORE_RELEASE_REASONS.filter(
      (code) => PAYMENT_RELEASE_REASONS[code] === undefined,
    )
    expect(wordless).toEqual([])
    for (const code of Object.keys(PAYMENT_RELEASE_REASONS)) {
      for (const locale of ['en', 'bg'] as const) {
        expect(
          messages(locale)[PAYMENT_RELEASE_REASONS[code] ?? ''],
          `${locale} ${code}`,
        ).toBeTruthy()
      }
    }
  })

  it('never returns a raw code', () => {
    const say = (key: string) => messages('en')[key] ?? key
    const word = (reason: string | null) =>
      releaseReasonWord(say, { state: 'released', reason }, 'Mistral')
    expect(word('expired')).toBe("the card payment wasn't completed")
    expect(word('bill_changed')).toBe('the bill changed')
    expect(word('a_code_with_no_word')).toBeNull()
    expect(word(null)).toBeNull()
  })

  it.each([
    [
      'hold_refused',
      "the card payment couldn't be started",
      'плащането с карта не можа да започне',
    ],
    ['capture_refused', "the card couldn't be charged", 'картата не можа да бъде таксувана'],
  ])('says %s in the words the Log says it in, and names no provider (#1290)', (reason, en, bg) => {
    for (const [locale, words, before] of [
      ['en', en, 'Why: '],
      ['bg', bg, 'Причина: '],
    ] as const) {
      const say = (key: string, values: Record<string, string | number> = {}) =>
        (messages(locale)[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(values[name]))
      const ended = { state: 'released', reason }
      expect(releaseReasonWord(say, ended, 'Mistral')).toBe(words)
      for (const of of ['table', 'card', 'song', 'greeting', 'booking'] satisfies PayWhyOf[]) {
        const state = of === 'booking' ? 'not_held' : 'released'
        const why = paymentWhy({ of, state, reason, provider: 'Stripe' })
        const speaker = { say, source: 'Mistral', who: () => 'Maria' }
        expect(why === null ? null : payWhyText(why, speaker), of).toBe(`${before}${words}`)
      }
    }
  })

  it('says of a charged payment, or one nobody knows of, only what stays true of it (#1290)', () => {
    const say = (key: string) => messages('bg')[key] ?? key
    const word = (state: string | null, reason: string) =>
      releaseReasonWord(say, { state, reason }, 'Mistral')
    for (const state of ['captured', 'outcome_unknown']) {
      const drawn = Object.keys(PAYMENT_RELEASE_REASONS).filter(
        (reason) =>
          releaseReasonWord(say, { state, reason, cancelledBy: 'guest' }, 'Mistral') !== null,
      )
      expect(drawn, state).toEqual(['cancelled', 'paying_paused', 'access_refused'])
    }
    for (const state of ['released', 'capture_failed', 'not_charged', null]) {
      expect(word(state, 'expired'), String(state)).toBe('плащането с карта не беше завършено')
    }
  })

  it('says who cancelled only where that is known (#1290)', () => {
    const cancelled = (locale: 'en' | 'bg', by: 'guest' | 'staff' | null | undefined) =>
      releaseReasonWord(
        (key) => messages(locale)[key] ?? key,
        { state: 'released', reason: 'cancelled', cancelledBy: by },
        'Mistral',
      )
    expect(cancelled('en', 'guest')).toBe('the guest cancelled')
    expect(cancelled('en', 'staff')).toBe('the group payment was cancelled by the venue')
    expect(cancelled('bg', 'staff')).toBe('груповото плащане беше отменено от заведението')
    expect(cancelled('en', null)).toBeNull()
    expect(cancelled('en', undefined)).toBeNull()
  })
})

describe('the words of an answer', () => {
  it("keeps the till's answers apart from the receipt's", () => {
    const en = messages('en')
    expect(en[PAYMENT_ANSWER_WORDS.receipt_printed ?? '']).toBe('Receipt printed')
    expect(en[PAYMENT_ANSWER_WORDS.no_receipt ?? '']).toBe('No receipt')
    expect(en[PAYMENT_ANSWER_WORDS.on_till ?? '']).toBe('On the till')
    expect(en[PAYMENT_ANSWER_WORDS.not_on_till ?? '']).toBe('Not on the till')
  })

  it('records an answer in words that read right to someone else: no "I" from the button', () => {
    const en = messages('en')
    const bg = messages('bg')
    expect(en[PAYMENT_ANSWER_WORDS.close_on_till ?? '']).toBe('To be closed in {source} by hand')
    expect(bg[PAYMENT_ANSWER_WORDS.close_on_till ?? '']).toBe('Ще бъде затворена ръчно в {source}')
    for (const key of Object.values(PAYMENT_ANSWER_WORDS)) {
      expect(en[key] ?? '').not.toMatch(/\bI(['’]ll|['’]m)?\b/)
    }
  })
})

describe('Reconnect (#1290)', () => {
  it('is offered only where connecting again helps', () => {
    const helps = (
      ['lost', 'restricted', 'paused', 'refused', 'closed', 'restro_key'] as const
    ).filter(reconnectHelps)
    expect(helps).toEqual(['lost', 'restricted', 'closed'])
  })
})
