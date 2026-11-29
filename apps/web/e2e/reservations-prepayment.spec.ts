// Venue › Reservations, a booking whose prepayment is still wanted (#583; spec #322, half B), on a
// production build: the book of the Tonight test club with two confirmed bookings that owe their
// prepayment, on a venue that takes card payments through the simulated provider, worked by its
// owner on a tablet.
//
//   the "Prepayment pending" chip with the night's count, its row, Send payment link, which asks
//   for the email the guest's record does not hold; then Paid in cash, which names the amount
//   before recording it, and the chip one fewer.
//
// The fixture is scripts/seed-tonight-e2e.ts `book book-prepayment`; the test servers open the
// platform's prepayment gate (playwright.config.ts). The admin is read in English.
import { type BrowserContext, expect, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import {
  ADMIN_PASSWORD,
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_VENUE_NAME,
} from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const TABLET = { width: 1180, height: 820 }

/** The fixture's two bookings (`BOOK` in reservations-night.ts). */
const WITH_EMAIL = 'Христова'
const WITHOUT_EMAIL = 'Ангелова'

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

async function signIn(page: Page, email: string) {
  // Better Auth allows a few sign-ins per 10 seconds, and other specs signed in just before.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.goto('/venues')
    await page.getByLabel('Имейл').fill(email)
    await page.getByLabel('Парола').fill(ADMIN_PASSWORD)
    await page.getByRole('button', { name: 'Вход' }).click()
    try {
      await expect(page).toHaveURL(
        /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations)(\?.*)?)?$/,
        { timeout: 8_000 },
      )
      return
    } catch {
      await page.waitForTimeout(10_000)
    }
  }
  throw new Error(`could not sign in as ${email}`)
}

let venueId = ''
let owner: { context: BrowserContext; page: Page }

const rows = (page: Page) => page.getByTestId('rv-row')
const chip = (page: Page) => page.getByTestId('rv-filter-prepayment')
const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

async function openNight(page: Page) {
  await page.goto(`/venues/${venueId}/reservations`)
  await expect(page.getByTestId('reservations-night')).toBeVisible()
}

test.beforeAll(async ({ browser }) => {
  seed('seed')
  seed('book', 'book-prepayment')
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
  // The club's own book again: the paying set-up of this night is taken away with it.
  seed('book', 'book')
})

test('a payment link goes from the Pending chip, asking for the email the record lacks', async () => {
  const { page } = owner
  await openNight(page)

  // The chip carries the night's count of bookings whose money is still wanted.
  await expect(chip(page)).toContainText('Prepayment pending')
  await expect(chip(page)).toContainText('2')
  await chip(page).click()
  await expect(rows(page)).toHaveCount(2)
  const row = rows(page).filter({ hasText: WITHOUT_EMAIL })
  await expect(row.getByTestId('rv-prepay-word')).toHaveText('Prepayment pending')
  await row.getByTestId('rv-row-open').click()

  // The sheet says so in words, with Send payment link its first button.
  const sheet = page.getByTestId('rv-sheet')
  await expect(sheet.getByTestId('rv-prepay-state')).toContainText('Prepayment pending')
  await expect(sheet.getByTestId('rv-prepay-cash')).toBeVisible()
  await sheet.getByTestId('rv-prepay-link').click()

  // No address on the record: the dialog asks for one before it sends.
  const dialog = page.getByTestId('rv-prepay-link-dialog')
  await expect(dialog).toContainText(WITHOUT_EMAIL)
  await expect(page.getByTestId('rv-prepay-link-email')).toHaveValue('')
  await page.getByTestId('rv-prepay-link-send').click()
  await expect(dialog).toContainText("Type the guest's email.")
  await page.getByTestId('rv-prepay-link-email').fill('angelova@example.test')
  await page.getByTestId('rv-prepay-link-send').click()

  await expect(toast(page, `Payment link sent to ${WITHOUT_EMAIL}`)).toBeVisible()
  await expect(dialog).toHaveCount(0)
  // The money is still wanted until the guest pays: the booking stays on the chip.
  await expect(sheet.getByTestId('rv-prepay-state')).toContainText('Prepayment pending')
  await page.getByTestId('rv-close').click()
  await openNight(page)
  await expect(chip(page)).toContainText('2')
})

test('Paid in cash names the amount first, then takes the booking off the chip', async () => {
  const { page } = owner
  await openNight(page)
  await chip(page).click()
  await rows(page).filter({ hasText: WITH_EMAIL }).getByTestId('rv-row-open').click()

  const sheet = page.getByTestId('rv-sheet')
  await sheet.getByTestId('rv-prepay-cash').click()
  const dialog = page.getByTestId('rv-prepay-cash-dialog')
  await expect(dialog).toContainText(new RegExp(`${WITH_EMAIL} paid .*20[.,]00.* in cash\\?`))
  await page.getByTestId('rv-prepay-cash-dialog-do').click()

  await expect(toast(page, new RegExp(`paid in cash · ${WITH_EMAIL}`))).toBeVisible()
  await expect(sheet.getByTestId('rv-prepay-state')).toContainText('paid in cash')
  // Nothing is asked of the guest any more: no link, no second cash.
  await expect(sheet.getByTestId('rv-prepay-link')).toHaveCount(0)
  await expect(sheet.getByTestId('rv-prepay-cash')).toHaveCount(0)
  await page.getByTestId('rv-close').click()

  await openNight(page)
  await expect(chip(page)).toContainText('1')
})
