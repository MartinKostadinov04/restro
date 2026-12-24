// Ending the night (#332), on a production build: the Tonight test club's owner ends the night
// early on a tablet, then puts one party back on its own sheet.
//
//   the confirm dialog's preview with its open-bills count and the warning before the closing hour,
//   "Keep the night open" closing nothing, the night ended (banner on Tonight and on Reservations,
//   the bills-still-open row on Tonight), one No-show put back with its Undo while the other stays
//   closed (there is no bulk undo), and both Bulgarian buttons whole at 390 px.
//
// The closing hour's own tick, the sweep once the night has passed, a held card keeping its table
// and the count written once are pinned on Postgres (packages/core night-end.test.ts) and as rules
// (night-end-rules.test.ts); the worker does not run here.
//
// The fixture: scripts/seed-tonight-e2e.ts `night busy` (open tables, Table 1 with a sent order placed onto
// its bill) and `book book` (Иванова booked past her hour and Димитров still to come, both
// Reserved; Петров seated). e2e/night-end-hours.ts gives the club a closing hour a few hours
// ahead of whenever this runs and prints the hour it chose, so ending the night now is ending it
// early at any hour of the day (#1074); it puts the club's service day back afterwards, because the
// other specs that share the club date their rows by it. The admin is read in English, then in
// Bulgarian for the 390 px check.
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { runScript, runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import { TONIGHT_OWNER_EMAIL, TONIGHT_PIN_PEPPER, TONIGHT_VENUE_NAME } from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const TABLET = { width: 1180, height: 820 }
const PHONE = { width: 390, height: 844 }

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

async function signIn(page: Page, email: string) {
  await signInAs(page, email, { lands: /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations))?$/ })
}

let venueId = ''
let owner: { context: BrowserContext; page: Page }

interface NightHours {
  /** The closing hour the fixture chose, `HH:MM`. */
  readonly closes: string
  readonly dayEndsAt: string
  /** The club's hours and service day before the fixture ran, to be handed back after. */
  readonly was: string
}

/** The hours fixture's own account of what it wrote: the test asserts that, never a figure beside it. */
function nightHoursFrom(printed: string): NightHours {
  const line = printed
    .trim()
    .split('\n')
    .filter((one) => one.startsWith('{'))
    .at(-1)
  if (line === undefined) throw new Error(`night-end-hours printed no JSON:\n${printed}`)
  const read: unknown = JSON.parse(line)
  const has = (key: string) =>
    typeof read === 'object' &&
    read !== null &&
    typeof (read as Record<string, unknown>)[key] === 'string'
  if (!has('closes') || !has('dayEndsAt') || !has('was')) {
    throw new Error(`night-end-hours printed something else:\n${line}`)
  }
  return read as NightHours
}

let hours: NightHours

const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })
const rows = (page: Page) => page.getByTestId('rv-row')
const sheet = (page: Page) => page.getByTestId('rv-sheet')

async function openTonight(page: Page) {
  await page.goto(`/venues/${venueId}/tonight`)
  await expect(page.getByRole('button', { name: /^(More actions|Още действия)$/ })).toBeVisible()
}

async function openReservations(page: Page) {
  await page.goto(`/venues/${venueId}/reservations`)
  await expect(page.getByTestId('reservations-night')).toBeVisible()
}

/** Opens the dialog from Tonight's tables menu and waits for its preview to be counted. */
async function openDialog(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: /^(More actions|Още действия)$/ }).click()
  await page.getByTestId('night-end-open').click()
  const dialog = page.getByTestId('night-end-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-busy', 'false')
  return dialog
}

/** The element's text fits its box: nothing clipped sideways at this width. */
async function fitsWhole(button: Locator) {
  await expect(button).toBeVisible()
  const { scroll, client, right, viewport } = await button.evaluate((el) => ({
    scroll: el.scrollWidth,
    client: el.clientWidth,
    right: el.getBoundingClientRect().right,
    viewport: document.documentElement.clientWidth,
  }))
  expect(scroll).toBeLessThanOrEqual(client)
  expect(right).toBeLessThanOrEqual(viewport)
}

async function inBulgarianOnAPhone(page: Page) {
  await page.setViewportSize(PHONE)
  await owner.context.addCookies([
    { name: 'NEXT_LOCALE', value: 'bg', url: new URL(page.url()).origin },
  ])
}

async function inEnglishOnATablet(page: Page) {
  await page.setViewportSize(TABLET)
  await owner.context.addCookies([
    { name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin },
  ])
}

test.beforeAll(async ({ browser }) => {
  seed('seed')
  // The club's clock first: the night and the book are dated by its service day
  // (scripts/seed-tonight-e2e.ts), so the hours have to be in place before any of it is seeded.
  hours = nightHoursFrom(runScript('./e2e/night-end-hours.ts', 'set'))
  seed('night', 'busy')
  seed('book', 'book')
  const context = await browser.newContext({ viewport: TABLET })
  const page = await context.newPage()
  await signIn(page, TONIGHT_OWNER_EMAIL)
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  owner = { context, page }
  await page
    .getByRole('link', { name: new RegExp(TONIGHT_VENUE_NAME) })
    .first()
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
  venueId = new URL(page.url()).pathname.split('/')[2] ?? ''
})

test.afterAll(async () => {
  await owner?.context.close()
  // The club as the other specs expect it: its own hours and service day back, no open table, a
  // fresh book.
  runScript('./e2e/night-end-hours.ts', 'clear', hours.was)
  seed('night', 'empty')
  seed('book', 'book')
})

test('the preview counts the open bills and warns before the closing hour; Keep closes nothing', async () => {
  const { page } = owner
  await openTonight(page)
  await expect(page.getByTestId('night-ended')).toHaveCount(0)

  const dialog = await openDialog(page)
  await expect(dialog.getByRole('heading')).toHaveText('End the night now?')
  // The consequence, one line each (S13): the open tables close for phones, the open bills stay
  // in the POS, Петров finishes and the two booked parties become No-show.
  await expect(dialog.getByTestId('night-end-preview')).toHaveText('No phone can order after that.')
  await expect(dialog.getByTestId('night-end-codes')).toHaveText(/^\d+ tables? closes? for phones$/)
  await expect(dialog.getByTestId('night-end-bills')).toHaveText(/^\d+ bills? stays? open in .+$/)
  await expect(dialog.getByTestId('night-end-finished')).toHaveText('Finished: 1')
  await expect(dialog.getByTestId('night-end-noshows')).toHaveText('No-shows: 2')
  // The closing hour that has not come yet.
  await expect(dialog.getByTestId('night-end-early')).toContainText(
    `Your club closes at ${hours.closes}.`,
  )
  await expect(dialog.getByTestId('night-end-confirm')).toHaveText('End the night early')

  // Keeping the night open is the safe way out: nothing closed, nothing written.
  await dialog.getByRole('button', { name: 'Keep the night open' }).click()
  await expect(dialog).toHaveCount(0)
  await openTonight(page)
  await expect(page.getByTestId('night-ended')).toHaveCount(0)
  await expect(page.locator('[data-testid="action-row"][data-kind="night_end"]')).toHaveCount(0)

  // In Bulgarian at 390 px the menu's „Приключи вечерта“ reads whole, and so does the confirm.
  await inBulgarianOnAPhone(page)
  await page.goto(`/venues/${venueId}/tonight`)
  // On a phone Tonight shows one part at a time: the tables menu sits on the Tables part.
  await page.getByRole('button', { name: 'Маси', exact: true }).click()
  await page.getByRole('button', { name: 'Още действия' }).click()
  const item = page.getByTestId('night-end-open')
  await expect(item).toHaveText('Приключи вечерта')
  await fitsWhole(item)
  await item.click()
  const confirm = page.getByTestId('night-end-confirm')
  await expect(confirm).toBeEnabled()
  await fitsWhole(confirm)
  await page
    .getByTestId('night-end-dialog')
    .getByRole('button', { name: /^Остави/ })
    .click()
  await inEnglishOnATablet(page)
})

test('ending it closes the night: the banner on Tonight and Reservations, and the bills row', async () => {
  const { page } = owner
  await openTonight(page)
  const dialog = await openDialog(page)
  const bills = (await dialog.getByTestId('night-end-bills').textContent()) ?? ''
  const count = Number(/^(\d+)/.exec(bills)?.[1])
  expect(count).toBeGreaterThan(0)

  await dialog.getByTestId('night-end-confirm').click()
  await expect(toast(page, 'The night is ended')).toBeVisible()
  // The bills the close left open are one alert row, with the hour and where to close them; it
  // says the night ended, so the banner that says it too stays away (S13: the notice once).
  const row = page.locator('[data-testid="action-row"][data-kind="night_end"]')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(`${count} bill`)
  await expect(row).toContainText('The night ended at')
  await expect(page.getByTestId('night-ended')).toHaveCount(0)
  // The night has ended and every table closed with it (no card is held in this night), so the
  // tables menu has nothing left to offer: neither Close all nor ending the night again.
  await expect(page.getByRole('button', { name: 'More actions' })).toHaveCount(0)

  await openReservations(page)
  // The banner names the night by its date (S23), never "this night".
  await expect(page.locator('[data-testid="rv-banner"][data-kind="closed"]')).toContainText(
    /The night of \d{1,2} [A-Z][a-z]+ is closed\./,
  )
  await expect(rows(page).filter({ hasText: 'Иванова' })).toContainText('No-show')
  await expect(rows(page).filter({ hasText: 'Димитров' })).toContainText('No-show')
  await expect(rows(page).filter({ hasText: 'Петров' })).toContainText('Finished')
})

test('one reservation is put back on its own sheet, with an Undo; the others stay closed', async () => {
  const { page } = owner
  await openReservations(page)
  await rows(page).filter({ hasText: 'Иванова' }).click()
  await expect(sheet(page)).toBeVisible()
  // Two taps: the button, and no confirmation after it.
  await sheet(page).getByTestId('rv-put-back').click()
  const back = toast(page, 'Иванова is back on the night.')
  await expect(back).toBeVisible()
  await expect(back.getByRole('button', { name: 'Undo' })).toBeVisible()
  await expect(rows(page).filter({ hasText: 'Иванова' })).toContainText('Coming')
  // One reservation, never the night: Димитров is still a No-show.
  await expect(rows(page).filter({ hasText: 'Димитров' })).toContainText('No-show')

  // The Undo gives the party back to the night's end.
  await back.getByRole('button', { name: 'Undo' }).click()
  await expect(toast(page, 'Closed again, as the night’s end left it.')).toBeVisible()
  await expect(rows(page).filter({ hasText: 'Иванова' })).toContainText('No-show')
})

test('in Bulgarian at 390 px the put-back button reads whole', async () => {
  const { page } = owner
  await inBulgarianOnAPhone(page)
  await openReservations(page)
  await rows(page).filter({ hasText: 'Димитров' }).click()
  const button = sheet(page).getByTestId('rv-put-back')
  await expect(button).toHaveText('Върни резервацията')
  await fitsWhole(button)
})
