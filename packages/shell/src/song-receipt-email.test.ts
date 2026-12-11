// The guest's optional email on the pay step (#883; D189 points 1, 3a and 6a): the words, the
// checker, and the wire shapes that carry the address.
//
// **The words are Menu design's and are asserted character for character.** They are not a
// paraphrase of anything and no test here may "fix" them: the sentence says *an email confirming
// the payment* and never *receipt*, nor разписка / касова бележка / бон, which is what keeps this
// field clear of anything receipt-shaped under Н-18 чл. 7а (D189 point 3a). The provider is not
// named in them either. Both properties are asserted below, so a later edit that drops one fails
// here rather than in a lawyer's reading.
import type { Locale } from '@restro/core'
import { describe, expect, it } from 'vitest'

import {
  SONG_LIMITS,
  SongAskRequestSchema,
  SongOrderGreetingRequestSchema,
  SongReceiptEmailSchema,
  SongSupportRequestSchema,
  songEmailLooksWrong,
} from './songs'
import { stringsFor } from './strings'

const ORG = 'tn_0123456789abcdefABCDEF'
const VENUE = 'vn_0123456789abcdefABCDEF'
const REQUEST = 'sq_0123456789abcdefABCDEF'
const ACTION = '6f1c0f0e-5c1c-4a64-9a43-0d0f3f7c9a11'
const EN_LOCALE: Locale = 'en_US'
const BG_LOCALE: Locale = 'bg_BG'

const ask = (over: Record<string, unknown> = {}) =>
  SongAskRequestSchema.safeParse({
    organization: ORG,
    venue: VENUE,
    actionId: ACTION,
    providerRef: 'dQw4w9WgXcQ',
    ...over,
  })

const support = (over: Record<string, unknown> = {}) =>
  SongSupportRequestSchema.safeParse({
    organization: ORG,
    venue: VENUE,
    actionId: ACTION,
    songRequestId: REQUEST,
    ...over,
  })

/** What a person reads about the field, in one language. */
const words = (locale: Locale) => {
  const { decide } = stringsFor(locale).songs
  return [decide.emailLabel, decide.emailHint, decide.emailInvalid]
}

/**
 * A greeting order (D203): its own order with its own payment, by whichever road the guest reached
 * it — the offer on a song the DJ already has included (D200, #1062) — so that payment takes the
 * address too. The song it is read with is `attachedToId` and changes nothing about the money.
 */
const greeting = (over: Record<string, unknown> = {}) =>
  SongOrderGreetingRequestSchema.safeParse({
    organization: ORG,
    venue: VENUE,
    actionId: ACTION,
    attachedToId: REQUEST,
    greetingText: 'Happy birthday, Mira',
    ...over,
  })

describe("the guest's optional email on the pay step (#883)", () => {
  it('says the words Menu design wrote, in English, to the letter', () => {
    const { decide } = stringsFor(EN_LOCALE).songs
    expect(decide.emailLabel).toBe('Your email (optional)')
    expect(decide.emailHint).toBe(
      'The DJ doesn’t see it. If the song is played and the money is taken, you get an email confirming the payment. The address is used only for that email.',
    )
    expect(decide.emailInvalid).toBe('Check the email address, or leave it empty.')
  })

  it('says the words Menu design wrote, in Bulgarian, to the letter', () => {
    const { decide } = stringsFor(BG_LOCALE).songs
    expect(decide.emailLabel).toBe('Вашият имейл (по желание)')
    expect(decide.emailHint).toBe(
      'Диджеят не го вижда. Ако песента бъде пусната и сумата бъде взета, ще получите имейл, който потвърждава плащането. Адресът се използва само за този имейл.',
    )
    expect(decide.emailInvalid).toBe('Проверете имейл адреса или оставете полето празно.')
  })

  it('calls it an email confirming the payment, never a receipt, and names no provider', () => {
    for (const locale of [EN_LOCALE, BG_LOCALE]) {
      for (const sentence of words(locale)) {
        const lower = sentence.toLowerCase()
        // Н-18 чл. 7а (D189 point 3a): nothing here may read as a receipt.
        expect(lower, sentence).not.toContain('receipt')
        expect(lower, sentence).not.toContain('разписка')
        expect(lower, sentence).not.toContain('касова бележка')
        expect(lower, sentence).not.toMatch(/\bбон\b/)
        // Nor fiscal, in either language.
        expect(lower, sentence).not.toContain('fiscal')
        expect(lower, sentence).not.toContain('фискал')
      }
      const hint = words(locale)[1] ?? ''
      expect(hint.toLowerCase()).toContain(
        locale === EN_LOCALE ? 'confirming the payment' : 'плащането',
      )
      // The provider is not named: the sentence works whoever it is (D189 point 6a).
      expect(hint.toLowerCase()).not.toContain('stripe')
    }
  })

  it('says the field is optional in its own label, in both languages', () => {
    expect(stringsFor(EN_LOCALE).songs.decide.emailLabel).toContain('(optional)')
    expect(stringsFor(BG_LOCALE).songs.decide.emailLabel).toContain('(по желание)')
  })

  it('takes an address, trims it, and caps its length', () => {
    expect(SongReceiptEmailSchema.parse('  guest@example.com ')).toBe('guest@example.com')
    expect(SONG_LIMITS.email).toBe(254)
    const long = `${'a'.repeat(250)}@example.com`
    expect(SongReceiptEmailSchema.safeParse(long).success).toBe(false)
  })

  it('calls nothing wrong while the field is empty, and says so once it is not an address', () => {
    for (const empty of ['', '   ']) expect(songEmailLooksWrong(empty)).toBe(false)
    for (const wrong of ['guest', 'guest@', '@example.com', 'guest example.com', 'a@b c']) {
      expect(songEmailLooksWrong(wrong), wrong).toBe(true)
    }
    for (const right of ['guest@example.com', ' guest@example.com ', 'a.b+c@sub.example.co.uk']) {
      expect(songEmailLooksWrong(right), right).toBe(false)
    }
  })

  it('carries the address on every wire shape that pays, and refuses one that is not an address', () => {
    for (const parse of [ask, support, greeting]) {
      // Absent is the ordinary case: the field is optional and never required.
      expect(parse().success).toBe(true)
      const withOne = parse({ receiptEmail: ' guest@example.com ' })
      expect(withOne.success).toBe(true)
      expect((withOne.data as { receiptEmail?: string }).receiptEmail).toBe('guest@example.com')
      // Refused at the boundary rather than stored unchecked or dropped quietly.
      expect(parse({ receiptEmail: 'not an address' }).success).toBe(false)
      expect(parse({ receiptEmail: '' }).success).toBe(false)
      expect(parse({ receiptEmail: null }).success).toBe(false)
    }
  })

  // **The greeting's shape stays strict with the address in it** (#1062's third merge gate, #1066's
  // own reason): a page may not smuggle what the greeting costs, and adding a field it may send is
  // not a reason to start accepting fields it may not. Guardrails only tighten (D67).
  it('still refuses a key it does not know on the greeting’s shape, address and all', () => {
    expect(greeting({ receiptEmail: 'guest@example.com' }).success).toBe(true)
    expect(greeting({ receiptEmail: 'guest@example.com', greetingMinor: 1 }).success).toBe(false)
    expect(greeting({ amountMinor: 1 }).success).toBe(false)
  })
})
