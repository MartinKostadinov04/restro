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

import {
  PAYMENT_ANSWER_WORDS,
  PAYMENT_RELEASE_REASONS,
  PAYMENT_STATE_WORDS,
  reconnectHelps,
  releaseReasonWord,
} from './payment-state-words'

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

  it('never says a payment was not completed where it was charged, or where nobody knows (#1290)', () => {
    const say = (key: string) => messages('bg')[key] ?? key
    const word = (state: string | null, reason: string) =>
      releaseReasonWord(say, { state, reason }, 'Mistral')
    for (const state of ['captured', 'outcome_unknown']) {
      expect(word(state, 'expired'), state).toBeNull()
      // Only that reason is untrue there.
      expect(word(state, 'bill_changed'), state).toBe('сметката се промени')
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
