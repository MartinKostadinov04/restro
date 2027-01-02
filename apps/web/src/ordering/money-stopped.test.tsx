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
