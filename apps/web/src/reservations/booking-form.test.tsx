// @vitest-environment jsdom
// The booking form's "Save to the regulars" tick: it writes the venue's guest list, so it is drawn
// for whoever may edit it, and on a shared tablet too, where a PIN names who saves (D141, D212).
import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { RvFrame } from '@/server/reservations/view'
import { renderWithIntl } from '@/test-utils'

import { BookingForm } from './booking-form'
import { canOf } from './test-can'

vi.mock('@/server/reservations/actions', () => ({
  bookingChecksAction: vi.fn(async () => ({ ok: false, code: 'read_failed' })),
  floorPlanAction: vi.fn(async () => ({ ok: false, code: 'read_failed' })),
  guestSuggestAction: vi.fn(async () => ({ ok: false, code: 'read_failed' })),
  saveBookingAction: vi.fn(),
}))

const draw = (over: Partial<RvFrame> = {}) =>
  renderWithIntl(
    <BookingForm
      frame={{
        venueId: 'vn_demo',
        timezone: 'Europe/Sofia',
        today: '2026-11-09',
        dayEndsAt: '07:00',
        device: false,
        editPastNights: false,
        phoneRequired: true,
        can: canOf({ tonight: true }),
        ...over,
      }}
      mode={{ kind: 'new', day: '2026-11-09' }}
      run={vi.fn()}
      busy={false}
      onClose={vi.fn()}
      onSaved={vi.fn()}
    />,
  )

describe('“Save to the regulars”', () => {
  it('is drawn for a person who may edit the guest list', () => {
    draw()
    expect(screen.queryByTestId('rv-f-regular')).not.toBeNull()
  })

  it('is not drawn for a person who may not', () => {
    draw({ can: { ...canOf({ tonight: true }), guestsEdit: false } })
    expect(screen.queryByTestId('rv-f-regular')).toBeNull()
  })

  it('is drawn on a shared tablet, where saving asks for a PIN', () => {
    draw({ device: true })
    expect(screen.queryByTestId('rv-f-regular')).not.toBeNull()
  })
})
