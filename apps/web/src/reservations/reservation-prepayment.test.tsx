// @vitest-environment jsdom
// The Prepayment line of a reservation's sheet (#582): how the prepayment stands, and the amount
// Confirm takes while the card holds it, never above what it holds.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { renderWithIntl } from '@/test-utils'

import { PrepaymentSection } from './reservation-prepayment'

type ReservationPrepaymentRead = NonNullable<RvDetailView['prepayment']>

vi.mock('@/server/reservations/actions', () => ({ setPrepaymentAmountAction: vi.fn() }))

const frame = (payRule: boolean, device = false): RvFrame => ({
  venueId: 'vn_demo',
  timezone: 'Europe/Sofia',
  today: '2026-11-20',
  dayEndsAt: '07:00',
  device,
  editPastNights: false,
  phoneRequired: true,
  can: {
    tonight: true,
    manage: true,
    block: false,
    editPast: false,
    endNight: false,
    guests: false,
    payRule,
    plan: false,
  },
})

/** The parts of a sheet's read the line uses: the row's id and name, and the prepayment. */
const detail = (prepayment: ReservationPrepaymentRead | null, status = 'requested') =>
  ({ row: { id: 'rv_one', name: 'Maria', status }, prepayment }) as unknown as RvDetailView

const HELD: ReservationPrepaymentRead = {
  state: 'held',
  amountMinor: 2000,
  heldMinor: 2000,
  currency: 'EUR',
}

describe("the sheet's Prepayment line (#582)", () => {
  it('is not there for a booking that asked for none', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(null)}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay')).toBeNull()
  })

  it('says what the card holds, and takes a lower amount with the one it replaces for Undo', async () => {
    const user = userEvent.setup()
    const onAmount = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(true)}
        busy={false}
        onAmount={onAmount}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(
      /20[.,]00 held on the guest's card · Confirm takes it/,
    )
    const field = screen.getByTestId('rv-prepay-amount')
    await user.clear(field)
    await user.type(field, '15{Enter}')
    expect(onAmount).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: 'rv_one',
        amountMinor: 1500,
        previousMinor: 2000,
        currency: 'EUR',
      }),
    )
  })

  it('refuses an amount above what the card holds, and sends nothing', async () => {
    const user = userEvent.setup()
    const onAmount = vi.fn()
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(true)}
        busy={false}
        onAmount={onAmount}
      />,
    )
    const field = screen.getByTestId('rv-prepay-amount')
    await user.clear(field)
    await user.type(field, '25')
    await user.tab()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/At most .*20[.,]00/))
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(onAmount).not.toHaveBeenCalled()
  })

  it('reads as text once taken, and tells a role without the right who may change it', () => {
    const { unmount } = renderWithIntl(
      <PrepaymentSection
        detail={detail({ ...HELD, state: 'taken' })}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(/20[.,]00 taken/)
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    unmount()

    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(false)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.getByTestId('rv-prepay-cant').textContent).toBe(
      'Only someone who sets the pay rule changes the amount.',
    )
  })

  it('offers the field on a shared device, where the PIN sheet names the person (D141)', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD)}
        frame={frame(false, true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-amount')).toBeTruthy()
  })

  it('offers no change of the amount once the request is answered: Confirm asked for it', () => {
    renderWithIntl(
      <PrepaymentSection
        detail={detail(HELD, 'reserved')}
        frame={frame(true)}
        busy={false}
        onAmount={vi.fn()}
      />,
    )
    expect(screen.getByTestId('rv-prepay-state').textContent).toMatch(
      /20[.,]00 held on the guest's card$/,
    )
    expect(screen.queryByTestId('rv-prepay-amount')).toBeNull()
    expect(screen.queryByTestId('rv-prepay-cant')).toBeNull()
  })
})
