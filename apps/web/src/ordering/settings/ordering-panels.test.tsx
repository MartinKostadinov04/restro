// @vitest-environment jsdom
import { DEFAULT_ORDERING_SETTINGS, type LegalDetails, type OrderingSettings } from '@restro/core'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createTranslator } from 'next-intl'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { saveHoursAction, saveOrderingAction } from '@/server/settings/ordering-actions'
import type { OrderingView } from '@/server/settings/ordering-view'
import { saveLegalDetailsAction } from '@/server/settings/paying-actions'
import { hoursProblemOf, isNextMorning, nearestOpenDay, noNightOpen } from '@/service/hours'
import { MESSAGES, renderWithIntl } from '@/test-utils'
import { HoursPanel } from './hours-panel'
import { OrderingPanel } from './ordering-panel'

vi.mock('@/server/settings/ordering-actions', () => ({
  saveHoursAction: vi.fn(),
  saveOrderingAction: vi.fn(),
}))
vi.mock('@/server/settings/paying-actions', () => ({ saveLegalDetailsAction: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0000000000000000000001'
const THU = { opens: '23:00', lastOrders: '04:30', closes: '05:00' }

function view(
  overrides: Partial<OrderingSettings> = {},
  more: Partial<OrderingView> = {},
): OrderingView {
  return {
    venueId: VENUE,
    settings: { ...DEFAULT_ORDERING_SETTINGS, ...overrides },
    dayEndsAt: '07:00',
    timezone: 'Europe/Sofia',
    currency: 'EUR',
    canChange: true,
    hasPos: true,
    tillLabel: 'barsy',
    openNow: false,
    spotSetAt: null,
    email: 'owner@example.com',
    privacyNotice: true,
    orderingOn: false,
    orderingModule: true,
    legal: null,
    canEditLegal: true,
    ...more,
  }
}

const OK = { ok: true, details: {} } as const

beforeEach(() => {
  vi.mocked(saveOrderingAction).mockReset()
  vi.mocked(saveOrderingAction).mockResolvedValue(OK)
  vi.mocked(saveHoursAction).mockReset()
  vi.mocked(saveHoursAction).mockResolvedValue(OK)
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('the hours helpers', () => {
  it('words what serviceHoursProblem says, under the right field', () => {
    expect(hoursProblemOf(THU, '07:00:00')).toBeNull()
    expect(hoursProblemOf({ ...THU, lastOrders: '22:00' }, '07:00')).toEqual({
      field: 'lastOrders',
      key: 'st_err_last',
    })
    expect(hoursProblemOf({ ...THU, closes: '03:00' }, '07:00')).toEqual({
      field: 'closes',
      key: 'st_err_close',
    })
    expect(hoursProblemOf({ ...THU, closes: '07:00' }, '07:00')).toEqual({
      field: 'closes',
      key: 'st_err_dayend',
    })
    expect(
      hoursProblemOf({ opens: '23:00', lastOrders: '06:50', closes: '06:55' }, '07:00'),
    ).toEqual({ field: 'lastOrders', key: 'st_err_15' })
  })

  it('knows a time after midnight and the nearest open day', () => {
    expect(isNextMorning('04:30', '23:00')).toBe(true)
    expect(isNextMorning('23:30', '23:00')).toBe(false)
    const hours = { ...DEFAULT_ORDERING_SETTINGS.serviceHours, thu: THU }
    expect(noNightOpen(DEFAULT_ORDERING_SETTINGS.serviceHours)).toBe(true)
    expect(noNightOpen(hours)).toBe(false)
    expect(nearestOpenDay(hours, 'fri')).toEqual(THU)
    expect(nearestOpenDay(DEFAULT_ORDERING_SETTINGS.serviceHours, 'fri')).toBeNull()
  })
})

describe('Settings › Hours', () => {
  it('says phones cannot order while no night is open', () => {
    renderWithIntl(<HoursPanel view={view()} />)
    expect(screen.getByTestId('hours-none').textContent).toBe(
      "Phones can't order until you open at least one night, except at a table staff open anyway in Tonight.",
    )
    expect(within(screen.getByTestId('hours-days')).getAllByText('Closed')).toHaveLength(7)
  })

  it('opens a night through the dialog and saves only the hours', async () => {
    const user = userEvent.setup()
    renderWithIntl(<HoursPanel view={view()} />)
    await user.click(screen.getByRole('switch', { name: 'Thursday' }))
    await user.type(screen.getByLabelText('Opens'), '23:00')
    await user.type(screen.getByLabelText('Last orders'), '04:30')
    await user.type(screen.getByLabelText('Closes'), '05:00')
    await user.click(screen.getByRole('checkbox', { name: 'Fri' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveHoursAction).toHaveBeenCalledTimes(1))
    const sent = vi.mocked(saveHoursAction).mock.calls[0]?.[0] as {
      changes: { serviceHours: Record<string, unknown> }
    }
    expect(sent.changes.serviceHours.thu).toEqual(THU)
    expect(sent.changes.serviceHours.fri).toEqual(THU)
    expect(sent.changes.serviceHours.sat).toBeNull()
  })

  it('shows the problem under its field and keeps the dialog, saving nothing', async () => {
    const user = userEvent.setup()
    renderWithIntl(<HoursPanel view={view()} />)
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await user.type(screen.getByLabelText('Opens'), '23:00')
    await user.type(screen.getByLabelText('Last orders'), '06:50')
    await user.type(screen.getByLabelText('Closes'), '06:55')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findAllByRole('alert'))[0]?.textContent).toBe(
      'Last orders must be at least 15 minutes before the night ends (07:00).',
    )
    expect(saveHoursAction).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('closes a night at once, with Undo that puts the hours back', async () => {
    const user = userEvent.setup()
    const settings = { serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: THU } }
    renderWithIntl(<HoursPanel view={view(settings)} />)
    expect(
      screen.getByText('23:00 – 05:00 (next morning) · last orders 04:30 (next morning)'),
    ).toBeTruthy()
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await waitFor(() =>
      expect(saveHoursAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: {
          serviceHours: { ...settings.serviceHours, fri: null },
          closedDayHours: { fri: THU },
        },
      }),
    )
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
      action: { onClick: () => void }
    }
    options.action.onClick()
    await waitFor(() =>
      expect(saveHoursAction).toHaveBeenLastCalledWith({
        venueId: VENUE,
        changes: { serviceHours: settings.serviceHours },
      }),
    )
  })

  it('brings a closed day’s times back when it is switched on again, with no dialog (RR-58)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<HoursPanel view={view({ closedDayHours: { fri: THU } })} />)
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await waitFor(() =>
      expect(saveHoursAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: { serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: THU } },
      }),
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens the dialog on kept times the service day has moved past, with them in it', async () => {
    const user = userEvent.setup()
    renderWithIntl(
      <HoursPanel view={view({ closedDayHours: { fri: THU } }, { dayEndsAt: '04:00' })} />,
    )
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await screen.findByRole('dialog')
    expect(saveHoursAction).not.toHaveBeenCalled()
  })

  it('keeps the dialog and what was typed when the connection is down (RR-76)', async () => {
    const user = userEvent.setup()
    vi.mocked(saveHoursAction).mockRejectedValue(new TypeError('Failed to fetch'))
    const settings = { serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, thu: THU } }
    renderWithIntl(<HoursPanel view={view(settings)} />)
    await user.click(screen.getByRole('button', { name: 'Thursday: Change' }))
    const dialog = await screen.findByRole('dialog')
    const saveButton = within(dialog).getByRole('button', { name: 'Save' })
    await user.click(saveButton)
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(vi.mocked(toast.error).mock.calls[0]).toEqual([
      "Couldn't save. Check the connection and try again.",
      { duration: Number.POSITIVE_INFINITY, closeButton: true },
    ])
    // The screen is still there, the dialog with it; nothing says it was saved.
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('gives a refused save’s toast a close button (RR-58)', async () => {
    const user = userEvent.setup()
    vi.mocked(saveHoursAction).mockResolvedValue({ ok: false, error: 'permission_denied' })
    renderWithIntl(<HoursPanel view={view({ closedDayHours: { fri: THU } })} />)
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(vi.mocked(toast.error).mock.calls[0]?.[1]).toEqual({
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
    })
  })

  it('says "Applies from now." when a night is open and its hours change', async () => {
    const user = userEvent.setup()
    const settings = { serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: THU } }
    renderWithIntl(<HoursPanel view={view(settings, { openNow: true })} />)
    await user.click(screen.getByRole('switch', { name: 'Friday' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    expect(vi.mocked(toast.success).mock.calls[0]?.[0]).toBe('Saved Applies from now.')
  })

  it('shows the pre-opening check only for a venue with a POS', () => {
    const { unmount } = renderWithIntl(<HoursPanel view={view()} />)
    expect(screen.getByTestId('hours-preopen').textContent).toBe(
      'From 2 h before opening Restro checks the connection to barsy every 10 min; if it still fails 30 min before opening, you get an alert.',
    )
    unmount()
    renderWithIntl(<HoursPanel view={view({}, { hasPos: false })} />)
    expect(screen.queryByTestId('hours-preopen')).toBeNull()
  })

  it('offers none of Ordering’s parts while the Ordering module is off (D155, #461)', () => {
    const { unmount } = renderWithIntl(<HoursPanel view={view({}, { orderingModule: false })} />)
    expect(screen.queryByTestId('hours-preopen')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Before opening' })).toBeNull()
    expect(screen.getByText(/^When the venue is open\./)).toBeTruthy()
    expect(screen.queryByText(/order from their phones/)).toBeNull()
    expect(screen.getByTestId('hours-none').textContent).toBe('No night is open yet.')
    // The days themselves stay: Reservations reads the hours and the closed nights.
    expect(screen.getByRole('switch', { name: 'Thursday' })).toBeTruthy()
    unmount()
    renderWithIntl(<HoursPanel view={view({}, { orderingModule: false })} />, { locale: 'bg' })
    expect(screen.getByTestId('hours-none').textContent).toBe('Още няма отворена вечер.')
    expect(screen.getByText(/^Кога заведението е отворено\./)).toBeTruthy()
  })

  it('shows read-only values with one line and no controls for a role without the right', () => {
    const settings = { serviceHours: { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: THU } }
    renderWithIntl(<HoursPanel view={view(settings, { canChange: false })} />)
    expect(screen.getByTestId('settings-readonly').textContent).toBe(
      "Your role doesn't include changing these. Ask someone whose role does.",
    )
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: /Change/ })).toBeNull()
  })

  it('writes the same in Bulgarian', () => {
    renderWithIntl(<HoursPanel view={view()} />, { locale: 'bg' })
    expect(screen.getByRole('heading', { name: 'Работно време' })).toBeTruthy()
    expect(screen.getByTestId('hours-none').textContent).toBe(
      'Телефоните не могат да поръчват, докато не отворите поне една вечер, освен на маса, която персоналът все пак отвори в „Тази вечер“.',
    )
  })
})

describe('Settings › Ordering', () => {
  it('shows D118’s defaults and the unset spot with its warning and one primary action', () => {
    renderWithIntl(<OrderingPanel view={view()} />)
    expect(screen.getByTestId('ord-cap-value').textContent).toBe('€150.00')
    expect(screen.getByTestId('ord-spot-unset').textContent).toContain(
      "Set the venue's spot, or nobody can order",
    )
    expect(screen.getByRole('button', { name: "I'm at the venue – use this spot" })).toBeTruthy()
  })

  it('shows no spot warning while the location check is off', () => {
    renderWithIntl(<OrderingPanel view={view({ locationCheck: false })} />)
    expect(screen.queryByTestId('ord-spot-unset')).toBeNull()
  })

  it('changes the cap in place: Enter saves through the money module, Escape cancels', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Change the largest order' }))
    const input = screen.getByLabelText('Largest order on the bill without paying first')
    await user.clear(input)
    await user.type(input, '200,50{Enter}')
    await waitFor(() =>
      expect(saveOrderingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: { capMinor: 20_050 },
      }),
    )
    vi.mocked(saveOrderingAction).mockClear()
    // The save is still pending and the pencil disabled until it answers; a click before that does
    // nothing, and the label then finds the cap's switch, which the typing would flip.
    const pencil = screen.getByRole('button', { name: 'Change the largest order' })
    await waitFor(() => expect(pencil.hasAttribute('disabled')).toBe(false))
    await user.click(pencil)
    await user.type(
      screen.getByLabelText('Largest order on the bill without paying first'),
      '9{Escape}',
    )
    expect(saveOrderingAction).not.toHaveBeenCalled()
  })

  it('saves a changed cap when the field is left, once; an unchanged one just closes (RR-58)', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Change the largest order' }))
    await user.tab()
    expect(saveOrderingAction).not.toHaveBeenCalled()
    // The cap's field closed (the legal details' fields below stay).
    expect(
      screen.queryByRole('textbox', { name: 'Largest order on the bill without paying first' }),
    ).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Change the largest order' }))
    const input = screen.getByLabelText('Largest order on the bill without paying first')
    await user.clear(input)
    await user.type(input, '75')
    await user.tab()
    await waitFor(() => expect(saveOrderingAction).toHaveBeenCalledTimes(1))
    expect(saveOrderingAction).toHaveBeenCalledWith({
      venueId: VENUE,
      changes: { capMinor: 7_500 },
    })
  })

  it('keeps what was typed when the field is left with no amount in it', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Change the largest order' }))
    const input = screen.getByLabelText('Largest order on the bill without paying first')
    await user.clear(input)
    await user.type(input, 'lots')
    await user.tab()
    expect(saveOrderingAction).not.toHaveBeenCalled()
    expect(
      (screen.getByLabelText('Largest order on the bill without paying first') as HTMLInputElement)
        .value,
    ).toBe('lots')
    expect(screen.getByRole('alert').textContent).toContain('Enter an amount')
  })

  it('has no switch for tables a waiter has opened: nothing read it (RR-35)', () => {
    renderWithIntl(<OrderingPanel view={view()} />)
    expect(screen.queryByText('Only at tables a waiter has opened')).toBeNull()
  })

  it('refuses a cap that is not an amount', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view()} />)
    await user.click(screen.getByRole('button', { name: 'Change the largest order' }))
    const input = screen.getByLabelText('Largest order on the bill without paying first')
    await user.clear(input)
    await user.type(input, 'lots{Enter}')
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Enter an amount above zero and up to €10,000.00.',
    )
    expect(saveOrderingAction).not.toHaveBeenCalled()
  })

  it('switches the cap off and the location check off, with the consequence shown at once', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view({ locationCheck: false })} />)
    expect(screen.getByTestId('ord-loc-off').textContent).toBe(
      "Anyone with a photo of a table code could order onto that table's bill.",
    )
    await user.click(
      screen.getByRole('switch', { name: 'Largest order on the bill without paying first' }),
    )
    await waitFor(() =>
      expect(saveOrderingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: { capMinor: null },
      }),
    )
  })

  it('sets the spot from where the owner stands, and refuses a rough reading', async () => {
    const user = userEvent.setup()
    const getCurrentPosition = vi.fn()
    Object.defineProperty(navigator, 'geolocation', {
      value: { getCurrentPosition },
      configurable: true,
    })
    renderWithIntl(<OrderingPanel view={view()} />)
    const button = screen.getByRole('button', { name: "I'm at the venue – use this spot" })

    getCurrentPosition.mockImplementationOnce((ok: PositionCallback) =>
      ok({
        coords: { latitude: 42.69751, longitude: 23.32415, accuracy: 340 },
      } as GeolocationPosition),
    )
    await user.click(button)
    expect(toast.error).toHaveBeenCalledWith(
      'The reading is too rough (340 m). Step away from walls or turn Wi-Fi on, and try again.',
      { duration: Number.POSITIVE_INFINITY },
    )
    expect(saveOrderingAction).not.toHaveBeenCalled()

    getCurrentPosition.mockImplementationOnce((ok: PositionCallback) =>
      ok({
        coords: { latitude: 42.69751, longitude: 23.32415, accuracy: 12 },
      } as GeolocationPosition),
    )
    await user.click(button)
    await waitFor(() =>
      expect(saveOrderingAction).toHaveBeenCalledWith({
        venueId: VENUE,
        changes: { spot: { lat: 42.69751, lng: 23.32415 } },
      }),
    )
    // The button is off until the save has answered, and a click on it then does nothing.
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))

    getCurrentPosition.mockImplementationOnce(
      (_: PositionCallback, refuse: PositionErrorCallback) =>
        refuse({ code: 1 } as GeolocationPositionError),
    )
    await user.click(button)
    expect(toast.error).toHaveBeenLastCalledWith(
      "Your browser didn't share the location. Allow it for this site, or set the spot on a phone at the venue.",
      { duration: Number.POSITIVE_INFINITY },
    )
  })

  it('shows a set spot with its date and a plain map link, no map', () => {
    renderWithIntl(
      <OrderingPanel
        view={view(
          { spot: { lat: 42.69751, lng: 23.32415 } },
          { spotSetAt: '2026-10-27T21:40:00.000Z' },
        )}
      />,
    )
    const line = screen.getByTestId('ord-spot-set')
    expect(line.textContent).toContain('Set on')
    const link = within(line).getByRole('link', { name: 'See on a map' })
    expect(link.getAttribute('href')).toContain('openstreetmap.org')
    expect(screen.getByRole('button', { name: 'Use where I am now' })).toBeTruthy()
  })

  describe('the privacy notice link (RR-O15, RR-O44)', () => {
    const LEGAL_FORM = `/venues/${VENUE}/ordering/settings?section=ordering#ord-legal`
    const LEGAL: LegalDetails = {
      name: 'Club Nights EOOD',
      eik: '123456789',
      address: 'Sofia, 1 Example Street',
      privacyUrl: 'https://club.example/privacy',
    }

    it('keeps the location check off without the link, and says where to add it', async () => {
      const user = userEvent.setup()
      renderWithIntl(
        <OrderingPanel view={view({ locationCheck: false }, { privacyNotice: false })} />,
      )
      const check = screen.getByRole('switch', { name: 'Check guests are in the venue' })
      expect(check.hasAttribute('disabled')).toBe(true)
      const line = screen.getByTestId('ord-loc-privacy')
      expect(line.textContent).toBe(
        'Turns on once the venue has a privacy notice link. Add it in Settings › Ordering.',
      )
      expect(within(line).getByRole('link').getAttribute('href')).toBe(LEGAL_FORM)
      await user.click(check)
      expect(saveOrderingAction).not.toHaveBeenCalled()
    })

    it('leaves a location check that is on as it is, with the same line', async () => {
      renderWithIntl(
        <OrderingPanel view={view({ locationCheck: true }, { privacyNotice: false })} />,
      )
      const check = screen.getByRole('switch', { name: 'Check guests are in the venue' })
      expect(check.getAttribute('aria-checked')).toBe('true')
      expect(check.hasAttribute('disabled')).toBe(false)
      expect(screen.getByTestId('ord-loc-privacy').textContent).toMatch(
        /^On, but the venue has no privacy notice link/,
      )
    })

    it('says so at the top when ordering from the phone is on without the link', () => {
      renderWithIntl(<OrderingPanel view={view({}, { privacyNotice: false, orderingOn: true })} />)
      const line = screen.getByTestId('ord-privacy-ordering')
      expect(line.textContent).toMatch(/^Ordering from the phone is on, but the venue has no/)
      expect(within(line).getByRole('link').getAttribute('href')).toBe(LEGAL_FORM)
    })

    it('has the form for the legal details with the link, saved as Settings › Paying saves it (#288)', async () => {
      vi.mocked(saveLegalDetailsAction).mockReset().mockResolvedValue(OK)
      const user = userEvent.setup()
      renderWithIntl(<OrderingPanel view={view({}, { privacyNotice: false })} />)
      const form = screen.getByTestId('ord-legal')
      expect(form.getAttribute('id')).toBe('ord-legal')
      expect(form.textContent).toContain('before they share their location or order')
      await user.type(within(form).getByLabelText('Legal name'), LEGAL.name)
      await user.click(within(form).getByRole('button', { name: 'Save' }))
      expect(form.textContent).toContain('Fill this in to turn ordering from the phone on.')
      expect(saveLegalDetailsAction).not.toHaveBeenCalled()
      await user.type(within(form).getByLabelText('ЕИК (company number)'), LEGAL.eik)
      await user.type(within(form).getByLabelText('Registered address'), LEGAL.address)
      await user.type(within(form).getByLabelText('Privacy notice link'), LEGAL.privacyUrl)
      await user.click(within(form).getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(saveLegalDetailsAction).toHaveBeenCalledWith({
          venueId: VENUE,
          legalDetails: LEGAL,
        }),
      )
    })

    it('shows the saved details read-only to a person without the right to save them', () => {
      renderWithIntl(<OrderingPanel view={view({}, { legal: LEGAL, canEditLegal: false })} />)
      const card = screen.getByTestId('ord-legal')
      expect(card.textContent).toContain(LEGAL.privacyUrl)
      expect(within(card).queryByRole('textbox')).toBeNull()
      expect(within(card).queryByRole('button')).toBeNull()
    })

    it('shows nothing of them to a person without the right while none are saved', () => {
      renderWithIntl(
        <OrderingPanel view={view({}, { privacyNotice: false, canEditLegal: false })} />,
      )
      expect(screen.queryByTestId('ord-legal')).toBeNull()
    })

    it('shows no line once the link is on file', () => {
      renderWithIntl(<OrderingPanel view={view({}, { orderingOn: true })} />)
      expect(screen.queryByTestId('ord-privacy-ordering')).toBeNull()
      expect(screen.queryByTestId('ord-loc-privacy')).toBeNull()
    })

    it('writes the line in Bulgarian', async () => {
      renderWithIntl(
        <OrderingPanel view={view({ locationCheck: false }, { privacyNotice: false })} />,
        { locale: 'bg' },
      )
      expect(screen.getByTestId('ord-loc-privacy').textContent).toBe(
        'Включва се, след като заведението има връзка към политиката за поверителност. Добавете я в Настройки › Поръчки.',
      )
    })
  })

  it('has no controls for a role without the right', () => {
    renderWithIntl(<OrderingPanel view={view({}, { canChange: false, canEditLegal: false })} />)
    expect(screen.getByTestId('settings-readonly')).toBeTruthy()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: /use this spot/ })).toBeNull()
  })

  it.each([
    ['account.legal', { canChange: false, canEditLegal: true }, false],
    ['venue.features', { canChange: false, canEditLegal: false }, true],
  ])('with only %s says nothing about being read-only', (_, over, guestsEditable) => {
    renderWithIntl(<OrderingPanel view={view({}, over)} guestsEditable={guestsEditable} />)
    expect(screen.queryByTestId('settings-readonly')).toBeNull()
    expect(screen.queryByRole('button', { name: /use this spot/ })).toBeNull()
  })
})

// **The location switch says why, to a screen reader too (#1003, #1004).** Two lines sit under it:
// the privacy notice it waits for, and what leaving it off means. Both were paragraphs the switch
// did not name, and the first of them is the one that says why the switch cannot be moved at all.
describe('what a screen reader is told about the location check (#1003)', () => {
  /** The More section (open when the screen shows), with the location switch handed back. */
  async function locationSwitch(locationCheck: boolean, privacyNotice: boolean) {
    renderWithIntl(<OrderingPanel view={view({ locationCheck }, { privacyNotice })} />)
    return screen.getByRole('switch', { name: 'Check guests are in the venue' })
  }

  const describedBy = (control: HTMLElement) =>
    (control.getAttribute('aria-describedby') ?? '').split(' ').filter((each) => each !== '')

  it('names the privacy line before the line saying it is off', async () => {
    expect(describedBy(await locationSwitch(false, false))).toEqual([
      'ord-loc-privacy',
      'ord-loc-off',
    ])
  })

  it('names only what is on the screen once the notice is on file', async () => {
    expect(describedBy(await locationSwitch(false, true))).toEqual(['ord-loc-off'])
  })

  it('names nothing where the check is on and the notice is on file', async () => {
    expect(describedBy(await locationSwitch(true, true))).toEqual([])
  })
})

describe('the "All days" tick (#1182)', () => {
  const words = (locale: 'bg' | 'en') =>
    createTranslator({ locale, messages: MESSAGES[locale], namespace: 'ownerSettings' })

  async function openThursday(locale: 'bg' | 'en' = 'en') {
    const user = userEvent.setup()
    renderWithIntl(<HoursPanel view={view()} />, { locale })
    await user.click(screen.getByRole('switch', { name: words(locale)('st_day.thu') }))
    const dialog = await screen.findByRole('dialog')
    const short = (day: 'mon' | 'tue' | 'wed' | 'fri' | 'sat' | 'sun') =>
      words(locale)(`st_day_short.${day}`)
    const others = ['mon', 'tue', 'wed', 'fri', 'sat', 'sun'] as const
    return {
      user,
      all: within(dialog).getByRole('checkbox', { name: words(locale)('st_all_days') }),
      each: others.map((day) => within(dialog).getByRole('checkbox', { name: short(day) })),
    }
  }

  const ticked = (box: HTMLElement) => box.getAttribute('aria-checked') === 'true'

  it('ticks the six other days, and unticks them all', async () => {
    const { user, all, each } = await openThursday()
    expect(ticked(all)).toBe(false)
    await user.click(all)
    expect(ticked(all)).toBe(true)
    expect(each.map(ticked)).toEqual([true, true, true, true, true, true])
    await user.click(all)
    expect(ticked(all)).toBe(false)
    expect(each.map(ticked)).toEqual([false, false, false, false, false, false])
  })

  it('shows ticked once all six are ticked one by one, and unticked when one is left out', async () => {
    const { user, all, each } = await openThursday()
    for (const box of each) await user.click(box)
    expect(ticked(all)).toBe(true)
    await user.click(each[2] as HTMLElement)
    expect(ticked(all)).toBe(false)
  })

  it('unticking one day after All days leaves All days unticked', async () => {
    const { user, all, each } = await openThursday()
    await user.click(all)
    await user.click(each[0] as HTMLElement)
    expect(ticked(all)).toBe(false)
    expect(each.map(ticked)).toEqual([false, true, true, true, true, true])
  })

  it('writes the one hours to all seven days when saved', async () => {
    const { user, all } = await openThursday()
    await user.type(screen.getByLabelText('Opens'), '23:00')
    await user.type(screen.getByLabelText('Last orders'), '04:30')
    await user.type(screen.getByLabelText('Closes'), '05:00')
    await user.click(all)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveHoursAction).toHaveBeenCalledTimes(1))
    const sent = vi.mocked(saveHoursAction).mock.calls[0]?.[0] as {
      changes: { serviceHours: Record<string, unknown> }
    }
    expect(Object.values(sent.changes.serviceHours)).toEqual(Array(7).fill(THU))
  })

  it('is labelled in Bulgarian too', async () => {
    const { all } = await openThursday('bg')
    expect(all).toBeTruthy()
  })
})

describe('the guard box (#1182)', () => {
  const words = (locale: 'bg' | 'en') =>
    createTranslator({ locale, messages: MESSAGES[locale], namespace: 'ownerSettings' })

  it('is open when the screen first shows, and closes', async () => {
    const user = userEvent.setup()
    renderWithIntl(<OrderingPanel view={view()} />)
    const more = screen.getByRole('button', { name: 'More' })
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('switch', { name: 'Check guests are in the venue' })).toBeTruthy()
    await user.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('switch', { name: 'Check guests are in the venue' })).toBeNull()
  })

  for (const locale of ['en', 'bg'] as const) {
    it(`draws the distance as five buttons, one chosen, saving at once with Undo (${locale})`, async () => {
      const t = words(locale)
      const user = userEvent.setup()
      renderWithIntl(<OrderingPanel view={view({ radiusMetres: 150 })} />, { locale })
      const group = screen.getByRole('group', { name: t('st_radius') })
      const labels = [100, 150, 200, 300, 500].map((n) => t('st_m', { n }))
      expect(
        within(group)
          .getAllByRole('button')
          .map((b) => b.textContent),
      ).toEqual(labels)
      expect(
        within(group).getByRole('button', { name: labels[1] }).getAttribute('aria-pressed'),
      ).toBe('true')
      await user.click(within(group).getByRole('button', { name: labels[4] }))
      await waitFor(() =>
        expect(saveOrderingAction).toHaveBeenCalledWith({
          venueId: VENUE,
          changes: { radiusMetres: 500 },
        }),
      )
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      const options = vi.mocked(toast.success).mock.calls[0]?.[1] as unknown as {
        action: { label: string; onClick: () => void }
      }
      expect(options.action.label).toBe(t('st_undo'))
      options.action.onClick()
      await waitFor(() =>
        expect(saveOrderingAction).toHaveBeenLastCalledWith({
          venueId: VENUE,
          changes: { radiusMetres: 150 },
        }),
      )
    })
  }
})
