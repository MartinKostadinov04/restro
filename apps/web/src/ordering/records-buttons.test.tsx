// @vitest-environment jsdom
// No control that would only be refused (#1281): the end of the night and the Log draw a sent
// order, a payment and "Show all" as something to press only for who may open what is behind it.
import type { PermissionKey } from '@restro/core'
import { screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Frame, LogView, NightView } from '@/server/tonight/night-view'
import type { PaymentsView } from '@/server/tonight/payment-view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { LogTab } from './log-tab'
import { NightPage } from './night-page'
import { NightDisputes, NightPaymentsList, NightRefunds } from './night-payments'
import { NO_SLOTS } from './night-slots'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/venues/vn_1/tonight',
  useSearchParams: () => new URLSearchParams(),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/night-actions', () => ({
  logAction: vi.fn(),
  logEndedAction: vi.fn(),
  sentOrdersAction: vi.fn(),
  sentOrderDetailAction: vi.fn(),
}))
vi.mock('@/server/tonight/payment-actions', () => ({
  nightPaymentsAction: vi.fn(),
  paymentDetailAction: vi.fn(),
}))
vi.mock('@/server/tonight/actions', () => ({}))
vi.mock('./sent-sheet', () => ({ SentOrderSheet: () => null }))
vi.mock('./payment-sheet', () => ({ PaymentSheet: () => null }))
vi.mock('./log-export', () => ({ LogExport: () => null }))
vi.mock('./night-end', () => ({ NightEndDialog: () => null }))

const DAY = '2026-10-26'

const frame = (keys: readonly PermissionKey[]): Frame => ({
  venueId: 'vn_1',
  source: 'barsy',
  currency: 'EUR',
  device: false,
  asks: false,
  can: canOf(keys),
  canConnect: false,
  canExport: false,
  canDownload: false,
  timezone: 'Europe/Sofia',
  today: DAY,
  dayEndsAt: '07:00',
  now: '2026-10-26T21:00:00Z',
})

const night = (today: boolean): NightView => ({
  day: today ? DAY : '2026-10-25',
  today,
  hasService: true,
  dayEndsAt: '07:00',
  ended: false,
  endedAt: null,
  full: false,
  days: [DAY, '2026-10-25'],
  fix: [],
  answered: [],
  sent: {
    day: DAY,
    rows: [
      {
        id: 'so_1',
        reference: 'A1',
        tableId: 'tb_1',
        table: '7',
        numbered: true,
        itemCount: 1,
        totalMinor: 500,
        state: 'notsent',
        reason: null,
        time: '23:10',
        landedAt: null,
        answer: null,
      },
    ],
    counts: { all: 3, added: 2, notSent: 1, unconfirmed: 0 },
    hasMore: false,
  } as unknown as NightView['sent'],
  totals: {
    sittings: 1,
    sentOrders: 3,
    sentOrdersAdded: 2,
    addedMinor: 500,
    sentOrdersNotSent: 1,
    sentOrdersUnconfirmed: 0,
    waiterCalls: 0,
    pauses: 0,
    alerts: 0,
  } as NightView['totals'],
  reservations: null,
  money: null,
})

describe('the end of the night', () => {
  const draw = (keys: readonly PermissionKey[], today = true) =>
    renderWithIntl(
      <NightPage view={night(today)} frame={frame(keys)} slots={NO_SLOTS} mark={null} />,
    )
  const row = () => within(screen.getByTestId('night-sent-list'))

  it('is all plain text to somebody with only the night summary', () => {
    draw(['records.night'])
    expect(row().queryByRole('button')).toBeNull()
    expect(screen.queryByTestId('night-show-all')).toBeNull()
  })

  it.each([
    ['today', 'tonight.orders_see', true],
    ['an earlier night', 'records.past', false],
  ] as const)('opens and lists %s’s sent orders with %s', (_, key, today) => {
    draw(['records.night', key], today)
    expect(row().getByRole('button')).toBeTruthy()
    expect(screen.getByTestId('night-show-all')).toBeTruthy()
  })

  it('opens a sent order, and lists no more, for who reads the Log', () => {
    draw(['records.night', 'records.log'])
    expect(row().getByRole('button')).toBeTruthy()
    expect(screen.queryByTestId('night-show-all')).toBeNull()
  })
})

const payments = {
  day: DAY,
  counts: { all: 1, captured: 1, released: 0, unconfirmed: 0 },
  rows: [
    {
      id: 'py_1',
      table: '7',
      numbered: true,
      bar: null,
      payTable: null,
      kind: 'on_bill',
      state: 'captured',
      reason: null,
      amountMinor: 3600,
      tipMinor: null,
      currency: 'EUR',
      receiptNumber: null,
    },
  ],
  prepayments: [],
  songPayments: [],
  hasMore: false,
} as unknown as PaymentsView

const refunds = [
  {
    refundId: 'rf_1',
    paymentId: 'py_1',
    paymentNumber: '1',
    table: '7',
    numbered: true,
    amountMinor: 100,
    storno: null,
    currency: 'EUR',
  },
] as unknown as Parameters<typeof NightRefunds>[0]['refunds']

const disputes = [
  { paymentId: 'py_1', table: '7', numbered: true, amountMinor: 100, currency: 'EUR' },
] as unknown as Parameters<typeof NightDisputes>[0]['disputes']

describe.each([
  [
    'a payment',
    (keys: readonly PermissionKey[]) => (
      <NightPaymentsList initial={payments} frame={frame(keys)} />
    ),
    'night-pay-row',
  ],
  [
    'a refund',
    (keys: readonly PermissionKey[]) => (
      <NightRefunds refunds={refunds} frame={frame(keys)} provider={null} alarm={false} />
    ),
    'night-refund',
  ],
  [
    'a dispute',
    (keys: readonly PermissionKey[]) => (
      <NightDisputes
        day={DAY}
        openCount={1}
        disputes={disputes}
        frame={frame(keys)}
        provider={null}
      />
    ),
    'night-dispute',
  ],
])('%s on the night', (_, draw, id) => {
  const pressable = () => screen.getByTestId(id).matches('button:not(:disabled)')

  it('is not pressed without payments.see', () => {
    renderWithIntl(draw(['records.night', 'records.money']))
    expect(pressable()).toBe(false)
  })

  it('opens with payments.see', () => {
    renderWithIntl(draw(['records.night', 'payments.see']))
    expect(pressable()).toBe(true)
  })
})

it.each([
  ['en', 'Not made yet: held by Stripe'],
  ['bg', 'Още не е направено: задържано е от Stripe'],
] as const)(
  'says on End of night that a held refund isn’t made yet (%s, #1398)',
  (locale, said) => {
    const held = refunds.map((refund) => ({ ...refund, held: true, provider: 'Stripe' }))
    renderWithIntl(
      <NightRefunds
        refunds={held}
        frame={frame(['records.night'])}
        provider={null}
        alarm={false}
      />,
      { locale },
    )
    const row = screen.getByTestId('night-refund').textContent ?? ''
    expect(row).toContain(said)
    expect(row.toLowerCase()).not.toMatch(/storno|сторно/)
  },
)

const log = {
  day: DAY,
  today: DAY,
  rows: [
    {
      seq: 1,
      time: '23:10',
      kind: 'payment.state',
      table: '7',
      numbered: true,
      paymentId: 'py_1',
      paymentState: 'not_charged',
      sentOrderId: null,
      by: { who: { kind: 'restro' }, telegram: false },
      setting: [],
      callKinds: [],
    },
  ],
  hasMore: false,
  days: [DAY],
} as unknown as LogView

describe('a payment’s line in the Log', () => {
  const draw = (keys: readonly PermissionKey[]) =>
    renderWithIntl(<LogTab initial={log} frame={frame(keys)} mark={null} entry={null} />)
  const line = () => within(screen.getByTestId('log-line'))

  it('is plain text without payments.see', () => {
    draw(['records.log'])
    expect(line().queryByRole('button')).toBeNull()
  })

  it('opens the payment with payments.see', () => {
    draw(['records.log', 'payments.see'])
    expect(line().getByRole('button')).toBeTruthy()
  })
})
