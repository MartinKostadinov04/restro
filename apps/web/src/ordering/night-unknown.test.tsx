// @vitest-environment jsdom
// A payment nobody knows the end of (`outcome_unknown`, D213) where people read it: its line under
// "To fix" at the end of the night, with no button, for a table, a song request and a group payment;
// and its row in "Needs you" on Tonight, whose words never say that the items may be paid again.
import { screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { PaymentsView } from '@/server/tonight/payment-view'
import type { ActionRow, MoneyRow } from '@/server/tonight/view'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem } from './action-rows'
import { NightMoneyAlerts, NightPayFixRows } from './night-payments'
import { RunProvider } from './run'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/payment-actions', () => ({
  nightPaymentsAction: vi.fn(),
  paymentDetailAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

type Unknown = NonNullable<PaymentsView['unknown']>[number]

const frame = {
  venueId: 'vn_1',
  source: 'Till',
  currency: 'EUR',
  device: false,
  can: {
    openClose: false,
    resume: false,
    pause: false,
    lift: false,
    answer: true,
    soldOut: true,
    followUp: true,
    endNight: false,
  },
}

const entry = (fields: Partial<Unknown>): Unknown => ({
  paymentId: 'py_1',
  paymentNumber: '4',
  table: '12',
  numbered: true,
  song: null,
  cards: null,
  earlier: null,
  ...fields,
})

const lineOf = (fields: Partial<Unknown>, locale: 'en' | 'bg' = 'en') => {
  const payments = {
    fix: [],
    noReceipt: [],
    notBrought: [],
    stornoFix: [],
    paying: null,
    unknown: [entry(fields)],
  } as unknown as PaymentsView
  const drawn = renderWithIntl(
    <RunProvider>
      <ul>
        <NightPayFixRows payments={payments} frame={frame as never} today />
      </ul>
    </RunProvider>,
    { locale },
  )
  const row = drawn.getByTestId('night-fix-unknown')
  expect(within(row).queryByRole('button')).toBeNull()
  const text = row.textContent
  drawn.unmount()
  return text
}

describe('a payment nobody knows the end of, at the end of the night', () => {
  it('says to check it in the account used then, with its number and no button', () => {
    expect(lineOf({})).toBe(
      'Payment, Table 12: not known if charged · check it in the payment account used then · Payment number 4',
    )
    expect(lineOf({}, 'bg')).toBe(
      'Плащане, Маса 12: не е ясно дали е таксувано · проверете в платежната сметка, използвана тогава · Номер на плащане 4',
    )
  })

  it('is named by its song for a song request, which has no table', () => {
    const song = { songRequestId: 'sq_1', greeting: false, title: 'Izvor', artist: 'Ivana' }
    const text = lineOf({ table: '', numbered: false, song })
    expect(text).toMatch(/^Song request: .*Izvor.* · not known if charged · check it in/)
    expect(text).not.toContain('Table')
  })

  it('says how many cards of a group payment, where some are known', () => {
    expect(lineOf({ cards: { unknown: 1, total: 3 } })).toContain(
      ': not known if charged, 1 of 3 cards · check it in',
    )
    expect(lineOf({ cards: { unknown: 1, total: 3 } }, 'bg')).toContain(
      ': не е ясно дали е таксувано, 1 от 3 карти · проверете',
    )
  })

  it("names the night of an earlier night's payment", () => {
    expect(lineOf({ earlier: '2026-10-25' })).toContain('From the night of 25 October')
  })
})

describe('items left on a payment table, on Tonight', () => {
  const row = (outcomeUnknown: boolean): ActionRow =>
    ({
      id: 'al_1',
      kind: 'stuck',
      tableId: 'tb_1',
      table: '12',
      numbered: true,
      at: '2026-10-27T21:00:00.000Z',
      money: {
        variant: 'stuck',
        alertId: 'al_1',
        paymentId: 'py_1',
        question: null,
        amountMinor: 3800,
        chargeMinor: null,
        reference: null,
        holdUntil: null,
        holdAt: null,
        earlier: null,
        charged: false,
        ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
      } satisfies MoneyRow,
    }) as unknown as ActionRow
  const draw = (outcomeUnknown: boolean, locale: 'en' | 'bg' = 'en') => {
    const drawn = renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem row={row(outcomeUnknown)} view={frame as never} primary={false} ago="" />
        </ul>
      </RunProvider>,
      { locale },
    )
    const text = screen.getByRole('listitem').textContent
    const buttons = screen.getAllByRole('button').map((button) => button.textContent)
    drawn.unmount()
    return { text, buttons }
  }

  it('says the card may have been charged, and its button only that the table is cleared', () => {
    const { text, buttons } = draw(true)
    expect(text).toContain(
      'Table 12: the card may already have been charged. Ask a manager before taking payment again, then clear the payment table in Till.',
    )
    expect(buttons).toContain('Table cleared')
    expect(draw(true, 'bg').buttons).toContain('Масата е освободена')
  })

  it('keeps the words of every other payment', () => {
    const { text, buttons } = draw(false)
    expect(text).not.toContain('may already have been charged')
    expect(buttons).not.toContain('Table cleared')
  })
})

describe('a card payment that failed or was taken in part, on Tonight (#1290)', () => {
  const draw = (money: Partial<MoneyRow>) => {
    const row = {
      id: 'al_1',
      kind: money.variant === 'question' ? 'pay' : 'failed',
      tableId: 'tb_1',
      table: '12',
      numbered: true,
      at: '2026-10-27T21:00:00.000Z',
      money: {
        variant: 'capture_failed',
        alertId: 'al_1',
        paymentId: 'py_1',
        question: null,
        amountMinor: 3800,
        chargeMinor: null,
        reference: null,
        holdUntil: null,
        holdAt: null,
        earlier: null,
        charged: false,
        ...money,
      } satisfies MoneyRow,
    } as unknown as ActionRow
    const drawn = renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem row={row} view={frame as never} primary={false} ago="" />
        </ul>
      </RunProvider>,
      { locale: 'en' },
    )
    const text = screen.getByRole('listitem').textContent
    const buttons = screen.getAllByRole('button').map((button) => button.textContent)
    drawn.unmount()
    return { text, buttons }
  }

  it('never says "not charged" where nobody knows, and says where to check', () => {
    const { text, buttons } = draw({ outcomeUnknown: true })
    expect(text).not.toMatch(/wasn't charged|not charged/)
    expect(text).toContain("it isn't known if the card was charged")
    expect(text).toContain('before anyone takes the money again')
    expect(buttons).not.toContain('Table cleared')
    expect(text).not.toContain('storno')
  })

  it('never says a bill is closed where it is still open', () => {
    const { text } = draw({ billOpen: true })
    expect(text).toContain("the card wasn't charged")
    expect(text).toContain("the order's bill is still open in Till")
    expect(text).not.toMatch(/closed/)
    expect(text).not.toContain('storno')
  })

  it('keeps the words of a closed bill whose card was not charged', () => {
    const { text } = draw({})
    expect(text).toMatch(/closed/)
    expect(text).toContain('storno')
    expect(text).not.toContain("isn't known")
  })

  it('says what is still to collect of a payment charged in part, and nothing where all is paid', () => {
    const paid = { variant: 'question', question: 'paid' } as const
    expect(draw({ ...paid, toCollectMinor: 4000 }).text).toContain('€40.00 still to collect')
    expect(draw({ ...paid, toCollectMinor: 0 }).text).not.toContain('still to collect')
    expect(draw(paid).text).not.toContain('still to collect')
  })

  it('titles the same alerts the same way on the Payments page', () => {
    const titleOf = (facts: Partial<Parameters<typeof NightMoneyAlerts>[0]['alerts'][number]>) => {
      const drawn = renderWithIntl(
        <NightMoneyAlerts
          source="Till"
          alerts={[
            {
              alertId: 'al_1',
              variant: 'capture_failed',
              linesNotBack: false,
              table: '12',
              numbered: true,
              answer: null,
              ...facts,
            },
          ]}
        />,
        { locale: 'en' },
      )
      const text = screen.getByRole('listitem').textContent
      drawn.unmount()
      return text
    }
    expect(titleOf({ outcomeUnknown: true })).toContain('Not known if the card was charged')
    expect(titleOf({ billOpen: true })).toContain("the order's bill is still open")
    expect(titleOf({})).not.toMatch(/Not known|still open/)
    const by = { who: { kind: 'staff', name: 'Test' }, telegram: false } as never
    const answered = titleOf({
      outcomeUnknown: true,
      answer: { code: 'done', by, time: '23:10' },
    })
    expect(answered).toContain('Sorted')
    expect(answered).not.toContain('Table cleared')
  })
})
