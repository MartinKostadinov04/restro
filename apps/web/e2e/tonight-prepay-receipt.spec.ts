// A booking's prepayment whose receipt the till owes (#585; D175), on a production build: the
// `book-prepay-receipt` book of scripts/seed-tonight-e2e.ts (scripts/e2e/reservations-night.ts).
// Колева's €50.00 was taken at Confirm forty minutes ago and the POS did not issue its receipt, so
// the to-do waits in "Needs you" from the capture, as `prepayment.receipt` leaves it.
//
//   - the bar tablet reads whose prepayment it is, how much and from when, and closes the to-do in
//     two taps and the number (the field, then Save), with no PIN: the row leaves and stays gone;
//   - a waiter's own phone, in Bulgarian at 390 px, reads the same row (his Staff role works
//     tonight's reservations, so it names the guest) with no sideways scroll; a role that may not
//     answer Needs you sees no field (prepay-receipt-row.test.tsx);
//   - the owner's Log words the number typed back.
//
// The issue itself at capture (the POS's four outcomes) is the worker's integration test
// (apps/worker/tests/prepayment-receipt.test.ts); the card is taken through the provider only in
// its sandbox (booking-prepayment.spec.ts). The admin is read in English unless a test says.
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_TABLET_EMAIL,
  TONIGHT_WAITER_EMAIL,
} from './support'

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
  await signInAs(page, email, { lands: /\/venues\/vn_[^/?]+|\/venues$/ })
  if (/\/venues\/vn_/.test(page.url())) return
  // The bar tablet's account holds no role at the venue, so it opens none of its screens until the
  // test makes its session the venue's shared device (D157); then `/venues` sends it to Tonight.
  if (email === TONIGHT_TABLET_EMAIL) return
  // A staff-only account is sent on into its venue a moment after the list address shows.
  await page
    .getByRole('link', { name: /Tonight Club/ })
    .first()
    .click({ timeout: 5_000 })
    .catch(() => undefined)
  await expect(page).toHaveURL(/\/venues\/vn_/, { timeout: 20_000 })
}

/** The taps of one story, counted: every click on a control goes through `tap`. */
class Taps {
  count = 0
  async tap(target: Locator) {
    this.count += 1
    await target.click()
  }
}

async function person(
  browser: import('@playwright/test').Browser,
  email: string,
  viewport: { width: number; height: number },
  locale: 'en' | 'bg' = 'en',
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  await signIn(page, email)
  await context.addCookies([
    { name: 'NEXT_LOCALE', value: locale, url: new URL(page.url()).origin },
  ])
  return { context, page }
}

/** The venue's own address, `/venues/<id>`, from whichever of its screens the page is on. */
const venueUrl = (page: Page) => /^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''

async function open(page: Page, view = 'actions') {
  const suffix = view === 'actions' ? '' : `?view=${view}`
  await page.goto(`${venueUrl(page)}/tonight${suffix}`)
  await expect(page.getByTestId('tonight')).toBeVisible()
}

const todo = (page: Page) => page.locator('[data-testid="action-row"][data-kind="prepay_receipt"]')
const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

let tablet: { context: BrowserContext; page: Page }
let owner: { context: BrowserContext; page: Page }
let waiter: { context: BrowserContext; page: Page }

test.beforeAll(async ({ browser }) => {
  seed('seed')
  tablet = await person(browser, TONIGHT_TABLET_EMAIL, TABLET)
  owner = await person(browser, TONIGHT_OWNER_EMAIL, TABLET)
  waiter = await person(browser, TONIGHT_WAITER_EMAIL, PHONE, 'bg')
  // The bar tablet's session becomes a shared device, seeded directly: in the app a staff account
  // does it on Tonight with "Make this the bar tablet".
  seed('device', TONIGHT_TABLET_EMAIL)
  // A shared device opens on Tonight (D122 §7).
  await tablet.page.goto('/venues')
  await expect(tablet.page).toHaveURL(/\/venues\/vn_[^/?]+\/tonight/)
  seed('night', 'empty')
  seed('book', 'book-prepay-receipt')
})

test.afterAll(async () => {
  await tablet?.context.close()
  await owner?.context.close()
  await waiter?.context.close()
})

test('the to-do says whose prepayment, how much and from when, with the field to type the number', async () => {
  const { page } = tablet
  await open(page)
  await expect(todo(page)).toHaveCount(1)
  // Forty minutes back crosses midnight in the venue's zone when the run starts just after it:
  // the due time then carries its day.
  await expect(todo(page)).toContainText(
    /Issue the receipt for Колева's prepayment of €50\.00, due (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}/,
  )
  await expect(todo(page).getByLabel('Receipt number')).toBeVisible()
  // Save waits for a number.
  await expect(todo(page).getByRole('button', { name: 'Save' })).toBeDisabled()
})

test('a waiter’s phone reads the row in Bulgarian at 390 px, with no sideways scroll', async () => {
  const { page } = waiter
  await open(page)
  const row = todo(page)
  await expect(row).toHaveCount(1)
  await expect(row).toContainText(
    /Издайте касова бележка за предплащането на Колева от 50,00\s€, дължима от (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}/,
  )
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false,
  )
  expect(await row.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false)
})

test('two taps and the number close it on the shared tablet, with no PIN', async () => {
  const { page } = tablet
  await open(page)
  const taps = new Taps()
  const field = todo(page).getByLabel('Receipt number')
  await taps.tap(field)
  await field.pressSequentially('0000042')
  await taps.tap(todo(page).getByRole('button', { name: 'Save' }))
  await expect(page.getByTestId('pin-sheet')).toHaveCount(0)
  await expect(toast(page, 'Receipt number saved')).toBeVisible()
  await expect(todo(page)).toHaveCount(0)
  expect(taps.count).toBe(2)
  // Saved, it stays closed.
  await open(page)
  await expect(todo(page)).toHaveCount(0)
})

test('the owner’s Log words the number typed back', async () => {
  const { page } = owner
  await page.goto(`${venueUrl(page)}/tonight?view=log`)
  await expect(page.getByTestId('tonight-log')).toBeVisible()
  await expect(page.getByTestId('log-list')).toContainText("typed the prepayment receipt's number")
})
