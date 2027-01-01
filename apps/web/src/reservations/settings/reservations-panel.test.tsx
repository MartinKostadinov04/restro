// @vitest-environment jsdom
import { venuePath } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  addClosedDateAction,
  addWebsiteAction,
  removeClosedDateAction,
  removeWebsiteAction,
  saveOnlineBookingAction,
  saveOnlineGuestsAction,
  saveOnlinePrepaymentAction,
  savePrepaymentOffBillAction,
  saveReservationRulesAction,
} from '@/server/settings/reservations-actions'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'
import { ReservationsPanel } from './reservations-panel'
import { BOOKING_ADDRESS, makeReservationsView, mayAll, VENUE_ID } from './test-view'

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
vi.mock('@/server/settings/plan-actions', () => ({
  startPlanAction: vi.fn(),
  savePlanAction: vi.fn(),
  saveSpotAction: vi.fn(),
  removeSpotAction: vi.fn(),
  saveSpotKindAction: vi.fn(),
  removeSpotKindAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = VENUE_ID
const ADDRESS = BOOKING_ADDRESS

const view = makeReservationsView

const OK = { ok: true, details: {} } as const

beforeEach(() => {
  for (const action of [
    saveReservationRulesAction,
    addClosedDateAction,
    removeClosedDateAction,
    saveOnlineBookingAction,
    saveOnlineGuestsAction,
    saveOnlinePrepaymentAction,
    savePrepaymentOffBillAction,
    addWebsiteAction,
    removeWebsiteAction,
  ]) {
    vi.mocked(action).mockReset()
    vi.mocked(action).mockResolvedValue(OK)
  }
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('Settings › Reservations', () => {
  it('links to Hours in one line and shows no second copy of the working hours', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    const link = screen.getByTestId('rs-hours-link')
    expect(link.getAttribute('href')).toBe(`/venues/${VENUE}/ordering/settings`)
    expect(link.parentElement?.textContent).toBe("Your club's nights are set in Hours.")
  })

  it('links to Hours where they are shown: this Settings with Ordering off, nowhere with neither', () => {
    const { unmount } = renderWithIntl(
      <ReservationsPanel view={view({}, { hoursScreen: 'reservations-settings' })} />,
    )
    expect(screen.getByTestId('rs-hours-link').getAttribute('href')).toBe(
      `/venues/${VENUE}/reservations/settings`,
    )
    unmount()
    renderWithIntl(<ReservationsPanel view={view({}, { hoursScreen: null })} />)
    expect(screen.queryByTestId('rs-hours-link')).toBeNull()
    expect(screen.getByText("Your club's nights are set in Hours.")).toBeTruthy()
  })

  it('asks for Hours by name while Ordering’s Settings opens on Ordering (#1137)', () => {
    renderWithIntl(<ReservationsPanel view={view({}, { hoursQuery: { section: 'hours' } })} />)
    expect(screen.getByTestId('rs-hours-link').getAttribute('href')).toBe(
      `/venues/${VENUE}/ordering/settings?section=hours`,
    )
  })

  it('saves a switch at once with Undo that puts the old value back', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    await user.click(screen.getByRole('switch', { name: 'Phone required' }))
    await waitFor(() =>
      expect(saveReservationRulesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        phoneRequired: false,
      }),
    )
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(saveReservationRulesAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        phoneRequired: true,
      }),
    )
  })

  it('switches online booking at once, with Undo that sends the previous value (#577)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.getByText('Guests can ask for a table on your booking page')).toBeTruthy()
    // Off: nothing to copy yet; on at once, the address and the embed code show (#581).
    expect(screen.queryByTestId('rs-booking-address')).toBeNull()
    expect(screen.getByTestId('rs-embed-off').textContent).toBe(
      'The booking page is off. Turn on Online booking to get its address and embed code.',
    )
    await user.click(screen.getByRole('switch', { name: 'Online booking' }))
    await waitFor(() =>
      expect(saveOnlineBookingAction).toHaveBeenCalledWith({ venueId: VENUE, bookingPage: true }),
    )
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Online booking is on.')
    expect(screen.getByTestId('rs-booking-address').getAttribute('href')).toBe(ADDRESS)
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(saveOnlineBookingAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        bookingPage: false,
      }),
    )
  })

  it('shows online booking as text to a role that may not change it (#577)', () => {
    renderWithIntl(<ReservationsPanel view={view({ bookingPage: true }, { may: mayAll(false) })} />)
    expect(screen.queryByRole('switch', { name: 'Online booking' })).toBeNull()
    expect(screen.getByTestId('rs-booking-value').textContent).toBe('On')
  })

  it('offers the booking page address and its embed code, each with Copy, to a read-only role too (#581)', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderWithIntl(<ReservationsPanel view={view({ bookingPage: true }, { may: mayAll(false) })} />)
    const embed = screen.getByTestId('rs-embed')
    expect(within(embed).getByRole('heading', { name: 'Embed on your website' })).toBeTruthy()
    expect(screen.getByTestId('rs-booking-address').getAttribute('href')).toBe(ADDRESS)
    const code = screen.getByTestId('rs-embed-code').textContent
    expect(code).toBe(
      `<iframe src="${ADDRESS}" title="Book a table" width="100%" height="800" style="border:0" loading="lazy"></iframe>`,
    )

    await user.click(screen.getByRole('button', { name: 'Copy Booking page address' }))
    expect(writeText).toHaveBeenLastCalledWith(ADDRESS)
    expect(vi.mocked(toast.success)).toHaveBeenLastCalledWith('Copied', { id: 'rs-embed-copied' })

    await user.click(screen.getByRole('button', { name: 'Copy Embed code' }))
    expect(writeText).toHaveBeenLastCalledWith(code)
  })

  it('says under the code which sites may show the page, or that none may yet (#609)', () => {
    const { unmount } = renderWithIntl(<ReservationsPanel view={view({ bookingPage: true })} />)
    expect(screen.getByTestId('rs-embed-sites').textContent).toBe(
      'No website is allowed to show the booking page yet. Add your website above.',
    )
    unmount()
    renderWithIntl(
      <ReservationsPanel
        view={view({
          bookingPage: true,
          websites: ['https://club.example', 'https://www.club.example'],
        })}
      />,
    )
    expect(screen.getByTestId('rs-embed-sites').textContent).toBe(
      'Websites allowed to show the booking page: https://club.example and https://www.club.example.',
    )
  })

  it('says what to do when the browser does not copy (#581)', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderWithIntl(<ReservationsPanel view={view({ bookingPage: true })} />)
    await user.click(screen.getByRole('button', { name: 'Copy Embed code' }))
    expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(
      'This browser didn’t copy it. Select the text and copy it yourself.',
      { id: 'rs-embed-copied' },
    )
  })

  it('shows no address and no snippet without a full address: no organisation address, or no absolute origin (#581)', () => {
    renderWithIntl(
      <ReservationsPanel view={view({ bookingPage: true }, { bookingAddress: null })} />,
    )
    expect(screen.queryByTestId('rs-embed')).toBeNull()
  })

  it('names the consequence of editing a night that has passed, in one line', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(
      screen.getByText(
        'Whoever holds the right can then add, change or delete bookings of nights that are over.',
      ),
    ).toBeTruthy()
    expect(
      screen.getByRole('switch', { name: 'Allow editing a night that has passed' }),
    ).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Keep a private guest list' })).toBeTruthy()
  })

  it('returns a switch to its saved value when the save is refused, and says why', async () => {
    vi.mocked(saveReservationRulesAction).mockResolvedValue({
      ok: false,
      error: 'permission_denied',
    })
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    const phone = screen.getByRole('switch', { name: 'Phone required' })
    await user.click(phone)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe("You can't change that.")
    expect(phone.getAttribute('aria-checked')).toBe('true')
  })

  it('saves the hold time when the field is left, and rejects what is no minutes', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    const field = screen.getByLabelText('Hold a spot for')
    await user.clear(field)
    await user.type(field, '90')
    await user.tab()
    await waitFor(() =>
      expect(saveReservationRulesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        turnMinutes: 90,
      }),
    )
    await user.clear(field)
    await user.type(field, '0')
    await user.tab()
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Enter a whole number of minutes, from 1 to 1440.',
    )
    expect(saveReservationRulesAction).toHaveBeenCalledTimes(1)
  })

  it('asks for the hold time first when the venue has none, and keeps the other rules still', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({ saved: false, turnMinutes: null })} />)
    expect(screen.getByTestId('rs-hold-first').textContent).toBe(
      'Set how long a spot is held first. The other rules open after that.',
    )
    expect(screen.queryByRole('switch')).toBeNull()
    const field = screen.getByLabelText('Hold a spot for')
    await user.type(field, '120')
    await user.tab()
    await waitFor(() =>
      expect(saveReservationRulesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        turnMinutes: 120,
      }),
    )
    // The first value has nothing to go back to, so its toast carries no Undo.
    expect(vi.mocked(toast.success).mock.calls[0]?.[1]).not.toHaveProperty('action')
  })

  it('says the hold time comes first to somebody whose own part waits for it', () => {
    const may = { ...mayAll(false), closed: true }
    renderWithIntl(<ReservationsPanel view={view({ saved: false, turnMinutes: null }, { may })} />)
    expect(screen.getByTestId('rs-hold-first')).toBeTruthy()
  })

  it('does not say it to somebody who can change nothing', () => {
    const may = mayAll(false)
    renderWithIntl(<ReservationsPanel view={view({ saved: false, turnMinutes: null }, { may })} />)
    expect(screen.queryByTestId('rs-hold-first')).toBeNull()
  })
})

describe('what guests may do, and bookings that confirm themselves (#580)', () => {
  const DRAWN = { bookingOffer: { spots: true, areas: true } }

  it('keeps the Area and spot choices off until a plan is drawn, linking to the editor', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.getByRole('group', { name: 'What guests may do' })).toBeTruthy()
    const night = screen.getByRole('radio', { name: 'Ask for a night' }) as HTMLInputElement
    expect(night.checked).toBe(true)
    for (const name of [/Choose an area/, /Pick their own spot/]) {
      expect((screen.getByRole('radio', { name }) as HTMLInputElement).disabled).toBe(true)
    }
    const link = screen.getByTestId('rs-guests-spot-plan')
    expect(link.textContent).toBe('Draw your plan first')
    expect(link.getAttribute('href')).toBe('#rs-plan')
    expect(document.getElementById('rs-plan')).not.toBeNull()
  })

  it('says why the Area choice is off when no visible Area holds a spot', () => {
    renderWithIntl(
      <ReservationsPanel view={view({ bookingOffer: { spots: true, areas: false } })} />,
    )
    expect(
      (screen.getByRole('radio', { name: /Choose an area/ }) as HTMLInputElement).disabled,
    ).toBe(true)
    expect(screen.getByText('Link a spot to a table in an area first')).toBeTruthy()
    expect(
      (screen.getByRole('radio', { name: /Pick their own spot/ }) as HTMLInputElement).disabled,
    ).toBe(false)
  })

  it('saves a choice at once, with Undo that sends the previous one', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view(DRAWN)} />)
    await user.click(screen.getByRole('radio', { name: 'Pick their own spot' }))
    await waitFor(() =>
      expect(saveOnlineGuestsAction).toHaveBeenCalledWith({ venueId: VENUE, guestMay: 'spot' }),
    )
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Guests pick their own spot.')
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(saveOnlineGuestsAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        guestMay: 'night',
        autoConfirm: false,
      }),
    )
  })

  it('keeps the switch off, with its one line, unless guests pick their own spot', async () => {
    const user = userEvent.setup()
    const { unmount } = renderWithIntl(<ReservationsPanel view={view(DRAWN)} />)
    const off = screen.getByRole('switch', { name: 'Confirm bookings by themselves' })
    expect((off as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('rs-auto-why').textContent).toBe(
      'Only where the guest picked their own spot, so a spot is never booked twice.',
    )
    unmount()
    renderWithIntl(<ReservationsPanel view={view({ ...DRAWN, guestMay: 'spot' })} />)
    expect(screen.queryByTestId('rs-auto-why')).toBeNull()
    await user.click(screen.getByRole('switch', { name: 'Confirm bookings by themselves' }))
    await waitFor(() =>
      expect(saveOnlineGuestsAction).toHaveBeenCalledWith({ venueId: VENUE, autoConfirm: true }),
    )
  })

  it('words a refusal of the command in the screen words', async () => {
    const user = userEvent.setup()
    vi.mocked(saveOnlineGuestsAction).mockResolvedValue({ ok: false, error: 'plan_missing' })
    renderWithIntl(<ReservationsPanel view={view(DRAWN)} />)
    await user.click(screen.getByRole('radio', { name: 'Choose an area' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe('Draw your plan first')
    expect(
      (screen.getByRole('radio', { name: 'Ask for a night' }) as HTMLInputElement).checked,
    ).toBe(true)
  })

  it('shows both values as text to a role that may not change them', () => {
    renderWithIntl(
      <ReservationsPanel
        view={view({ ...DRAWN, guestMay: 'spot', autoConfirm: true }, { may: mayAll(false) })}
      />,
    )
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.getByTestId('rs-guests-value').textContent).toBe('Pick their own spot')
    expect(screen.getByTestId('rs-auto-value').textContent).toBe('On')
  })

  it('fits the longest Bulgarian line in words that wrap', () => {
    renderWithIntl(<ReservationsPanel view={view({ ...DRAWN, guestMay: 'spot' })} />, {
      locale: 'bg',
    })
    const line = screen.getByText('Потвърждавай сама резервациите, в които гостът е избрал място')
    expect(line.className).toContain('break-words')
  })
})

describe("a booking's prepayment (#582)", () => {
  const ALLOWED = { allowed: true, payingOn: true, currency: 'EUR', minimumMinor: 50 } as const

  it('is not there at all where the platform does not allow prepayments', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.queryByTestId('rs-prepay')).toBeNull()
  })

  it('leads to Paying in one line, with no switch, until Paying is set up', () => {
    renderWithIntl(
      <ReservationsPanel view={view({}, { prepayment: { ...ALLOWED, payingOn: false } })} />,
    )
    expect(screen.queryByTestId('rs-prepay-on')).toBeNull()
    const link = within(screen.getByTestId('rs-prepay-paying')).getByRole('link')
    expect(link.textContent).toBe('Set up Paying first')
    expect(link.getAttribute('href')).toBe(
      venuePath(VENUE, 'ordering-settings', { section: 'paying' }),
    )
  })

  it('says beside the switch that online prepayments may need declaring, with no company details (#585)', () => {
    renderWithIntl(
      <ReservationsPanel view={view({}, { prepayment: ALLOWED, bookingAddress: null })} />,
    )
    const line = screen.getByTestId('rs-prepay-filing')
    expect(line.textContent).toBe(
      'Taking prepayments online may need to be declared to the tax agency.',
    )
    expect(line.textContent).not.toMatch(/Restro|EIK|ЕИК|VAT|ДДС/)
  })

  it('names the venue’s booking page link in the filing line where the page has an address (#585)', () => {
    renderWithIntl(
      <ReservationsPanel view={view({}, { prepayment: ALLOWED, bookingAddress: ADDRESS })} />,
    )
    const line = screen.getByTestId('rs-prepay-filing')
    expect(line.textContent).toBe(
      `Taking prepayments online may need to be declared to the tax agency. Your booking page: ${ADDRESS}`,
    )
    expect(screen.getByTestId('rs-prepay-filing-page').getAttribute('href')).toBe(ADDRESS)
  })

  it('asks for the amount first, and refuses one below the smallest the account takes, naming it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({}, { prepayment: ALLOWED })} />)
    await user.click(screen.getByTestId('rs-prepay-on'))
    expect(await screen.findByText('Set the amount first.')).toBeTruthy()
    await user.type(screen.getByTestId('rs-prepay-amount'), '0.40')
    await user.tab()
    await waitFor(() =>
      expect(screen.getAllByRole('alert').map((line) => line.textContent)).toContainEqual(
        expect.stringMatching(/The smallest amount your payment account takes is .*0[.,]50/),
      ),
    )
    expect(saveOnlinePrepaymentAction).not.toHaveBeenCalled()
  })

  it('switches it on with the amount it shows, in one write with Undo', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({}, { prepayment: ALLOWED })} />)
    // Off, the amount is a draft: leaving the field saves nothing.
    await user.type(screen.getByTestId('rs-prepay-amount'), '20{Enter}')
    expect(saveOnlinePrepaymentAction).not.toHaveBeenCalled()
    await user.click(screen.getByTestId('rs-prepay-on'))
    await waitFor(() =>
      expect(saveOnlinePrepaymentAction).toHaveBeenCalledWith({
        venueId: VENUE,
        prepayment: true,
        prepaymentMinor: 2000,
      }),
    )
    expect(saveOnlinePrepaymentAction).toHaveBeenCalledTimes(1)
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(saveOnlinePrepaymentAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        prepayment: false,
      }),
    )
  })

  it('saves a new amount on its own once the switch is on', async () => {
    const user = userEvent.setup()
    renderWithIntl(
      <ReservationsPanel
        view={view(
          {
            prepayment: {
              on: true,
              amountMinor: 2000,
              wording: {},
              refundWording: {},
              offBill: false,
              offBillOffered: false,
            },
          },
          { prepayment: ALLOWED },
        )}
      />,
    )
    const field = screen.getByTestId('rs-prepay-amount')
    await user.clear(field)
    await user.type(field, '25.50{Enter}')
    await waitFor(() =>
      expect(saveOnlinePrepaymentAction).toHaveBeenCalledWith({
        venueId: VENUE,
        prepaymentMinor: 2550,
      }),
    )
  })

  it('saves each language of the wording when its field is left', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({}, { prepayment: ALLOWED })} />)
    await user.type(screen.getByTestId('rs-refundWording-bg'), 'Връщаме сумата до 24 часа.')
    await user.tab()
    await waitFor(() =>
      expect(saveOnlinePrepaymentAction).toHaveBeenCalledWith({
        venueId: VENUE,
        refundWording: { language: 'bg', text: 'Връщаме сумата до 24 часа.' },
      }),
    )
  })

  it('shows the values as text to a role that may not change them', () => {
    renderWithIntl(
      <ReservationsPanel
        view={view(
          {
            prepayment: {
              on: true,
              amountMinor: 2000,
              wording: { en: 'A prepayment of 20 is held.' },
              refundWording: {},
              offBill: false,
              offBillOffered: false,
            },
          },
          { may: mayAll(false), prepayment: ALLOWED },
        )}
      />,
    )
    expect(screen.queryByTestId('rs-prepay-on')).toBeNull()
    expect(screen.getByTestId('rs-prepay-value').textContent).toBe('On')
    expect(screen.getByTestId('rs-prepay-amount-value').textContent).toMatch(/20[.,]00/)
    expect(screen.getByTestId('rs-prepaymentWording').textContent).toContain(
      'A prepayment of 20 is held.',
    )
  })
})

describe('the prepayment taken off the bill (D181, #682)', () => {
  const ALLOWED = { allowed: true, payingOn: true, currency: 'EUR', minimumMinor: 50 } as const
  const PREPAID = {
    on: true,
    amountMinor: 2000,
    wording: {},
    refundWording: {},
    offBill: false,
    offBillOffered: true,
  } as const

  it('is offered only while the prepayment is on and a POS of the venue can take it off', () => {
    const { unmount } = renderWithIntl(
      <ReservationsPanel view={view({ prepayment: PREPAID }, { prepayment: ALLOWED })} />,
    )
    expect(
      screen.getByText('Take the prepayment off the bill when guests pay in the app'),
    ).toBeTruthy()
    expect(
      (screen.getByTestId('rs-off-bill') as HTMLButtonElement).getAttribute('aria-checked'),
    ).toBe('false')
    unmount()
    for (const [prepayment, terms] of [
      [{ ...PREPAID, on: false }, ALLOWED],
      [{ ...PREPAID, offBillOffered: false }, ALLOWED],
      [PREPAID, { ...ALLOWED, payingOn: false }],
    ] as const) {
      const again = renderWithIntl(
        <ReservationsPanel view={view({ prepayment }, { prepayment: terms })} />,
      )
      expect(screen.queryByTestId('rs-off-bill')).toBeNull()
      again.unmount()
    }
  })

  it('switches it on at once, with Undo that sends the previous value', async () => {
    const user = userEvent.setup()
    renderWithIntl(
      <ReservationsPanel view={view({ prepayment: PREPAID }, { prepayment: ALLOWED })} />,
    )
    await user.click(screen.getByTestId('rs-off-bill'))
    await waitFor(() =>
      expect(savePrepaymentOffBillAction).toHaveBeenCalledWith({ venueId: VENUE, on: true }),
    )
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(savePrepaymentOffBillAction).toHaveBeenLastCalledWith({ venueId: VENUE, on: false }),
    )
  })

  it('names a POS that cannot take it off, and puts the switch back', async () => {
    vi.mocked(savePrepaymentOffBillAction).mockResolvedValue({ ok: false, error: 'not_supported' })
    const user = userEvent.setup()
    renderWithIntl(
      <ReservationsPanel view={view({ prepayment: PREPAID }, { prepayment: ALLOWED })} />,
    )
    await user.click(screen.getByTestId('rs-off-bill'))
    await waitFor(() =>
      expect(vi.mocked(toast.error).mock.calls.flat()).toContainEqual(
        "Your POS can't take a prepayment off the bill.",
      ),
    )
    expect(screen.getByTestId('rs-off-bill').getAttribute('aria-checked')).toBe('false')
  })

  it('shows the value as text to a role without the right', () => {
    renderWithIntl(
      <ReservationsPanel
        view={view(
          { prepayment: { ...PREPAID, offBill: true } },
          { may: mayAll(false), prepayment: ALLOWED },
        )}
      />,
    )
    expect(screen.getByTestId('rs-off-bill-value').textContent).toBe('On')
  })
})

describe('closed dates', () => {
  it('invites the first one when there are none', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    const empty = screen.getByTestId('rs-closed-empty')
    expect(empty.textContent).toContain('Add the nights your club is closed')
    expect(within(empty).getByRole('button', { name: 'Add a closed date' })).toBeTruthy()
  })

  it('adds a night through the one-field dialog, with Undo that removes it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    await user.click(screen.getByTestId('rs-closed-add'))
    await user.type(screen.getByLabelText('Night'), '2026-12-24')
    await user.click(screen.getByTestId('rs-closed-confirm'))
    await waitFor(() =>
      expect(addClosedDateAction).toHaveBeenCalledWith({ venueId: VENUE, date: '2026-12-24' }),
    )
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(removeClosedDateAction).toHaveBeenCalledWith({ venueId: VENUE, date: '2026-12-24' }),
    )
  })

  it('does not offer a night that is already closed, so Undo never opens the wrong one', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({ closedDates: ['2026-12-24'] })} />)
    await user.click(screen.getByTestId('rs-closed-add'))
    await user.type(screen.getByLabelText('Night'), '2026-12-24')
    await user.click(screen.getByTestId('rs-closed-confirm'))
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toBe(
      'That night is already on the list.',
    )
    expect(addClosedDateAction).not.toHaveBeenCalled()
  })

  it('lists a season newest first and removes one in a tap, with Undo that adds it back', async () => {
    const user = userEvent.setup()
    const dates = ['2027-01-09', '2026-12-31', '2026-12-24']
    renderWithIntl(<ReservationsPanel view={view({ closedDates: dates })} />)
    const rows = screen.getAllByTestId('rs-closed-row')
    expect(rows.map((row) => row.getAttribute('data-date'))).toEqual(dates)
    await user.click(within(rows[1] as HTMLElement).getByTestId('rs-closed-remove'))
    await waitFor(() =>
      expect(removeClosedDateAction).toHaveBeenCalledWith({ venueId: VENUE, date: '2026-12-31' }),
    )
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(addClosedDateAction).toHaveBeenCalledWith({ venueId: VENUE, date: '2026-12-31' }),
    )
  })
})

describe("the club's own website (#609)", () => {
  it('invites the first one when there are none', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    const block = screen.getByTestId('rs-web')
    expect(within(block).getByRole('heading', { name: 'Your websites' })).toBeTruthy()
    const empty = screen.getByTestId('rs-web-empty')
    expect(empty.textContent).toContain('Add your website so it can show the booking page')
    expect(within(empty).getByRole('button', { name: 'Add a website' })).toBeTruthy()
  })

  it('adds a site through the one-field dialog as its origin, with Undo that removes it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view()} />)
    await user.click(screen.getByTestId('rs-web-add'))
    await user.type(screen.getByLabelText('Website address'), 'HTTPS://Club.Example/')
    await user.click(screen.getByTestId('rs-web-confirm'))
    await waitFor(() =>
      expect(addWebsiteAction).toHaveBeenCalledWith({
        venueId: VENUE,
        origin: 'https://club.example',
      }),
    )
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Website added')
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(removeWebsiteAction).toHaveBeenCalledWith({
        venueId: VENUE,
        origin: 'https://club.example',
      }),
    )
  })

  it.each(['http://club.example', 'https://club.example/book', 'club.example'])(
    'refuses %s in a line that names the fix, and sends nothing',
    async (address) => {
      const user = userEvent.setup()
      renderWithIntl(<ReservationsPanel view={view()} />)
      await user.click(screen.getByTestId('rs-web-add'))
      await user.type(screen.getByLabelText('Website address'), address)
      await user.click(screen.getByTestId('rs-web-confirm'))
      expect((await screen.findAllByRole('alert'))[0]?.textContent).toBe(
        'Enter only the main address, like https://club.bg: it starts with https:// and has nothing after it.',
      )
      expect(addWebsiteAction).not.toHaveBeenCalled()
    },
  )

  it('does not add a site already listed, so Undo never removes it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<ReservationsPanel view={view({ websites: ['https://club.example'] })} />)
    await user.click(screen.getByTestId('rs-web-add'))
    await user.type(screen.getByLabelText('Website address'), 'https://club.example')
    await user.click(screen.getByTestId('rs-web-confirm'))
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toBe(
      'That website is already on the list.',
    )
    expect(addWebsiteAction).not.toHaveBeenCalled()
  })

  it('removes a site in a tap, with Undo that adds it back', async () => {
    const user = userEvent.setup()
    const websites = ['https://club.example', 'https://www.club.example']
    renderWithIntl(<ReservationsPanel view={view({ websites })} />)
    const rows = screen.getAllByTestId('rs-web-row')
    expect(rows.map((row) => row.getAttribute('data-origin'))).toEqual(websites)
    await user.click(screen.getByRole('button', { name: 'Remove https://www.club.example' }))
    await waitFor(() =>
      expect(removeWebsiteAction).toHaveBeenCalledWith({
        venueId: VENUE,
        origin: 'https://www.club.example',
      }),
    )
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Website removed')
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(addWebsiteAction).toHaveBeenCalledWith({
        venueId: VENUE,
        origin: 'https://www.club.example',
      }),
    )
  })

  it('offers no fourth: three is the most, and the block says so', () => {
    const websites = ['https://a.example', 'https://b.example', 'https://c.example']
    renderWithIntl(<ReservationsPanel view={view({ websites })} />)
    expect(screen.queryByTestId('rs-web-add')).toBeNull()
    expect(screen.getByTestId('rs-web-full').textContent).toBe(
      "That's three websites, the most a venue can add. Remove one to add another.",
    )
  })

  it('shows a read-only role the list without controls', () => {
    renderWithIntl(
      <ReservationsPanel
        view={view({ websites: ['https://club.example'] }, { may: mayAll(false) })}
      />,
    )
    expect(screen.getByTestId('rs-web-row').textContent).toBe('https://club.example')
    expect(screen.queryByTestId('rs-web-add')).toBeNull()
    expect(screen.queryByTestId('rs-web-remove')).toBeNull()
  })
})

describe('the floor plan', () => {
  // The editor's own behaviour is `plan-editor/plan-card.test.tsx`'s; here, only that it is the
  // section's last card and the old seats list is gone (#397).
  it('shows the plan card in place of the seats list', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.getByTestId('pe-card')).toBeTruthy()
    expect(screen.getByTestId('pe-start')).toBeTruthy()
    expect(screen.queryByTestId('rs-seats')).toBeNull()
  })
})

describe('a role without the right', () => {
  it('reads the same values as text, with no control and one line saying who may change them', () => {
    renderWithIntl(
      <ReservationsPanel
        view={view(
          {
            editPastNights: true,
            closedDates: ['2026-12-24'],
          },
          { may: mayAll(false) },
        )}
      />,
    )
    expect(screen.getByTestId('settings-readonly').textContent).toBe(
      "Your role doesn't include changing these. Ask someone whose role does.",
    )
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByTestId('rs-closed-add')).toBeNull()
    expect(screen.queryByTestId('rs-closed-remove')).toBeNull()
    expect(screen.getByTestId('rs-hold-value').textContent).toBe('120 min')
    expect(screen.getByTestId('rs-past-value').textContent).toBe('On')
    expect(screen.queryByTestId('pe-start')).toBeNull()
    expect(screen.getByTestId('pe-empty').textContent).toContain(
      'Someone who may change the reservation settings draws it here.',
    )
  })
})

// **Each control names its own description (#997).** `SettingRow` gives the line under a label the
// id `${htmlFor}-description`; only the control can name it, since `aria-describedby` belongs on the
// control and not on the text. So a screen reader reads what the setting does with the field rather
// than its label alone. The opt-in stays per row: a row whose description only repeated its label
// would add noise instead of information.
describe('a control names the line under its label (#997)', () => {
  it('links the two rule switches to their descriptions', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.getByTestId('rs-past').getAttribute('aria-describedby')).toBe(
      'rs-past-description',
    )
    expect(document.getElementById('rs-past-description')?.textContent).toBe(
      en.ownerSettings.rs_past_d,
    )
    expect(screen.getByTestId('rs-private').getAttribute('aria-describedby')).toBe(
      'rs-private-description',
    )
    expect(document.getElementById('rs-private-description')?.textContent).toBe(
      en.ownerSettings.rs_private_d,
    )
  })

  // What went wrong first, then what the setting does: a refusal is no use read after the
  // explanation of a field the person has just failed to fill.
  it('reads the hold time’s problem before its description, and the description alone without one', async () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    const field = screen.getByTestId('rs-hold')
    expect(field.getAttribute('aria-describedby')).toBe('rs-hold-description')
    expect(document.getElementById('rs-hold-description')?.textContent).toBe(
      en.ownerSettings.rs_hold_d,
    )
    await userEvent.clear(field)
    await userEvent.type(field, '0')
    await userEvent.tab()
    await waitFor(() =>
      expect(field.getAttribute('aria-describedby')).toBe('rs-hold-problem rs-hold-description'),
    )
  })

  // And a row with no description names nothing: there is no paragraph to point at.
  it('leaves the phone switch undescribed, since its row has no description', () => {
    renderWithIntl(<ReservationsPanel view={view()} />)
    expect(screen.getByTestId('rs-phone').getAttribute('aria-describedby')).toBeNull()
    expect(document.getElementById('rs-phone-description')).toBeNull()
  })
})

describe('Settings › Reservations for somebody who holds one permission of it (D212)', () => {
  const drawn = (may: Partial<ReturnType<typeof mayAll>>) => {
    renderWithIntl(<ReservationsPanel view={view({}, { may: { ...mayAll(false), ...may } })} />)
    return {
      rules: ['rs-phone', 'rs-past', 'rs-private'].filter((id) => screen.queryByTestId(id) !== null)
        .length,
      switches: screen.queryAllByRole('switch').length,
      readOnly: screen.queryByTestId('settings-readonly') !== null,
    }
  }

  it('offers only the rules to who changes the rules', () => {
    expect(drawn({ rules: true })).toEqual({ rules: 3, switches: 3, readOnly: false })
  })

  it('offers no rule to who only closes dates, and no read-only line', () => {
    expect(drawn({ closed: true })).toEqual({ rules: 0, switches: 0, readOnly: false })
  })

  it('says it is read only to who may change none of it', () => {
    expect(drawn({})).toEqual({ rules: 0, switches: 0, readOnly: true })
  })
})
