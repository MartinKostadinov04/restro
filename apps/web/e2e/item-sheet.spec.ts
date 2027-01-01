import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { expect, type Locator, type Page, test } from '@playwright/test'

import { makePng } from '../../../packages/assets/src/test-images'
import { runScript } from './global-setup'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL, ADMIN_PASSWORD, ITEM_SHEET_ITEM } from './support'

// The item sheet on the development harness (/dev/item-sheet, which exists under `next dev`
// only; playwright.config.ts starts one beside the production build): open an item that comes
// from barsy, see that its price is locked, save a description (the badge becomes "Owned
// here") and an English name, upload a photo (the local asset store) and find the changes in the
// history. Screenshots go to E:\Restro\.local\screenshots\s2\ on Windows
// (E2E_SCREENSHOT_DIR elsewhere; none if neither applies).
test.describe.configure({ mode: 'serial' })

// Every attempt starts from the seeded item: a retry would otherwise find the description and the
// photo the failed attempt saved, and fail on those instead (#1019).
let venueId = ''
test.beforeEach(() => {
  const done = runScript('./scripts/seed-item-sheet.ts').trim().split('\n').at(-1)
  ;({ venueId } = JSON.parse(done ?? '{}') as { venueId: string })
})

const SCREENSHOT_DIR =
  process.env.E2E_SCREENSHOT_DIR ??
  (process.platform === 'win32' ? 'E:\\Restro\\.local\\screenshots\\s2' : undefined)

/**
 * A picture for a person to look at, with `inView` scrolled into it. Nothing is scrolled where no
 * picture is taken: `next dev` can redraw the sheet as it finishes compiling a route, and a scroll
 * of an element it just replaced fails the test (#1019).
 */
async function shot(page: Page, name: string, inView?: Locator) {
  if (!SCREENSHOT_DIR) return
  await inView?.scrollIntoViewIfNeeded()
  mkdirSync(SCREENSHOT_DIR, { recursive: true })
  await page.screenshot({
    path: path.join(SCREENSHOT_DIR, `s2-06b-${name}.png`),
    animations: 'disabled',
  })
}

async function setPreferences(page: Page, language: 'bg' | 'en', theme: 'light' | 'dark') {
  const url = new URL(page.url())
  await page.context().addCookies([
    { name: 'NEXT_LOCALE', value: language, url: url.origin },
    { name: 'restro_theme', value: theme, url: url.origin },
  ])
}

test('open an item from barsy, edit it, translate it, give it a photo, read its history', async ({
  page,
  context,
  baseURL,
}) => {
  // The first request to each page compiles it in development.
  test.setTimeout(240_000)
  const origin = new URL(baseURL ?? 'http://127.0.0.1:3101').origin
  await context.addCookies([
    { name: 'NEXT_LOCALE', value: 'en', url: origin },
    { name: 'restro_theme', value: 'light', url: origin },
  ])
  const stamp = Date.now().toString(36)
  const description = `Bitter and fresh ${stamp}`
  const englishName = `Negroni ${stamp}`

  // --- sign in, open the item -----------------------------------------------------------------
  await page.goto('/dev/item-sheet')
  // The harness checks the session itself (the proxy lets /dev through), so nobody is signed in.
  await expect(page).toHaveURL(/\/login/)
  await page.getByLabel('Email').fill(ADMIN_EMAIL)
  await page.getByLabel('Password').fill(ADMIN_PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/venues/, { timeout: 120_000 })
  await page.goto('/dev/item-sheet')
  await page.getByRole('link', { name: `Open ${ITEM_SHEET_ITEM}` }).click()
  const sheet = page.getByTestId('item-sheet')
  await expect(sheet.getByTestId('item-sheet-title')).toHaveText(ITEM_SHEET_ITEM, {
    timeout: 120_000,
  })
  await expect(sheet.getByTestId('item-panel')).toBeVisible()
  await expect(sheet.getByRole('tab')).toHaveCount(0)
  const bar = sheet.getByTestId('item-panel-bar')
  const save = async (name = 'Save') => {
    await bar.getByRole('button', { name, exact: true }).click()
    await expect(bar).toHaveCount(0)
  }
  const inLanguage = (language: string) =>
    sheet
      .getByTestId('language-switch')
      .getByRole('button', { name: new RegExp(language) })
      .click()

  // --- the name comes from barsy; the price is locked -------------------------------------------
  await inLanguage('Bulgarian')
  const bg = sheet.locator(
    '[data-testid="translation-cell"][data-field="name"][data-locale="bg_BG"]',
  )
  await expect(bg).toHaveAttribute('data-editable', 'false')
  await expect(bg).toContainText('From barsy')
  await expect(bg.getByRole('textbox')).toHaveValue('')
  await expect(bg.getByTestId('name-hint')).toContainText(
    'Left empty, guests see the name from barsy:',
  )
  const price = sheet.locator('[data-field-key="price"]')
  await expect(price).toContainText('Locked')
  await expect(price).toContainText('changed in barsy')
  await expect(price).toContainText('12.50')
  await expect(price.getByRole('textbox')).toHaveCount(0)

  // --- the description and the English name, in one Save: the badges become "Owned here" ---------
  await inLanguage('English')
  const descriptionRow = sheet.locator('[data-field-key="description"]')
  const en = sheet.locator(
    '[data-testid="translation-cell"][data-field="name"][data-locale="en_US"]',
  )
  await expect(en).toHaveAttribute('data-missing', 'true')
  await descriptionRow.getByRole('textbox').fill(description)
  await en.getByRole('textbox').fill(englishName)
  await save()
  await expect(descriptionRow.getByRole('textbox')).toHaveValue(description)
  await expect(descriptionRow.locator('[data-provenance="owned"]')).toHaveText('Owned here')
  await expect(en).toHaveAttribute('data-missing', 'false')
  await expect(en).toContainText('Owned here')
  await expect(en.getByRole('textbox')).toHaveValue(englishName)
  await shot(page, 'details-en-light')

  // --- an override of a barsy value can be reverted --------------------------------------------
  const allergens = sheet.locator('[data-field-key="allergens"]')
  await allergens.getByRole('button', { name: 'Milk' }).click()
  await save()
  await expect(allergens.locator('[data-provenance="overridden"]')).toHaveText('Overridden')
  await expect(allergens.getByTestId('till-value')).toContainText('Sulphites')
  await allergens.getByRole('button', { name: /^Revert Allergens/ }).click()
  await save()
  await expect(allergens.locator('[data-provenance="till"]')).toHaveText('From barsy')
  await expect(allergens.getByRole('button', { name: /^Revert Allergens/ })).toHaveCount(0)

  // --- the photo waits for Save with the rest: chosen, described, then one change --------------
  const media = sheet.getByTestId('item-sheet-media')
  await sheet.getByTestId('photo-input').setInputFiles({
    name: 'negroni.png',
    mimeType: 'image/png',
    buffer: Buffer.from(makePng(320, 240)),
  })
  const image = sheet.getByTestId('item-image')
  const loadedWidth = () =>
    image.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0))
  // Shown from the browser's own copy: nothing is sent yet.
  await expect.poll(loadedWidth).toBe(320)
  await expect(image).toHaveAttribute('src', /^blob:/)
  await media.getByRole('button', { name: 'Description and focus' }).click()
  await sheet.getByRole('textbox', { name: 'Photo description English' }).fill('A glass of Negroni')
  // This Save sends the file too, and the upload's route is compiled on its first request here.
  await bar.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(bar).toHaveCount(0, { timeout: 60_000 })
  // Stored, and shown through the signed route.
  await expect(image).not.toHaveAttribute('src', /^blob:/, { timeout: 60_000 })
  // The signed route is compiled on its first request too: the picture arrives after that.
  await expect.poll(loadedWidth, { timeout: 60_000 }).toBe(320)
  await expect(sheet.getByTestId('image-dimensions')).toHaveText('320 × 240')
  await expect(media).toContainText('Owned here')
  await expect(image).toHaveAttribute('alt', /.+/)
  await shot(page, 'media-en-light', image)

  // --- History shows the changes, newest first, with who made them -----------------------------
  // The saves' toasts lie over the top right, the panel's menu included; they leave by themselves
  // once the pointer is away.
  await page.mouse.move(0, 0)
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0, { timeout: 15_000 })
  await sheet.getByTestId('item-panel-menu').click()
  await page.getByRole('menuitem', { name: 'History' }).click()
  const history = sheet.getByTestId('item-sheet-history')
  const entries = history.getByTestId('history-entry')
  await expect(entries.first()).toBeVisible()
  const mine = history.getByTestId('history-entry').filter({ hasText: 'Demo Owner' })
  const byField = (field: string) => mine.and(page.locator(`[data-field="${field}"]`))
  // The photo and its description are one change.
  await expect(byField('image')).toHaveCount(1)
  await expect(byField('name')).toContainText(englishName)
  await expect(byField('description')).toContainText(description)
  // The allergens override and its revert are both there; so is the seed's barsy sync line.
  await expect(byField('allergens')).toHaveCount(2)
  await expect(
    history.getByTestId('history-entry').filter({ hasText: 'The barsy sync' }).first(),
  ).toBeVisible()
  const order = await entries.evaluateAll((els) => els.map((el) => el.getAttribute('data-field')))
  expect(order.indexOf('image')).toBeLessThan(order.indexOf('description'))
  await shot(page, 'history-en-light')

  // --- the same sheet in Bulgarian, in the dark, and on a phone ----------------------------------
  await setPreferences(page, 'bg', 'light')
  await page.reload()
  await expect(page.getByTestId('item-panel')).toBeVisible({ timeout: 120_000 })
  await expect(page.locator('[data-field-key="price"]')).toContainText('Заключено')
  await expect(page.locator('[data-field-key="price"]')).toContainText('сменя се в „barsy“')
  await shot(page, 'details-bg-light')

  await setPreferences(page, 'en', 'dark')
  await page.reload()
  await expect(page.getByTestId('item-panel')).toBeVisible({ timeout: 120_000 })
  await expect(page.locator('html')).toHaveClass(/dark/)
  await shot(page, 'details-en-dark')
  await expect(page.getByTestId('item-image')).toBeVisible()
  await shot(page, 'media-en-dark', page.getByTestId('item-image'))

  await page.setViewportSize({ width: 390, height: 844 })
  await setPreferences(page, 'en', 'light')
  await page.reload()
  await expect(page.getByTestId('item-panel')).toBeVisible({ timeout: 120_000 })
  await shot(page, 'details-mobile')
  await expect(page.getByTestId('item-image')).toBeVisible()
  await shot(page, 'media-mobile', page.getByTestId('item-image'))
})

// The panel in the Studio itself, reached through the side menu, so that Back is a step within the
// same page, which the panel can refuse while its save is unanswered (#1438).
test('the browser’s Back during an unanswered save keeps the panel and the text', async ({
  page,
  context,
  baseURL,
}) => {
  // The first request to each page compiles it in development.
  test.setTimeout(240_000)
  const origin = new URL(baseURL ?? 'http://127.0.0.1:3101').origin
  // The sign-in helper reads the form in Bulgarian, so the language is set after it.
  await signInAs(page, ADMIN_EMAIL)
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: origin }])
  await page.goto(`/venues/${venueId}/studio`)
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 120_000 })
  await page.goto(`/venues/${venueId}/tables`)
  // A tap before the page has hydrated loads the Studio afresh, or does nothing.
  await page.waitForLoadState('networkidle')
  await page.locator('[data-nav="studio"]').click()
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 120_000 })

  await page
    .getByTestId('section-select')
    .getByText(/^(Cocktails|Коктейли) \(e2e\)$/)
    .click()
  await page.getByTestId('item-open').filter({ hasText: ITEM_SHEET_ITEM }).click()
  const sheet = page.getByTestId('item-sheet')
  await expect(sheet.getByTestId('item-panel')).toBeVisible({ timeout: 120_000 })
  const description = sheet.locator('[data-field-key="description"]').getByRole('textbox')
  await description.fill('Kept through Back')

  // The save is never answered.
  let held = 0
  await page.route('**/*', async (route) => {
    if (route.request().headers()['next-action'] !== undefined) held += 1
    else await route.fallback()
  })
  await sheet.getByTestId('item-panel-bar').getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => held).toBe(1)
  // Once only: a second Back in a row is let through by the browser. A refused step never
  // arrives, so the wait for it runs out.
  await page.goBack({ timeout: 5_000 }).catch(() => {})
  await expect(page).toHaveURL(/\/studio(\?|$)/)
  await expect(description).toHaveValue('Kept through Back')
  await expect(page.getByTestId('item-panel-leave')).toHaveCount(0)
})

// Below 768 px the panel is a drawer, and a menu opens above it. Escape closes the top layer only.
// With two copies of the library that keeps the list of open layers, one Escape closed both and the
// page took no more taps (#1456).
test('on a phone, Escape closes the panel’s menu, then the panel, and the page takes taps', async ({
  page,
  context,
  baseURL,
}) => {
  // The first request to each page compiles it in development.
  test.setTimeout(240_000)
  const origin = new URL(baseURL ?? 'http://127.0.0.1:3101').origin
  await page.setViewportSize({ width: 390, height: 844 })
  // The sign-in helper reads the form in Bulgarian, so the language is set after it.
  await signInAs(page, ADMIN_EMAIL)
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: origin }])
  await page.goto(`/venues/${venueId}/studio`)
  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 120_000 })
  // A tap before the page has hydrated does nothing.
  await page.waitForLoadState('networkidle')

  await page.getByTestId('section-picker').click()
  await page.getByRole('option', { name: /^(Cocktails|Коктейли) \(e2e\)$/ }).click()
  const item = page.getByTestId('item-open').filter({ hasText: ITEM_SHEET_ITEM })
  await item.click()
  const sheet = page.getByTestId('item-sheet')
  await expect(sheet.getByTestId('item-panel')).toBeVisible({ timeout: 120_000 })

  const menu = page.getByRole('menu')
  await sheet.getByTestId('item-panel-menu').click()
  await expect(menu).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  // A panel on its way out is still on the page while it slides, so its state is what counts.
  await expect(sheet).toHaveAttribute('data-state', 'open')
  await expect(sheet.getByTestId('item-panel')).toBeVisible()

  // Closing reads the Studio again. Held here, so what comes next happens while that read is
  // unanswered, as it does on a slow connection: a change of the address then waits for it, and the
  // panel must not (#1460).
  const reads: (() => void)[] = []
  await page.route(/\/studio\?.*_rsc=/, async (route) => {
    if (!route.request().headers()['next-router-prefetch']) {
      await new Promise<void>((answer) => reads.push(answer))
    }
    await route.fallback()
  })
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
  await expect.poll(() => reads.length).toBe(1)
  await item.click()
  await expect(sheet.getByTestId('item-panel')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  for (const answer of reads) answer()
})
