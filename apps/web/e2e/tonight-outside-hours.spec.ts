// Opening tables by hand outside opening hours (#1338), on a production build: Restro asks before
// it opens one table or all of them, "leave it closed" opens nothing, and "open it anyway" opens
// what was asked for. Which moments are outside the hours, what the opened table's phones may do
// and when it closes are pinned on Postgres (packages/core outside-hours.test.ts).
//
// The fixture: scripts/seed-tonight-e2e.ts `night busy` (four of six tables open, 5 and 6 closed).
// e2e/night-end-hours.ts `none` takes the club's opening hours away, so any moment this runs at is
// outside them, and `clear` puts them back for the other specs that share the club. The admin is
// read in English.
import { type BrowserContext, expect, type Page, test } from '@playwright/test'

import { runScript, runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import { TONIGHT_PIN_PEPPER, TONIGHT_WAITER_EMAIL } from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

/** The clock `none` replaced, from the line it prints: handed back to `clear` unread. */
function clockFrom(printed: string): string {
  const line = printed.split('\n').find((candidate) => candidate.startsWith('{"was"'))
  const value: unknown = line === undefined ? null : JSON.parse(line)
  if (typeof value !== 'object' || value === null || !('was' in value)) {
    throw new Error(`night-end-hours printed no clock:\n${printed}`)
  }
  return String(value.was)
}

const tile = (page: Page, name: string) =>
  page.locator(`[data-testid="table-tile"][aria-label^="${name}"]`)
const toast = (page: Page, text: string) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })
const openCount = (page: Page) => page.getByTestId('open-count')
const question = (page: Page) => page.getByTestId('tonight-outside-hours')

let waiter: { context: BrowserContext; page: Page }
let clock: string | null = null

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000)
  seed('seed')
  clock = clockFrom(runScript('./e2e/night-end-hours.ts', 'none'))
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } })
  const page = await context.newPage()
  waiter = { context, page }
  await signInAs(page, TONIGHT_WAITER_EMAIL, {
    lands: /\/venues\/vn_[^/?]+\/(studio|tonight|reservations)|\/venues$/,
  })
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
})

test.afterAll(async () => {
  await waiter?.context.close()
  if (clock !== null) runScript('./e2e/night-end-hours.ts', 'clear', clock)
  seed('night', 'empty')
})

test.beforeEach(async () => {
  const { page } = waiter
  seed('night', 'busy')
  const venue = /^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''
  await page.goto(`${venue}/tonight`)
  await expect(openCount(page)).toHaveText('4 of 6 open for phones')
})

async function askForTableFive(page: Page) {
  await tile(page, 'Table 5').click()
  await page.getByTestId('table-sheet').getByRole('button', { name: 'Open for phones' }).click()
  await expect(question(page)).toContainText('Open Table 5 outside opening hours?')
  await expect(question(page)).toContainText('No opening hours are set.')
  await expect(question(page)).toContainText('Guests at this table can order straight away.')
}

async function askForAll(page: Page) {
  await page.getByRole('button', { name: 'Open all' }).first().click()
  await expect(question(page)).toContainText('Open 2 tables outside opening hours?')
  await expect(question(page)).toContainText('Guests at these tables can order straight away.')
}

/** Nothing was opened: neither on the screen nor, after a fresh read, on the server. */
async function expectStillClosed(page: Page) {
  await expect(question(page)).toHaveCount(0)
  await page.reload()
  await expect(openCount(page)).toHaveText('4 of 6 open for phones')
  await expect(tile(page, 'Table 5')).toHaveAttribute('data-state', 'closed')
}

test('one table: "Leave it closed" opens nothing', async () => {
  const { page } = waiter
  await askForTableFive(page)
  await expect(page.getByTestId('tonight-outside-hours-keep')).toHaveText('Leave it closed')
  await page.getByTestId('tonight-outside-hours-keep').click()
  await expectStillClosed(page)
})

test('one table: "Open it anyway" opens it', async () => {
  const { page } = waiter
  await askForTableFive(page)
  await expect(page.getByTestId('tonight-outside-hours-do')).toHaveText('Open it anyway')
  await page.getByTestId('tonight-outside-hours-do').click()
  await expect(toast(page, 'Table 5 is open for phones')).toBeVisible()
  await expect(openCount(page)).toHaveText('5 of 6 open for phones')
  await expect(tile(page, 'Table 5')).toHaveAttribute('data-state', 'open')
})

test('Open all: "Leave them closed" opens nothing', async () => {
  const { page } = waiter
  await askForAll(page)
  await expect(page.getByTestId('tonight-outside-hours-keep')).toHaveText('Leave them closed')
  await page.getByTestId('tonight-outside-hours-keep').click()
  await expectStillClosed(page)
})

test('Open all: one question, and "Open them anyway" opens every closed table', async () => {
  const { page } = waiter
  await askForAll(page)
  await expect(page.getByTestId('tonight-outside-hours-do')).toHaveText('Open them anyway')
  await page.getByTestId('tonight-outside-hours-do').click()
  await expect(toast(page, '2 tables opened for phones')).toBeVisible()
  await expect(openCount(page)).toHaveText('6 of 6 open for phones')
  await expect(question(page)).toHaveCount(0)
})
