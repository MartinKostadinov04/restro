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
  // The give-away pair, read and written as one by the screen and off by default like the rest
  // (D196 on D169; D204 collapses the two into one in #1089).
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

/** The same venue once it has set what a greeting costs: one price, on the column D204 keeps. */
const PRICED_GREETING = {
  ...PRICED,
  tiedGreetingMinor: 200,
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

  // **A switch that is on but takes nothing.** With no greeting price set, turning greetings on
  // takes no greeting by itself: the ask refuses one unless the give-away switch is on too, and
  // both of its columns are off by default (#990, `ask.ts`). So the description says what else is
  // needed — and only while greetings are on, because that is the condition of the row it names.
  it('says what else a greeting needs where no greeting price is set', () => {
    const labels = en.ownerSettings
    const free = renderWithIntl(<SongsPanel view={view(true, null, { tiedGreetingsOn: true })} />)
    // The description names the row it sends the owner to, by the label that row actually carries:
    // built from the live label, so renaming the switch fails this test instead of rotting here.
    expect(document.getElementById('sg-greet-description')?.textContent).toContain(
      labels.sg_greet_free,
    )
    // And that row is on the screen, so the words point at something.
    expect(free.getByTestId('sg-greet-free')).toBeTruthy()
    free.unmount()
    // The case a request-price gate would get wrong (#1135): a venue charging for songs that has
    // left the greeting price empty is this venue too.
    const priced = renderWithIntl(
      <SongsPanel view={view(true, PRICED, { tiedGreetingsOn: true })} />,
    )
    expect(document.getElementById('sg-greet-description')?.textContent).toContain(
      labels.sg_greet_free,
    )
    expect(priced.getByTestId('sg-greet-free')).toBeTruthy()
  })

  // With greetings off the row the new words name is not drawn, so the plain description stands
  // and nothing points at a row that is not there. Once a greeting price is set it is the price
  // that decides, so the plain one stands there too.
  it('keeps the plain greeting description where greetings are off or a greeting price is set', () => {
    const labels = en.ownerSettings
    const off = renderWithIntl(<SongsPanel view={view()} />)
    expect(document.getElementById('sg-greet-description')?.textContent).toBe(labels.sg_greet_on_d)
    expect(off.queryByTestId('sg-greet-free')).toBeNull()
    off.unmount()
    const paid = renderWithIntl(
      <SongsPanel view={view(true, PRICED_GREETING, { tiedGreetingsOn: true })} />,
    )
    expect(document.getElementById('sg-greet-description')?.textContent).toBe(labels.sg_greet_on_d)
    expect(paid.queryByTestId('sg-greet-free')).toBeNull()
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
    expect(screen.getByTestId('sg-greet')).toBeTruthy()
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
    expect(screen.queryByTestId('sg-greet-price')).toBeNull()
  })

  it('says every request is free, and hides what only means something beside a price (D196)', () => {
    renderWithIntl(<SongsPanel view={view()} />)
    // The price row says it where the owner is looking. Scoped to that row's own description,
    // because that is the row whose description should carry the sentence: a screen-wide search
    // would pass on any row saying it, and fail to notice this one falling silent.
    expect(document.getElementById('sg-price-description')?.textContent).toMatch(
      /every request is free/i,
    )
    // Moot without a price: the free-requests switch and the greeting price.
    expect(screen.queryByTestId('sg-free')).toBeNull()
    expect(screen.queryByTestId('sg-greet-price')).toBeNull()
    // Kept: in a free venue the cap is what limits every request (D193).
    expect(screen.getByTestId('sg-free-cap')).toBeTruthy()
    // And the switch that price belongs to stays: a greeting is still offered, free.
    expect(screen.getByTestId('sg-greet')).toBeTruthy()
  })

  it('shows the free-requests switch and the greeting price once a price is set', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    expect(screen.getByTestId('sg-free')).toBeTruthy()
    expect(screen.getByTestId('sg-greet-price')).toBeTruthy()
    expect(screen.queryByText(/every request is free/i)).toBeNull()
  })

  // The give-away switch sits with the switch that takes greetings, and is drawn only where
  // greetings are on and the greeting's own price is empty (#990, D196, #1135): with greetings off
  // there is nothing it could do, and beside a greeting price it decides nothing, since the price
  // decides.
  it('offers no give-away switch while the venue takes no greeting', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    expect(screen.getByTestId('sg-greet')).toBeTruthy()
    expect(screen.queryByTestId('sg-greet-free')).toBeNull()
  })

  it('shows the give-away switch once greetings are on, off by default', () => {
    renderWithIntl(<SongsPanel view={view(true, null, { tiedGreetingsOn: true })} />)
    expect(screen.getByTestId('sg-greet-free').getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText('Free greetings')).toBeTruthy()
  })

  // **The hole the request-price gate left** (#1135): at a venue charging for songs with the
  // greeting price left empty, the stored give-away choice decided what a guest got and no row on
  // the screen said so. The gate is the greeting's own price now, so wherever that switch decides
  // anything the owner can see it and change it.
  it('shows the give-away switch beside a request price while the greeting price is empty (#1135)', () => {
    const over = { tiedGreetingsOn: true, freeTiedGreetingsOn: true }
    const empty = renderWithIntl(<SongsPanel view={view(true, PRICED, over)} />)
    expect(empty.getByTestId('sg-greet-free').getAttribute('aria-checked')).toBe('true')
    empty.unmount()
    // And it goes once that price is set, where the price decides instead of the switch.
    renderWithIntl(<SongsPanel view={view(true, PRICED_GREETING, over)} />)
    expect(screen.queryByTestId('sg-greet-free')).toBeNull()
    expect(screen.getByTestId('sg-greet').getAttribute('aria-checked')).toBe('true')
  })

  // **One row, two columns** (D204, #1086), until #1089 renames the survivor. The row reads the
  // pair as one and writes both, so the column this screen no longer shows carries no stale choice
  // into that rename.
  it('shows greetings on where either column is on', () => {
    const tied = renderWithIntl(<SongsPanel view={view(true, PRICED, { tiedGreetingsOn: true })} />)
    expect(tied.getByTestId('sg-greet').getAttribute('aria-checked')).toBe('true')
    tied.unmount()
    renderWithIntl(<SongsPanel view={view(true, PRICED, { freeStandingGreetingsOn: true })} />)
    expect(screen.getByTestId('sg-greet').getAttribute('aria-checked')).toBe('true')
  })

  it('writes both greeting columns from the one switch', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    await userEvent.click(screen.getByTestId('sg-greet'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        tiedGreetingsOn: true,
        freeStandingGreetingsOn: true,
      }),
    )
    expect(toast.success).toHaveBeenCalled()
  })

  // Turning a half-on pair off must clear both columns, or the one off screen keeps this venue's
  // greetings on through #1089's rename.
  it('clears both greeting columns where only one of the pair was on', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED, { freeStandingGreetingsOn: true })} />)
    await userEvent.click(screen.getByTestId('sg-greet'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        tiedGreetingsOn: false,
        freeStandingGreetingsOn: false,
      }),
    )
  })

  // The give-away pair is read the same way as the pair above, and for the same reason: either
  // column on means this venue gives a greeting away, so the row says on. The column this screen
  // no longer shows is the one #1089's rename would otherwise lose.
  it('shows the give-away switch on where either column is on', () => {
    const tied = renderWithIntl(
      <SongsPanel view={view(true, null, { tiedGreetingsOn: true, freeTiedGreetingsOn: true })} />,
    )
    expect(tied.getByTestId('sg-greet-free').getAttribute('aria-checked')).toBe('true')
    tied.unmount()
    renderWithIntl(
      <SongsPanel
        view={view(true, null, { tiedGreetingsOn: true, freeStandaloneGreetingsOn: true })}
      />,
    )
    expect(screen.getByTestId('sg-greet-free').getAttribute('aria-checked')).toBe('true')
  })

  it('writes both give-away columns from the one switch', async () => {
    renderWithIntl(<SongsPanel view={view(true, null, { tiedGreetingsOn: true })} />)
    await userEvent.click(screen.getByTestId('sg-greet-free'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeTiedGreetingsOn: true,
        freeStandaloneGreetingsOn: true,
      }),
    )
    expect(toast.success).toHaveBeenCalled()
  })

  // Turning a half-on give-away pair off must clear both columns, or the one off screen keeps this
  // venue giving greetings away through #1089's rename.
  it('clears both give-away columns where only one of the pair was on', async () => {
    renderWithIntl(
      <SongsPanel
        view={view(true, null, { tiedGreetingsOn: true, freeStandaloneGreetingsOn: true })}
      />,
    )
    await userEvent.click(screen.getByTestId('sg-greet-free'))
    await waitFor(() =>
      expect(saveSongSettingsAction).toHaveBeenCalledWith({
        venueId: VENUE,
        freeTiedGreetingsOn: false,
        freeStandaloneGreetingsOn: false,
      }),
    )
  })

  // One price for a greeting with a song and without (D203, D204): written to both columns, and
  // read back off the one that survives #1089.
  it('writes one greeting price to both columns', async () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED)} />)
    await userEvent.type(screen.getByTestId('sg-greet-price'), '2.00')
    await userEvent.tab()
    await waitFor(() =>
      expect(saveSongPricesAction).toHaveBeenCalledWith({
        venueId: VENUE,
        requestMinor: 500,
        tiedGreetingMinor: 200,
        freeGreetingMinor: 200,
      }),
    )
  })

  it('shows the greeting price a venue has set', () => {
    renderWithIntl(<SongsPanel view={view(true, PRICED_GREETING)} />)
    expect((screen.getByTestId('sg-greet-price') as HTMLInputElement).value).toBe('2.00')
  })

  // **Which of the two the row reads**, where a venue set them apart before D204 made them one
  // price: the tied one, the price a guest attaching a greeting to a song is quoted today, and so
  // the value #1089 keeps. With both columns holding the same number the read order cannot be
  // seen, and a row reading the wrong one would pass; these two disagree on purpose.
  it('reads the tied column where the two prices a venue set apart disagree', () => {
    const apart = { ...PRICED, tiedGreetingMinor: 300, freeGreetingMinor: 400 }
    renderWithIntl(<SongsPanel view={view(true, apart)} />)
    expect((screen.getByTestId('sg-greet-price') as HTMLInputElement).value).toBe('3.00')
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
