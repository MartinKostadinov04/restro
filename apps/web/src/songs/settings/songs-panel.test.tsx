// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  saveSongPricesAction,
  saveSongSetSizeAction,
  saveSongSettingsAction,
} from '@/server/settings/songs-actions'
import type { SongsSettingsView } from '@/server/settings/songs-view'
import { renderWithIntl } from '@/test-utils'

import { SongsPanel } from './songs-panel'

vi.mock('@/server/settings/songs-actions', () => ({
  saveSongSettingsAction: vi.fn(),
  saveSongPricesAction: vi.fn(),
  saveSongSetSizeAction: vi.fn(),
}))
vi.mock('@/lib/auth-client', () => ({ authClient: { signIn: { email: vi.fn() } } }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn() },
}))

const VENUE = 'vn_0000000000000000000001'

/** D171's stated defaults, written out so the test pins them rather than echoing the code. */
const DEFAULTS = {
  requestsOn: false,
  freeRequestsOn: false,
  awaitingSetSize: 3,
  autoStopMinutes: 30,
  sameSongMinutes: 30,
  releaseMinutes: 90,
  tiedGreetingsOn: false,
  freeStandingGreetingsOn: false,
  // Each greeting kind's own no-charge switch, off by default like the rest (D196 on D169).
  freeTiedGreetingsOn: false,
  freeStandaloneGreetingsOn: false,
  showGuestNames: true,
  freeRequestsPerGuest: 1,
}

/** A venue that has set a price: the paid venue of D162. */
const PRICED = {
  requestMinor: 500,
  tiedGreetingMinor: null,
  freeGreetingMinor: null,
  currency: 'EUR',
} satisfies NonNullable<SongsSettingsView['settings']['prices']>

function view(
  canChange = true,
  prices: SongsSettingsView['settings']['prices'] = null,
  /** Settings this venue has saved, over D171's defaults. */
  over: Partial<SongsSettingsView['settings']> = {},
) {
  return {
    venueId: VENUE,
    currency: 'EUR',
    canChange,
    email: 'owner@example.com',
    settings: { ...DEFAULTS, prices, ...over },
  } satisfies SongsSettingsView
}

const OK = { ok: true, details: {} } as const

beforeEach(() => {
  for (const action of [saveSongSettingsAction, saveSongPricesAction, saveSongSetSizeAction]) {
    vi.mocked(action).mockReset()
    vi.mocked(action).mockResolvedValue(OK)
  }
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
})

describe('Settings › Song requests (#529)', () => {
  it('shows D171’s defaults for a venue that has never saved any', () => {
    // With a price set, so the free-requests switch is on the screen (D196 hides it without one).
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    expect((screen.getByTestId('sg-set') as HTMLInputElement).value).toBe('3')
    expect((screen.getByTestId('sg-same') as HTMLInputElement).value).toBe('30')
    expect((screen.getByTestId('sg-stop') as HTMLInputElement).value).toBe('30')
    expect((screen.getByTestId('sg-release') as HTMLInputElement).value).toBe('90')
    expect((screen.getByTestId('sg-free-cap') as HTMLInputElement).value).toBe('1')
    expect(screen.getByTestId('sg-on').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('sg-free').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('sg-names').getAttribute('aria-checked')).toBe('true')
  })

  it('saves a switch at once, naming the setting in the toast', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    await userEvent.click(screen.getByTestId('sg-names'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        showGuestNames: false,
      }),
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it('saves the free-request limit, and keeps 0 and 21 out', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    const field = screen.getByTestId('sg-free-cap')
    await userEvent.clear(field)
    await userEvent.type(field, '0')
    await userEvent.tab()
    await userEvent.clear(field)
    await userEvent.type(field, '21')
    await userEvent.tab()
    expect(saveSongSettingsAction).not.toHaveBeenCalled()
    await userEvent.clear(field)
    await userEvent.type(field, '2')
    await userEvent.tab()
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeRequestsPerGuest: 2,
      }),
    )
  })

  it('sends a typed price in minor units, never a float', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    const field = screen.getByTestId('sg-price')
    await userEvent.type(field, '5,50')
    await userEvent.tab()
    await waitFor(() =>
      expect(saveSongPricesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        requestMinor: 550,
        tiedGreetingMinor: null,
        freeGreetingMinor: null,
      }),
    )
  })

  // D196: requests turn on with no price set, because that venue takes every request free. The
  // command's own guard is gone (`settings.ts`), and the panel never had one of its own — what is
  // pinned here is that nothing on this screen holds the switch back, and that the greeting-price
  // guard, the one `no_price` left, still refuses and still says which price to set first.
  it('turns requests on with no price set, saving it like any other switch (D196)', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    await userEvent.click(screen.getByTestId('sg-on'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({ venueId: VENUE, requestsOn: true }),
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByTestId('sg-on').getAttribute('aria-checked')).toBe('true')
  })

  it('words a no_price refusal as the greeting price to set second, not as a switch to turn on', async () => {
    // The one producer left is `setPrices`'s guard on a greeting price with no request price, which
    // the hidden greeting rows make a backstop rather than a step an owner walks into. Wherever it
    // does show, it must not tell them to switch requests on: that is what D196 made possible
    // without a price.
    vi.mocked(saveSongSettingsAction).mockResolvedValue({ ok: false, error: 'no_price' })
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    await userEvent.click(screen.getByTestId('sg-names'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(
      'Set the price of a request first, then the greeting price.',
    )
  })

  it('asks for no greeting price while there is no request price to set one beside', () => {
    renderWithIntl(<SongsPanel view={view()} />)
    expect(screen.queryByTestId('sg-tied-price')).toBeNull()
    expect(screen.queryByTestId('sg-alone-price')).toBeNull()
  })

  it('says every request is free, and hides what only means something beside a price (D196)', () => {
    renderWithIntl(<SongsPanel view={view()} />)
    // The price row says it where the owner is looking.
    expect(screen.getByText(/every request is free/i)).toBeTruthy()
    // Moot without a price: the free-requests switch and the two greeting prices.
    expect(screen.queryByTestId('sg-free')).toBeNull()
    expect(screen.queryByTestId('sg-tied-price')).toBeNull()
    expect(screen.queryByTestId('sg-alone-price')).toBeNull()
    // Kept: in a free venue the cap is what limits every request (D193).
    expect(screen.getByTestId('sg-free-cap')).toBeTruthy()
    // And the switches those prices belong to stay: a greeting is still offered, free.
    expect(screen.getByTestId('sg-tied')).toBeTruthy()
    expect(screen.getByTestId('sg-alone')).toBeTruthy()
  })

  it('shows the free-requests switch and both greeting prices once a price is set', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    expect(screen.getByTestId('sg-free')).toBeTruthy()
    expect(screen.getByTestId('sg-tied-price')).toBeTruthy()
    expect(screen.getByTestId('sg-alone-price')).toBeTruthy()
    expect(screen.queryByText(/every request is free/i)).toBeNull()
  })

  // Each greeting kind's no-charge switch sits under the switch that takes that kind, and is drawn
  // only while it is on (#990, D196): off, there is nothing it could do, so the row says nothing
  // and no description has to explain the dependency.
  it('offers no free-greeting switch while the venue takes no greeting of that kind', () => {
    renderWithIntl(<SongsPanel view={view()} />)
    expect(screen.getByTestId('sg-tied')).toBeTruthy()
    expect(screen.getByTestId('sg-alone')).toBeTruthy()
    expect(screen.queryByTestId('sg-tied-free')).toBeNull()
    expect(screen.queryByTestId('sg-alone-free')).toBeNull()
  })

  it('shows each free-greeting switch under its kind once that kind is on, off by default', () => {
    renderWithIntl(
      <SongsPanel
        view={view(true, null, { tiedGreetingsOn: true, freeStandingGreetingsOn: true })}
      />,
    )
    expect(screen.getByTestId('sg-tied-free').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByTestId('sg-alone-free').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Free greetings with a song')).toBeTruthy()
    expect(screen.getByText('Free greetings on their own')).toBeTruthy()
  })

  // It is the price that decides freeness (D196), so beside a price neither switch decides
  // anything: the command never consults it, and an owner charging for a song who turned it on
  // would be promised free greetings and given none. So each is drawn only where no price is set,
  // the mirror of its kind's greeting price, which is drawn only where one is.
  it('drops the tied kind’s free switch once the venue sets a price', () => {
    const over = { tiedGreetingsOn: true }
    const free = renderWithIntl(<SongsPanel view={view(true, null, over)} />)
    expect(free.getByTestId('sg-tied-free')).toBeTruthy()
    free.unmount()
    const priced = renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    expect(priced.queryByTestId('sg-tied-free')).toBeNull()
    // The kind is still taken and still priced: only the giving away has gone.
    expect(priced.getByTestId('sg-tied').getAttribute('aria-checked')).toBe('true')
    expect(priced.getByTestId('sg-tied-price')).toBeTruthy()
  })

  it('drops the free switch of the kind sent on its own once the venue sets a price', () => {
    const over = { freeStandingGreetingsOn: true }
    const free = renderWithIntl(<SongsPanel view={view(true, null, over)} />)
    expect(free.getByTestId('sg-alone-free')).toBeTruthy()
    free.unmount()
    const priced = renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    expect(priced.queryByTestId('sg-alone-free')).toBeNull()
    expect(priced.getByTestId('sg-alone').getAttribute('aria-checked')).toBe('true')
    expect(priced.getByTestId('sg-alone-price')).toBeTruthy()
  })

  it('saves the tied kind’s free switch on its own key', async () => {
    renderWithIntl(<SongsPanel view={view(true, null, { tiedGreetingsOn: true })} />)
    await userEvent.click(screen.getByTestId('sg-tied-free'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeTiedGreetingsOn: true,
      }),
    )
    expect(toast.success).toHaveBeenCalled()
  })

  it('saves the free switch of the kind sent on its own', async () => {
    renderWithIntl(<SongsPanel view={view(true, null, { freeStandingGreetingsOn: true })} />)
    await userEvent.click(screen.getByTestId('sg-alone-free'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeStandaloneGreetingsOn: true,
      }),
    )
  })

  it('keeps a number out of range and says so, saving nothing', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    const field = screen.getByTestId('sg-set')
    await userEvent.clear(field)
    await userEvent.type(field, '99')
    await userEvent.tab()
    expect(saveSongSetSizeAction).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/1/)
  })

  it('shows plain values and no controls to a role that may not change them', () => {
    renderWithIntl(<SongsPanel view={view(false)} />)
    expect(screen.queryByTestId('sg-on')).toBeNull()
    expect(screen.getByTestId('sg-on-value')).toBeTruthy()
    expect(screen.getByTestId('settings-readonly')).toBeTruthy()
  })
})
