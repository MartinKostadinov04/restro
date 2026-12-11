// @vitest-environment jsdom
// The storno, dispute and refund-failed rows of "Needs you" (#222; decision log 5.3, 5.4, 5.11,
// screen 1 Q7): what each says with the strings of the ticket, who gets a button (a manager's own
// session one tap, the shared tablet a manager's PIN, a staff member none), "Storno done" with its
// Undo that sends the same PIN back, and a dispute's evidence opening on the payment's sheet. Also
// the money of a cancelled or deleted booking nobody answered for (#584): "Record money…", answer
// only.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActionRow } from '@/server/tonight/view'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem, type ActionRowView } from './action-rows'
import { RunProvider } from './run'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const stornoDoneAction = vi.hoisted(() => vi.fn())
const stornoUndoAction = vi.hoisted(() => vi.fn())
const refundFailedSeenAction = vi.hoisted(() => vi.fn())
const refundFailedUnseenAction = vi.hoisted(() => vi.fn())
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
  ...over,
})
const manager = base({})
const tablet = base({
  device: true,
  can: {
    openClose: true,
    resume: false,
    pause: true,
    lift: false,
    answer: true,
    soldOut: true,
    followUp: false,
    endNight: false,
  },
})
const waiter = base({
  can: {
    openClose: true,
    resume: false,
    pause: true,
    lift: false,
    answer: true,
    soldOut: true,
    followUp: false,
    endNight: false,
  },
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
    amountMinor: 700,
    wholeCard: false,
    booking: null,
  },
}

function draw(row: ActionRow, view: ActionRowView) {
  renderWithIntl(
    <RunProvider>
      <ul>
        <ActionRowItem row={row} view={view} primary={false} ago="5 min ago" />
      </ul>
    </RunProvider>,
  )
}

beforeEach(() => {
  toast.mockClear()
  toast.error.mockClear()
  stornoDoneAction.mockReset()
  stornoUndoAction.mockReset()
  refundFailedSeenAction.mockReset()
  refundFailedUnseenAction.mockReset()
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
      { card: 1, amountMinor: 480, failed: false },
      { card: 2, amountMinor: 360, failed: false },
      { card: 3, amountMinor: 180, failed: false },
      { card: 4, amountMinor: 180, failed: true },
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
    expect(screen.getByText("Enter a manager's PIN")).toBeTruthy()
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
    // A staff member's PIN where a manager's is needed is not a wrong PIN.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/manager/i))
  })

  it('shows the second answer in the words of the first', async () => {
    stornoDoneAction.mockResolvedValue({ ok: false, error: 'storno_answered' })
    draw(storno, manager)
    await userEvent.click(screen.getByRole('button', { name: 'Storno done' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error.mock.calls[0]?.[0]).toBe('Someone already answered: Storno done.')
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

  const wholeCard: ActionRow = {
    ...failed,
    refundFailed: {
      refundId: 'rf_2',
      paymentId: 'py_1',
      amountMinor: 700,
      wholeCard: true,
      booking: null,
    },
  }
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
    expect(screen.getByText("Enter a manager's PIN")).toBeTruthy()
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
    expect(screen.getByText("Enter a manager's PIN")).toBeTruthy()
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
    expect(screen.getByText("Enter a manager's PIN")).toBeTruthy()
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
