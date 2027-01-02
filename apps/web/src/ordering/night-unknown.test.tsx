// @vitest-environment jsdom
// A payment nobody knows the end of (`outcome_unknown`, D213) where people read it: its line under
// "To fix" at the end of the night, with no button, for a table, a song request and a group payment;
// and its row in "Needs you" on Tonight, whose words never say that the items may be paid again.
import { shippedRole } from '@restro/core'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { PaymentsView } from '@/server/tonight/payment-view'
import type { ActionRow, MoneyRow } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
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
  can: canOf(shippedRole('manager').permissions),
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
    cardRefunds: [],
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

describe('a payment not charged that still marks its table, at the end of the night', () => {
  it.each([
    [
      'locked',
      'not charged, but the items are still set aside: check them in Till',
      'не е таксувано, но артикулите още са отделени: проверете ги в Till',
    ],
    [
      'locked_charged',
      'a card was charged, but the items are still set aside: check in Till what is still to be paid',
      'има таксувана карта, но артикулите още са отделени: проверете в Till какво остава за плащане',
    ],
    [
      'locked_order',
      'not charged: check in Till if the order is there',
      'не е таксувано: проверете в Till дали поръчката е там',
    ],
    [
      'locked_order_charged',
      'charged: check in Till if the order is there',
      'таксувано: проверете в Till дали поръчката е там',
    ],
  ] as const)('%s', (locked, en, bg) => {
    expect(lineOf({ locked })).toBe(`Payment, Table 12: ${en} · Payment number 4`)
    expect(lineOf({ locked }, 'bg')).toBe(`Плащане, Маса 12: ${bg} · Номер на плащане 4`)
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

  it('says the card may have been charged, and its button only that the payment table is clear', () => {
    const { text, buttons } = draw(true)
    expect(text).toContain(
      'Table 12: the card may already have been charged. Before taking payment again, ask someone whose role includes answering payment questions. Then clear the payment table in Till.',
    )
    expect(buttons).toContain('Payment table is clear')
    expect(draw(true, 'bg').buttons).toContain('Масата за плащане е свободна')
  })

  it('keeps the words of every other payment', () => {
    const { text, buttons } = draw(false)
    expect(text).not.toContain('may already have been charged')
    expect(buttons).not.toContain('Payment table is clear')
  })
})

describe('a card payment that failed or was taken in part, on Tonight (#1290)', () => {
  const show = (money: Partial<MoneyRow>, device = false, locale: 'en' | 'bg' = 'en') => {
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
    return renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem row={row} view={{ ...frame, device } as never} primary={false} ago="" />
        </ul>
      </RunProvider>,
      { locale },
    )
  }
  const draw = (money: Partial<MoneyRow>) => {
    const drawn = show(money)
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
    expect(buttons).not.toContain('Payment table is clear')
    expect(text).not.toContain('storno')
  })

  it('sends them to the provider the payment was made with, never to the one used now', () => {
    const facts = { outcomeUnknown: true, provider: 'Earlier Pay' } as Partial<MoneyRow>
    expect(draw(facts).text).toContain('Earlier Pay')
  })

  it('never says a bill is closed where it is still open', () => {
    const { text } = draw({ billOpen: true })
    expect(text).toContain("the card wasn't charged")
    expect(text).toContain("the order's bill is still open in Till. Take the payment there.")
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

  it('never says a close was tried of a payment charged in part, and asks about the rest', () => {
    const paid = { variant: 'question', question: 'paid' } as const
    const part = draw({ ...paid, toCollectMinor: 4000 })
    expect(part.text).toContain('Part paid by card, the rest is still owed')
    expect(part.text).toContain(
      'Only some of the cards were charged. Was the rest paid and the receipt printed?',
    )
    expect(part.text).not.toMatch(/confirm/)
    expect(part.buttons).toEqual(['Receipt printed', "I'll close it in Till"])
    // Nothing left to collect: the close was tried, and its words stay.
    for (const whole of [draw(paid), draw({ ...paid, toCollectMinor: 0 })]) {
      expect(whole.text).toContain('Paid by card, close not confirmed')
      expect(whole.text).toContain('Till did not confirm the close. Was the receipt printed?')
      expect(whole.text).not.toContain('Only some of the cards')
    }
  })

  describe('the sheet that confirms the answer', () => {
    // What the cards paid has the tip in it; what is left has none.
    const paid = {
      variant: 'question',
      question: 'paid',
      amountMinor: 6000,
      chargeMinor: 6500,
    } as const
    const sheetOf = async (
      money: Partial<MoneyRow>,
      button: RegExp,
      locale: 'en' | 'bg' = 'en',
    ) => {
      const drawn = show({ ...paid, ...money }, true, locale)
      await userEvent.click(screen.getByRole('button', { name: button }))
      const text = (await screen.findByTestId('pin-sheet')).textContent
      drawn.unmount()
      return text?.replaceAll(/\s/g, ' ')
    }

    it('says of a payment charged in part what is already paid and what is left', async () => {
      const left = { toCollectMinor: 4000 }
      expect(await sheetOf(left, /Receipt printed/)).toContain(
        'Nothing more is charged: €65.00 is already paid by card, and €40.00 was paid another way.',
      )
      expect(await sheetOf(left, /close it in Till/)).toContain(
        '€65.00 is already paid by card. Take the other €40.00, close the bill on its payment table in Till and give the guests the receipt.',
      )
      expect(await sheetOf(left, /Till/, 'bg')).toMatch(
        /65,00 € вече са платени с карта\. Приемете останалите 40,00 €, затворете сметката на масата ѝ за плащане в Till/,
      )
    })

    it('keeps the words of a payment charged whole', async () => {
      expect(await sheetOf({}, /Receipt printed/)).toContain(
        'Nothing more is charged: the card already paid €65.00.',
      )
      expect(await sheetOf({}, /close it in Till/)).toContain(
        'The card already paid €65.00. Close the bill on its payment table in Till and give the guest the receipt.',
      )
    })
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
    expect(titleOf({ outcomeUnknown: true })).toContain(
      'Bill closed, not known if the card was charged',
    )
    expect(titleOf({ billOpen: true })).toContain("the order's bill is still open")
    expect(titleOf({})).not.toMatch(/Not known|still open/)
    const by = { who: { kind: 'staff', name: 'Test' }, telegram: false } as never
    // Only a part was charged: said while the question is open, and once it is answered.
    const part = { variant: 'question', partPaid: true } as const
    expect(titleOf(part)).toContain('Only part was paid by card')
    expect(titleOf({ ...part, answer: { code: 'done', by, time: '23:10' } })).toContain(
      'Only part was paid by card',
    )
    expect(titleOf({ variant: 'question' })).not.toContain('Only part')
    const answered = titleOf({
      outcomeUnknown: true,
      answer: { code: 'done', by, time: '23:10' },
    })
    expect(answered).toContain('Sorted')
    expect(answered).not.toContain('Payment table is clear')
  })
})
