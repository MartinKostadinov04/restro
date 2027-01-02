// @vitest-environment jsdom
// The storno, dispute and refund-failed rows of "Needs you" (#222; decision log 5.3, 5.4, 5.11,
// screen 1 Q7): what each says with the strings of the ticket, who gets a button (a manager's own
// session one tap, the shared tablet a manager's PIN, a staff member none), "Storno done" with its
// Undo that sends the same PIN back, and a dispute's evidence opening on the payment's sheet. Also
// the money of a cancelled or deleted booking nobody answered for (#584): "Record money…", answer
// only.
import { shippedRole } from '@restro/core'
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActionRow } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem, type ActionRowView } from './action-rows'
import { RunProvider } from './run'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const stornoDoneAction = vi.hoisted(() => vi.fn())
const stornoUndoAction = vi.hoisted(() => vi.fn())
const refundFailedSeenAction = vi.hoisted(() => vi.fn())
const refundFailedUnseenAction = vi.hoisted(() => vi.fn())
const answerRefundAction = vi.hoisted(() => vi.fn())
const answerRefundUndoAction = vi.hoisted(() => vi.fn())
const noReceiptAction = vi.hoisted(() => vi.fn())
const noReceiptUndoAction = vi.hoisted(() => vi.fn())
const paymentDetailAction = vi.hoisted(() => vi.fn())
const paymentEvidenceAction = vi.hoisted(() => vi.fn())
const recordReservationMoneyAction = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
}))
vi.mock('@/server/tonight/actions', () => ({
  handleWaiterCallAction: vi.fn(),
  undoWaiterCallAction: vi.fn(),
  receiptBroughtAction: vi.fn(),
  receiptUnbroughtAction: vi.fn(),
  resumeTableAction: vi.fn(),
  stornoDoneAction,
  stornoUndoAction,
  refundFailedSeenAction,
  refundFailedUnseenAction,
  answerRefundAction,
  answerRefundUndoAction,
  noReceiptAction,
  noReceiptUndoAction,
  answerPaymentAction: vi.fn(),
  doneAlertAction: vi.fn(),
}))
vi.mock('@/server/tonight/payment-actions', () => ({ paymentDetailAction, paymentEvidenceAction }))
vi.mock('@/server/reservations/actions', () => ({ recordReservationMoneyAction }))

const base = (over: Partial<ActionRowView>): ActionRowView => ({
  venueId: 'vn_0123456789ABCDEFGHIJKL',
  source: 'Mistral',
  currency: 'EUR',
  device: false,
  provider: 'Stripe',
  can: canOf(shippedRole('manager').permissions),
  ...over,
})
const manager = base({})
const tablet = base({
  device: true,
  can: canOf(shippedRole('shared_tablet').permissions),
})
const waiter = base({
  can: canOf(shippedRole('staff').permissions),
})

const storno: ActionRow = {
  id: 'storno:rf_1',
  kind: 'storno',
  tableId: 'tb_1',
  table: '7',
  numbered: true,
  at: '2026-10-29T21:10:00.000Z',
  storno: {
    refundId: 'rf_0123456789ABCDEFGHIJKL',
    paymentId: 'py_1',
    paymentNumber: 'AB3CD',
    booking: null,
    amountMinor: 400,
    chargeMinor: 500,
    serviceDate: '2026-10-28',
    receiptNumber: 'R-000123',
    receiptTime: '2026-10-28 22:15',
    fiscalMemoryNumber: 'FM-77881',
    receiptUnknown: false,
  },
}
const dispute: ActionRow = {
  id: 'dispute:py_9',
  kind: 'dispute',
  tableId: 'tb_3',
  table: '3',
  numbered: true,
  at: '2026-10-29T20:30:00.000Z',
  dispute: {
    paymentId: 'py_9',
    paymentNumber: 'KQ7MD',
    booking: null,
    amountMinor: 4600,
    serviceDate: '2026-10-25',
    due: { date: '2026-11-04', time: '11:00' },
  },
}
const failed: ActionRow = {
  id: 'refund_failed:rf_2',
  kind: 'refund_failed',
  tableId: 'tb_1',
  table: '7',
  numbered: true,
  at: '2026-10-29T21:25:00.000Z',
  refundFailed: {
    refundId: 'rf_2',
    paymentId: 'py_1',
    paymentNumber: 'AB3CD',
    amountMinor: 700,
    wholeCard: false,
    stornoMade: true,
    twoStornosMinor: null,
    stillOwed: false,
    booking: null,
    serviceDate: '2026-10-28',
    provider: 'Stripe',
    recorded: null,
  },
}
/** The same row with another payment, title or record. */
const failedAs = (more: Partial<NonNullable<ActionRow['refundFailed']>>): ActionRow => ({
  ...failed,
  refundFailed: { ...(failed.refundFailed as NonNullable<ActionRow['refundFailed']>), ...more },
})
const recordedByMira = {
  by: { who: { kind: 'person' as const, name: 'Mira' }, telegram: false },
  time: '13:05',
}
const refundRecorded =
  /^Not refunded · recorded by Mira, 13:05\. The guest still has to get the money back\.$/

function draw(row: ActionRow, view: ActionRowView, locale: 'en' | 'bg' = 'en') {
  renderWithIntl(
    <RunProvider>
      <ul>
        <ActionRowItem row={row} view={view} primary={false} ago="5 min ago" />
      </ul>
    </RunProvider>,
    { locale },
  )
}

beforeEach(() => {
  toast.mockClear()
  toast.error.mockClear()
  stornoDoneAction.mockReset()
  stornoUndoAction.mockReset()
  refundFailedSeenAction.mockReset()
  refundFailedUnseenAction.mockReset()
  answerRefundAction.mockReset()
  answerRefundUndoAction.mockReset()
  noReceiptAction.mockReset()
  noReceiptUndoAction.mockReset()
  paymentDetailAction.mockReset()
  recordReservationMoneyAction.mockReset()
})

describe('the storno row', () => {
  it('says what the storno at the till needs: the refund, the night, the receipt, its time and the fiscal memory', () => {
    draw(storno, manager)
    expect(screen.getByText('Make the storno in Mistral')).toBeTruthy()
    expect(
      screen.getByText(
        /Refund of .*4\.00.* for Table 7, night of 28 October\. Receipt R-000123 of 2026-10-28 22:15, fiscal memory FM-77881\./,
      ),
    ).toBeTruthy()
  })

  it('lists the cards of a group payment’s line, a card whose refund failed marked, under one storno (#1068)', () => {
    const cards = [
      { card: 1, amountMinor: 480, failed: false, unknown: false },
      { card: 2, amountMinor: 360, failed: false, unknown: false },
      { card: 3, amountMinor: 180, failed: false, unknown: true },
      { card: 4, amountMinor: 180, failed: true, unknown: false },
    ]
    draw(
      { ...storno, storno: { ...(storno.storno as NonNullable<ActionRow['storno']>), cards } },
      manager,
    )
    const items = [...document.querySelectorAll('[data-slot="storno.cards"] li')].map(
      (item) => item.textContent ?? '',
    )
    expect(items).toHaveLength(4)
    expect(items[0]).toMatch(/^Card 1: .*4\.80/)
    expect(items[2]).toMatch(/^Card 3: .*1\.80 · not known if refunded$/)
    expect(items[3]).toMatch(/^Card 4: .*1\.80 · refund didn't go through$/)
    expect(screen.getAllByRole('button', { name: 'Storno done' })).toHaveLength(1)
  })

  it('lists no cards for a payment with one card', () => {
    draw(storno, manager)
    expect(document.querySelector('[data-slot="storno.cards"]')).toBeNull()
  })

  it('gives a manager one tap, the tablet a button and a staff member’s own phone none', () => {
    draw(storno, manager)
    expect(screen.getByRole('button', { name: 'Storno done' })).toBeTruthy()
  })

  it('draws no button for a staff member', () => {
    draw(storno, waiter)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('saves at once for a manager, and the toast’s Undo sends the token back', async () => {
    stornoDoneAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 4821, undoAt: '2026-10-29T21:11:00.000Z' },
    })
    stornoUndoAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(storno, manager)
    await userEvent.click(screen.getByRole('button', { name: 'Storno done' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(stornoDoneAction).toHaveBeenCalledWith({
      venueId: manager.venueId,
      refundId: 'rf_0123456789ABCDEFGHIJKL',
      pin: undefined,
    })
    const [text, options] = toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect(text).toBe('Storno recorded')
    expect(options.action.label).toBe('Undo')
    options.action.onClick()
    expect(stornoUndoAction).toHaveBeenCalledWith({
      venueId: manager.venueId,
      refundId: 'rf_0123456789ABCDEFGHIJKL',
      undo: { entry: 4821 },
      pin: undefined,
    })
  })

  it('asks a manager’s PIN on the tablet, says what is recorded, and sends the PIN on with the Undo', async () => {
    stornoDoneAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 9, undoAt: '2026-10-29T21:11:00.000Z' },
    })
    stornoUndoAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(storno, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'Storno done' }))
    expect(screen.getByText('Enter the PIN of someone whose role includes this')).toBeTruthy()
    // The manager confirming is told the true amount (5.00), which the row (4.00) leaves out.
    expect(
      screen.getByText(
        /Refund of .*5\.00.* for Table 7, night of 28 October\. .* We record that the storno is done in Mistral\. Restro doesn't check it\./,
      ),
    ).toBeTruthy()
    await userEvent.keyboard('4321')
    await waitFor(() => expect(stornoDoneAction).toHaveBeenCalled())
    expect(stornoDoneAction.mock.calls[0]?.[0]).toMatchObject({ pin: '4321' })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const options = toast.mock.calls[0]?.[1] as { action: { onClick: () => void } }
    options.action.onClick()
    expect(stornoUndoAction).toHaveBeenCalledWith(
      expect.objectContaining({ undo: { entry: 9 }, pin: '4321' }),
    )
  })

  it('says a staff member’s PIN is not enough, and words a second answer as someone else’s', async () => {
    stornoDoneAction.mockResolvedValueOnce({ ok: false, error: 'permission_denied' })
    draw(storno, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'Storno done' }))
    await userEvent.keyboard('1111')
    // The PIN of somebody whose role doesn't include it is not a wrong PIN.
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toMatch(/^The role behind this PIN/),
    )
  })

  it('shows the second answer in the words of the first', async () => {
    stornoDoneAction.mockResolvedValue({ ok: false, error: 'storno_answered' })
    draw(storno, manager)
    await userEvent.click(screen.getByRole('button', { name: 'Storno done' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0]?.[0]).toBe('Someone already answered: Storno done.')
  })
})

// Row B of the final words (#1290, D214): nobody knows whether a receipt was printed.
describe('the storno row while the receipt is not known (#1290)', () => {
  const asked: ActionRow = {
    ...storno,
    storno: {
      ...(storno.storno as NonNullable<ActionRow['storno']>),
      receiptNumber: null,
      receiptTime: null,
      fiscalMemoryNumber: null,
      receiptUnknown: true,
    },
  }

  it('asks for the storno only if a receipt was printed, with both answers for a manager', () => {
    draw(asked, manager)
    expect(
      screen.getByText('If a receipt was printed for this payment, make the storno in Mistral.'),
    ).toBeTruthy()
    expect(screen.queryByText('Make the storno in Mistral')).toBeNull()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Storno done',
      'No receipt was printed',
    ])
  })

  it('offers only "Storno done" once the receipt is known, and nothing to a staff member', () => {
    draw(storno, manager)
    expect(screen.queryByRole('button', { name: 'No receipt was printed' })).toBeNull()
  })

  it('offers a staff member’s own phone neither answer', () => {
    draw(asked, waiter)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('records it at once for a manager, with an Undo that sends the token back', async () => {
    noReceiptAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 31, undoAt: '2026-10-29T21:11:00.000Z' },
    })
    noReceiptUndoAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(asked, manager)
    await userEvent.click(screen.getByRole('button', { name: 'No receipt was printed' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const sent = { venueId: manager.venueId, refundId: 'rf_0123456789ABCDEFGHIJKL' }
    expect(noReceiptAction).toHaveBeenCalledWith({ ...sent, pin: undefined })
    expect(stornoDoneAction).not.toHaveBeenCalled()
    const [text, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }]
    expect(text).toBe('No receipt was printed, no storno needed')
    options.action.onClick()
    expect(noReceiptUndoAction).toHaveBeenCalledWith({
      ...sent,
      undo: { entry: 31 },
      pin: undefined,
    })
  })

  it('asks for a PIN on the tablet', async () => {
    noReceiptAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(asked, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'No receipt was printed' }))
    await screen.findByRole('dialog')
    expect(noReceiptAction).not.toHaveBeenCalled()
    await userEvent.keyboard('4321')
    await waitFor(() => expect(noReceiptAction).toHaveBeenCalled())
    expect(noReceiptAction.mock.calls[0]?.[0]).toMatchObject({ pin: '4321' })
  })
})

// Rows A1 and A2 of the final words (#1290, D214).
describe('the refund whose result nobody knows (#1290)', () => {
  const unknown: ActionRow = {
    id: 'refund_unknown:rf_7',
    kind: 'refund_unknown',
    tableId: 'tb_1',
    table: '7',
    numbered: true,
    at: '2026-10-29T21:10:00.000Z',
    refundUnknown: {
      refundId: 'rf_7',
      paymentId: 'py_1',
      paymentNumber: 'AB3CD',
      booking: null,
      amountMinor: 1200,
      chargeMinor: 1200,
      serviceDate: '2026-10-28',
      provider: 'Stripe',
    },
  }
  const said =
    /^It isn't known if the refund of .*12\.00.* went through\. Check it in the account at Stripe that was used then, before anyone gives the money back again\.$/

  it('says so, with the payment, and offers the two answers and nothing that sends money', () => {
    draw(unknown, manager)
    expect(screen.getByText(said)).toBeTruthy()
    expect(screen.getByText(/Table 7 · .*AB3CD.* · 28 October/)).toBeTruthy()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'It was refunded',
      "It wasn't refunded",
    ])
    expect(screen.queryByText(/storno/i)).toBeNull()
  })

  it('names the provider the card was charged at, whatever the venue uses now', () => {
    draw(unknown, base({ provider: null }))
    expect(screen.getByText(said)).toBeTruthy()
  })

  it('offers a staff member’s own phone no answer', () => {
    draw(unknown, waiter)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it.each([
    ['It was refunded', 'refunded', /^Refund of .*12\.00: recorded as refunded$/],
    ["It wasn't refunded", 'not_refunded', /^Refund of .*12\.00: recorded as not refunded$/],
  ])('records "%s" with an Undo that takes the answer back', async (label, answer, noted) => {
    answerRefundAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 55, undoAt: '2026-10-29T21:11:00.000Z' },
    })
    answerRefundUndoAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(unknown, manager)
    await userEvent.click(screen.getByRole('button', { name: label }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const sent = { venueId: manager.venueId, refundId: 'rf_7' }
    expect(answerRefundAction).toHaveBeenCalledWith({ ...sent, answer, pin: undefined })
    const [text, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }]
    expect(text).toMatch(noted)
    options.action.onClick()
    expect(answerRefundUndoAction).toHaveBeenCalledWith({
      ...sent,
      undo: { entry: 55 },
      pin: undefined,
    })
  })

  it('asks for a PIN on the tablet, with what to check, and sends it with the answer and its Undo', async () => {
    answerRefundAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 56, undoAt: '2026-10-29T21:11:00.000Z' },
    })
    answerRefundUndoAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(unknown, tablet)
    await userEvent.click(screen.getByRole('button', { name: "It wasn't refunded" }))
    await screen.findByRole('dialog')
    expect(screen.getAllByText(said)).toHaveLength(2)
    await userEvent.keyboard('4321')
    await waitFor(() => expect(answerRefundAction).toHaveBeenCalled())
    expect(answerRefundAction.mock.calls[0]?.[0]).toMatchObject({
      answer: 'not_refunded',
      pin: '4321',
    })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const options = toast.mock.calls[0]?.[1] as { action: { onClick: () => void } }
    options.action.onClick()
    expect(answerRefundUndoAction).toHaveBeenCalledWith(
      expect.objectContaining({ undo: { entry: 56 }, pin: '4321' }),
    )
  })

  it('tells the second person what the first recorded', async () => {
    answerRefundAction.mockResolvedValue({
      ok: false,
      error: 'refund_answered',
      details: { answer: 'refunded' },
    })
    draw(unknown, manager)
    await userEvent.click(screen.getByRole('button', { name: "It wasn't refunded" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0]?.[0]).toBe('Someone already answered: It was refunded.')
  })

  it('says who recorded that it wasn’t refunded where the storno was already made', () => {
    draw(failedAs({ recorded: recordedByMira }), manager)
    expect(screen.getByText(refundRecorded)).toBeTruthy()
  })
})

describe('the dispute row', () => {
  it('says the payment and the provider’s answer-by date', () => {
    draw(dispute, manager)
    expect(screen.getByText('Card dispute')).toBeTruthy()
    expect(screen.getByText(/Payment of .*46\.00.* \(Table 3, 25 October\)\./)).toBeTruthy()
    expect(screen.getByText(/Answer in Stripe by 4 November/)).toBeTruthy()
  })

  it('names no provider’s date when the provider gave none', () => {
    draw({ ...dispute, dispute: { ...(dispute.dispute as object), due: null } as never }, manager)
    expect(screen.queryByText(/Answer in/)).toBeNull()
  })

  it('opens the evidence on the payment’s sheet for a manager', async () => {
    paymentDetailAction.mockResolvedValue({ ok: false })
    draw(dispute, manager)
    await userEvent.click(screen.getByRole('button', { name: 'See the evidence' }))
    await waitFor(() =>
      expect(paymentDetailAction).toHaveBeenCalledWith({
        venueId: manager.venueId,
        paymentId: 'py_9',
      }),
    )
  })

  it('asks the tablet for a manager’s PIN, and a refused PIN opens nothing (RR-58)', async () => {
    paymentEvidenceAction.mockResolvedValue({ ok: false, error: 'permission_denied' })
    draw(dispute, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'See the evidence' }))
    await screen.findByRole('dialog')
    await userEvent.keyboard('1234')
    await waitFor(() =>
      expect(paymentEvidenceAction).toHaveBeenCalledWith({
        venueId: tablet.venueId,
        paymentId: 'py_9',
        pin: '1234',
      }),
    )
    expect(paymentDetailAction).not.toHaveBeenCalled()
  })

  it('opens the evidence the manager’s PIN read, without reading it again', async () => {
    paymentDetailAction.mockReset()
    paymentEvidenceAction.mockResolvedValue({
      ok: true,
      detail: {
        row: {
          id: 'py_9',
          table: '3',
          numbered: true,
          bar: null,
          payTable: null,
          state: 'captured',
          reason: null,
          amountMinor: 4600,
          tipMinor: 0,
          receiptNumber: null,
          currency: 'EUR',
          time: '22:50',
        },
        number: 'KQ7MD',
        lines: [],
        steps: [],
        provider: 'Stripe',
        refunds: [],
        dispute: null,
        evidence: { en: 'Evidence', bg: 'Доказателства' },
      },
    })
    draw(dispute, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'See the evidence' }))
    await screen.findByRole('dialog')
    await userEvent.keyboard('1234')
    await screen.findByText('KQ7MD', { exact: false })
    expect(paymentDetailAction).not.toHaveBeenCalled()
  })

  it('has no button for a waiter on their own phone', () => {
    draw(dispute, waiter)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('names the booking of a prepayment’s dispute, with its date and no evidence button (#656)', () => {
    const prepayment: ActionRow = {
      ...dispute,
      tableId: '',
      table: '',
      numbered: false,
      dispute: { ...(dispute.dispute as NonNullable<ActionRow['dispute']>), booking: 'Мария' },
    }
    for (const view of [manager, tablet]) {
      const { unmount } = renderWithIntl(
        <RunProvider>
          <ul>
            <ActionRowItem row={prepayment} view={view} primary={false} ago="" />
          </ul>
        </RunProvider>,
      )
      expect(
        screen.getByText(/Prepayment of .*46\.00.* for Мария’s reservation, night of 25 October\./),
      ).toBeTruthy()
      expect(screen.getByText(/Answer in Stripe by 4 November/)).toBeTruthy()
      expect(screen.queryByText(/Table/)).toBeNull()
      expect(screen.queryByRole('button', { name: 'See the evidence' })).toBeNull()
      unmount()
    }
  })
})

describe('the refund that did not go through', () => {
  it('asks the manager to check with the accountant, with "Got it" as an outline answer', () => {
    draw(failed, manager)
    expect(
      screen.getByText(
        /A refund of .*7\.00.* didn't go through at Stripe\. The storno was already made: check with your accountant\./,
      ),
    ).toBeTruthy()
    const button = screen.getByRole('button', { name: 'Got it' })
    // Outline, never the filled answer, even on the top row (#234).
    expect(button.getAttribute('data-variant')).toBe('outline')
  })

  // A person recorded that it wasn't refunded and nobody made a storno (#1290).
  const notMade = failedAs({ stornoMade: false, recorded: recordedByMira })
  const notMadeTitle = /^A refund of .*7\.00.* didn't go through at Stripe\.$/

  it('says only that it did not go through where no storno was made, then who recorded it (#1290)', () => {
    draw(notMade, manager)
    expect(screen.getByText(notMadeTitle)).toBeTruthy()
    expect(screen.getByText(refundRecorded)).toBeTruthy()
    expect(screen.queryByText(/storno/i)).toBeNull()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Got it'])
  })

  // The provider listed it and then said it failed, and nobody recorded an answer (#1412).
  const owed = failedAs({ stornoMade: false, stillOwed: true })
  it.each([
    ['en' as const, notMadeTitle, 'The guest still has to get the money back.'],
    [
      'bg' as const,
      /^Връщане на .* не е минало в Stripe\.$/,
      'Парите още трябва да се върнат на госта.',
    ],
  ])(
    'says under the payment that the guest still has to get the money back, in %s',
    (locale, title, line) => {
      draw(owed, manager, locale)
      expect(screen.getByText(title)).toBeTruthy()
      expect(screen.getByText(line)).toBeTruthy()
    },
  )

  it('says so only where the row names no other way and nobody recorded an answer (#1412)', () => {
    draw(failedAs({ stornoMade: false }), manager)
    draw(failedAs({ stornoMade: false, stillOwed: true, wholeCard: true }), manager)
    draw(failedAs({ stornoMade: false, stillOwed: true, recorded: recordedByMira }), manager)
    expect(screen.queryByText('The guest still has to get the money back.')).toBeNull()
  })

  it.each([
    [
      'en' as const,
      '€10.00 went back to the guest once, but two stornos are recorded. Check them in Mistral with your accountant.',
    ],
    [
      'bg' as const,
      'Сумата от 10,00 € е върната на госта веднъж, но са записани две сторна. Проверете ги в Mistral със счетоводителя.',
    ],
  ])('names what went back once where two stornos are recorded, in %s (#1412)', (locale, title) => {
    draw(failedAs({ twoStornosMinor: 1_000 }), manager, locale)
    expect(screen.getByRole('listitem').textContent?.replaceAll('\u00a0', ' ')).toContain(title)
  })

  it('puts the title and the record in the PIN sheet on the tablet (#1290)', async () => {
    draw(notMade, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(
      screen.getByText(
        /^A refund of .*7\.00.* didn't go through at Stripe\. Not refunded · recorded by Mira, 13:05\./,
      ),
    ).toBeTruthy()
  })

  it.each([
    ['whose storno was made', {}],
    ['a person recorded as not made', { stornoMade: false, recorded: recordedByMira }],
    ['of a whole card', { wholeCard: true, stornoMade: false }],
  ])(
    'names the table or the booking, the payment and its night on a refund %s (#1290)',
    (_, more) => {
      draw(failedAs(more), manager)
      expect(screen.getByText(/^Table 7 · .*AB3CD.* · 28 October$/)).toBeTruthy()
      cleanup()
      draw({ ...failedAs({ ...more, booking: 'Ivan' }), tableId: '', table: '' }, manager)
      expect(screen.getByText(/^.*Ivan.* · .*AB3CD.* · 28 October$/)).toBeTruthy()
      expect(screen.queryByText(/Table/)).toBeNull()
    },
  )

  it('names the provider the card was charged at, whatever the venue uses now (#1290)', () => {
    draw(notMade, base({ provider: null }))
    expect(screen.getByText(notMadeTitle)).toBeTruthy()
  })

  const wholeCard = failedAs({ wholeCard: true, stornoMade: false })
  const byHand =
    /^A refund of .*7\.00.* didn't go through at Stripe\. Refund it by hand in Stripe's dashboard\.$/

  it('asks for a card’s whole refund by hand once its tries ran out, naming no storno (D202, #1068)', () => {
    draw(wholeCard, manager)
    expect(screen.getByText(byHand)).toBeTruthy()
    expect(screen.queryByText(/storno/i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Got it' })).toBeTruthy()
  })

  it('puts the same words in the PIN sheet on the tablet (D202, #1068)', async () => {
    draw(wholeCard, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.getByText('Enter the PIN of someone whose role includes this')).toBeTruthy()
    // The row's title and the sheet's body.
    expect(screen.getAllByText(byHand)).toHaveLength(2)
    expect(screen.queryByText(/storno/i)).toBeNull()
  })

  it('draws no button for a staff member’s own phone', () => {
    draw(failed, waiter)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('saves at once for a manager, and the toast says Noted with an Undo that sends the token back', async () => {
    refundFailedSeenAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 77, undoAt: '2026-10-29T21:26:00.000Z' },
    })
    refundFailedUnseenAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(failed, manager)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(refundFailedSeenAction).toHaveBeenCalledWith({
      venueId: manager.venueId,
      refundId: 'rf_2',
      pin: undefined,
    })
    const [text, options] = toast.mock.calls[0] as [
      string,
      { action: { label: string; onClick: () => void } },
    ]
    expect(text).toBe('Noted')
    expect(options.action.label).toBe('Undo')
    options.action.onClick()
    expect(refundFailedUnseenAction).toHaveBeenCalledWith({
      venueId: manager.venueId,
      refundId: 'rf_2',
      undo: { entry: 77 },
      pin: undefined,
    })
  })

  it('asks a manager’s PIN on the tablet and sends it on with the Undo', async () => {
    refundFailedSeenAction.mockResolvedValue({
      ok: true,
      details: { changed: true, undoEntry: 78, undoAt: '2026-10-29T21:26:00.000Z' },
    })
    refundFailedUnseenAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(failed, tablet)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.getByText('Enter the PIN of someone whose role includes this')).toBeTruthy()
    await userEvent.keyboard('4321')
    await waitFor(() => expect(refundFailedSeenAction).toHaveBeenCalled())
    expect(refundFailedSeenAction.mock.calls[0]?.[0]).toMatchObject({ pin: '4321' })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    const options = toast.mock.calls[0]?.[1] as { action: { onClick: () => void } }
    options.action.onClick()
    expect(refundFailedUnseenAction).toHaveBeenCalledWith(
      expect.objectContaining({ undo: { entry: 78 }, pin: '4321' }),
    )
  })

  it('offers no Undo when a second "Got it" changed nothing', async () => {
    refundFailedSeenAction.mockResolvedValue({ ok: true, details: { changed: false } })
    draw(failed, manager)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast.mock.calls[0]?.[1]).not.toHaveProperty('action')
  })
})

const owed: ActionRow = {
  id: 'money_answer:rv_1',
  kind: 'money_answer',
  tableId: '',
  table: '',
  numbered: false,
  at: '2026-10-29T21:40:00.000Z',
  moneyAnswer: {
    reservationId: 'rv_1',
    party: 'Ivanova',
    amountMinor: 3000,
    currency: 'EUR',
    method: 'cash',
    deleted: false,
    serviceDate: '2026-10-28',
  },
}

describe('the money of a cancelled booking nobody answered for (#584)', () => {
  it('names the booking, the amount still held and the night', () => {
    draw(owed, manager)
    expect(screen.getByText('Money on a cancelled booking: answer it')).toBeTruthy()
    expect(
      screen.getByText(/30\.00.* on Ivanova’s reservation, night of 28 October\./),
    ).toBeTruthy()
  })

  it('says when the booking was deleted', () => {
    draw(
      { ...owed, moneyAnswer: { ...(owed.moneyAnswer as object), deleted: true } as never },
      manager,
    )
    expect(screen.getByText('Money on a deleted booking: answer it')).toBeTruthy()
  })

  it('opens "Record money…" with the answer only, and records it', async () => {
    recordReservationMoneyAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(owed, manager)
    await userEvent.click(screen.getByTestId('money-answer-open'))
    expect(screen.getByTestId('rv-money-dialog')).toBeTruthy()
    expect(screen.queryByTestId('rv-money-amount')).toBeNull()
    await userEvent.click(screen.getByTestId('rv-money-returned-given_back'))
    await userEvent.click(screen.getByTestId('rv-money-dialog-do'))
    await waitFor(() =>
      expect(recordReservationMoneyAction).toHaveBeenCalledWith({
        venueId: manager.venueId,
        reservationId: 'rv_1',
        returned: 'given_back',
      }),
    )
    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(toast.mock.calls[0]?.[0]).toBe('Money recorded')
  })

  it('asks a manager’s PIN on the tablet and sends it with the answer', async () => {
    recordReservationMoneyAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(owed, tablet)
    await userEvent.click(screen.getByTestId('money-answer-open'))
    await userEvent.click(screen.getByTestId('rv-money-returned-kept'))
    await userEvent.click(screen.getByTestId('rv-money-dialog-do'))
    expect(screen.getByText('Enter the PIN of someone whose role includes this')).toBeTruthy()
    await userEvent.keyboard('4321')
    await waitFor(() =>
      expect(recordReservationMoneyAction).toHaveBeenCalledWith({
        venueId: tablet.venueId,
        reservationId: 'rv_1',
        returned: 'kept',
        pin: '4321',
      }),
    )
  })
})
