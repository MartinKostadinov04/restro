// @vitest-environment jsdom

import {
  BOOKING_SPOTS_PICKED_MAX,
  type BookingBinding,
  type BookingView,
  stringsFor,
} from '@restro/shell'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { EditorialMarketBooking } from './booking'
import { BOOKING_CSS } from './booking-css'
import { PLAN_MAX_PX, planMinWidth } from './booking-plan'
import { EDITORIAL_CSS } from './css'
import { richView } from './test-views'

vi.setConfig({ testTimeout: 15_000 })

afterEach(cleanup)

const view = richView()

const BOOKING: BookingView = {
  locale: 'en_US',
  venueName: 'Club Night',
  on: true,
  nights: [
    { date: '2026-11-26', label: 'Thu, 26 Nov', open: true },
    { date: '2026-11-27', label: 'Fri, 27 Nov', open: false },
    { date: '2026-11-28', label: 'Sat, 28 Nov', open: true },
  ],
  guestMay: 'night',
  areas: [],
  plans: [],
  prepayment: null,
}

/** A plan of three spots (#580): T1 in the Hall, T2 with no Area, and a round Bar. */
const PLAN: BookingView['plans'][number] = {
  id: 'fp_0123456789ABCDEFGHIJKL',
  name: 'Ground floor',
  aspect: 0.5,
  spots: [
    {
      id: 'sp_T1aaaaaaaaaaaaaaaaaaaa',
      name: 'T1',
      symbol: 'table',
      seats: 4,
      area: 'Hall',
      shape: 'rect',
      rotation: 0,
      box: { left: 5, top: 10, width: 20, height: 40 },
    },
    {
      id: 'sp_T2aaaaaaaaaaaaaaaaaaaa',
      name: 'T2',
      symbol: 'table',
      seats: null,
      area: null,
      shape: 'rect',
      rotation: 90,
      box: { left: 40, top: 10, width: 20, height: 40 },
    },
    {
      id: 'sp_BARaaaaaaaaaaaaaaaaaaa',
      name: 'Bar',
      symbol: 'stool',
      seats: 2,
      area: null,
      shape: 'circle',
      rotation: 0,
      box: { left: 75, top: 10, width: 20, height: 40 },
    },
  ],
}

const SPOTS: BookingView = { ...BOOKING, guestMay: 'spot', plans: [PLAN] }
const AREAS: BookingView = {
  ...BOOKING,
  guestMay: 'area',
  areas: [
    { id: 'ar_HALLaaaaaaaaaaaaaaaaaa', name: 'Hall' },
    { id: 'ar_VIPaaaaaaaaaaaaaaaaaaa', name: 'VIP' },
  ],
}

function bindingOf(overrides: Partial<BookingBinding> = {}): BookingBinding {
  return {
    stage: 'form',
    refusal: null,
    night: null,
    checkNight: vi.fn(),
    send: vi.fn(),
    ...overrides,
  }
}

function fill() {
  fireEvent.change(screen.getByLabelText('Guests'), { target: { value: '4' } })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ivan' } })
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '+359 88 123 4567' } })
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ivan@example.com' } })
}

describe('the booking page of the Editorial Market (#577)', () => {
  it('links Restro’s privacy notice and terms at the foot, in the guest’s language (#812)', () => {
    for (const [locale, suffix] of [
      ['en_US', '?lang=en'],
      ['bg_BG', ''],
    ] as const) {
      cleanup()
      render(<EditorialMarketBooking view={view} booking={{ ...BOOKING, locale }} />)
      const links = [...screen.getByTestId('booking-legal').querySelectorAll('a')]
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        `/legal/privacy${suffix}`,
        `/legal/terms${suffix}`,
      ])
    }
  })

  it("names the venue in Restro's notice link and links the venue's own notice where it has one (#1136)", () => {
    for (const [locale, suffix] of [
      ['en_US', '&lang=en'],
      ['bg_BG', ''],
    ] as const) {
      cleanup()
      render(
        <EditorialMarketBooking
          view={view}
          booking={{ ...BOOKING, locale }}
          legal={{ venue: 'abcdefgh2345', privacyUrl: 'https://club.example/privacy' }}
        />,
      )
      const links = [...screen.getByTestId('booking-legal').querySelectorAll('a')]
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        `/legal/privacy?venue=abcdefgh2345${suffix}`,
        `/legal/terms${suffix.replace('&', '?')}`,
        'https://club.example/privacy',
      ])
      expect(links[2]?.textContent).toBe(stringsFor(locale).legal.venuePrivacy)
      expect(links[2]?.getAttribute('rel')).toContain('noopener')
    }
    cleanup()
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        legal={{ venue: 'abcdefgh2345', privacyUrl: null }}
      />,
    )
    expect(screen.getByTestId('booking-legal').querySelectorAll('a')).toHaveLength(2)
  })

  it("is drawn in the venue's Style, on the menu's own root", () => {
    const { container } = render(<EditorialMarketBooking view={view} booking={BOOKING} />)
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toBe('rm')
    expect(root.dataset.page).toBe('booking')
    expect(root.getAttribute('style')).toContain('--rm-')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Book a table')
    expect(screen.getByText('Club Night')).toBeTruthy()
  })

  it('offers the nights of the file, the closed one marked', () => {
    render(<EditorialMarketBooking view={view} booking={BOOKING} binding={bindingOf()} />)
    const options = screen.getAllByRole('option').map((option) => option.textContent)
    expect(options).toEqual(['Thu, 26 Nov', 'Fri, 27 Nov (closed)', 'Sat, 28 Nov'])
  })

  it('asks the server about the night the form starts on', () => {
    const binding = bindingOf()
    render(<EditorialMarketBooking view={view} booking={BOOKING} binding={binding} />)
    expect(binding.checkNight).toHaveBeenCalledWith('2026-11-26')
  })

  it('asks the server about a chosen night, and refuses a closed one in words that name another way', () => {
    const binding = bindingOf()
    render(<EditorialMarketBooking view={view} booking={BOOKING} binding={binding} />)
    fireEvent.change(screen.getByLabelText('Night'), { target: { value: '2026-11-27' } })
    expect(binding.checkNight).toHaveBeenCalledWith('2026-11-27')
    expect(screen.getByRole('alert').textContent).toBe(
      'The club is closed that night. Choose another night, or call the club.',
    )
    expect(
      (screen.getByRole('button', { name: 'Send the request' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it("follows the server's answer for the night over the file", () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ night: { night: '2026-11-26', answer: 'closed_date' } })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toMatch(/closed that night/)
  })

  it('sends the form, and never names a status, a spot or an id', () => {
    const binding = bindingOf()
    render(<EditorialMarketBooking view={view} booking={BOOKING} binding={binding} />)
    fill()
    fireEvent.submit(screen.getByRole('button', { name: 'Send the request' }))
    expect(binding.send).toHaveBeenCalledWith({
      night: '2026-11-26',
      partySize: 4,
      name: 'Ivan',
      phone: '+359 88 123 4567',
      email: 'ivan@example.com',
      note: null,
      areaId: null,
      spotIds: [],
      receiptByEmail: false,
    })
  })

  it("offers the prepayment receipt's tick only where the venue can email it, and sends it (#585)", () => {
    const prepayment = { amount: '20,00 €', wording: null, refundWording: null }
    render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, prepayment: { ...prepayment, receiptEmail: false } }}
        binding={bindingOf()}
      />,
    )
    expect(screen.queryByLabelText('Email me the receipt')).toBeNull()
    cleanup()

    const binding = bindingOf()
    render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, prepayment: { ...prepayment, receiptEmail: true } }}
        binding={binding}
      />,
    )
    fill()
    const tick = screen.getByLabelText('Email me the receipt') as HTMLInputElement
    expect(tick.checked).toBe(false)
    fireEvent.click(tick)
    fireEvent.submit(screen.getByRole('button', { name: 'Send the request' }))
    expect(binding.send).toHaveBeenCalledWith(expect.objectContaining({ receiptByEmail: true }))
  })

  it('never draws the request form again once the club has the request, whatever the file asked for', () => {
    // The page was opened before the club switched its prepayment on: its file names none, and the
    // server asked one.
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ stage: 'paying', prepayment: 'preparing' })}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Send the request' })).toBeNull()
    expect(screen.getByText('Getting the card form ready…')).toBeTruthy()
  })

  const SERVER_TERMS = {
    amount: '€50.00',
    wording: 'The club holds a prepayment.',
    refundWording: 'It comes back if you cancel the day before.',
    receiptEmail: false,
  }

  it("shows the server's amount and the club's words where the request form named none (#1283)", () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ stage: 'paying', prepayment: 'form', prepaymentTerms: SERVER_TERMS })}
      />,
    )
    expect(screen.getByText(/€50\.00/)).toBeTruthy()
    expect(screen.getByText(SERVER_TERMS.wording)).toBeTruthy()
    expect(screen.getByText(SERVER_TERMS.refundWording)).toBeTruthy()
  })

  it("names the server's amount over an older file's, with the club's words though the file has them", () => {
    // The file loaded now may be newer than the request form the guest read: a refresh at the pay
    // step, or a guest's own link, which never showed the words.
    render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, prepayment: { ...SERVER_TERMS, amount: '€20.00' } }}
        binding={bindingOf({ stage: 'paying', prepayment: 'form', prepaymentTerms: SERVER_TERMS })}
      />,
    )
    expect(screen.getByText(/€50\.00/)).toBeTruthy()
    expect(screen.queryByText(/€20\.00/)).toBeNull()
    expect(screen.getByText(SERVER_TERMS.wording)).toBeTruthy()
    expect(screen.getByText(SERVER_TERMS.refundWording)).toBeTruthy()
  })

  it('keeps the pay step and the answer on screen when the club switches booking off', () => {
    const off = { ...BOOKING, on: false }
    const { rerender } = render(
      <EditorialMarketBooking
        view={view}
        booking={off}
        binding={bindingOf({ stage: 'paying', prepayment: 'preparing' })}
      />,
    )
    expect(screen.getByText('Getting the card form ready…')).toBeTruthy()
    rerender(
      <EditorialMarketBooking view={view} booking={off} binding={bindingOf({ stage: 'sent' })} />,
    )
    expect(screen.getByRole('status').textContent).toContain('Your request is with the club')
  })

  it('shows the answer screen only once the host says the club took it (D72)', () => {
    const binding = bindingOf()
    const { rerender } = render(
      <EditorialMarketBooking view={view} booking={BOOKING} binding={binding} />,
    )
    fill()
    fireEvent.submit(screen.getByRole('button', { name: 'Send the request' }))
    expect(screen.queryByText('Your request is with the club')).toBeNull()
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ stage: 'sending' })}
      />,
    )
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeTruthy()
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ stage: 'sent' })}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('Your request is with the club')
    expect(screen.getByRole('status').textContent).toContain('send you an email')
    // The focus moves to the answer's heading, not lost with the form.
    expect(document.activeElement?.textContent).toBe('Your request is with the club')
  })

  it("words the host's refusal", () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ refusal: 'human_check' })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toMatch(/person/)
  })

  it('words a body past the cap as a form to check, never a raw code (#1094)', () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({ refusal: 'too_large' })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe('Check the form and try again.')
  })

  it('says the club takes no online bookings when the page is off, and links nowhere', () => {
    const { container } = render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, on: false, nights: [] }}
        binding={bindingOf()}
      />,
    )
    expect(screen.getByText('No online bookings')).toBeTruthy()
    expect(container.querySelector('a')).toBeNull()
    expect(container.querySelector('form')).toBeNull()
  })

  it('cannot send without a host (a preview)', () => {
    render(<EditorialMarketBooking view={view} booking={BOOKING} />)
    expect(
      (screen.getByRole('button', { name: 'Send the request' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('speaks Bulgarian on a Bulgarian page', () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, locale: 'bg_BG' }}
        binding={bindingOf()}
      />,
    )
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Резервирайте маса')
  })
})

describe('a prepayment that ended because Restro lost access to the account (#1290, D213)', () => {
  const LINES = {
    not_charged: {
      en_US:
        'The prepayment was not taken. If your bank is holding the amount, it will be released. The club will write to you.',
      bg_BG:
        'Предплащането не беше взето. Ако банката е задържала сумата, тя ще бъде освободена. Клубът ще ви пише.',
    },
    checking: {
      en_US: 'We couldn’t confirm whether the prepayment was taken. The club will write to you.',
      bg_BG: 'Не успяхме да потвърдим дали предплащането е взето. Клубът ще ви пише.',
    },
  } as const

  it.each(
    (['not_charged', 'checking'] as const).flatMap((state) =>
      (['en_US', 'bg_BG'] as const).flatMap((locale) =>
        (['sent', 'confirmed'] as const).map((stage) => ({ state, locale, stage })),
      ),
    ),
  )('says $state in $locale once the request is $stage', ({ state, locale, stage }) => {
    const { container } = render(
      <EditorialMarketBooking
        view={view}
        booking={{
          ...BOOKING,
          locale,
          prepayment: {
            amount: '20,00 €',
            wording: null,
            refundWording: null,
            receiptEmail: false,
          },
        }}
        binding={bindingOf({ stage, prepayment: state })}
      />,
    )
    const line = container.querySelector('[data-part="booking.prepayment"]')
    expect(line?.textContent).toBe(LINES[state][locale])
  })
})

describe('a prepayment whose card was charged after all (#1290)', () => {
  const LINE = {
    en_US:
      'Your card was charged for the prepayment. Do not pay again. Call the club if you need to.',
    bg_BG:
      'Предплащането е взето от картата ви. Не плащайте отново. Обадете се на клуба, ако е нужно.',
  } as const

  it.each(
    (['en_US', 'bg_BG'] as const).flatMap((locale) =>
      (['sent', 'confirmed'] as const).flatMap((stage) =>
        [undefined, 'paused' as const].map((prepaymentStopped) => ({
          locale,
          stage,
          prepaymentStopped,
        })),
      ),
    ),
  )('says only that: $stage in $locale, card payments $prepaymentStopped', (over) => {
    const { container } = render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...BOOKING, locale: over.locale }}
        binding={bindingOf({
          stage: over.stage,
          prepayment: 'charged',
          ...(over.prepaymentStopped === undefined
            ? {}
            : { prepaymentStopped: over.prepaymentStopped }),
        })}
      />,
    )
    const lines = container.querySelectorAll('[data-part="booking.prepayment"]')
    expect([...lines].map((line) => line.textContent)).toEqual([LINE[over.locale]])
  })
})

describe('a prepayment while card payments are stopped (#1290, D214 number 11)', () => {
  const PREPAYMENT = {
    amount: '€50.00',
    wording: 'The club holds a prepayment.',
    refundWording: 'It comes back if you cancel the day before.',
    receiptEmail: false,
  }

  it('takes the card form away and says that the booking is not paid yet', () => {
    const { container } = render(
      <EditorialMarketBooking
        view={view}
        booking={BOOKING}
        binding={bindingOf({
          stage: 'paying',
          prepayment: 'form',
          prepaymentTerms: PREPAYMENT,
          prepaymentStopped: 'paused',
        })}
      />,
    )
    expect(container.textContent).toContain(
      'Card payments are paused right now. Your booking is not paid yet.',
    )
    expect(container.textContent).not.toMatch(/nothing was charged/i)
  })

  it('names what the card holds once it is held, or that it is being checked', () => {
    for (const [stop, words] of [
      [
        'held',
        'Your card holds €50.00. Nothing has been taken yet. It can still be taken for this booking.',
      ],
      [
        'checking',
        'Your payment is being checked. Do not pay again. Call the club if you need to.',
      ],
    ] as const) {
      const { container } = render(
        <EditorialMarketBooking
          view={view}
          booking={BOOKING}
          binding={bindingOf({
            stage: 'confirmed',
            prepayment: 'held',
            prepaymentTerms: PREPAYMENT,
            prepaymentStopped: stop,
          })}
        />,
      )
      expect(container.textContent).toContain(words)
      cleanup()
    }
  })
})

describe('an Area or a spot on the booking page (#580)', () => {
  it('asks for one of the Areas, and sends the one chosen', () => {
    const binding = bindingOf()
    render(<EditorialMarketBooking view={view} booking={AREAS} binding={binding} />)
    const area = screen.getByLabelText('Area') as HTMLSelectElement
    expect(area.required).toBe(true)
    expect([...area.options].map((option) => option.textContent)).toEqual([
      'Choose an area',
      'Hall',
      'VIP',
    ])
    fireEvent.change(area, { target: { value: 'ar_VIPaaaaaaaaaaaaaaaaaaa' } })
    fill()
    fireEvent.submit(screen.getByRole('button', { name: 'Send the request' }))
    expect(binding.send).toHaveBeenCalledWith(
      expect.objectContaining({ areaId: 'ar_VIPaaaaaaaaaaaaaaaaaaa', spotIds: [] }),
    )
  })

  it('draws the plan with each spot free or taken in words, and sends the spots picked', () => {
    const binding = bindingOf({
      night: {
        night: '2026-11-26',
        answer: 'open',
        spots: {
          sp_T1aaaaaaaaaaaaaaaaaaaa: 'free',
          sp_T2aaaaaaaaaaaaaaaaaaaa: 'taken',
          sp_BARaaaaaaaaaaaaaaaaaaa: 'free',
        },
      },
    })
    render(<EditorialMarketBooking view={view} booking={SPOTS} binding={binding} />)
    expect(screen.getByRole('group', { name: 'Your spot' })).toBeTruthy()
    const t1 = screen.getByRole('button', { name: 'T1, Hall, 4 seats, free' })
    const t2 = screen.getByRole('button', { name: 'T2, taken' }) as HTMLButtonElement
    expect(t2.disabled).toBe(true)
    expect(t1.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(t1)
    expect(t1.getAttribute('aria-pressed')).toBe('true')
    expect(t1.getAttribute('aria-label')).toBe('T1, Hall, 4 seats, picked')
    expect(screen.getByText('Picked: T1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Bar, 2 seats, free' }))
    fill()
    fireEvent.submit(screen.getByRole('button', { name: 'Send the request' }))
    expect(binding.send).toHaveBeenCalledWith(
      expect.objectContaining({
        areaId: null,
        spotIds: ['sp_T1aaaaaaaaaaaaaaaaaaaa', 'sp_BARaaaaaaaaaaaaaaaaaaa'],
      }),
    )
  })

  it('says it is checking until the night answers, and nothing can be picked meanwhile', () => {
    render(<EditorialMarketBooking view={view} booking={SPOTS} binding={bindingOf()} />)
    expect(screen.getByText('Checking which spots are free…')).toBeTruthy()
    for (const spot of screen.getAllByRole('button', { pressed: false })) {
      expect((spot as HTMLButtonElement).disabled).toBe(true)
    }
    expect(screen.getByText('No spot picked: the club will seat you.')).toBeTruthy()
  })

  it('says the spot was just taken, and drops it once the night reads it taken', () => {
    const free = {
      night: '2026-11-26',
      answer: 'open' as const,
      spots: {
        sp_T1aaaaaaaaaaaaaaaaaaaa: 'free' as const,
        sp_T2aaaaaaaaaaaaaaaaaaaa: 'free' as const,
        sp_BARaaaaaaaaaaaaaaaaaaa: 'free' as const,
      },
    }
    const { rerender } = render(
      <EditorialMarketBooking view={view} booking={SPOTS} binding={bindingOf({ night: free })} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'T2, free' }))
    rerender(
      <EditorialMarketBooking
        view={view}
        booking={SPOTS}
        binding={bindingOf({
          refusal: 'spot_taken',
          night: { ...free, spots: { ...free.spots, sp_T2aaaaaaaaaaaaaaaaaaaa: 'taken' } },
        })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toBe(
      'Someone just took that spot. Pick another one on the plan.',
    )
    expect(screen.getByRole('button', { name: 'T2, taken' }).getAttribute('aria-pressed')).toBe(
      'false',
    )
    expect(screen.getByText('No spot picked: the club will seat you.')).toBeTruthy()
  })

  it('shows its own answer when the booking confirmed itself', () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={SPOTS}
        binding={bindingOf({ stage: 'confirmed' })}
      />,
    )
    expect(screen.getByRole('status').textContent).toContain('Your booking is confirmed')
    expect(document.activeElement?.textContent).toBe('Your booking is confirmed')
  })

  it('speaks Bulgarian on the plan too', () => {
    render(
      <EditorialMarketBooking
        view={view}
        booking={{ ...SPOTS, locale: 'bg_BG' }}
        binding={bindingOf({
          night: {
            night: '2026-11-26',
            answer: 'open',
            spots: { sp_T1aaaaaaaaaaaaaaaaaaaa: 'free' },
          },
        })}
      />,
    )
    expect(screen.getByRole('button', { name: 'T1, Hall, 4 места, свободно' })).toBeTruthy()
  })
})

describe('the booking stylesheet', () => {
  it('holds no colour of its own (R13)', () => {
    expect(BOOKING_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(BOOKING_CSS).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\(/)
    expect(BOOKING_CSS).not.toMatch(/(?<![-\w])(?:white|black|red|grey|gray)(?![-\w])/i)
  })

  it('has only its own bk- classes, so no menu rule moves', () => {
    const selectors = BOOKING_CSS.match(/^[^@\s{}][^{]*\{/gm) ?? []
    expect(selectors.length).toBeGreaterThan(0)
    for (const selector of selectors) expect(selector, selector).toMatch(/^\.bk-/)
    for (const name of BOOKING_CSS.match(/\.bk-[\w-]+/g) ?? []) {
      expect(EDITORIAL_CSS, name).not.toContain(name)
    }
  })
})

describe('the plan stays touchable (#580 review)', () => {
  const counter = (height: number): BookingView['plans'][number] => ({
    ...PLAN,
    spots: [
      ...PLAN.spots,
      {
        id: 'sp_CNTaaaaaaaaaaaaaaaaaaa',
        name: 'Counter',
        symbol: 'stool',
        seats: null,
        area: null,
        shape: 'rect',
        rotation: 0,
        box: { left: 5, top: 80, width: 90, height },
      },
    ],
  })

  it('sizes the plan from its shortest spot as well as its narrowest, capped', () => {
    // 20 % wide, and 40 % of a box half as tall as it is wide: both need a 220 px box.
    expect(planMinWidth(PLAN)).toBe(220)
    // A long thin counter 10 % tall is 5 % of the width tall: 44 px needs an 880 px box.
    expect(planMinWidth(counter(10))).toBe(880)
    expect(planMinWidth(counter(1))).toBe(PLAN_MAX_PX)
  })

  it('stops the picker once a request holds as many spots as it may', () => {
    const many = Array.from({ length: BOOKING_SPOTS_PICKED_MAX + 1 }, (_, index) => ({
      id: `sp_M${String(index).padStart(2, '0')}aaaaaaaaaaaaaaaaaa`,
      name: `M${index}`,
      symbol: 'stool' as const,
      seats: null,
      area: null,
      shape: 'circle' as const,
      rotation: 0,
      box: { left: index * 8, top: 10, width: 6, height: 40 },
    }))
    const binding = bindingOf({
      night: {
        night: '2026-11-26',
        answer: 'open',
        spots: Object.fromEntries(many.map((spot) => [spot.id, 'free' as const])),
      },
    })
    const booking: BookingView = { ...SPOTS, plans: [{ ...PLAN, spots: many }] }
    render(<EditorialMarketBooking view={view} booking={booking} binding={binding} />)
    const button = (name: string) =>
      screen.getByRole('button', { name: new RegExp(`^${name},`) }) as HTMLButtonElement
    for (const spot of many.slice(0, BOOKING_SPOTS_PICKED_MAX)) fireEvent.click(button(spot.name))
    const last = many[BOOKING_SPOTS_PICKED_MAX]?.name ?? ''
    expect(button(last).disabled).toBe(true)
    expect(button('M0').disabled).toBe(false)
    fireEvent.click(button('M0'))
    expect(button(last).disabled).toBe(false)
  })
})
