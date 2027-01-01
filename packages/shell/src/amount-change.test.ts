import { describe, expect, it } from 'vitest'
import { AmountChangeSchema, amountChangeOf } from './amount-change'
import { BookingReplySchema, BookingRequestSchema } from './booking'
import { SongAskReplySchema, SongOrderGreetingReplySchema, SongSupportReplySchema } from './songs'
import { stringsFor } from './strings'

const change = { oldMinor: 2000, newMinor: 2500, currency: 'EUR' }

describe('a changed price on its way to the phone (D222)', () => {
  it('reads the amounts a refusal carries, and nothing else of its details', () => {
    expect(amountChangeOf('price_changed', { ...change, songId: 'sg_1' })).toEqual(change)
    expect(amountChangeOf('no_price', change)).toBeNull()
    expect(amountChangeOf('price_changed', { oldMinor: 1 })).toBeNull()
  })

  it('takes whole minor units only, 0 included', () => {
    expect(AmountChangeSchema.safeParse({ ...change, newMinor: 0 }).success).toBe(true)
    expect(AmountChangeSchema.safeParse({ ...change, newMinor: 25.5 }).success).toBe(false)
    expect(AmountChangeSchema.safeParse({ ...change, newMinor: -1 }).success).toBe(false)
  })

  it('always comes with both amounts', () => {
    for (const schema of [
      BookingReplySchema,
      SongAskReplySchema,
      SongSupportReplySchema,
      SongOrderGreetingReplySchema,
    ]) {
      const refusal = { ok: false, refusal: 'price_changed' }
      expect(schema.safeParse({ ...refusal, change }).success).toBe(true)
      expect(schema.safeParse(refusal).success).toBe(false)
      expect(schema.safeParse({ ok: false, refusal: 'page_outdated' }).success).toBe(true)
      expect(schema.safeParse({ ok: false, refusal: 'page_outdated', change }).success).toBe(false)
    }
  })

  it('lets a page that sends no amount through to be answered in words', () => {
    expect(BookingRequestSchema.shape.seenPrepaymentMinor.safeParse(undefined).success).toBe(true)
    expect(BookingRequestSchema.shape.seenPrepaymentMinor.safeParse(20.5).success).toBe(false)
  })

  it('has its words in both languages', () => {
    const en = stringsFor('en_US')
    expect(en.booking.prepaymentChanged.title).toBe('The prepayment has changed')
    expect(en.songs.priceChanged.title).toBe('The price has changed')
    expect(en.songs.priceChanged.line('€5.00', '€6.00')).toBe('€5.00 → €6.00')
    expect(en.booking.prepaymentChanged.read('€5.00', 'No prepayment')).toBe(
      'Was €5.00, now No prepayment',
    )
    const bg = stringsFor('bg_BG')
    expect(bg.booking.prepaymentChanged.title).toBe('Предплащането е променено')
    expect(bg.booking.prepaymentChanged.none).toBe('Без предплащане')
    expect(bg.songs.priceChanged.title).toBe('Цената е променена')
    expect(bg.songs.priceChanged.read('5,00 €', '6,00 €')).toBe('Беше 5,00 €, сега 6,00 €')
    for (const words of [en, bg]) {
      const same = words.services.refusals.page_outdated
      expect(words.songs.refusal.page_outdated).toBe(same)
      expect(words.booking.refusals.page_outdated).toBe(same)
      expect(words.songs.priceChanged.back).toBe(words.services.paying.sameNo)
      expect(words.booking.prepaymentChanged.back).toBe(words.services.paying.sameNo)
    }
  })
})
