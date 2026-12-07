// @vitest-environment jsdom
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearSongPricesAction,
  saveSongPricesAction,
  saveSongSetSizeAction,
  saveSongSettingsAction,
} from '@/server/settings/songs-actions'
import type { SongsSettingsView } from '@/server/settings/songs-view'
import { renderWithIntl } from '@/test-utils'

import en from '../../../messages/en.json'

import { SongsPanel } from './songs-panel'

vi.mock('@/server/settings/songs-actions', () => ({
  saveSongSettingsAction: vi.fn(),
  clearSongPricesAction: vi.fn(),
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
  greetingPricesBefore: null,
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
  for (const action of [
    saveSongSettingsAction,
    saveSongPricesAction,
    clearSongPricesAction,
    saveSongSetSizeAction,
  ]) {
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

  // **Setting a price again brings the greeting prices back** (#999). The owner said songs are
  // free tonight; they did not say forget what a greeting costs. The values were never lost — the
  // ended `song_prices` row keeps them — so the screen offers them back rather than sending nulls
  // and making an owner retype what they charged.
  it('sends back the greeting prices the venue last charged, where it has taken its price away', async () => {
    renderWithIntl(
      <SongsPanel
        view={view(true, null, {
          greetingPricesBefore: { tiedGreetingMinor: 300, freeGreetingMinor: 400 },
        })}
      />,
    )
    await userEvent.type(screen.getByTestId('sg-price'), '5.00')
    await userEvent.tab()
    await waitFor(() =>
      expect(saveSongPricesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        requestMinor: 500,
        tiedGreetingMinor: 300,
        freeGreetingMinor: 400,
      }),
    )
  })

  // And where there is nothing to remember, nulls: a venue that has never set a price takes no
  // greeting until its owner prices one.
  it('sends nulls where the venue has never charged for a greeting', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    await userEvent.type(screen.getByTestId('sg-price'), '5.00')
    await userEvent.tab()
    await waitFor(() =>
      expect(saveSongPricesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        requestMinor: 500,
        tiedGreetingMinor: null,
        freeGreetingMinor: null,
      }),
    )
  })

  // **Emptying the field takes the price away** (#991, D196), where #982 left a field that refused
  // to be emptied. It is the clear command and not a price of nothing: `song_prices` forbids a row
  // of zero, so a cleared venue is one with no current row at all.
  it('takes the price away when the field is emptied, and never saves a price of nothing', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    const field = screen.getByTestId('sg-price')
    await userEvent.clear(field)
    await userEvent.tab()
    await waitFor(() => expect(clearSongPricesAction).toHaveBeenCalledWith({ venueId: VENUE }))
    expect(saveSongPricesAction).not.toHaveBeenCalled()
    // And it is not a validation problem any more: the field accepts being empty.
    expect(field.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByText('Enter an amount, like 5.00.')).toBeNull()
  })

  it('leaves the price alone where the field was empty all along', async () => {
    renderWithIntl(<SongsPanel view={view()} />)
    const field = screen.getByTestId('sg-price')
    await userEvent.click(field)
    await userEvent.tab()
    expect(clearSongPricesAction).not.toHaveBeenCalled()
    expect(saveSongPricesAction).not.toHaveBeenCalled()
  })

  // **A switch that is on but takes nothing.** At a price-less venue, turning a greeting kind on
  // takes no greeting by itself: the ask refuses one unless that kind's no-charge switch is on too,
  // and both are off by default (#990, `ask.ts:170`). So each kind's description says what else is
  // needed — and only while that kind is on, because that is the condition of the row it points at.
  it('says what else a greeting needs where no price is set, for each kind', () => {
    const labels = en.ownerSettings
    const free = renderWithIntl(
      <SongsPanel
        view={view(true, null, { tiedGreetingsOn: true, freeStandingGreetingsOn: true })}
      />,
    )
    // The description quotes the row it sends the owner to, by the name that row actually carries:
    // built from the live label, so renaming the switch fails this test instead of rotting here.
    const tied = document.getElementById('sg-tied-description')?.textContent ?? ''
    const alone = document.getElementById('sg-alone-description')?.textContent ?? ''
    expect(tied).toContain(labels.sg_tied_free)
    expect(alone).toContain(labels.sg_alone_free)
    // And each row it names is on the screen, so "below" points at something.
    expect(free.getByTestId('sg-tied-free')).toBeTruthy()
    expect(free.getByTestId('sg-alone-free')).toBeTruthy()
    free.unmount()
  })

  // The case a `noPrice`-only gate would get wrong: with the kind off, the row the new words name
  // is not drawn, so the plain description stands and nothing points at a row that is not there.
  it('keeps the plain greeting descriptions where that kind is off, price or no price', () => {
    const labels = en.ownerSettings
    const free = renderWithIntl(<SongsPanel view={view()} />)
    expect(document.getElementById('sg-tied-description')?.textContent).toBe(labels.sg_tied_on_d)
    expect(document.getElementById('sg-alone-description')?.textContent).toBe(labels.sg_alone_on_d)
    expect(free.queryByTestId('sg-tied-free')).toBeNull()
    expect(free.queryByTestId('sg-alone-free')).toBeNull()
    free.unmount()
    // And at a priced venue the plain ones stand whatever the kinds say: the greeting price row
    // there already tells an owner to leave it empty to take none.
    const priced = renderWithIntl(
      <SongsPanel
        view={view(true, PRICED, { tiedGreetingsOn: true, freeStandingGreetingsOn: true })}
      />,
    )
    expect(document.getElementById('sg-tied-description')?.textContent).toBe(labels.sg_tied_on_d)
    expect(document.getElementById('sg-alone-description')?.textContent).toBe(labels.sg_alone_on_d)
  })

  // Where no price is set, the cap is the only limit on a guest — every request is free and the
  // free-requests switch above is hidden — so its description says it covers every request. At a
  // priced venue the shorter one stands, since "free requests" names a real subset there. Only the
  // first sentence tells the two apart: the rest of both descriptions is word for word the same.
  it('says the cap covers every request where no price is set, and not where one is', () => {
    const free = renderWithIntl(<SongsPanel view={view()} />)
    expect(free.getByText(/this limit covers every request/i)).toBeTruthy()
    free.unmount()
    const priced = renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    expect(priced.queryByText(/this limit covers every request/i)).toBeNull()
    expect(priced.getByText(/Only requests still waiting count/i)).toBeTruthy()
    expect(priced.getByTestId('sg-free-cap')).toBeTruthy()
  })

  // The placeholder of its own this row needed. "Not offered", which every other optional price
  // shows, would say the opposite of D196 on this one: a venue with no price does take requests.
  it('says an empty price field means free, not that requests are not offered', () => {
    renderWithIntl(<SongsPanel view={view()} />)
    expect(screen.getByTestId('sg-price').getAttribute('placeholder')).toBe('Free')
    expect(screen.getByTestId('sg-tied')).toBeTruthy()
  })

  // The description is tied to the field, so a screen reader reads what the setting does and not
  // only its label — the placeholder may never be announced at all. The problem comes first where
  // there is one, since that is what the owner has to act on.
  it('tells a screen reader what the price row does, and what went wrong first', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    const field = screen.getByTestId('sg-price')
    expect(field.getAttribute('aria-describedby')).toBe('sg-price-description')
    const described = document.getElementById('sg-price-description')
    expect(described?.textContent).toContain('keep the price they were asked at')

    await userEvent.type(field, 'abc')
    await userEvent.tab()
    await waitFor(() =>
      expect(field.getAttribute('aria-describedby')).toBe('sg-price-problem sg-price-description'),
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
    // The price row says it where the owner is looking. Scoped to that row's own description,
    // because that is the row whose description should carry the sentence: a screen-wide search
    // would pass on any row saying it, and fail to notice this one falling silent.
    expect(document.getElementById('sg-price-description')?.textContent).toMatch(
      /every request is free/i,
    )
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
  // only where that kind is on and the venue has set no price (#990, D196): without the kind there
  // is nothing it could do, and beside a price it decides nothing, since the price decides.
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

  // It is the price that decides freeness (D196), so beside a price a request is free only through
  // the free door (`sg-free`, D162, #992). With that door shut neither switch decides anything: the
  // command never consults it, and an owner charging for a song who turned it on would be promised
  // free greetings and given none. So each is drawn only where a request can be free at all, the
  // mirror of its kind's greeting price, which is drawn only where one is. The door is for songs
  // only, so it brings back the tied kind's switch and leaves the other kind's where it was.
  it('drops the tied kind’s free switch once the venue sets a price and keeps the free door shut', () => {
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

  it('shows the tied kind’s free switch again at a priced venue once the free door is on (#992)', () => {
    const over = { tiedGreetingsOn: true, freeRequestsOn: true }
    renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    const row = screen.getByTestId('sg-tied-free')
    expect(row.getAttribute('aria-checked')).toBe('false')
    // Under the switch that takes the kind, and the kind's price is still there beside it.
    expect(screen.getByTestId('sg-tied-price')).toBeTruthy()
    expect(screen.getByTestId('sg-free').getAttribute('aria-checked')).toBe('true')
  })

  it('shows no free switch for the tied kind when that kind is off, door open or not (#992)', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED, { freeRequestsOn: true })} />)
    expect(screen.queryByTestId('sg-tied-free')).toBeNull()
  })

  it('keeps the free switch of the kind sent on its own off a priced venue, free door or not (#992)', () => {
    const over = { freeStandingGreetingsOn: true, freeRequestsOn: true }
    renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    expect(screen.queryByTestId('sg-alone-free')).toBeNull()
    expect(screen.getByTestId('sg-alone').getAttribute('aria-checked')).toBe('true')
  })

  it('saves the tied kind’s free switch at a priced venue with the free door on (#992)', async () => {
    const over = { tiedGreetingsOn: true, freeRequestsOn: true }
    renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    await userEvent.click(screen.getByTestId('sg-tied-free'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeTiedGreetingsOn: true,
      }),
    )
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

// **Every row names the line under its label (#1003).** `renderWithIntl` now fails any render
// where a description has a control that does not name it, so presence is guarded for the whole
// screen and needs no test of its own. What a guardrail reading ids cannot check is the **order**
// of what gets read, and that a row of each of the three kinds is wired rather than only the one
// #991 reached.
describe('what a screen reader is told about each row (#1003)', () => {
  it('names the line under the label on a switch, a number and an amount', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED, { requestsOn: true })} />)
    expect(screen.getByTestId('sg-on').getAttribute('aria-describedby')).toBe('sg-on-description')
    expect(screen.getByTestId('sg-set').getAttribute('aria-describedby')).toBe('sg-set-description')
    expect(screen.getByTestId('sg-price').getAttribute('aria-describedby')).toBe(
      'sg-price-description',
    )
  })

  // What went wrong first, then what the setting does, as #991 established on the price row.
  it('reads a number row’s problem before its description', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED, { requestsOn: true })} />)
    const field = screen.getByTestId('sg-set')
    await userEvent.clear(field)
    await userEvent.type(field, '0')
    await userEvent.tab()
    await waitFor(() =>
      expect(field.getAttribute('aria-describedby')).toBe('sg-set-problem sg-set-description'),
    )
  })
})
