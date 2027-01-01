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
