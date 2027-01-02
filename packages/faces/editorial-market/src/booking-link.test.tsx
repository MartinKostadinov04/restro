// @vitest-environment jsdom

import type { BookingView, GuestLinkBinding, GuestLinkBooking } from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketBooking } from './booking'
import { BOOKING_CSS } from './booking-css'
import { BOOKING_LINK_CSS } from './booking-link-css'
import { EDITORIAL_CSS } from './css'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const view = richView()

const BOOKING: BookingView = {
  locale: 'en_US',
  venueName: 'Club Night',
  on: true,
  nights: [{ date: '2026-11-28', label: 'Sat, 28 Nov', open: true }],
  guestMay: 'night',
  areas: [],
  plans: [],
  prepayment: null,
}

const CONFIRMED: GuestLinkBooking = {
  night: '2026-11-28',
  time: '22:30',
  partySize: 4,
  spots: ['Bar 2', 'Bar 10'],
  state: 'confirmed',
  canCancel: true,
  nightStarted: false,
  prepayment: null,
}

function linkOf(overrides: Partial<GuestLinkBinding> = {}): GuestLinkBinding {
  return {
    stage: 'shown',
    booking: CONFIRMED,
    cancelling: false,
    refusal: null,
    cancel: vi.fn(),
    retry: vi.fn(),
    ...overrides,
  }
}

function draw(link: GuestLinkBinding, booking: BookingView = BOOKING) {
  return render(<EditorialMarketBooking view={view} booking={booking} guestLink={link} />)
}

function facts(): Record<string, string> {
  const terms = screen.getAllByRole('term').map((term) => term.textContent ?? '')
  const values = screen.getAllByRole('definition').map((value) => value.textContent ?? '')
  return Object.fromEntries(terms.map((term, index) => [term, values[index] ?? '']))
}

describe("a guest's own link to his booking (#579)", () => {
  it('shows that booking in the venue’s Style: night, hour, party, spots and state, no form', () => {
    const { container } = draw(linkOf())
    expect((container.firstElementChild as HTMLElement).dataset.page).toBe('booking')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Your booking')
    expect(facts()).toEqual({
      Night: 'Sat, Nov 28',
      Time: '22:30',
      Guests: '4',
      Spots: 'Bar 2, Bar 10',
      Status: 'Confirmed',
    })
    expect(container.querySelector('form')).toBeNull()
    expect(screen.queryByLabelText('Phone')).toBeNull()
  })

  it('leaves out the spots before the club gives any', () => {
    draw(linkOf({ booking: { ...CONFIRMED, spots: [], state: 'requested' } }))
    expect(facts()).not.toHaveProperty('Spots')
    expect(facts().Status).toBe('Waiting for the club’s answer')
  })

  it('asks once before a cancel, saying the club is told and the link cannot undo it', () => {
    const link = linkOf()
    draw(link)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the booking' }))
    expect(link.cancel).not.toHaveBeenCalled()
    expect(
      screen.getByText(
        'Cancel this booking? The club will be told. You cannot undo this from the link.',
      ),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'No, keep it' }))
    expect(screen.queryByRole('button', { name: 'Yes, cancel it' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the booking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, cancel it' }))
    expect(link.cancel).toHaveBeenCalledTimes(1)
  })

  it('says cancelled only once the host says the server did it (D72)', () => {
    const link = linkOf()
    const { rerender } = draw(link)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel the booking' }))
    fireEvent.click(screen.getByRole('button', { name: 'Yes, cancel it' }))
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        guestLink={{ ...link, cancelling: true }}
      />,
    )
    expect(screen.queryByText('Your booking is cancelled. The club has been told.')).toBeNull()
    expect(
      (screen.getByRole('button', { name: 'Cancelling…' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        guestLink={{ ...link, booking: { ...CONFIRMED, state: 'cancelled', canCancel: false } }}
      />,
    )
    expect(screen.getByRole('status').textContent).toBe(
      'Your booking is cancelled. The club has been told.',
    )
    expect(facts().Status).toBe('Cancelled')
    expect(screen.queryByRole('button', { name: 'Cancel the booking' })).toBeNull()
  })

  it('offers no cancel once the night has started, and names the call to the club', () => {
    draw(linkOf({ booking: { ...CONFIRMED, canCancel: false, nightStarted: true } }))
    expect(screen.queryByRole('button', { name: 'Cancel the booking' })).toBeNull()
    expect(
      screen.getByText('The night has started. To change the booking, call the club.'),
    ).toBeTruthy()
  })

  it("words the server's refusal", () => {
    draw(linkOf({ refusal: 'night_started' }))
    expect(screen.getByRole('alert').textContent).toBe(
      'The night has started. To change the booking, call the club.',
    )
  })

  it('words a body past the cap as the request it could not read, never a raw code (#1094)', () => {
    draw(linkOf({ refusal: 'too_large' }))
    expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Try again.')
  })

  it('draws one plain page for a link that opens nothing, whatever the reason', () => {
    draw(linkOf({ stage: 'gone', booking: null }), { ...BOOKING, on: false })
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('This booking has passed')
    expect(
      screen.getByText('This link no longer opens a booking. Call the club if you need to.'),
    ).toBeTruthy()
    expect(screen.queryAllByRole('term')).toEqual([])
  })

  it('offers to try again after a read that failed', () => {
    const link = linkOf({ stage: 'failed', booking: null })
    draw(link)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(link.retry).toHaveBeenCalledTimes(1)
  })

  it('says the prepayment the club asks and offers to pay it (#583)', () => {
    const pay = vi.fn()
    const asked = {
      ...CONFIRMED,
      state: 'requested' as const,
      prepayment: {
        amountMinor: 2000,
        currency: 'EUR' as const,
        canPay: true,
        receiptEmail: false,
      },
    }
    const { rerender } = draw(linkOf({ booking: asked, pay }))
    expect(screen.getByRole('heading', { name: 'Prepayment' })).toBeTruthy()
    expect(
      screen.getByText(/The club asks for a prepayment of .*20.* for this booking\./),
    ).toBeTruthy()
    // A venue that cannot email the receipt: no tick, and the pay step asks for none.
    expect(screen.queryByLabelText('Email me the receipt')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Pay the prepayment' }))
    expect(pay).toHaveBeenCalledTimes(1)
    expect(pay).toHaveBeenCalledWith(false)
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        guestLink={linkOf({ booking: asked, pay, paying: true })}
      />,
    )
    expect(
      (screen.getByRole('button', { name: 'Opening the card form…' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true)
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        guestLink={linkOf({ booking: asked, pay, payFailed: true })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(
      'The payment did not start. Try again in a moment.',
    )
  })

  it('says the amount without a Pay button where the guest may not pay here', () => {
    const asked = {
      ...CONFIRMED,
      prepayment: {
        amountMinor: 2000,
        currency: 'EUR' as const,
        canPay: false,
        receiptEmail: true,
      },
    }
    draw(linkOf({ booking: asked, pay: vi.fn() }))
    expect(screen.getByRole('heading', { name: 'Prepayment' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Pay the prepayment' })).toBeNull()
    expect(screen.queryByLabelText('Email me the receipt')).toBeNull()
  })

  it('says how a prepayment ended when Restro lost access, and asks for nothing (D213)', () => {
    const lines = {
      not_charged: [
        'The prepayment was not taken. If your bank is holding the amount, it will be released. The club will write to you.',
        'Предплащането не беше взето. Ако банката е задържала сумата, тя ще бъде освободена. Клубът ще ви пише.',
      ],
      checking: [
        'We couldn’t confirm whether the prepayment was taken. The club will write to you.',
        'Не успяхме да потвърдим дали предплащането е взето. Клубът ще ви пише.',
      ],
    } as const
    for (const prepaymentEnded of ['not_charged', 'checking'] as const) {
      for (const [index, locale] of (['en_US', 'bg_BG'] as const).entries()) {
        const { container } = draw(
          linkOf({ booking: { ...CONFIRMED, prepaymentEnded }, pay: vi.fn() }),
          { ...BOOKING, locale },
        )
        const part = container.querySelectorAll('[data-part="booking.prepayment"]')
        expect(part).toHaveLength(1)
        expect(part[0]?.textContent).toBe(lines[prepaymentEnded][index])
        expect(screen.queryByRole('button', { name: /pay|плат/i })).toBeNull()
        cleanup()
      }
    }
  })

  // The card was charged after the payment had ended (#1290): any other line, or the Pay button,
  // would have the guest pay twice or read that nothing was paid.
  describe('charged after all', () => {
    const CHARGED = {
      en_US:
        'Your card was charged for the prepayment. Do not pay again. Call the club if you need to.',
      bg_BG:
        'Предплащането е взето от картата ви. Не плащайте отново. Обадете се на клуба, ако е нужно.',
    } as const
    const sum = { amountMinor: 2000, currency: 'EUR' as const }

    it.each([
      ['a confirmed booking', {}],
      ['a request still waiting', { state: 'requested' as const }],
      ['a cancelled booking', { state: 'cancelled' as const }],
      ['a declined request', { state: 'declined' as const }],
      [
        'a booking whose card payments are stopped',
        { prepaymentStopped: { state: 'paused' as const, ...sum } },
      ],
      [
        'a booking asked for it again',
        { prepayment: { ...sum, canPay: true, receiptEmail: true } },
      ],
      ['a booking with another refunded', { prepaymentRefunded: sum }],
    ])('is the one line about the prepayment on %s, with nothing to pay', (_what, over) => {
      for (const locale of ['en_US', 'bg_BG'] as const) {
        const { container } = draw(
          linkOf({ booking: { ...CONFIRMED, ...over, prepaymentEnded: 'charged' }, pay: vi.fn() }),
          { ...BOOKING, locale },
        )
        const parts = container.querySelectorAll('[data-part="booking.prepayment"]')
        expect([...parts].map((part) => part.textContent)).toEqual([CHARGED[locale]])
        expect(screen.queryByRole('button', { name: /pay|плат/i })).toBeNull()
        expect(container.textContent).not.toMatch(/not paid yet|не е платена/i)
        cleanup()
      }
    })
  })

  it('asks for the receipt by email on the pay step where the venue can send one (#668)', () => {
    const asked = {
      ...CONFIRMED,
      state: 'requested' as const,
      prepayment: { amountMinor: 2000, currency: 'EUR' as const, canPay: true, receiptEmail: true },
    }
    // Left unticked: the pay step says no.
    const no = vi.fn()
    draw(linkOf({ booking: asked, pay: no }))
    const unticked = screen.getByLabelText('Email me the receipt') as HTMLInputElement
    expect(unticked.checked).toBe(false)
    expect(unticked.closest('[data-part]')?.getAttribute('data-part')).toBe('booking.receipt-email')
    fireEvent.click(screen.getByRole('button', { name: 'Pay the prepayment' }))
    expect(no).toHaveBeenCalledWith(false)
    cleanup()
    // Ticked: the pay step says yes.
    const yes = vi.fn()
    draw(linkOf({ booking: asked, pay: yes }))
    fireEvent.click(screen.getByLabelText('Email me the receipt'))
    fireEvent.click(screen.getByRole('button', { name: 'Pay the prepayment' }))
    expect(yes).toHaveBeenCalledWith(true)
    cleanup()
    // In Bulgarian, the booking page's own words.
    draw(linkOf({ booking: asked, pay: vi.fn() }), { ...BOOKING, locale: 'bg_BG' })
    expect(screen.getByLabelText('Изпратете ми касовата бележка по имейл')).toBeTruthy()
  })

  it('speaks Bulgarian on a Bulgarian page', () => {
    draw(linkOf(), { ...BOOKING, locale: 'bg_BG' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Вашата резервация')
    expect(facts()['Статус']).toBe('Потвърдена')
    expect(screen.getByRole('button', { name: 'Отменете резервацията' })).toBeTruthy()
  })
})

describe('a prepayment while card payments are stopped (#1290, D214 number 11)', () => {
  const WORDS = {
    en_US: {
      paused: 'Card payments are paused right now. Your booking is not paid yet.',
      held: 'Your card holds €50.00. Nothing has been taken yet. It can still be taken for this booking.',
      checking: 'Your payment is being checked. Do not pay again. Call the club if you need to.',
    },
    bg_BG: {
      paused: 'Плащането с карта в момента е спряно. Резервацията ви още не е платена.',
      held: 'По картата ви са задържани 50,00 €. Още нищо не е взето. Сумата все още може да бъде взета за тази резервация.',
      checking: 'Плащането ви се проверява. Не плащайте отново. Обадете се на клуба, ако е нужно.',
    },
  } as const

  it('stands in the place of the pay step, and never says that nothing was charged', () => {
    for (const locale of ['en_US', 'bg_BG'] as const) {
      for (const state of ['paused', 'held', 'checking'] as const) {
        const { container } = render(
          <EditorialMarketBooking
            view={{ ...view, locale }}
            booking={{ ...BOOKING, locale }}
            guestLink={linkOf({
              booking: {
                ...CONFIRMED,
                prepaymentStopped: { state, amountMinor: 5_000, currency: 'EUR' },
              },
            })}
          />,
        )
        const line = container.querySelector('[data-part="booking.prepayment"]')?.textContent ?? ''
        expect(line.replaceAll('\u00a0', ' ')).toBe(WORDS[locale][state])
        expect(container.textContent).not.toMatch(/nothing was charged|не е таксуван/i)
        cleanup()
      }
    }
  })
})

describe('the booking link stylesheet', () => {
  it('holds no colour of its own (R13)', () => {
    expect(BOOKING_LINK_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(BOOKING_LINK_CSS).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/)
    expect(BOOKING_LINK_CSS).not.toMatch(/(?<![-\w])(?:white|black|red|grey|gray)(?![-\w])/i)
  })

  it('has only its own bk- classes, none of the menu’s or the form’s', () => {
    const selectors = BOOKING_LINK_CSS.match(/^[^@\s{}][^{]*\{/gm) ?? []
    expect(selectors.length).toBeGreaterThan(0)
    for (const selector of selectors) expect(selector, selector).toMatch(/^\.bk-/)
    for (const name of new Set(BOOKING_LINK_CSS.match(/\.bk-[\w-]+/g) ?? [])) {
      expect(EDITORIAL_CSS, name).not.toContain(`${name} `)
      expect(BOOKING_CSS, name).not.toContain(`${name} {`)
    }
  })
})
