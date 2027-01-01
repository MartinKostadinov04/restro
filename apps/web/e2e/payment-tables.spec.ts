import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { leaveRoomForSignIn, noteSignIn, signInAs } from './sign-in'
import { ADMIN_EMAIL, ADMIN_PASSWORD, VENUE_NAME } from './support'
import { openTableFolds } from './tables-folds'

// Payment tables on the Table manager (#215, #961; D194) on a production build, in Bulgarian (the
// longest words), at the Paying Club venue on the simulated POS (it can take payments:
// scripts/seed-paying-e2e.ts), whose tables e2e/payment-tables-state.ts gives two bars. A table is a
// Payment table by its tag:
//
//   PT1  tagging a Guest table Payment asks first (its printed code stops working); the hint names
//        a bar by its name until the bar has a Payment table, and the bar then needs none.
//   PT2  tagging it Guest again is one tap; the hint comes back.
//   PT3  the hint names each bar without a payment table, and is gone once each has one.
//   PT4  a member without `settings.payment_tables` reads the tags as text and sees the hint, with no
//        control. An organisation member who holds the venue's Owner role can tag (the right is the
//        venue role's, not the organisation's), and their menu holds nothing else of an owner's.
//   A venue whose POS can't take payments shows none of the hint; no sideways scroll at 390 px.
//
// With SCREENSHOT_DIR set, it saves the screenshots there.
test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const OWNER = 'paying-owner@demo-club.test'
const VIEWER = 'paying-viewer@demo-club.test'
const VENUE_OWNER = 'paying-venue-owner@demo-club.test'
const PAYING_VENUE = 'Paying Club Sofia'

let venueId = ''

async function signIn(page: Page, email: string) {
  // A person who holds more than an operator's rights lands on the venue itself.
  await signInAs(page, email, {
    lands: /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations))?(\?.*)?$/,
  })
}

async function open(browser: Browser, email: string, width = 1280, height = 900) {
  const context = await browser.newContext({ viewport: { width, height } })
  const page = await context.newPage()
  await signIn(page, email)
  return { context, page }
}

const tables = () => `/venues/${venueId}/tables`

/**
 * The card of a Guest table of the Paying Club: tables 1 and 2 are in the Main bar and 3 in the Roof
 * bar, the bars in name order, so the Nth card is table N while all three are Guest tables.
 */
const card = (page: Page, number: 1 | 2 | 3) => page.getByTestId('table-card').nth(number - 1)

async function snapshot(page: Page, name: string) {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, name), fullPage: true })
}

async function noSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

/** Tags a Guest table Payment: the tag, and the answer to "the printed code will stop working". */
async function tagPayment(page: Page, number: 1 | 2 | 3) {
  await card(page, number).getByTestId('tag-payment').click()
  await page
    .getByTestId('confirm-leave-guest')
    .getByRole('button', { name: 'Махни от „За гости“' })
    .click()
}

test('seeds the venue, gives its tables two bars and finds it', async ({ browser }) => {
  runScript('./scripts/seed-paying-e2e.ts', 'seed')
  runScript('./e2e/payment-tables-state.ts', 'two-bars')
  const { context, page } = await open(browser, OWNER)
  await page
    .getByRole('link', { name: new RegExp(PAYING_VENUE) })
    .first()
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
  venueId = new URL(page.url()).pathname.split('/')[2] ?? ''
  expect(venueId).toMatch(/^vn_/)
  await context.close()
})

test('PT3: the hint names the bars without a payment table; PT1: tagging Payment asks first', async ({
  browser,
}) => {
  const { context, page } = await open(browser, OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  const banner = page.getByTestId('payment-tables-banner')
  await expect(banner).toContainText(
    'Main bar: още няма маса за плащане. Отбележете една от масите му като „За плащане“.',
  )
  await expect(banner).toContainText('Roof bar: още няма маса за плащане.')
  // The tables are listed by the bar the POS gives them.
  await expect(page.getByTestId('bar-name')).toHaveText(['Main bar', 'Roof bar'])
  await expect(page.getByTestId('group-payment')).toHaveCount(0)

  // Table 3 is a Guest table: leaving Guest names the consequence, and "keep" changes nothing.
  await card(page, 3).getByTestId('tag-payment').click()
  const dialog = page.getByTestId('confirm-leave-guest')
  await expect(dialog).toContainText('Отпечатаният код на маса 3 ще спре да работи.')
  await snapshot(page, 'payment-table-leave-guest.png')
  await dialog.getByRole('button', { name: 'Отказ' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByTestId('group-payment')).toHaveCount(0)

  await tagPayment(page, 3)
  await expect(page.getByText('Маса 3 е отбелязана като „За плащане“.')).toBeVisible()
  await expect(page.getByTestId('group-payment').getByTestId('group-trigger')).toHaveText(
    'Маси за плащане (1)',
  )
  // The Roof bar has no Guest table left, and the Main bar still needs a payment table.
  await expect(banner).toContainText('Main bar')
  await expect(banner).not.toContainText('Roof bar')
  await snapshot(page, 'payment-table-tagged.png')
  await context.close()
})

test('PT2: tagging it Guest again is one tap, and the hint returns', async ({ browser }) => {
  const { context, page } = await open(browser, OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  const group = page.getByTestId('group-payment')
  await group.getByTestId('group-trigger').click()
  const row = group.getByTestId('pos-row')
  await expect(row.getByTestId('code-status')).toHaveText('Няма код')
  await row.getByTestId('tag-guest').click()
  // Table 3 is the Roof bar's only table, so that bar has no list of Guest cards open (none exists
  // yet; tables 1 and 2 are the Main bar's): the area is closed, and the toast says where it went.
  await expect(page.getByText(/^Маса 3 вече е в /)).toBeVisible()
  await expect(page.getByTestId('group-payment')).toHaveCount(0)
  await expect(async () => {
    await openTableFolds(page)
    await expect(card(page, 3).getByTestId('tag-guest')).toHaveAttribute('aria-pressed', 'true', {
      timeout: 1000,
    })
  }).toPass()
  // The Roof bar has a Guest table and no payment table again.
  await expect(page.getByTestId('payment-tables-banner')).toContainText('Roof bar')

  // Leave it as the next tests expect it: table 3 is the Roof bar's payment table.
  await tagPayment(page, 3)
  await expect(page.getByText('Маса 3 е отбелязана като „За плащане“.')).toBeVisible()
  await expect(page.getByTestId('payment-tables-banner')).not.toContainText('Roof bar')
  await context.close()
})

test('PT4: a member without the right reads the tags and the hint, with no control', async ({
  browser,
}) => {
  const { context, page } = await open(browser, VIEWER, 390, 844)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await expect(page.getByTestId('payment-tables-banner')).toContainText('Main bar')
  // The tags are text: never a control that would be refused.
  await expect(page.getByTestId('tag-control')).toHaveCount(0)
  await expect(page.getByTestId('tag-badge').first()).toBeVisible()
  await expect(page.getByTestId('tick-all')).toHaveCount(0)
  await expect(page.getByTestId('change-table')).toHaveCount(0)
  // Never a disabled menu: there is no menu at all.
  await expect(page.getByTestId('table-menu')).toHaveCount(0)
  await snapshot(page, 'payment-tables-read-only-phone.png')
  await noSidewaysScroll(page)
  await context.close()
})

test('an older sign-in asks for the password, then the tag goes through; the hint is gone', async ({
  browser,
}) => {
  const { context, page } = await open(browser, OWNER, 390, 844)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('payment-tables-banner')).toContainText('Main bar')
  runScript('./e2e/payment-tables-state.ts', 'old-sign-in', OWNER)

  await tagPayment(page, 1)
  const password = page.getByRole('dialog').filter({ hasText: 'Въведете паролата си' })
  await expect(password).toBeVisible()
  await password.getByLabel('Парола').fill(ADMIN_PASSWORD)
  await leaveRoomForSignIn(page)
  noteSignIn()
  await password.getByRole('button', { name: 'Потвърди' }).click()
  await expect(page.getByText('Маса 1 е отбелязана като „За плащане“.')).toBeVisible()
  // Every bar with a Guest table has a Payment table: no hint.
  await expect(page.getByTestId('payment-tables-banner')).toHaveCount(0)
  await snapshot(page, 'payment-tables-all-marked-phone.png')
  await noSidewaysScroll(page)
  await context.close()
})

test('a member with the venue’s Owner role can tag a table; their menu holds nothing else', async ({
  browser,
}) => {
  const { context, page } = await open(browser, VENUE_OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  // Their role holds none of what the card menu offers (codes, Hide, Delete), so there is no menu.
  await expect(page.getByTestId('table-menu')).toHaveCount(0)
  await tagPayment(page, 1)
  await expect(page.getByText('Маса 2 е отбелязана като „За плащане“.')).toBeVisible()
  await context.close()
})

test('a POS venue whose POS can’t take payments shows none of it', async ({ browser }) => {
  const { context, page } = await open(browser, ADMIN_EMAIL)
  await page
    .getByRole('link', { name: new RegExp(VENUE_NAME) })
    .first()
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
  const demoVenue = new URL(page.url()).pathname.split('/')[2] ?? ''
  await page.goto(`/venues/${demoVenue}/tables`)
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await expect(page.getByTestId('payment-tables-banner')).toHaveCount(0)
  await expect(page.getByTestId('table-bar')).toHaveCount(0)
  await expect(page.getByTestId('mark-payment-table')).toHaveCount(0)
  await context.close()
})

test('leaves the venue as the other specs expect it', async () => {
  runScript('./e2e/payment-tables-state.ts', 'no-bars')
})
