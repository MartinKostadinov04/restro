// @vitest-environment jsdom
// An earlier night's open payment question on today's end of night (#220): the view carries the
// night it was asked on (`earlier`), a question of tonight carries none, and the row draws the
// words "From the night of {date}" (`m_earlier`) for the one and not the other.
import { shippedRole } from '@restro/core'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { Frame } from '@/server/tonight/night-view'
import { paymentsView } from '@/server/tonight/payment-view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem } from './action-rows'
import { NightPayFixRows, NightPaymentsList, NightRefunds } from './night-payments'
import { RunProvider } from './run'

type NightPayments = Parameters<typeof paymentsView>[0]
type NightPayFix = NightPayments['fix'][number]
type NightPaymentRow = NightPayFix['payment']

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
const nightPaymentsAction = vi.hoisted(() => vi.fn())
vi.mock('@/server/tonight/payment-actions', () => ({
  nightPaymentsAction,
  paymentDetailAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

const paymentRow = (id: string): NightPaymentRow => ({
  id,
  tableId: 'tb_1',
  table: '7',
  numbered: true,
  bar: null,
  payTable: null,
  kind: 'on_bill',
  state: 'unconfirmed',
  reason: 'close_unknown',
  reference: null,
  amountMinor: 3600,
  tipMinor: null,
  capturedMinor: null,
  refundedMinor: 0,
  dispute: null,
  receiptNumber: null,
  currency: 'EUR',
  at: new Date('2026-10-29T21:00:00Z'),
  captureBefore: new Date('2026-11-02T20:00:00Z'),
})

const fix = (
  id: string,
  earlier: string | null,
  chargeMinor: number | null = null,
): NightPayFix => ({
  payment: paymentRow(id),
  problem: 'unconfirmed',
  question: 'close',
  earlier,
  chargeMinor,
  alert: {
    id: `al_${id}`,
    kind: 'payment_unconfirmed',
    raisedAt: new Date('2026-10-29T21:00:00Z'),
  },
})

const read = (fixes: readonly NightPayFix[]): NightPayments => ({
  day: '2026-10-29',
  full: false,
  counts: { all: 0, captured: 0, released: 0, unconfirmed: 0 },
  fix: fixes,
  unknown: [],
  notBrought: [],
  stornoFix: [],
  cardRefunds: [],
  rows: [],
  prepayments: [],
  songPayments: [],
  hasMore: false,
  paying: null,
  providerKind: null,
  cardsStopped: null,
  money: null,
})

describe("an earlier night's question on today's end of night", () => {
  const view = paymentsView(
    read([fix('py_old', '2026-10-25'), fix('py_new', null)]),
    'Europe/Sofia',
  )

  it('carries the night it was asked on, and none for tonight', () => {
    const byPayment = (id: string) => view.fix.find((row) => row.money?.paymentId === id)
    expect(byPayment('py_old')?.money?.earlier).toBe('2026-10-25')
    expect(byPayment('py_new')?.money?.earlier).toBeNull()
  })

  it('keeps the amount without the tip and carries the true charge for the confirmation alone', () => {
    const shown = paymentsView(read([fix('py_dev', null, 3800)]), 'Europe/Sofia')
    expect(shown.fix[0]?.money).toMatchObject({ amountMinor: 3600, chargeMinor: 3800 })
    expect(view.fix.every((row) => row.money?.chargeMinor === null)).toBe(true)
  })

  it('draws the words for the earlier night only', () => {
    const frame = {
      venueId: 'vn_1',
      source: 'Till',
      currency: 'EUR',
      device: false,
      can: canOf(shippedRole('manager').permissions),
    }
    renderWithIntl(
      <RunProvider>
        <ul>
          {view.fix.map((row) => (
            <ActionRowItem
              key={row.money?.paymentId}
              row={row}
              view={frame}
              primary={false}
              ago=""
            />
          ))}
        </ul>
      </RunProvider>,
    )
    expect(screen.getAllByText(/From the night of 25 October/)).toHaveLength(1)
  })
})

describe('the one-shot "show all" read of the end of the night', () => {
  it('says what is true when it fails and reads again on the button, not by itself (D72)', async () => {
    const initial = {
      ...paymentsView(read([]), 'Europe/Sofia'),
      counts: { all: 5, captured: 0, released: 0, unconfirmed: 0 },
    }
    nightPaymentsAction.mockRejectedValueOnce(new Error('no connection'))
    nightPaymentsAction.mockResolvedValueOnce({ ok: true, payments: initial })
    renderWithIntl(
      <RunProvider>
        <NightPaymentsList
          initial={initial}
          frame={
            {
              venueId: 'vn_1',
              source: 'Till',
              currency: 'EUR',
              device: false,
              can: canOf(['payments.see']),
            } as never
          }
        />
      </RunProvider>,
    )
    await userEvent.click(screen.getByTestId('night-pay-show-all'))
    const line = await screen.findByTestId('load-failed')
    expect(line.textContent).not.toContain('by itself')
    expect(nightPaymentsAction).toHaveBeenCalledTimes(1)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(nightPaymentsAction).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByTestId('load-failed')).toBeNull())
  })
})

describe("a booking's prepayment on its night (#690)", () => {
  it('is named by its booking and the hour on the venue clock, never a table', () => {
    const view = paymentsView(
      {
        ...read([]),
        prepayments: [
          {
            id: 'py_pre',
            paymentNumber: 'PRE1',
            booking: {
              partyLabel: 'Maria',
              startsAt: new Date('2026-10-29T20:00:00Z'),
              partySize: 4,
            },
            amountMinor: 3000,
            refundedMinor: 0,
            currency: 'EUR',
            dispute: null,
            at: new Date('2026-10-27T12:00:00Z'),
          },
        ],
      },
      'Europe/Sofia',
    )
    expect(view.prepayments?.[0]?.booking).toEqual({ party: 'Maria', time: '22:00' })
    renderWithIntl(
      <RunProvider>
        <NightPaymentsList
          initial={view}
          frame={
            {
              venueId: 'vn_1',
              source: 'Till',
              currency: 'EUR',
              device: false,
              can: canOf(['payments.see']),
            } as never
          }
        />
      </RunProvider>,
    )
    expect(screen.queryByTestId('night-pay-none')).toBeNull()
    const row = screen.getByTestId('night-prepayment')
    expect(row.textContent).toContain('Maria')
    expect(row.textContent).toContain('22:00')
    expect(row.textContent).not.toContain('Table')
  })
})

describe('a refund no receipt covers, on the night (#1290)', () => {
  it('is listed with its amount and asks for no storno; every other one asks', () => {
    const drawn = (noReceipt: boolean) => {
      const refund = {
        refundId: 'rf_1',
        paymentId: 'py_1',
        paymentNumber: 'AB3CD',
        table: '7',
        numbered: true,
        amountMinor: 500,
        currency: 'EUR',
        receiptNumber: null,
        serviceDate: '2026-10-28',
        earlier: false,
        failed: false,
        storno: null,
        seen: null,
        noReceipt,
      }
      const shown = renderWithIntl(
        <NightRefunds
          refunds={[refund]}
          frame={
            {
              venueId: 'vn_1',
              currency: 'EUR',
              source: 'Till',
              can: canOf(['payments.see']),
            } as unknown as Frame
          }
          provider="Stripe"
        />,
        { locale: 'en' },
      )
      const text = screen.getByTestId('night-refund').textContent
      shown.unmount()
      return text
    }
    expect(drawn(true)).toContain('€5.00')
    expect(drawn(true)).not.toMatch(/storno/i)
    expect(drawn(false)).toMatch(/storno/i)
  })
})

describe('a group payment that ended with a card still charged (#1290)', () => {
  const frame = {
    venueId: 'vn_1',
    source: 'Till',
    currency: 'EUR',
    can: canOf(['payments.see']),
  } as unknown as Frame
  const cards = [
    {
      amountMinor: 1200,
      state: 'captured',
      refundFailed: true,
      reason: 'access_removed',
      providerKind: 'stripe',
    },
  ]
  const view = paymentsView(
    {
      ...read([]),
      cardRefunds: [
        {
          refundId: 'rf_1',
          paymentId: 'py_HIDDEN',
          paymentNumber: 'AB3CD',
          table: '7',
          numbered: true,
          amountMinor: 1200,
          currency: 'EUR',
          providerKind: 'stripe',
        },
      ],
      rows: [{ ...paymentRow('py_1'), state: 'not_charged', reason: null, cards }],
    } as NightPayments,
    'Europe/Sofia',
  )

  it('is something to fix: which table, how much and where to refund it', () => {
    renderWithIntl(
      <RunProvider>
        <ul>
          <NightPayFixRows payments={view} frame={frame} today={false} />
        </ul>
      </RunProvider>,
    )
    const row = screen.getByTestId('night-fix-card-refund').textContent
    expect(row).toContain(
      "One card was charged €12.00 and the refund didn't go through. Refund it by hand in Stripe.",
    )
    expect(row).toContain('Table 7')
    expect(row).toContain('AB3CD')
    expect(JSON.stringify(view.cardRefunds)).not.toContain('py_HIDDEN')
  })

  it('says so on its row of the night’s payments too', () => {
    renderWithIntl(<NightPaymentsList initial={view} frame={frame} />)
    expect(screen.getByTestId('night-pay-parts').textContent).toBe(
      "One guest's part, €12.00: charged, the refund didn't go throughWhy (Stripe): Restro's access was removed",
    )
  })
})

describe('why a payment ended, on the night (#1290)', () => {
  const drawn = (state: string, reason: string) => {
    const shown = renderWithIntl(
      <NightPaymentsList
        initial={paymentsView(
          { ...read([]), rows: [{ ...paymentRow('py_1'), state, reason }] },
          'Europe/Sofia',
        )}
        frame={
          {
            venueId: 'vn_1',
            source: 'Till',
            currency: 'EUR',
            can: canOf(['payments.see']),
          } as unknown as Frame
        }
      />,
    )
    const text = screen.getByTestId('night-pay-row').textContent
    shown.unmount()
    return text
  }

  it.each([
    ['expired', "the card payment wasn't completed"],
    ['hold_refused', "the card payment couldn't be started"],
    ['capture_refused', "the card couldn't be charged"],
  ])('says %s, and never where it was charged or nobody knows', (reason, words) => {
    expect(drawn('released', reason)).toContain(`(${words})`)
    for (const state of ['captured', 'outcome_unknown']) {
      expect(drawn(state, reason)).toContain('€36.00')
      expect(drawn(state, reason)).not.toContain(words)
    }
  })
})

describe('who cancelled a payment, on the night (#1290)', () => {
  const drawn = (cancelledBy?: 'guest' | 'staff') => {
    const row = { ...paymentRow('py_1'), state: 'released', reason: 'cancelled' }
    const shown = renderWithIntl(
      <NightPaymentsList
        initial={paymentsView(
          { ...read([]), rows: [cancelledBy === undefined ? row : { ...row, cancelledBy }] },
          'Europe/Sofia',
        )}
        frame={
          {
            venueId: 'vn_1',
            source: 'Till',
            currency: 'EUR',
            can: canOf(['payments.see']),
          } as unknown as Frame
        }
      />,
    )
    const text = screen.getByTestId('night-pay-row').textContent
    shown.unmount()
    return text
  }

  it('is the guest or the venue where that is known, and neither where it is not', () => {
    expect(drawn('guest')).toContain('(the guest cancelled)')
    expect(drawn('staff')).toContain('(the group payment was cancelled by the venue)')
    expect(drawn()).not.toContain('cancelled')
    expect(drawn()).toContain('€36.00')
  })
})
