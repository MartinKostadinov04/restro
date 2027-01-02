// @vitest-environment jsdom
// A card payment Restro stopped before its close (#1516): what the row on Tonight says, in the
// wording owner's words, for each answer to "was a card charged?" and each reason nobody can pay
// again in the app.
import { shippedRole } from '@restro/core'
import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { ActionRow } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem, type ActionRowView } from './action-rows'
import { RunProvider } from './run'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/actions', () => ({ answerPaymentAction: vi.fn() }))
vi.mock('@/server/tonight/payment-actions', () => ({
  paymentDetailAction: vi.fn(),
  paymentEvidenceAction: vi.fn(),
}))

const view: ActionRowView = {
  venueId: 'vn_0123456789ABCDEFGHIJKL',
  source: 'the POS',
  currency: 'EUR',
  device: false,
  provider: 'Another provider',
  can: canOf(shippedRole('manager').permissions),
}

const row = (money: Record<string, unknown>) =>
  ({
    id: 'al_0123456789ABCDEFGHIJKL',
    kind: 'stopped',
    tableId: 'tb_0123456789ABCDEFGHIJKL',
    table: '12',
    numbered: true,
    at: '2026-12-30T21:05:00.000Z',
    money: {
      variant: 'stopped',
      alertId: 'al_0123456789ABCDEFGHIJKL',
      paymentId: 'py_0123456789ABCDEFGHIJKL',
      question: null,
      amountMinor: 2150,
      chargeMinor: null,
      reference: null,
      holdUntil: null,
      holdAt: null,
      earlier: null,
      charged: false,
      ...money,
    },
  }) as unknown as ActionRow

describe('the row of a card payment stopped before its close', () => {
  it.each([
    [
      'charged',
      'en',
      'Table 12: at least one card was already charged. Restro sends a full refund to each charged card. The guests can pay again or pay a waiter.',
    ],
    [
      'charged',
      'bg',
      'Маса 12: поне една карта вече е таксувана. За всяка таксувана карта Restro изпраща връщане на цялата сума. Гостите могат да платят отново или на сервитьор.',
    ],
    [
      'not_charged',
      'en',
      'Table 12: no card was charged. The guests can pay again or pay a waiter.',
    ],
    [
      'not_charged',
      'bg',
      'Маса 12: няма таксувана карта. Гостите могат да платят отново или на сервитьор.',
    ],
    [
      'access_refused',
      'en',
      "Table 12: Stripe refused Restro's access, so no card was charged. Take the payment in the POS.",
    ],
    [
      'access_refused',
      'bg',
      'Маса 12: достъпът на Restro е отказан от Stripe, затова няма таксувана карта. Приемете плащането в the POS.',
    ],
    ['access_removed', 'en', 'Table 12: no card was charged. Take the payment in the POS.'],
    ['access_removed', 'bg', 'Маса 12: няма таксувана карта. Приемете плащането в the POS.'],
    [
      'charged_pos',
      'en',
      'Table 12: at least one card was already charged. Restro will try to refund each charged card in full. Take the payment in the POS.',
    ],
    [
      'charged_pos',
      'bg',
      'Маса 12: поне една карта вече е таксувана. За всяка таксувана карта Restro ще опита да върне цялата сума. Приемете плащането в the POS.',
    ],
    [
      'late',
      'en',
      "Table 12: Stripe said later that the card was charged. Restro won't refund it. Someone who may follow up payments needs to refund the whole card payment through Stripe.",
    ],
    [
      'late',
      'bg',
      'Маса 12: по-късно дойде отговор от Stripe, че картата е таксувана. Restro няма да върне сумата. Човек, който може да проследява плащанията, трябва да върне цялото плащане с карта през Stripe.',
    ],
  ] as const)('%s (%s)', (checkFailed, locale, says) => {
    renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem
            row={row({ checkFailed, provider: 'Stripe' })}
            view={view}
            primary={false}
            ago="5 min ago"
          />
        </ul>
      </RunProvider>,
      { locale },
    )
    expect(screen.getByText(says)).toBeTruthy()
    // No amount in any of them.
    expect(screen.getByText(says).textContent).not.toMatch(/21[.,]50/)
  })
})

const textOf = (money: Record<string, unknown>, locale: 'en' | 'bg' = 'en') => {
  const drawn = renderWithIntl(
    <RunProvider>
      <ul>
        <ActionRowItem row={row(money)} view={view} primary={false} ago="5 min ago" />
      </ul>
    </RunProvider>,
    { locale },
  )
  const text = screen.getByRole('listitem').textContent
  drawn.unmount()
  return text
}

describe('a charge told after the payment ended (#1290)', () => {
  it('of a shared payment asks for a refund of each charged card, never of a rest', () => {
    const shared = { checkFailed: 'late_shared', provider: 'Stripe' }
    expect(textOf(shared)).toContain('Card charged after a stopped payment')
    expect(textOf(shared)).toContain(
      "Table 12: Stripe said later that at least one card in this shared payment was charged. Restro won't refund it. Someone who may follow up payments needs to check at Stripe which cards, and refund each of them in full there. The bill is paid in the POS, if it hasn't been already.",
    )
    expect(textOf(shared, 'bg')).toContain(
      'трябва да провери в Stripe кои карти са таксувани и да върне там цялата сума по всяка от тях.',
    )
  })

  it('never names another provider for one with no name', () => {
    const shared = { checkFailed: 'late_shared' }
    expect(textOf(shared)).toContain('needs to check at the payment provider which cards')
    expect(textOf(shared, 'bg')).toContain('трябва да провери при доставчика на плащания кои карти')
    for (const checkFailed of [
      'late',
      'late_shared',
      'booking',
      'booking_twice',
      'booking_deleted',
    ]) {
      expect(textOf({ checkFailed })).not.toContain('Another provider')
    }
  })

  const booking = {
    reservationId: 'rs_0123456789ABCDEFGHIJKL',
    name: 'Ivanova',
    serviceDate: '2027-01-09',
  }
  it.each([
    [
      'booking',
      "the card was charged. Don't take the prepayment again. Check the amount in the payment account used then, and record it on the booking with “Record money…”.",
      'картата е таксувана. Не вземайте предплащането отново. Проверете сумата в платежната сметка, използвана тогава, и я запишете в резервацията със „Запиши сума…“.',
    ],
    [
      'booking_twice',
      'the first card was charged too, so the prepayment was paid twice. Someone who may follow up payments needs to refund the first card in full, in the payment account used then. Leave the second payment as it is.',
      'и първата карта е таксувана, така че предплащането е платено два пъти. Човек, който може да проследява плащанията, трябва да върне цялата сума по първата карта през платежната сметка, използвана тогава. Второто плащане остава, както е.',
    ],
    [
      'booking_deleted',
      'the card was charged, but the booking is deleted. Someone who may follow up payments needs to refund the card in full, in the payment account used then.',
      'картата е таксувана, но резервацията е изтрита. Човек, който може да проследява плащанията, трябва да върне цялата сума по картата през платежната сметка, използвана тогава.',
    ],
  ] as const)("of a booking's prepayment: %s", (checkFailed, en, bg) => {
    const of = { checkFailed, booking }
    const said = textOf({ ...of, provider: 'Stripe' })
    expect(said).toContain("A booking's prepayment was charged after all")
    expect(said).toMatch(/Ivanova, night of [^:]*9 January[^:]*: Stripe said later that /)
    expect(said).toContain(en)
    expect(said).not.toMatch(/21[.,]50/)
    expect(textOf(of)).toContain(': the payment provider said later that ')
    expect(textOf({ ...of, provider: 'Stripe' }, 'bg')).toContain(
      `: по-късно дойде отговор от Stripe, че ${bg}`,
    )
    expect(textOf(of, 'bg')).toContain(': по-късно дойде отговор от доставчика на плащания, че ')
  })
})

describe('a bill closed before its card was known, once the provider answered (#1290)', () => {
  const GONE = 'If the guest has left'
  const closed = (lateAnswer: string, provider: string | undefined = 'Stripe') => ({
    variant: 'capture_failed',
    outcomeUnknown: true,
    lateAnswer,
    provider,
  })
  it.each([
    [
      'charged',
      'Bill closed, and the card was charged',
      "the card was charged. Don't take the money again.",
      false,
    ],
    [
      'not_charged',
      'Card not charged after the bill closed',
      'the card was not charged. If nobody has taken the money another way, the guest still has to pay.',
      true,
    ],
    [
      'all',
      'Bill closed, and all the cards were charged',
      "all the cards were charged. Don't take the money again.",
      false,
    ],
    [
      'some',
      'Bill closed, but not every card was charged',
      'only some of the cards were charged. Check at Stripe which ones.',
      true,
    ],
    [
      'none',
      'No card charged after the bill closed',
      'none of the cards were charged. If nobody has taken the money another way, the guest still has to pay.',
      true,
    ],
  ] as const)('%s', (answer, title, text, gone) => {
    const said = textOf(closed(answer))
    expect(said).toContain(title)
    expect(said).toContain(`Table 12: Stripe said later that ${text}`)
    expect(said?.includes(GONE)).toBe(gone)
    expect(said).not.toContain("isn't known")
    expect(said).not.toMatch(/21[.,]50/)
  })

  it('has its own words where the provider has no name', () => {
    expect(textOf({ ...closed('some'), provider: undefined })).toContain(
      'Check at the payment provider which ones.',
    )
    expect(textOf({ ...closed('some'), provider: undefined }, 'bg')).toContain(
      'Проверете при доставчика на плащания кои са.',
    )
    expect(textOf({ ...closed('charged'), provider: undefined }, 'bg')).toContain(
      'Маса 12: по-късно дойде отговор от доставчика на плащания, че картата е таксувана.',
    )
  })
})

describe('who says on the screen that it is seen (#1529)', () => {
  const staff = shippedRole('staff').permissions
  const draw = (checkFailed: string, over: Partial<ActionRowView>) =>
    renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem
            row={row({ checkFailed, provider: 'Stripe' })}
            view={{ ...view, ...over }}
            primary={false}
            ago="5 min ago"
          />
        </ul>
      </RunProvider>,
    )
  const seen = () => screen.queryByRole('button', { name: 'Seen' })

  it.each([
    ['late', staff, false],
    ['late', [...staff, 'payments.answer'], true],
    ['late_shared', staff, false],
    ['booking', staff, false],
    ['booking_twice', staff, false],
    ['booking_deleted', staff, false],
    ['booking', [...staff, 'payments.answer'], true],
    ['access_removed', staff, true],
    ['not_charged', staff, true],
    ['charged_pos', staff, true],
  ] as const)("%s, on a person's own phone: %#", (checkFailed, permissions, offered) => {
    draw(checkFailed, { can: canOf(permissions) })
    expect(seen() !== null).toBe(offered)
  })

  it.each([
    ['late', 'Enter the PIN of someone whose role includes this'],
    ['access_removed', 'Enter your PIN'],
  ] as const)('%s, on a shared device: whose PIN it asks for: %s', (checkFailed, whose) => {
    draw(checkFailed, { device: true, can: canOf([]) })
    fireEvent.click(seen() as HTMLElement)
    expect(screen.getByText(whose)).toBeTruthy()
  })
})
