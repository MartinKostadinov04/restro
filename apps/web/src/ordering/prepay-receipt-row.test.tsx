// @vitest-environment jsdom
// The till to-do of a prepayment's receipt in "Needs you" (#585; D175): what it says with and
// without the guest's name, the field and Save only for a role that answers Needs you (any other
// sees the row and no field), and Save sending the number as typed, trimmed, with no PIN.
import { shippedRole } from '@restro/core'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ActionRow } from '@/server/tonight/view'
import { canOf } from '@/service/tonight-asks'
import { renderWithIntl } from '@/test-utils'

import { ActionRowItem, type ActionRowView } from './action-rows'
import { RunProvider } from './run'

const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }))
const prepaymentReceiptNumberAction = vi.hoisted(() => vi.fn())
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
  stornoDoneAction: vi.fn(),
  stornoUndoAction: vi.fn(),
  refundFailedSeenAction: vi.fn(),
  refundFailedUnseenAction: vi.fn(),
  answerPaymentAction: vi.fn(),
  doneAlertAction: vi.fn(),
  prepaymentReceiptNumberAction,
}))
vi.mock('@/server/tonight/payment-actions', () => ({
  paymentDetailAction: vi.fn(),
  paymentEvidenceAction: vi.fn(),
}))

const CAN = canOf(shippedRole('manager').permissions)
const base = (over: Partial<ActionRowView['can']> = {}): ActionRowView => ({
  venueId: 'vn_0123456789ABCDEFGHIJKL',
  source: 'Mistral',
  currency: 'EUR',
  device: false,
  provider: 'Stripe',
  can: { ...CAN, ...over },
})

const row = (name: string | null, saleMaybeMade = false): ActionRow => ({
  id: 'prepay_receipt:py_0123456789ABCDEFGHIJKL',
  kind: 'prepay_receipt',
  tableId: '',
  table: '',
  numbered: false,
  at: '2026-10-27T19:00:00.000Z',
  prepayReceipt: {
    paymentId: 'py_0123456789ABCDEFGHIJKL',
    name,
    amountMinor: 5000,
    currency: 'EUR',
    due: '21:00',
    saleMaybeMade,
  },
})

function draw(one: ActionRow, view: ActionRowView) {
  renderWithIntl(
    <RunProvider>
      <ul>
        <ActionRowItem row={one} view={view} primary={false} ago="5 min ago" />
      </ul>
    </RunProvider>,
  )
}

beforeEach(() => {
  toast.mockClear()
  prepaymentReceiptNumberAction.mockReset()
})

describe('the prepayment receipt row', () => {
  it('says whose prepayment, how much and from when', () => {
    draw(row('Колева'), base())
    expect(
      screen.getByText(/Issue the receipt for Колева's prepayment of .*50\.00, due 21:00/),
    ).toBeTruthy()
  })

  it('says the amount and the time alone where the name is not the reader’s to see', () => {
    draw(row(null), base())
    expect(
      screen.getByText(/Issue the receipt for a prepayment of .*50\.00, due 21:00/),
    ).toBeTruthy()
  })

  it('sends staff to find a sale the POS may hold, by its name, and never to ring it up again', () => {
    draw(row('Колева', true), base())
    expect(
      screen.getByText(
        /Find the sale of Колева's prepayment of .*50\.00 in Mistral, around 21:00, and type its number; don't ring it up again/,
      ),
    ).toBeTruthy()
    expect(screen.queryByText(/Issue the receipt/)).toBeNull()
  })

  it('words a sale the POS may hold without the name where it is not the reader’s to see', () => {
    draw(row(null, true), base())
    expect(
      screen.getByText(/Find the sale of a prepayment of .*50\.00 in Mistral, around 21:00/),
    ).toBeTruthy()
  })

  it('gives a role that answers Needs you the field and Save, waiting for a number', () => {
    draw(row('Колева'), base())
    expect(screen.getByLabelText('Receipt number')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows another role the row and no field', () => {
    draw(row('Колева'), base({ receiptNumber: false }))
    expect(screen.getByText(/Issue the receipt for Колева's prepayment/)).toBeTruthy()
    expect(screen.queryByLabelText('Receipt number')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('sends the number trimmed, with no PIN, and says it is saved', async () => {
    prepaymentReceiptNumberAction.mockResolvedValue({ ok: true, details: { changed: true } })
    draw(row('Колева'), base())
    await userEvent.type(screen.getByLabelText('Receipt number'), '  0000042 ')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(prepaymentReceiptNumberAction).toHaveBeenCalledTimes(1))
    expect(prepaymentReceiptNumberAction).toHaveBeenCalledWith({
      venueId: 'vn_0123456789ABCDEFGHIJKL',
      paymentId: 'py_0123456789ABCDEFGHIJKL',
      receiptNumber: '0000042',
    })
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1))
    expect(toast.mock.calls[0]?.[0]).toBe('Receipt number saved')
  })
})
