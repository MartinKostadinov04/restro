// @vitest-environment jsdom
// What a phone reads when card payments stop while it is paying (#1290, D214 numbers 7 and 11):
// the pay sheet and the shared bill, in both languages. The words are Martin's, written out here.
import { shareHold, shareView } from '@restro/shell/testing'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  drawFace,
  fakeHost,
  orderingView,
  payingOf,
  paymentOf,
  resetPage,
  tableBillOf,
} from './test-kit'

beforeEach(resetPage)
afterEach(() => {
  cleanup()
  document.body.style.overflow = ''
})

const LANGUAGES = [
  {
    locale: 'en_US',
    paused: 'Card payments are paused right now. Nothing was charged. Ask your waiter.',
    pending: 'If your bank shows the amount as pending, it drops off within a few days.',
    checking: 'Your payment is being checked',
    wait: 'Do not pay again. Ask your waiter.',
    charged: 'Your card was charged €42.50. Show this to your waiter. Do not pay this part again.',
  },
  {
    locale: 'bg_BG',
    paused:
      'Плащането с карта е спряно в момента. Картата ви не е таксувана. Попитайте сервитьора.',
    pending: 'Ако банката ви показва сумата като чакаща, тя ще изчезне до няколко дни.',
    checking: 'Плащането ви се проверява',
    wait: 'Не плащайте отново. Попитайте сервитьора.',
    charged:
      'Картата ви е таксувана с 42,50 €. Покажете това на сервитьора. Не плащайте тази част отново.',
  },
] as const

describe.each(LANGUAGES)('card payments stopped in the middle, in $locale', (words) => {
  /** The sheet's words, with the no-break space of an amount drawn as a plain one. */
  function sheetOf(over: Parameters<typeof fakeHost>[0]): string {
    drawFace(
      fakeHost({ tableBill: tableBillOf(), paying: payingOf(), ...over }),
      orderingView(words.locale),
    )
    fireEvent.click(document.querySelector('[data-slot="menu.pay"]') as HTMLElement)
    return (screen.getByRole('dialog').textContent ?? '').replaceAll('\u00a0', ' ')
  }

  it('with the stop recorded and a hold made, nothing was charged and the bank may show it', () => {
    const text = sheetOf({ payment: paymentOf({ state: 'cancelling', stopped: 'uncharged_held' }) })
    expect(text).toContain(words.paused)
    expect(text).toContain(words.pending)
  })

  it('names no pending amount where no hold was made', () => {
    const text = sheetOf({ payment: paymentOf({ state: 'awaiting_guest', stopped: 'uncharged' }) })
    expect(text).toContain(words.paused)
    expect(text).not.toContain(words.pending)
  })

  it('without the record it is being checked, and never that nothing was charged', () => {
    const text = sheetOf({ payment: paymentOf({ state: 'closed', stopped: 'checking' }) })
    expect(text).toContain(words.checking)
    expect(text).toContain(words.wait)
    expect(text).not.toContain(words.paused)
  })

  it('on a shared bill each phone reads its own card', () => {
    const share = (hold: Parameters<typeof shareHold>[0]) =>
      sheetOf({
        share: shareView({ state: 'closed', stopped: 'checking', mine: shareHold(hold) }),
      })
    const uncharged = share({ state: 'held', form: null, stopped: 'uncharged_held' })
    expect(uncharged).toContain(words.paused)
    expect(uncharged).toContain(words.pending)
    cleanup()
    resetPage()
    const charged = share({
      state: 'captured',
      form: null,
      stopped: 'charged',
      amountMinor: 4_250,
      tipMinor: 250,
      chargedMinor: 4_250,
    })
    expect(charged).toContain(words.charged)
    expect(charged).not.toContain(words.paused)
    cleanup()
    resetPage()
    const unanswered = share({ state: 'held', form: null, stopped: 'checking' })
    expect(unanswered).toContain(words.checking)
    expect(unanswered).toContain(words.wait)
    expect(unanswered).not.toContain(words.paused)
  })
})
