// @vitest-environment jsdom
// "Not served" on a paid line of a payment's sheet (the 11-18 refund decision, 148): offered only to
// a person who may answer, on a captured payment whose line the POS closed, while Restro's refunds
// are on; a tap on a personal phone asks once more in the sheet; the line then tells what is true:
// "being sent" until the provider's list shows the refund (D72), then "refunded"; "did not go
// through" says to see the bar and offers the tap again. And what the sheet says when the server
// answers without the payment (#1254), or does not answer.
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PaymentDetailView } from '@/server/tonight/payment-view'
import { renderWithIntl } from '@/test-utils'

import { PaymentSheet } from './payment-sheet'
import { RunProvider } from './run'

const paymentDetailAction = vi.hoisted(() => vi.fn())
const notServedAction = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
vi.mock('@/server/tonight/payment-actions', () => ({ paymentDetailAction }))
vi.mock('@/server/tonight/actions', () => ({ notServedAction }))
vi.mock('sonner', () => ({ toast }))

type Line = PaymentDetailView['lines'][number]

const line = (over: Partial<Line> = {}): Line => ({
  name: 'Jägermeister',
  quantity: '2',
  amountMinor: 1200,
  position: 1,
  closedMinor: 1200,
  refund: null,
  ...over,
})

const detail = (over: Partial<PaymentDetailView> = {}): PaymentDetailView => ({
  row: {
    id: 'py_1',
    table: '7',
    numbered: true,
    bar: null,
    payTable: null,
    state: 'captured',
    reason: null,
    amountMinor: 1200,
    tipMinor: 0,
    receiptNumber: 'R-000123',
    currency: 'EUR',
    time: '01:00',
  },
  number: '4821',
  lines: [line()],
  refundRouteOff: false,
  steps: [],
  provider: 'Stripe',
  refunds: [],
  dispute: null,
  evidence: null,
  ...over,
})

const can = { refundLine: true } as never
const frame = { venueId: 'vn_0123456789ABCDEFGHIJKL', currency: 'EUR', can, device: false }

async function open(
  view: PaymentDetailView,
  withFrame: object = frame,
  locale: 'en' | 'bg' = 'en',
) {
  paymentDetailAction.mockResolvedValue({ ok: true, detail: view })
  renderWithIntl(
    <RunProvider>
      <PaymentSheet frame={withFrame as never} paymentId="py_1" onClose={vi.fn()} />
    </RunProvider>,
    { locale },
  )
  await screen.findByTestId('payment-sheet-body')
}

beforeEach(() => {
  toast.mockClear()
  paymentDetailAction.mockReset()
  notServedAction.mockReset()
})

describe('who cancelled the payment, on its sheet (#1290)', () => {
  const cancelled = (cancelledBy?: 'guest' | 'staff') => {
    const base = detail()
    const who = cancelledBy === undefined ? {} : { cancelledBy }
    return detail({
      row: { ...base.row, state: 'released', reason: 'cancelled', receiptNumber: null, ...who },
      steps: [
        {
          time: '01:05',
          kind: 'payment.state',
          state: 'released',
          reason: 'cancelled',
          by: { who: { kind: 'person', name: 'Mira' }, telegram: false },
          ...who,
        },
      ],
    })
  }
  const venue = 'the group payment was cancelled by the venue'
  const guest = 'the guest cancelled'

  it.each([
    ['guest', guest, venue],
    ['staff', venue, guest],
  ] as const)('says it was the %s, in the heading and on the step', async (by, said, other) => {
    await open(cancelled(by))
    const body = screen.getByTestId('payment-sheet-body')
    expect(body.textContent?.split(said)).toHaveLength(3)
    expect(body.textContent).not.toContain(other)
  })

  it('says neither where that is not known', async () => {
    await open(cancelled())
    const text = screen.getByTestId('payment-sheet-body').textContent
    expect(text).not.toContain(guest)
    expect(text).not.toContain(venue)
  })
})

describe.each([
  ['expired', "the card payment wasn't completed"],
  ['hold_refused', "the card payment couldn't be started"],
  ['capture_refused', "the card couldn't be charged"],
])('a payment that ended with %s, on its sheet (#1290)', (reason, words) => {
  const sheet = (row: string, step: string) =>
    detail({
      row: { ...detail().row, state: row, reason, receiptNumber: null },
      steps: [
        {
          time: '01:05',
          kind: 'payment.state',
          state: step,
          reason,
          by: { who: { kind: 'restro' }, telegram: false },
        },
      ],
    })

  it.each([
    ['released', 'released', 2],
    ['captured', 'released', 1],
    ['outcome_unknown', 'released', 1],
    ['released', 'captured', 1],
    ['released', 'outcome_unknown', 1],
    ['captured', 'captured', 0],
  ])(
    '%s, with a step to %s: the heading and the step each go by their own state',
    async (row, step, times) => {
      await open(sheet(row, step))
      const text = screen.getByTestId('payment-sheet-body').textContent
      expect(text?.split(words)).toHaveLength(times + 1)
    },
  )
})

describe('a sheet the server answers and does not give (#1254)', () => {
  function expectNotGiven() {
    const sheet = screen.getByTestId('payment-sheet')
    expect(within(sheet).getByRole('heading', { name: "This can't be opened" })).toBeTruthy()
    expect(within(sheet).getByRole('alert').textContent).toBe(
      "It's no longer here, or this account has no access to it. Ask someone who can see it.",
    )
    expect(sheet.getAttribute('aria-busy')).toBe('false')
    // Trying again would not help: Close is the way out.
    expect(within(sheet).queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(within(sheet).queryByTestId('read-failed')).toBeNull()
    expect(within(sheet).queryByTestId('payment-sheet-body')).toBeNull()
  }

  function draw(onClose = vi.fn()) {
    renderWithIntl(
      <RunProvider>
        <PaymentSheet frame={frame as never} paymentId="py_1" onClose={onClose} />
      </RunProvider>,
    )
  }

  it.each([
    ['the role may not open it', { ok: false }],
    ['it is not there', { ok: true, detail: null }],
  ])('says so, with Close and nothing to try again: %s', async (_why, given) => {
    paymentDetailAction.mockResolvedValue(given)
    const onClose = vi.fn()
    draw(onClose)
    // While the read is on its way the sheet is loading, and busy.
    expect(screen.getByRole('heading', { name: 'Loading…' })).toBeTruthy()
    expect(screen.getByTestId('payment-sheet').getAttribute('aria-busy')).toBe('true')
    await screen.findByRole('alert')
    expectNotGiven()
    await userEvent.click(screen.getAllByRole('button', { name: 'Close' })[0] as HTMLElement)
    expect(onClose).toHaveBeenCalled()
  })

  it('says so too when the payment it was showing is not given again after a tap', async () => {
    notServedAction.mockResolvedValue({ ok: true, details: { refundId: 'rf_1' } })
    await open(detail())
    paymentDetailAction.mockResolvedValue({ ok: false })
    await userEvent.click(screen.getByTestId('not-served'))
    await userEvent.click(screen.getByTestId('not-served-yes'))
    await screen.findByRole('alert')
    expectNotGiven()
    // Nothing of the payment stays behind the words, its number included.
    expect(screen.getByTestId('payment-sheet').textContent).not.toContain('4821')
  })

  it('a read with no answer keeps its own words and its button', async () => {
    paymentDetailAction.mockRejectedValueOnce(new Error('no connection'))
    draw()
    const line = await screen.findByTestId('read-failed')
    expect(line.textContent).toContain('Check the connection')
    expect(screen.getByRole('heading', { name: "Couldn't load this" })).toBeTruthy()
    paymentDetailAction.mockResolvedValueOnce({ ok: true, detail: detail() })
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByTestId('payment-sheet-body')
  })
})

describe('a sheet whose read broke at the server (#1254)', () => {
  const broke = { ok: false, error: 'failed' }

  it('says it could not load, not that it is gone, and is busy only while it reads', async () => {
    paymentDetailAction.mockResolvedValueOnce(broke)
    renderWithIntl(
      <RunProvider>
        <PaymentSheet frame={frame as never} paymentId="py_1" onClose={vi.fn()} />
      </RunProvider>,
    )
    const line = await screen.findByTestId('read-failed')
    const sheet = screen.getByTestId('payment-sheet')
    expect(line.textContent).toContain('Check the connection')
    expect(within(sheet).getByRole('heading', { name: "Couldn't load this" })).toBeTruthy()
    expect(screen.queryByText("This can't be opened")).toBeNull()
    expect(sheet.getAttribute('aria-busy')).toBe('false')

    let give: (answer: unknown) => void = () => {}
    paymentDetailAction.mockReturnValueOnce(new Promise((resolve) => (give = resolve)))
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(sheet.getAttribute('aria-busy')).toBe('true')
    give({ ok: true, detail: detail() })
    await screen.findByTestId('payment-sheet-body')
    expect(sheet.getAttribute('aria-busy')).toBe('false')
  })

  it('keeps the payment it was showing', async () => {
    notServedAction.mockResolvedValue({ ok: true, details: { refundId: 'rf_1' } })
    await open(detail())
    paymentDetailAction.mockResolvedValue(broke)
    await userEvent.click(screen.getByTestId('not-served'))
    await userEvent.click(screen.getByTestId('not-served-yes'))
    await waitFor(() => expect(paymentDetailAction).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(screen.getByRole('heading', { name: 'Payment for Table 7' })).toBeTruthy()
    expect(screen.getByTestId('payment-sheet-body')).toBeTruthy()
    expect(screen.queryByText("This can't be opened")).toBeNull()
  })
})

describe('the Not served control', () => {
  it('is not drawn without the right to answer, and not on a payment that was not captured', async () => {
    await open(detail(), { venueId: frame.venueId, currency: 'EUR' })
    expect(screen.queryByTestId('not-served')).toBeNull()
  })

  it('is not drawn on a line the POS did not close, or while Restro’s refunds are switched off', async () => {
    await open(detail({ lines: [line({ closedMinor: null })] }))
    expect(screen.queryByTestId('not-served')).toBeNull()
  })

  it('is not drawn while Restro’s refunds are switched off', async () => {
    await open(detail({ refundRouteOff: true }))
    expect(screen.queryByTestId('not-served')).toBeNull()
  })

  it('asks once more in the sheet on a personal phone, then asks for the refund of that line', async () => {
    notServedAction.mockResolvedValue({ ok: true, details: { refundId: 'rf_1' } })
    await open(detail())
    await userEvent.click(screen.getByTestId('not-served'))
    // Nothing is asked of the server by the first tap.
    expect(notServedAction).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId('not-served-yes'))
    await waitFor(() => expect(notServedAction).toHaveBeenCalledTimes(1))
    expect(notServedAction.mock.calls[0]?.[0]).toMatchObject({
      venueId: frame.venueId,
      paymentId: 'py_1',
      position: 1,
    })
    // The sheet reads the payment again to show what became of it.
    await waitFor(() => expect(paymentDetailAction).toHaveBeenCalledTimes(2))
  })

  it('says "Refund being sent" until the provider’s list shows it, then "Refunded"', async () => {
    const by = { who: { kind: 'person', name: 'Ivan' }, telegram: false } as never
    await open(detail({ lines: [line({ refund: { state: 'sending', amountMinor: 1200, by } })] }))
    expect(screen.getByTestId('payment-line-refund').textContent).toBe('Refund being sent')
    expect(screen.queryByTestId('not-served')).toBeNull()
  })

  // Row 5 of the final words (#1290).
  it('says the refund waits while the provider refuses Restro’s access, on the line and in the list', async () => {
    const by = { who: { kind: 'person', name: 'Ivan' }, telegram: false } as never
    const waits = { waitsForAccess: true }
    await open(
      detail({
        lines: [line({ refund: { state: 'sending', amountMinor: 1200, by, ...waits } })],
        refunds: [
          {
            amountMinor: 1200,
            time: '10:00',
            failed: false,
            sending: true,
            storno: null,
            ...waits,
          },
        ],
      }),
    )
    const said =
      "Refund waiting: Stripe refuses Restro's access right now. Restro sends it when access is back."
    expect(screen.getByTestId('payment-line-refund').textContent).toBe(said)
    expect(screen.getByTestId('payment-refunds').textContent).toContain(said)
    expect(screen.queryByTestId('not-served')).toBeNull()
  })

  // Rows A3, A4 and A6 of the final words (#1290, D214): nobody is offered to send it again.
  describe('a refund whose result nobody knows (#1290)', () => {
    const by = { who: { kind: 'person' as const, name: 'Ivan' }, telegram: false }
    const mira = { who: { kind: 'person' as const, name: 'Mira' }, telegram: false }
    const base = { amountMinor: 1200, time: '10:00', failed: false, storno: null }

    it('says it isn’t known, on the line and in the list, with no "Not served" and no total', async () => {
      await open(
        detail({
          lines: [line({ refund: { state: 'unknown', amountMinor: 1200, by } })],
          refunds: [{ ...base, unknown: true }],
        }),
      )
      expect(screen.getByTestId('payment-line-refund').textContent).toBe('not known if refunded')
      expect(screen.getByTestId('payment-refunds').textContent).toContain('not known if refunded')
      expect(screen.queryByTestId('not-served')).toBeNull()
      const sheet = screen.getByTestId('payment-sheet').textContent ?? ''
      expect(sheet).not.toMatch(/Refunded|didn't go through|Refund being sent/)
    })

    it('says who recorded that it was refunded, and offers nothing more', async () => {
      const answer = { value: 'refunded' as const, by: mira, time: '13:05' }
      await open(
        detail({
          lines: [line({ refund: { state: 'refunded', amountMinor: 1200, by, answer } })],
          refunds: [{ ...base, answer }],
        }),
      )
      const said = 'Refunded €12.00 · recorded by Mira, 13:05'
      expect(screen.getByTestId('payment-line-refund').textContent).toBe(said)
      expect(screen.getByTestId('payment-refunds').textContent).toContain(said)
      expect(screen.queryByTestId('not-served')).toBeNull()
    })

    it('says who recorded that it wasn’t, and offers "Not served" as after a failed refund', async () => {
      const answer = { value: 'not_refunded' as const, by: mira, time: '13:05' }
      await open(
        detail({
          lines: [line({ refund: { state: 'failed', amountMinor: 1200, by, answer } })],
          refunds: [{ ...base, failed: true, answer }],
        }),
      )
      const said =
        'Not refunded · recorded by Mira, 13:05. The guest still has to get the money back.'
      expect(screen.getByTestId('payment-line-refund').textContent).toContain(said)
      expect(screen.getByTestId('payment-refunds').textContent).toContain(said)
      expect(screen.getByTestId('not-served')).toBeTruthy()
    })

    it('asks for the storno only if a receipt was printed, until a person says none was', async () => {
      await open(
        detail({
          refunds: [
            { ...base, receiptUnknown: true },
            { ...base, receiptUnknown: true, noReceiptSaid: { by: mira, time: '13:05' } },
          ],
        }),
      )
      const list = screen.getByTestId('payment-refunds').textContent
      expect(list).toContain('storno only if a receipt was printed')
      expect(list).toContain('No receipt was printed, no storno needed · Mira, 13:05')
    })
  })

  // A refund the provider holds (#1398): told on its own row, and no part of what was refunded.
  describe('a refund the provider holds', () => {
    const made = { amountMinor: 400, time: '10:00', failed: false, storno: null }
    const held = { ...made, amountMinor: 500, held: true }

    it.each([
      ['en', 'Not made yet: held by Stripe', 'efunded'],
      ['bg', 'Още не е направено: задържано е от Stripe', 'Върнато'],
    ] as const)(
      'is not made yet, with no total and no storno asked for (%s)',
      async (locale, said, never) => {
        await open(detail({ refunds: [held] }), frame, locale)
        expect(screen.getByTestId('payment-refunds').textContent).toContain(said)
        const sheet = screen.getByTestId('payment-sheet').textContent ?? ''
        expect(sheet).not.toContain(never)
        expect(sheet.toLowerCase()).not.toMatch(/storno|сторно/)
      },
    )

    it('leaves the total at what was made, and a full refund partly made', async () => {
      await open(detail({ refunds: [made, { ...held, amountMinor: 800 }] }))
      const sheet = screen.getByTestId('payment-sheet').textContent ?? ''
      expect(sheet).toContain('Partly refunded')
      expect(sheet).toContain('€4.00')
      expect(sheet).not.toMatch(/€12\.00 refunded|Refunded €12\.00/)
    })

    it('counts neither one that is still being sent', async () => {
      await open(detail({ refunds: [{ ...made, sending: true }] }))
      expect(screen.getByTestId('payment-sheet').textContent).not.toMatch(
        /Refunded|Partly refunded/,
      )
    })
  })

  it('says Refunded with the amount once confirmed', async () => {
    const by = { who: { kind: 'person', name: 'Ivan' }, telegram: false } as never
    await open(detail({ lines: [line({ refund: { state: 'refunded', amountMinor: 1200, by } })] }))
    expect(screen.getByTestId('payment-line-refund').textContent).toBe('Refunded €12.00')
  })

  it('says to see the bar when the refund did not go through, and offers the tap again', async () => {
    const by = { who: { kind: 'person', name: 'Ivan' }, telegram: false } as never
    await open(detail({ lines: [line({ refund: { state: 'failed', amountMinor: 1200, by } })] }))
    expect(screen.getByTestId('payment-line-refund').textContent).toContain(
      "Refund didn't go through. Please see the bar.",
    )
    expect(screen.getByTestId('not-served')).toBeTruthy()
  })

  it('on a group payment where one card’s refund ran out of tries, says what went back and sends only that card’s part again (#987 item 2)', async () => {
    notServedAction.mockResolvedValue({ ok: true, details: { refundId: 'rf_2' } })
    const by = { who: { kind: 'person', name: 'Ivan' }, telegram: false } as never
    await open(
      detail({
        lines: [line({ refund: { state: 'failed', amountMinor: 360, refundedMinor: 840, by } })],
      }),
    )
    const said = screen.getByTestId('payment-line-refund').textContent
    expect(said).toContain('Refunded €8.40')
    expect(said).toContain("Refund didn't go through. Please see the bar.")
    await userEvent.click(screen.getByTestId('not-served'))
    // The confirmation names the part that goes back: that card's, not the whole line.
    expect(screen.getByTestId('not-served-yes').textContent).toBe('Refund €3.60')
    await userEvent.click(screen.getByTestId('not-served-yes'))
    await waitFor(() => expect(notServedAction).toHaveBeenCalledTimes(1))
    expect(notServedAction.mock.calls[0]?.[0]).toMatchObject({ paymentId: 'py_1', position: 1 })
  })
})
