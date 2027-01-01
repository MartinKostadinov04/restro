// @vitest-environment jsdom
// A card that paid and a close nobody confirmed (D202): what the shared tablet says before staff
// answer that they close the bill themselves. The bill is on its payment table, or, where the
// payment was the whole of it, still on the guests' own (D221).
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { ActionRow } from '@/server/tonight/view'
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
  device: true,
  provider: null,
  can: {
    openClose: true,
    resume: true,
    pause: true,
    lift: true,
    answer: true,
    soldOut: true,
    followUp: true,
    endNight: true,
  },
}

const row = (ownTable: boolean): ActionRow => ({
  id: 'al_0123456789ABCDEFGHIJKL',
  kind: 'pay',
  tableId: 'tb_0123456789ABCDEFGHIJKL',
  table: '12',
  numbered: true,
  at: '2026-12-30T21:05:00.000Z',
  money: {
    variant: 'question',
    alertId: 'al_0123456789ABCDEFGHIJKL',
    paymentId: 'py_0123456789ABCDEFGHIJKL',
    question: 'paid',
    amountMinor: 2150,
    chargeMinor: null,
    reference: null,
    holdUntil: null,
    holdAt: null,
    earlier: null,
    charged: false,
    ...(ownTable ? { ownTable: true as const } : {}),
  },
})

describe('closing the bill of a card that paid', () => {
  it.each([
    [false, /Close the bill on its payment table/, /Close the bill of/],
    [true, /Close the bill of .*12 in the POS/, /payment table/],
  ])('names the table the bill is on (the guests’ own: %s)', async (own, says, never) => {
    renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem row={row(own)} view={view} primary={false} ago="5 min ago" />
        </ul>
      </RunProvider>,
    )
    await userEvent.click(screen.getByRole('button', { name: "I'll close it in the POS" }))
    expect(await screen.findByText(says)).toBeTruthy()
    expect(screen.queryByText(never)).toBeNull()
  })
})

const WORDS = {
  en: {
    button: 'Paid twice',
    close:
      'The card already paid €21.50. Close the bill of Table 12 in the POS and give the guests the receipt.',
    check:
      'Check in the POS first how the bill was paid. If the guests also paid another way, for example in cash, they paid twice: refund the card payment through Stripe.',
    confirm:
      'Refund the whole €21.50 to the card through Stripe. The printed receipt is for the other payment, so no storno is needed.',
    who: 'Someone who may follow up payments needs to refund the whole card payment through Stripe.',
  },
  bg: {
    button: 'Платено е два пъти',
    close: null,
    check:
      'Първо проверете в the POS как е платена сметката. Ако гостите са платили и по друг начин, например в брой, платили са два пъти: върнете плащането с карта през Stripe.',
    confirm:
      'Върнете цялата сума от 21,50 € по картата през Stripe. Отпечатаната бележка е за другото плащане, затова не е нужно сторно.',
    who: 'Човек, който може да проследява плащанията, трябва да върне цялото плащане с карта през Stripe.',
  },
} as const
/** Numbers are written with non-breaking spaces. */
const plain = (text: string | null | undefined) => (text ?? '').replaceAll(/[\u00a0\u202f]/g, ' ')

describe('a bill on the guests’ own table that was paid twice (D221)', () => {
  const draw = (
    locale: 'en' | 'bg',
    money: Partial<NonNullable<ActionRow['money']>> = {},
    over: Partial<ActionRowView> = {},
  ) => {
    const base = row(true)
    return renderWithIntl(
      <RunProvider>
        <ul>
          <ActionRowItem
            row={{ ...base, money: { ...base.money, ...money } } as ActionRow}
            view={{ ...view, provider: 'Stripe', ...over }}
            primary={false}
            ago="5 min ago"
          />
        </ul>
      </RunProvider>,
      { locale },
    )
  }
  const nobody = { device: false, can: { ...view.can, answer: false, followUp: false } }

  it.each(['en', 'bg'] as const)('asks it with the wording owner’s words (%s)', async (locale) => {
    draw(locale)
    expect(plain(screen.getByTestId('money-paid-twice-check').textContent)).toBe(
      WORDS[locale].check,
    )
    await userEvent.click(screen.getByRole('button', { name: WORDS[locale].button }))
    const dialog = await screen.findByRole('dialog')
    expect(plain(dialog.textContent)).toContain(WORDS[locale].confirm)
  })

  it('keeps the other two answers, each with its own words', async () => {
    draw('en')
    expect(screen.getByRole('button', { name: 'Receipt printed' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: "I'll close it in the POS" }))
    const dialog = await screen.findByRole('dialog')
    expect(plain(dialog.textContent)).toContain(WORDS.en.close)
    expect(dialog.textContent).not.toContain('storno')
  })

  it('tells a person who cannot answer to check too, with no button', () => {
    draw('en', {}, nobody)
    expect(screen.getByTestId('money-paid-twice-check')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Paid twice' })).toBeNull()
  })

  it.each([
    ['on its payment table', { ownTable: undefined }],
    ['charged in part', { toCollectMinor: 1_000 }],
  ] as const)('is not offered for a bill %s', (_, money) => {
    draw('en', money as never)
    expect(screen.queryByTestId('money-paid-twice-check')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Paid twice' })).toBeNull()
  })

  it('once answered asks nothing, and says what is left to refund', () => {
    draw('en', { question: null, paidTwice: true })
    expect(screen.queryByRole('button', { name: 'Receipt printed' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Paid twice' })).toBeNull()
    expect(plain(screen.getByTestId('money-paid-twice').textContent)).toContain(WORDS.en.confirm)
  })

  it.each(['en', 'bg'] as const)(
    'says who refunds it, and no amount, to a person who does not see it (%s, #1510)',
    (locale) => {
      const answered = { question: null, paidTwice: true } as const
      const said = [
        [answered, nobody],
        [{ ...answered, chargeMinor: 2_350 }, nobody],
        [{ ...answered, chargeMinor: 2_350 }, {}],
      ] as const
      for (const [money, over] of said) {
        const { unmount } = draw(locale, money, over)
        const answer = screen.getByTestId('money-paid-twice')
        // The line before the answer is over: the same words with a tip or without one.
        expect(plain(answer.lastElementChild?.textContent)).toBe(WORDS[locale].who)
        expect(plain(answer.textContent)).not.toMatch(/23[.,]50/)
        unmount()
      }
    },
  )
})
