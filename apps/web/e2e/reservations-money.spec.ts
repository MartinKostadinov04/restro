// Venue › Reservations, the money on a booking (#584; spec #322 stories 21–22; D136), on a
// production build: the book of the Tonight test club, worked by its owner on a tablet and read by
// a waiter whose role works the night.
//
//   "Record money…" on the party's sheet fills the Money line in by hand (amount and how it came);
//   Cancel then asks what happens to the money inside its own dialog — Do without an answer says
//   so and writes nothing — and the answer is on the sheet, in its history and in Tonight's Log; a
//   role that may not change the money reads the line only, with one line saying who may.
//
// The fixture is scripts/seed-tonight-e2e.ts `book` (scripts/e2e/reservations-night.ts): Димитров
// is a party still coming, with no money on it. The admin is read in English.
import { type BrowserContext, expect, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_VENUE_NAME,
  TONIGHT_WAITER_EMAIL,
} from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const TABLET = { width: 1180, height: 820 }

/** The party of the fixture still coming tonight, with nothing paid. */
const PARTY = 'Димитров'

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

async function person(
  browser: import('@playwright/test').Browser,
  email: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: TABLET })
  const page = await context.newPage()
  await signInAs(page, email, { lands: /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations))?$/ })
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  return { context, page }
}

let venueId = ''
let owner: { context: BrowserContext; page: Page }

const toast = (page: Page, text: string) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

/** Opens the night's list, then the party's sheet, and answers with its Money section. */
async function openMoney(page: Page) {
  await page.goto(`/venues/${venueId}/reservations`)
  await expect(page.getByTestId('reservations-night')).toBeVisible()
  await page.getByTestId('rv-row').filter({ hasText: PARTY }).click()
  await expect(page.getByTestId('rv-sheet')).toBeVisible()
  await expect(page.getByTestId('rv-money')).toBeVisible()
  return page.getByTestId('rv-money')
}

test.beforeAll(async ({ browser }) => {
  seed('seed')
  seed('book', 'book')
  owner = await person(browser, TONIGHT_OWNER_EMAIL)
  await owner.page
    .getByRole('link', { name: new RegExp(TONIGHT_VENUE_NAME) })
    .first()
    .click()
  await expect(owner.page).toHaveURL(/\/venues\/vn_[^/?]+/)
  venueId = new URL(owner.page.url()).pathname.split('/')[2] ?? ''
})

test.afterAll(async () => {
  await owner?.context.close()
})

test('money is recorded by hand on the sheet: the amount and how it came', async () => {
  const { page } = owner
  const money = await openMoney(page)
  await expect(page.getByTestId('rv-money-none')).toHaveText('No money on this reservation')

  await page.getByTestId('rv-money-record').click()
  const dialog = page.getByTestId('rv-money-dialog')
  await expect(dialog).toBeVisible()
  // Record with nothing filled in says what is missing, in place; nothing is written.
  await page.getByTestId('rv-money-dialog-do').click()
  await expect(dialog).toContainText('Type an amount, like 30 or 30.50.')
  await expect(dialog).toContainText('Choose how it came.')

  await page.getByTestId('rv-money-amount').fill('30')
  await dialog.getByText('Cash', { exact: true }).click()
  await page.getByTestId('rv-money-dialog-do').click()
  await expect(toast(page, 'Money recorded')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('rv-money-line')).toHaveText(/30\.00.*· Cash$/)
  await expect(money).toBeVisible()
})

test('Cancel asks what happens to the money, and the answer is on the sheet and in the Log', async () => {
  const { page } = owner
  await openMoney(page)
  await page.getByTestId('rv-cancel').click()
  const dialog = page.getByTestId('rv-cancel-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('rv-money-question')).toContainText(/What happens to the .*30\.00/)

  // Do is never disabled: without an answer the question says so, and the booking stays.
  await page.getByTestId('rv-cancel-dialog-do').click()
  await expect(dialog).toContainText('Choose what happens to the money.')
  await expect(dialog).toBeVisible()

  await page.getByTestId('rv-money-question').getByText('To be given back', { exact: true }).click()
  await page.getByTestId('rv-cancel-dialog-do').click()
  await expect(toast(page, 'Reservation cancelled.')).toBeVisible()
  await expect(dialog).toHaveCount(0)

  // The sheet reads it again: Cancelled, and the money still to be given back.
  await expect(page.getByTestId('rv-sheet')).toContainText('Cancelled')
  await expect(page.getByTestId('rv-money-to-give-back')).toHaveText(
    'The money will be given back — mark it when you do',
  )
  await expect(page.getByTestId('rv-history')).toContainText('Money: to be given back')

  // Tonight's Log says it too, in one sentence and with no name.
  await page.goto(`/venues/${venueId}/tonight?view=log`)
  await expect(page.getByTestId('log-list')).toContainText('Money: to be given back')
  await expect(page.getByTestId('log-list')).toContainText('Money recorded on this reservation')
})

test('a role that may not change the money reads the line only', async ({ browser }) => {
  const waiter = await person(browser, TONIGHT_WAITER_EMAIL)
  try {
    await openMoney(waiter.page)
    await expect(waiter.page.getByTestId('rv-money-line')).toHaveText(/30\.00.*· Cash$/)
    await expect(waiter.page.getByTestId('rv-money-record')).toHaveCount(0)
    await expect(waiter.page.getByTestId('rv-money-cant')).toHaveText(
      'Only someone who sets the pay rule records the money.',
    )
  } finally {
    await waiter.context.close()
  }
})
