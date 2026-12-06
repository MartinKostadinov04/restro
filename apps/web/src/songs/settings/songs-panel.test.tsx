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
  showGuestNames: true,
  freeRequestsPerGuest: 1,
}

function view(canChange = true, prices: SongsSettingsView['settings']['prices'] = null) {
  return {
    venueId: VENUE,
    currency: 'EUR',
    canChange,
    email: 'owner@example.com',
    settings: { ...DEFAULTS, prices },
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
    renderWithIntl(<SongsPanel view={view()} />)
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
    renderWithIntl(
      <SongsPanel
        view={view(true, {
          requestMinor: 500,
          tiedGreetingMinor: null,
          freeGreetingMinor: null,
          currency: 'EUR',
        })}
      />,
    )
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

  it('says to set the price first when the switch is refused for it', async () => {
    vi.mocked(saveSongSettingsAction).mockResolvedValue({ ok: false, error: 'no_price' })
    renderWithIntl(<SongsPanel view={view()} />)
    await userEvent.click(screen.getByTestId('sg-on'))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toMatch(/price/i)
    // The switch goes back to what is saved.
    expect(screen.getByTestId('sg-on').getAttribute('aria-checked')).toBe('false')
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
