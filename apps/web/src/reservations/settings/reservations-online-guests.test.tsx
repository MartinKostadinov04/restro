// @vitest-environment jsdom
// What these rows owe a screen reader (#997): the self-confirming switch names the line under its
// label, and where the switch cannot be used it names the reason first. `SettingRow` gives the
// description the id `${htmlFor}-description`; only a control can name it, because
// `aria-describedby` belongs on the control and not on the text.
import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useSettingsRun } from '@/service/use-settings-run'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'
import { OnlineGuestsRows } from './reservations-online-guests'
import { makeReservationsView } from './test-view'

vi.mock('@/server/settings/reservations-actions', () => ({
  saveOnlineGuestsAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

/** The rows as the card draws them, with the real runner. */
function Rows({ view }: { view: ReturnType<typeof makeReservationsView> }) {
  const runner = useSettingsRun('owner@example.com')
  return <OnlineGuestsRows view={view} runner={runner} enabled />
}

describe('"Confirm bookings by themselves"', () => {
  it('names the line under its label where the switch can be used (#997)', () => {
    renderWithIntl(<Rows view={makeReservationsView({ guestMay: 'spot' })} />)
    expect(screen.getByTestId('rs-auto').getAttribute('aria-describedby')).toBe(
      'rs-auto-description',
    )
    expect(document.getElementById('rs-auto-description')?.textContent).toBe(
      en.ownerSettings.rs_auto_d,
    )
  })

  // Why it cannot be used first, then what it would do: the reason is what the person needs, and
  // reading the explanation of a switch they cannot reach before it is the wrong way round.
  it('names the reason before the description where the switch is closed', () => {
    renderWithIntl(<Rows view={makeReservationsView({ guestMay: 'night' })} />)
    expect(screen.getByTestId('rs-auto').getAttribute('aria-describedby')).toBe(
      'rs-auto-why rs-auto-description',
    )
    expect(document.getElementById('rs-auto-why')?.textContent).toBe(en.ownerSettings.rs_auto_why)
  })
})
