// @vitest-environment jsdom
// What this card owes a screen reader (#997): its switch names the line under its label, so
// "Guests can ask for a table on your booking page" is read with the switch instead of being
// skipped. `SettingRow` gives that line the id `${htmlFor}-description`; only a control can name
// it, because `aria-describedby` belongs on the control and not on the text.
import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useSettingsRun } from '@/service/use-settings-run'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'
import { OnlineBookingCard } from './reservations-online-booking'
import { makeReservationsView } from './test-view'

vi.mock('@/server/settings/reservations-actions', () => ({
  saveReservationRulesAction: vi.fn(),
  addClosedDateAction: vi.fn(),
  removeClosedDateAction: vi.fn(),
  saveOnlineBookingAction: vi.fn(),
  saveOnlineGuestsAction: vi.fn(),
  saveOnlinePrepaymentAction: vi.fn(),
  savePrepaymentOffBillAction: vi.fn(),
  addWebsiteAction: vi.fn(),
  removeWebsiteAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

/** The card as the panel draws it, with the real runner: the wiring under test is the real one. */
function Card({
  view = makeReservationsView(),
}: {
  view?: ReturnType<typeof makeReservationsView>
}) {
  const runner = useSettingsRun('owner@example.com')
  return <OnlineBookingCard view={view} runner={runner} enabled />
}

describe('"Online booking"', () => {
  it('names the line under its label, so the switch is read with it (#997)', () => {
    renderWithIntl(<Card />)
    expect(screen.getByTestId('rs-booking').getAttribute('aria-describedby')).toBe(
      'rs-booking-description',
    )
    expect(document.getElementById('rs-booking-description')?.textContent).toBe(
      en.ownerSettings.rs_booking_d,
    )
  })
})
