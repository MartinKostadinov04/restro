// @vitest-environment jsdom
// What these rows owe a screen reader (#997): each control names the line under its label, and the
// amount field names what went wrong before what the setting does. `SettingRow` gives the
// description the id `${htmlFor}-description`; only a control can name it, because
// `aria-describedby` belongs on the control and not on the text.
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { useSettingsRun } from '@/service/use-settings-run'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'
import { OnlinePrepaymentRows } from './reservations-online-prepayment'
import { makeReservationsView } from './test-view'

vi.mock('@/server/settings/reservations-actions', () => ({
  saveOnlinePrepaymentAction: vi.fn(),
  savePrepaymentOffBillAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

/** A venue whose payment account takes prepayments, which is the only venue these rows draw for. */
const TERMS = { allowed: true, payingOn: true, currency: 'EUR', minimumMinor: 50 } as const

/** The rows as the card draws them, with the real runner. */
function Rows({
  prepayment = {},
}: {
  prepayment?: Partial<ReturnType<typeof makeReservationsView>['settings']['prepayment']>
}) {
  const view = makeReservationsView(
    {
      prepayment: {
        on: false,
        amountMinor: null,
        wording: {},
        refundWording: {},
        offBill: false,
        offBillOffered: false,
        ...prepayment,
      },
    },
    { prepayment: TERMS },
  )
  const runner = useSettingsRun('owner@example.com')
  return <OnlinePrepaymentRows view={view} runner={runner} enabled />
}

describe("a booking's prepayment", () => {
  it('names the line under the switch, so it is read with it (#997)', () => {
    renderWithIntl(<Rows />)
    expect(screen.getByTestId('rs-prepay-on').getAttribute('aria-describedby')).toBe(
      'rs-prepay-on-description',
    )
    expect(document.getElementById('rs-prepay-on-description')?.textContent).toBe(
      en.ownerSettings.rs_prepay_d,
    )
  })

  // The smallest amount the account takes is the field's description, so it is read with the field
  // rather than left for the person to find after a refusal.
  it('names the smallest amount it takes, and the problem before it once there is one', async () => {
    renderWithIntl(<Rows />)
    const field = screen.getByTestId('rs-prepay-amount')
    expect(field.getAttribute('aria-describedby')).toBe('rs-prepay-amount-description')
    const [said] = en.ownerSettings.rs_prepay_min.split('{min}')
    expect(document.getElementById('rs-prepay-amount-description')?.textContent).toContain(said)
    await userEvent.type(field, 'x')
    await userEvent.tab()
    await waitFor(() =>
      expect(field.getAttribute('aria-describedby')).toBe(
        'rs-prepay-amount-problem rs-prepay-amount-description',
      ),
    )
  })

  it('names the line under the off-the-bill switch, where that switch is offered', () => {
    renderWithIntl(<Rows prepayment={{ on: true, amountMinor: 500, offBillOffered: true }} />)
    expect(screen.getByTestId('rs-off-bill').getAttribute('aria-describedby')).toBe(
      'rs-off-bill-description',
    )
    expect(document.getElementById('rs-off-bill-description')?.textContent).toBe(
      en.ownerSettings.rs_off_bill_d,
    )
  })
})
