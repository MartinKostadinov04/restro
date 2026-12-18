import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'
import { openTableFolds } from './tables-folds'

// Pay first on the Table manager (#217; screen plan for #201, part B) on a production build, in Bulgarian
// (the longest words), at the Paying Club venue on the simulated POS (scripts/seed-paying-e2e.ts),
// whose payment account e2e/paying-account.ts sets.
//
//   PF4  one area to pay first or not: 2 taps (the row's Select, the option), saved at once, with
//        an Undo taken from its own toast; the area then shows the "Overrides" badge, and the
//        tables that follow it read "Same as the area" in their own Select on the card.
//   PF5  one table to differ from its area: the Select on its card, the option (2 taps, #1138), with
//        Undo; the card's Select then shows the "Overrides" badge.
//   PF9  a member without `settings.payment_tables` reads the area's line as text, with no control.
//   No row while card payments are off, or on a payment table; no sideways scroll at 390 px.
//
// With SCREENSHOT_DIR set, it saves the screenshots there.
test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const OWNER = 'paying-owner@demo-club.test'
const VIEWER = 'paying-viewer@demo-club.test'
const PAYING_VENUE = 'Paying Club Sofia'
const OFF = 'Изключено, всичко по сметката'
const ON = 'Включено, гостите плащат при поръчка'

let venueId = ''

async function signIn(page: Page, email: string) {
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

/** The area's header row (the first row inside the hall) and a table card that can take pay first. */
const areaRow = (page: Page) => page.getByTestId('hall').getByTestId('pay-first-row').first()
const tableCard = (page: Page) => page.getByTestId('table-card').first()

/** A Guest table's card holds its own Pay first row, a Select under the menu line, as the area header does. */
const cardRow = (card: ReturnType<typeof tableCard>) => card.getByTestId('pay-first-row')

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

/** Runs `act` and waits for the server action it starts to answer. */
async function saved(page: Page, act: () => Promise<unknown>) {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().headers()['next-action'] !== undefined &&
      // The pay-first save only: the codes reveal on load is a server action too.
      (response.request().postData() ?? '').includes('"change"'),
  )
  await act()
  await answered
}

/** Two taps: the row's Select, then the option. */
async function choose(page: Page, row: ReturnType<typeof areaRow>, option: string) {
  await saved(page, async () => {
    await row.getByTestId('pay-first-select').click()
    await page.getByRole('option', { name: option, exact: true }).click()
  })
}

const toastOf = (page: Page, text: string) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text }).last()

test('seeds the venue with card payments on, and finds it', async ({ browser }) => {
  runScript('./scripts/seed-paying-e2e.ts', 'seed')
  runScript('./e2e/paying-account.ts', 'connected')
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

test('no row while card payments are off', async ({ browser }) => {
  const { context, page } = await open(browser, OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await expect(page.getByTestId('table-card').first()).toBeVisible()
  await expect(page.getByTestId('pay-first-row')).toHaveCount(0)
  await context.close()
})

test('PF4: an area to pay first or not in 2 taps, with Undo; its tables follow it', async ({
  browser,
}) => {
  runScript('./e2e/paying-account.ts', 'on')
  const { context, page } = await open(browser, OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.waitForLoadState('networkidle')
  const area = areaRow(page)
  await expect(area.getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: Като на заведението (${ON})`,
  )
  await expect(area.getByTestId('pay-first-overrides')).toHaveCount(0)
  // The area's header draws a row, and so does each Guest table's card (none at a payment table).
  await expect(cardRow(tableCard(page))).toBeVisible()
  await snapshot(page, 'tables-pay-first.png')

  await choose(page, area, OFF)
  await expect(toastOf(page, `Предварително плащане за зона Hall: ${OFF}`)).toBeVisible()
  await expect(area.getByTestId('pay-first-overrides')).toHaveText('Заменя')
  // The area's tables now follow the area.
  await page.waitForLoadState('networkidle')
  await expect(cardRow(tableCard(page)).getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: Като зоната (${OFF})`,
  )
  // The choice is kept across a reload.
  await page.reload()
  await openTableFolds(page)
  await page.waitForLoadState('networkidle')
  await expect(areaRow(page).getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: ${OFF}`,
  )

  // Undo, from its own toast, puts the area back to Off.
  await choose(page, areaRow(page), ON)
  const toast = toastOf(page, `Предварително плащане за зона Hall: ${ON}`)
  await expect(toast).toBeVisible()
  await saved(page, () => toast.getByRole('button', { name: 'Отмяна' }).click())
  await expect(areaRow(page).getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: ${OFF}`,
  )
  // ...and "Same as the venue" takes the choice away.
  await choose(page, areaRow(page), `Като на заведението (${ON})`)
  await expect(areaRow(page).getByTestId('pay-first-overrides')).toHaveCount(0)
  await context.close()
})

test('PF5: a table that differs from its area in 2 taps, with Undo', async ({ browser }) => {
  const { context, page } = await open(browser, OWNER)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.waitForLoadState('networkidle')
  const card = tableCard(page)
  // No own choice: no Overrides badge on the card.
  const row = cardRow(card)
  await expect(row.getByTestId('pay-first-overrides')).toHaveCount(0)
  await expect(row.getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: Като на заведението (${ON})`,
  )
  await choose(page, row, OFF)
  const toast = toastOf(page, `Предварително плащане за маса`)
  await expect(toast).toBeVisible()
  await expect(toast).toContainText(OFF)
  // The card's Select says the choice at once, with the Overrides badge.
  await expect(row.getByTestId('pay-first-select')).toHaveText(`Предварително плащане: ${OFF}`)
  await expect(row.getByTestId('pay-first-overrides')).toHaveText('Заменя')
  // Undo, from its own toast.
  await saved(page, () => toast.getByRole('button', { name: 'Отмяна' }).click())
  await expect(row.getByTestId('pay-first-overrides')).toHaveCount(0)
  await context.close()
})

test('PF9: a member without the right reads the line, with no control, at 390 px', async ({
  browser,
}) => {
  const { context, page } = await open(browser, VIEWER, 390, 844)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await expect(page.getByTestId('pay-first-row').first()).toBeVisible()
  await expect(page.getByTestId('pay-first-select')).toHaveCount(0)
  // The area's header is the one line; a card without its own choice says nothing.
  await expect(page.getByTestId('pay-first-text')).toHaveCount(1)
  await expect(page.getByTestId('pay-first-text')).toHaveText(
    `Предварително плащане: Като на заведението (${ON})`,
  )
  await snapshot(page, 'tables-pay-first-read-only-phone.png')
  await noSidewaysScroll(page)
  await context.close()
})

test('the longest words wrap on a phone, with no sideways scroll', async ({ browser }) => {
  const { context, page } = await open(browser, OWNER, 390, 844)
  await page.goto(tables())
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.waitForLoadState('networkidle')
  await choose(page, areaRow(page), OFF)
  await expect(areaRow(page).getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: ${OFF}`,
  )
  const phoneRow = cardRow(tableCard(page))
  await expect(phoneRow.getByTestId('pay-first-select')).toHaveText(
    `Предварително плащане: Като зоната (${OFF})`,
  )
  // The card's Select is a 44 px tall target.
  const box = await phoneRow.getByTestId('pay-first-select').boundingBox()
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
  await snapshot(page, 'tables-pay-first-phone.png')
  await noSidewaysScroll(page)
  // Leave the venue as it was found.
  await choose(page, areaRow(page), `Като на заведението (${ON})`)
  await expect(areaRow(page).getByTestId('pay-first-overrides')).toHaveCount(0)
  await context.close()
})

test('the menu and pay-first pickers of an area line up at one width, a long menu name wrapping', async ({
  browser,
}) => {
  const LONG_NAME = 'Cocktails and long drinks of the late Friday night at the roof bar'
  expect(LONG_NAME.length).toBeGreaterThan(40)
  const { context, page } = await open(browser, OWNER)
  const isServerAction = (response: { request(): { headers(): Record<string, string> } }) =>
    response.request().headers()['next-action'] !== undefined
  async function renameLiveMenu(name: string) {
    await page.goto(`/venues/${venueId}/settings`)
    const row = page
      .getByTestId('menu-row')
      .filter({ has: page.getByTestId('menu-live-badge') })
      .first()
    await row.getByTestId('menu-rename').click()
    await page.getByTestId('menu-name-input').fill(name)
    const answered = page.waitForResponse(isServerAction)
    await page.getByTestId('menu-name-save').click()
    await answered
  }
  async function widths() {
    const hall = page.getByTestId('hall').first()
    const route = await hall.getByTestId('route-select').first().boundingBox()
    const payFirst = await hall.getByTestId('pay-first-select').first().boundingBox()
    if (!route || !payFirst) throw new Error('no boxes')
    return { route: route.width, payFirst: payFirst.width }
  }
  async function openTables() {
    await page.goto(tables())
    await openTableFolds(page)
    await expect(page.getByTestId('tables-tab')).toBeVisible()
    await page.waitForLoadState('networkidle')
  }
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  try {
    await renameLiveMenu(LONG_NAME)
    await openTables()
    const hall = page.getByTestId('hall').first()
    const route = hall.getByTestId('route-select').first()
    await route.click()
    await page.getByRole('option', { name: new RegExp(LONG_NAME) }).click()
    await expect(route).toContainText(LONG_NAME)
    // The same width at the desktop size, set by the 24rem maximum (384 px), not by the label.
    // A 1 px tolerance covers the browser's fractional layout of two boxes in one column.
    const desktop = await widths()
    expect(Math.abs(desktop.route - desktop.payFirst)).toBeLessThanOrEqual(1)
    expect(desktop.route).toBeLessThanOrEqual(384 + 1)
    // The long name wraps inside the trigger: the whole text shows, the trigger grew taller.
    const wrapped = await route.evaluate((element) => ({
      cut: element.scrollWidth > element.clientWidth + 1,
      height: element.getBoundingClientRect().height,
    }))
    expect(wrapped.cut).toBe(false)
    expect(wrapped.height).toBeGreaterThan(40)
    await snapshot(page, 'tables-pickers-width-desktop.png')

    await page.setViewportSize({ width: 375, height: 844 })
    await expect(route).toBeVisible()
    const phone = await widths()
    expect(Math.abs(phone.route - phone.payFirst)).toBeLessThanOrEqual(1)
    await noSidewaysScroll(page)
    await snapshot(page, 'tables-pickers-width-phone.png')
  } finally {
    await page.setViewportSize(size)
    await openTables()
    const route = page.getByTestId('hall').first().getByTestId('route-select').first()
    await route.click()
    await page.getByRole('option', { name: 'Менюто на заведението', exact: true }).click()
    await expect(page.getByTestId('hall').first().getByTestId('menu-overrides')).toHaveCount(0)
    await renameLiveMenu('')
    await context.close()
  }
})
