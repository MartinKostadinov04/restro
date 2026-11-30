import { GUEST_EMAIL_KINDS, serviceDate } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { receiptWords } from '../email/sender'
import { GUEST_EMAIL_LANGUAGES, guestEmailWords, hourWords, nightWords } from './words'

// 22:30 in Sofia on Saturday 28 November 2026 (winter time, UTC+2).
const FACTS = {
  venueName: 'Club "Нощ"',
  serviceDate: '2026-11-28',
  startsAt: new Date('2026-11-28T20:30:00Z'),
  timeZone: 'Europe/Sofia',
  partySize: 4,
}

describe('the words of a guest email (#576)', () => {
  it('says a cancellation in Bulgarian: the venue, what happened, the date, the hour, the party', () => {
    expect(guestEmailWords('reservation_cancelled', 'bg', FACTS)).toEqual({
      subject: 'Резервацията ви е отменена',
      text: [
        'Резервацията ви в Club Нощ е отменена.',
        '',
        'Дата: събота, 28 ноември',
        'Час: 22:30',
        'Гости: 4',
      ].join('\n'),
    })
  })

  it('and in English', () => {
    expect(guestEmailWords('reservation_cancelled', 'en', FACTS)).toEqual({
      subject: 'Your reservation is cancelled',
      text: [
        'Your reservation at Club Нощ is cancelled.',
        '',
        'Date: Saturday 28 November',
        'Time: 22:30',
        'Guests: 4',
      ].join('\n'),
    })
  })

  it('leaves the party out when it has no size', () => {
    const { text } = guestEmailWords('reservation_cancelled', 'en', { ...FACTS, partySize: null })
    expect(text).not.toContain('Guests')
  })

  it('has every kind in both languages, plain, and never calls itself a receipt', () => {
    for (const kind of GUEST_EMAIL_KINDS) {
      for (const language of GUEST_EMAIL_LANGUAGES) {
        const { subject, text } = guestEmailWords(kind, language, FACTS)
        expect(subject.trim()).not.toBe('')
        expect(`${subject}\n${text}`).not.toMatch(/receipt|бележк|<|https?:/i)
      }
    }
  })

  it('says cancelled as „отменена“, never as declined („отказана“ is #578’s Declined)', () => {
    const { subject, text } = guestEmailWords('reservation_cancelled', 'bg', FACTS)
    expect(subject).toContain('отменена')
    expect(text).toContain('отменена')
    expect(`${subject}\n${text}`).not.toMatch(/отказ/i)
  })

  it('dates a 01:00 booking by the night it belongs to: the evening before (#592)', () => {
    // 01:00 in Sofia on Saturday 28 November is Friday's night (the service day ends at 07:00).
    const startsAt = new Date('2026-11-27T23:00:00Z')
    const facts = {
      ...FACTS,
      startsAt,
      serviceDate: serviceDate(startsAt, 'Europe/Sofia', '07:00'),
    }
    expect(guestEmailWords('reservation_cancelled', 'bg', facts).text).toContain(
      'Дата: петък, 27 ноември\nЧас: 01:00',
    )
    expect(guestEmailWords('reservation_cancelled', 'en', facts).text).toContain(
      'Date: Friday 27 November\nTime: 01:00',
    )
  })

  it('has no „Вечер“ / "Night" line any more (#592)', () => {
    for (const kind of GUEST_EMAIL_KINDS) {
      for (const language of GUEST_EMAIL_LANGUAGES) {
        const { subject, text } = guestEmailWords(kind, language, FACTS)
        expect(`${subject}\n${text}`).not.toMatch(/^(Вечер|Night):/m)
      }
    }
  })

  it('reads the date from the service day and the hour on the venue’s clock', () => {
    // 01:30 on Saturday morning belongs to Friday's night.
    expect(nightWords('2026-11-27', 'bg')).toBe('петък, 27 ноември')
    expect(nightWords('2026-01-01', 'en')).toBe('Thursday 1 January')
    expect(hourWords(new Date('2026-11-27T23:30:00Z'), 'Europe/Sofia')).toBe('01:30')
    expect(hourWords(new Date('2026-07-01T19:05:00Z'), 'Europe/Sofia')).toBe('22:05')
    expect(() => nightWords('28.11.2026', 'bg')).toThrow(RangeError)
    expect(() => nightWords('2026-13-01', 'en')).toThrow(RangeError)
  })
})

describe('the answer to a request (#578)', () => {
  const CONFIRMED = { ...FACTS, spotNames: ['Bar 2', 'Bar 10'] }

  it('says a confirmation with the spots it holds, in both languages', () => {
    const bg = guestEmailWords('reservation_confirmed', 'bg', CONFIRMED)
    expect(bg.subject).toBe('Резервацията Ви е потвърдена')
    expect(bg.text.split('\n')[0]).toBe('Резервацията Ви в Club Нощ е потвърдена.')
    expect(bg.text).toContain('Час: 22:30')
    expect(bg.text).toContain('Гости: 4')
    expect(bg.text.split('\n').at(-1)).toBe('Места: Bar 2, Bar 10')
    const en = guestEmailWords('reservation_confirmed', 'en', CONFIRMED)
    expect(en.subject).toBe('Your reservation is confirmed')
    expect(en.text.split('\n')[0]).toBe('Your reservation at Club Нощ is confirmed.')
    expect(en.text.split('\n').at(-1)).toBe('Spots: Bar 2, Bar 10')
  })

  it('leaves the spots out of a confirmation with none, and out of every other kind', () => {
    expect(guestEmailWords('reservation_confirmed', 'en', FACTS).text).not.toContain('Spots')
    for (const kind of ['reservation_cancelled', 'reservation_declined'] as const) {
      expect(guestEmailWords(kind, 'en', CONFIRMED).text).not.toContain('Spots')
      expect(guestEmailWords(kind, 'bg', CONFIRMED).text).not.toContain('Места')
    }
  })

  it('says a decline as the club could not take it, in the venue’s voice, never an apology', () => {
    const bg = guestEmailWords('reservation_declined', 'bg', FACTS)
    expect(bg.subject).toBe('Резервацията Ви не може да бъде приета')
    expect(bg.text.split('\n')[0]).toBe('Club Нощ не можа да приеме резервацията Ви.')
    const en = guestEmailWords('reservation_declined', 'en', FACTS)
    expect(en.subject).toBe('Your reservation could not be taken')
    expect(en.text.split('\n')[0]).toBe('Club Нощ could not take your reservation.')
    for (const { subject, text } of [bg, en]) {
      expect(`${subject}\n${text}`).not.toMatch(/sorry|apolog|regret|съжал|извин|отмен/i)
    }
  })

  it('says a request was taken, in both languages, in the venue’s voice (#579)', () => {
    const bg = guestEmailWords('reservation_requested', 'bg', FACTS)
    expect(bg.subject).toBe('Получихме заявката Ви')
    expect(bg.text.split('\n')[0]).toBe(
      'Club Нощ получи заявката Ви за резервация. Ще Ви пишем отново, когато отговорим.',
    )
    const en = guestEmailWords('reservation_requested', 'en', FACTS)
    expect(en.subject).toBe('We got your request')
    expect(en.text.split('\n')[0]).toBe(
      'Club Нощ has your reservation request. We will write again once we answer.',
    )
  })

  it('ends every kind with the guest’s own link when it has one, and only then (#579)', () => {
    const link = 'https://restro.example/book/club/nosht/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCD'
    for (const kind of GUEST_EMAIL_KINDS) {
      const bg = guestEmailWords(kind, 'bg', { ...FACTS, link }).text.split('\n')
      expect(bg.slice(-2)).toEqual(['', `Вижте резервацията си тук: ${link}`])
      const en = guestEmailWords(kind, 'en', { ...FACTS, link }).text.split('\n')
      expect(en.slice(-2)).toEqual(['', `See your reservation here: ${link}`])
      expect(guestEmailWords(kind, 'en', FACTS).text).not.toContain('See your reservation')
    }
  })
})

describe('the prepayment emails (#582, #583; D175)', () => {
  const prepaid = { ...FACTS, prepayment: { amountMinor: 2000, currency: 'EUR' } }

  it('say taken and no longer held in both languages, naming the amount', () => {
    expect(guestEmailWords('prepayment_taken', 'en', prepaid).subject).toBe('Prepayment taken')
    expect(guestEmailWords('prepayment_released', 'en', prepaid).subject).toBe(
      'The hold on your card is released',
    )
    for (const kind of ['prepayment_taken', 'prepayment_released', 'prepayment_link'] as const) {
      for (const language of GUEST_EMAIL_LANGUAGES) {
        expect(guestEmailWords(kind, language, prepaid).text, `${kind} ${language}`).toMatch(/20/)
      }
    }
  })

  it('ask the guest to pay through his own link (#583)', () => {
    const link = 'https://restro.example/book/club/nosht/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCD'
    const en = guestEmailWords('prepayment_link', 'en', { ...prepaid, link })
    expect(en.subject).toBe('Pay the prepayment for your reservation')
    expect(en.text).toContain('Pay it through the link below.')
    expect(en.text).toContain(link)
    const bg = guestEmailWords('prepayment_link', 'bg', { ...prepaid, link })
    expect(bg.subject).toBe('Платете предплащането за резервацията си')
    expect(bg.text).toContain(link)
  })

  it('are never a receipt: no receipt word, no „бон“, no „фискален“ in any form', () => {
    for (const kind of ['prepayment_taken', 'prepayment_released', 'prepayment_link'] as const) {
      for (const language of GUEST_EMAIL_LANGUAGES) {
        const { subject, text } = guestEmailWords(kind, language, prepaid)
        expect(`${subject}\n${text}`, `${kind} ${language}`).not.toMatch(
          // `\b` knows no Cyrillic: „бон“ is matched as a word start by hand.
          /receipt|бележк|(^|[^а-яё])бон|фискал|кръг|\bround/i,
        )
      }
    }
  })
})

describe('every email Restro writes (#585; D175)', () => {
  // „бон“ and „фискален“ promise the fiscal receipt, which only the POS issues: Restro's own words
  // never say either, in any form, whatever the facts. The receipt's email carries the POS's file
  // and says „касова бележка“, the guest's word for it, and nothing fiscal.
  const NOT_FISCAL = /(^|[^а-яё])бон|фискал/i
  const full = {
    ...FACTS,
    spotNames: ['Bar 2'],
    link: 'https://restro.example/r/abc',
    prepayment: { amountMinor: 2000, currency: 'EUR' },
  }

  it('never says „бон“ or „фискал…“ in any template, language or kind', () => {
    for (const kind of GUEST_EMAIL_KINDS) {
      for (const language of GUEST_EMAIL_LANGUAGES) {
        for (const facts of [FACTS, full]) {
          const { subject, text } = guestEmailWords(kind, language, facts)
          expect(
            `${subject}
${text}`,
            `${kind} ${language}`,
          ).not.toMatch(NOT_FISCAL)
        }
      }
    }
    const receipt = receiptWords('Club "Нощ"')
    expect(`${receipt.subject}
${receipt.text}`).not.toMatch(NOT_FISCAL)
  })

  it('the check itself catches both words', () => {
    for (const word of ['Вашият бон', 'бон', 'Фискален бон', 'фискална бележка']) {
      expect(word).toMatch(NOT_FISCAL)
    }
    // „бон“ is matched as a word start by hand: `` knows no Cyrillic.
    for (const word of ['Касова бележка', 'забон']) expect(word).not.toMatch(NOT_FISCAL)
  })
})
