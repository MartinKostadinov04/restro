// @vitest-environment jsdom
// What a guest reads while their bill was paid twice and their card is not refunded yet (D221,
// #1465), in both languages. The words are fixed letter for letter, so they are written out here.
import { shareHold, shareView } from '@restro/shell/testing'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  drawFace,
  fakeHost,
  orderingView,
  payingOf,
  paymentOf,
  resetPage,
  tableBillOf,
} from './services/test-kit'

vi.setConfig({ testTimeout: 15_000 })

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

const LANGUAGES = [
  {
    locale: 'en_US',
    paid: 'Paid',
    twice:
      'The bill was paid twice, so the venue has to refund your card payment. Keep this number.',
  },
  {
    locale: 'bg_BG',
    paid: 'Платено',
    twice:
      'Сметката е платена два пъти и заведението трябва да ви върне плащането с карта. Запазете този номер.',
  },
] as const

const PAID_TWICE = { paidTwice: true } as const

describe.each(LANGUAGES)('a bill that was paid twice, in $locale (D221, #1465)', (words) => {
  function sheetOf(over: Parameters<typeof fakeHost>[0]) {
    drawFace(
      fakeHost({ tableBill: tableBillOf(), paying: payingOf(), ...over }),
      orderingView(words.locale),
    )
    fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
    return screen.getByRole('dialog')
  }

  /** "Paid" and the number stay; the one line under them is the new sentence, and no other. */
  function saysPaidTwice(sheet: HTMLElement, number: string) {
    expect(sheet.textContent).toContain(words.paid)
    expect(sheet.textContent).toContain(number)
    const lines = [...sheet.querySelectorAll('[data-slot$="receipt.line"]')]
    expect(lines.map((line) => line.textContent)).toEqual([words.twice])
  }

  it('a payment by one card, whatever became of an emailed receipt', () => {
    for (const receiptEmailed of [null, 'sent', 'requested'] as const) {
      const payment = paymentOf({
        state: 'unconfirmed',
        taken: true,
        form: null,
        receiptEmailed,
        receiptEmail: 'ana@example.com',
        ...PAID_TWICE,
      })
      saysPaidTwice(sheetOf({ payment }), payment.number)
      cleanup()
    }
  })

  it('this phone’s card on a shared bill', () => {
    const share = shareView({
      state: 'unconfirmed',
      mine: { ...shareHold({ state: 'captured', form: null }), ...PAID_TWICE },
    })
    saysPaidTwice(sheetOf({ share }), share.number)
  })

  it('has no Payment confirmation to save: its bill was never confirmed closed', () => {
    const payment = paymentOf({ state: 'unconfirmed', taken: true, form: null, ...PAID_TWICE })
    const sheet = sheetOf({ payment })
    expect(sheet.querySelector('[data-slot="pay.confirmation.toggle"]')).toBeNull()
  })
})
