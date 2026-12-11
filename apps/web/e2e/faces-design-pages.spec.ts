import { expect, type Page, test } from '@playwright/test'
import { stringsFor } from '@restro/shell'
import { styleCases } from '@restro/shell/testing'

import { fillGuest, openBooking, PHONE_390 } from './booking-guest'
import { withAudit } from './faces-audit'
import { measure } from './faces-floors'
import { runScript, runScriptWith } from './global-setup'

// The pages a template draws beside the menu, in every Style (#730, D130): the song page (#524) and
// the booking page (#577). faces-design.spec.ts sweeps the menu and faces-design-screens.spec.ts the
// five guest-feature screens; these two pages had no sweep, so their floors could only be seen on a
// phone. The same measures as there (faces-floors.ts):
//
//   touch targets   every button, link and radio is at least 44 x 44 px
//   overflow        no sideways scroll, nothing sticks out of the screen
//   text            12 px at the least, 16 px in an input
//   contrast        every text reads at 4.5:1 (3:1 when large), as the browser paints it
//
// Each page is published in each Style by its own fixture (E2E_SEED_STYLE, read by
// scripts/lib/seed-demo-bar-table.ts), then walked through the states its fixture can reach, and
// each state is measured at every width on a light and a dark screen. A page that a template adds
// later joins with one entry in PAGES below, not a spec of its own. The Styles come from
// `styleCases`, so a new Style file joins with no edit here.
test.use({ ...PHONE_390 })
// Not serial: one Style that breaks a floor fails its own test and the others still run (one worker
// runs them in order, so the fixtures never meet).
test.setTimeout(420_000)

const PORT = Number(process.env.E2E_PORT ?? 3100)
const SIM = `127.0.0.1:${PORT + 3}`
const FACE = '[data-face="editorial-market"]:not([data-testid])'
const WIDTHS = [320, 390, 820, 1280] as const
const SCHEMES = ['light', 'dark'] as const
const STYLES = styleCases().map((one) => one.id.slice('style:'.length))
/** How long a wait for a server round trip is given (as in songs-guest.spec.ts). */
const ROUND_TRIP = 60_000

/** Measures the state on the screen now at every width and both schemes, then puts the phone back. */
async function measureState(page: Page, state: string): Promise<string[]> {
  const problems: string[] = []
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme })
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 844 })
      problems.push(...(await measure(page, `${state}, ${scheme}, ${width} px`, FACE)))
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize(PHONE_390.viewport)
  return problems
}

function lastLine<T>(output: string, event: string): T {
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => candidate.includes(event))
  if (!line) throw new Error(`the seed printed no ${event}:\n${output}`)
  return JSON.parse(line) as T
}

/** One page a template draws: how to publish it in a Style, and the walk through its states. */
interface FacePage {
  readonly name: string
  readonly sweep: (page: Page, style: string) => Promise<string[]>
}

const SONGS = stringsFor('bg_BG').songs

/** The song page, in Bulgarian (the longer lines): closed, search with results, decide, and a request with the DJ. */
async function songPage(page: Page, style: string): Promise<string[]> {
  const { path } = lastLine<{ path: string }>(
    runScriptWith({ E2E_SEED_STYLE: style }, './scripts/seed-songs-guest-e2e.ts', 'seed', SIM),
    'seed_songs_guest_e2e_done',
  )
  const open = async () => {
    await page.goto(`${path}?lang=bg`)
    await expect(page.getByTestId('menu-skeleton')).toHaveCount(0, { timeout: ROUND_TRIP })
    await expect(page.locator(FACE)).toBeVisible({ timeout: ROUND_TRIP })
  }
  const search = async () => {
    const box = page.getByRole('searchbox')
    await expect(box).toBeVisible({ timeout: ROUND_TRIP })
    await box.fill('Mid')
    const results = page.getByRole('list', { name: SONGS.search.results })
    await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
    return results
  }
  const problems: string[] = []

  runScript('./scripts/e2e/songs-guest.ts', 'closed')
  await open()
  await expect(page.getByRole('heading', { name: SONGS.closed.title })).toBeVisible({
    timeout: ROUND_TRIP,
  })
  problems.push(...(await measureState(page, 'closed')))

  // A priced night: the results, then the decision with its amount and the hold wording.
  runScript('./scripts/e2e/songs-guest.ts', 'night')
  await open()
  const results = await search()
  problems.push(...(await measureState(page, 'search')))
  await results.getByRole('button', { name: /Midnight Drive/ }).click()
  await expect(page.getByRole('region', { name: SONGS.decide.title })).toBeVisible()
  await expect(page.getByTestId('hold-rule')).toBeVisible()
  problems.push(...(await measureState(page, 'decide')))

  // A free night: sent at once with no card, so the request reaches the DJ with no payment (a
  // priced one waits for its hold first; a free one is with the DJ at once).
  runScript('./scripts/e2e/songs-guest.ts', 'free')
  await open()
  await (await search()).getByRole('button', { name: /Midnight Drive/ }).click()
  await page.getByRole('button', { name: SONGS.decide.sendFree, exact: true }).click()
  await expect(page.getByTestId('song-request')).toHaveAttribute('data-stage', 'with_dj', {
    timeout: ROUND_TRIP,
  })
  problems.push(...(await measureState(page, 'with the DJ')))
  return problems
}

/** The booking page: the form, a closed night, the plan of spots, the Areas, sent, and booking off. */
async function bookingPage(page: Page, style: string): Promise<string[]> {
  const seed = (on: 'on' | 'off', may: 'night' | 'area' | 'spot') =>
    lastLine<{ path: string; open: string; closed: string }>(
      runScriptWith(
        { E2E_SEED_STYLE: style },
        './scripts/seed-booking-e2e.ts',
        'seed',
        SIM,
        on,
        may,
      ),
      'seed_booking_e2e_done',
    )
  const problems: string[] = []

  const night = seed('on', 'night')
  await openBooking(page, night.path)
  await page.getByLabel('Night').selectOption(night.open)
  await fillGuest(page, 'Mira Ivanova')
  problems.push(...(await measureState(page, 'the form')))
  await page.getByLabel('Night').selectOption(night.closed)
  await expect(page.locator('[data-page="booking"]').getByRole('alert')).toBeVisible()
  problems.push(...(await measureState(page, 'a closed night')))
  await page.getByLabel('Night').selectOption(night.open)
  await page.getByRole('button', { name: 'Send the request' }).click()
  await expect(page.getByRole('status')).toContainText('Your request is with the club', {
    timeout: ROUND_TRIP,
  })
  problems.push(...(await measureState(page, 'sent')))

  const spot = seed('on', 'spot')
  await openBooking(page, spot.path)
  await page.getByLabel('Night').selectOption(spot.open)
  await expect(page.getByRole('group', { name: 'Your spot' })).toBeVisible()
  problems.push(...(await measureState(page, 'the plan')))

  const area = seed('on', 'area')
  await openBooking(page, area.path)
  await page.getByLabel('Night').selectOption(area.open)
  await expect(page.getByLabel('Area')).toBeVisible()
  problems.push(...(await measureState(page, 'the Areas')))

  const off = seed('off', 'night')
  await page.goto(`${off.path}?lang=en`)
  await expect(page.getByRole('heading', { name: 'No online bookings' })).toBeVisible({
    timeout: ROUND_TRIP,
  })
  problems.push(...(await measureState(page, 'booking off')))
  return problems
}

const PAGES: readonly FacePage[] = [
  { name: 'the song page', sweep: songPage },
  { name: 'the booking page', sweep: bookingPage },
]

for (const facePage of PAGES) {
  for (const style of STYLES) {
    test(`${facePage.name} in ${style} holds every floor in each state, light and dark, at ${WIDTHS.join(', ')} px`, async ({
      page,
    }) => {
      await withAudit(page)
      expect(await facePage.sweep(page, style)).toEqual([])
    })
  }
}
