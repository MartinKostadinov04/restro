import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { type Browser, expect, type Page, test } from '@playwright/test'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL, VENUE_NAME } from './support'

// The owner's settings for ordering (#87; plans `docs/deliverables/2026-10-27-settings-*-plan.md`) on
// a production build, in Bulgarian (the longest words), as the demo owner:
//
//   Hours: a night is opened through its dialog and shows after a reload; a problem shows under its field
//   Ordering: the cap is changed in place; the venue's spot says it is unset
//   Staff and roles: a person is added and the PIN shows in the result
//   Alerts: "Link a Telegram group" says Telegram is not set up here (no bot in the test worker)
//   Tonight › Log › Export: two CSV files in the end-of-night CSV's format (BOM, same columns)
//   Every section at 390 px and desktop, light and dark: no sideways scroll
//
// With SCREENSHOT_DIR set, it saves the screenshots there.
test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

let venueId = ''

async function signIn(page: Page) {
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/ })
}

async function open(
  browser: Browser,
  options: { width: number; height: number; colorScheme: 'light' | 'dark' },
) {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    colorScheme: options.colorScheme,
  })
  const page = await context.newPage()
  await signIn(page)
  return { context, page }
}

/**
 * The address of a Settings section: on its module's Settings (D156), the venue's own
 * (`/settings`), Ordering's (`/ordering/settings`) or Reservations' (`/reservations/settings`), with
 * `?section=` for all but each one's first. An unknown section is asked of the venue's own.
 */
function section(name: string): string {
  const base = `/venues/${venueId}`
  if (name === 'general') return `${base}/settings`
  if (name === 'hours') return `${base}/ordering/settings`
  if (name === 'reservations') return `${base}/reservations/settings`
  if (['ordering', 'paying', 'alerts'].includes(name)) {
    return `${base}/ordering/settings?section=${name}`
  }
  return `${base}/settings?section=${name}`
}

/** `section(name)` as the whole end of the address, its `?` escaped. */
const sectionAddress = (name: string) => new RegExp(`${section(name).replace('?', '\\?')}$`)

async function snapshot(page: Page, name: string) {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, name), fullPage: true })
}

test('finds the venue', async ({ browser }) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page
    .getByRole('link', { name: new RegExp(VENUE_NAME) })
    .first()
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
  venueId = new URL(page.url()).pathname.split('/')[2] ?? ''
  expect(venueId).toMatch(/^vn_/)
  await context.close()
})

test('Hours: opens a night through its dialog, refuses hours that do not fit, keeps what was saved', async ({
  browser,
}) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  // Asked for by name: with no day opened yet the bare address opens Ordering (#1137); once one
  // is, this address is written bare again, so the reload below still shows Hours.
  await page.goto(`${section('hours')}?section=hours`)
  await expect(page.getByRole('heading', { name: 'Работно време', level: 2 })).toBeVisible()
  // The page must be interactive before the click. A day that never had times asks for them when
  // switched on; one a reused database keeps open, or keeps the times of (switching off keeps them),
  // is changed from its row.
  await page.waitForLoadState('networkidle')
  const thursday = page.getByRole('switch', { name: 'Четвъртък' })
  const dialog = page.getByRole('dialog')
  const change = page.getByRole('button', { name: /^Четвъртък: / })
  if (!(await thursday.isChecked())) await thursday.click()
  await expect(dialog.or(change)).toBeVisible()
  if (!(await dialog.isVisible())) await change.click()
  await expect(dialog.getByLabel('Отваря')).toBeVisible()
  await dialog.getByLabel('Отваря').fill('23:00')
  await dialog.getByLabel('Последни поръчки').fill('06:50')
  await dialog.getByLabel('Затваря').fill('06:55')
  await dialog.getByRole('button', { name: 'Запази' }).click()
  await expect(
    dialog.getByText(
      'Последните поръчки трябва да са поне 15 минути преди края на вечерта (07:00).',
    ),
  ).toBeVisible()
  await dialog.getByLabel('Последни поръчки').fill('04:30')
  await dialog.getByLabel('Затваря').fill('05:00')
  await dialog.getByRole('button', { name: 'Запази' }).click()
  await expect(dialog).toBeHidden()
  await page.reload()
  await expect(
    page.getByTestId('hours-days').getByText(/23:00 – 05:00 .*последни поръчки 04:30/),
  ).toBeVisible()
  await expect(page.getByTestId('hours-none')).toBeHidden()
  await context.close()
})

test('Ordering: changes the cap in place and says the spot is not set', async ({ browser }) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('ordering'))
  await expect(page.getByRole('heading', { name: 'Поръчки', level: 2 })).toBeVisible()
  await expect(page.getByTestId('ord-spot-unset')).toBeVisible()
  await page.getByRole('button', { name: 'Промени най-голямата поръчка' }).click()
  const input = page.getByLabel('Най-голяма поръчка на сметка без предварително плащане')
  await input.fill('200')
  await input.press('Enter')
  await expect(page.getByTestId('ord-cap-value')).toContainText('200')
  await page.reload()
  await expect(page.getByTestId('ord-cap-value')).toContainText('200')
  await context.close()
})

test('Staff and roles: adds a person and shows the PIN in the result', async ({ browser }) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('staff'))
  await expect(page.getByRole('heading', { name: 'Персонал и роли', level: 2 })).toBeVisible()
  await page.getByRole('button', { name: 'Добави човек' }).first().click()
  await page.getByLabel('Име').fill('Мила')
  await page.getByRole('button', { name: 'Добави', exact: true }).click()
  await expect(page.getByTestId('pin-result')).toContainText(/\d{4}/)
  await page.getByRole('button', { name: 'Готово' }).click()
  await expect(page.getByTestId('staff-people').getByText('Мила').first()).toBeVisible()
  await context.close()
})

test('Staff and roles: the opened role stays open through two saves in a row and a reload', async ({
  browser,
}) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('staff'))
  await page.getByRole('button', { name: 'Копирай: Персонал', exact: true }).click()
  // A name of this run's own: a copy from an earlier one would be refused as taken.
  const copy = 'Проверка ' + Date.now()
  await page.getByRole('dialog').getByRole('textbox').fill(copy)
  await page.getByRole('dialog').getByRole('button', { name: 'Запази' }).click()
  const copies = page
    .getByTestId('staff-roles')
    .getByRole('button', { name: new RegExp('^' + copy) })
  await copies.first().click()
  await expect(page).toHaveURL(/role=rl_/)
  const address = page.url()
  await expect(page.getByTestId('role-view')).toBeVisible()
  // One tick in each of the first two groups that have a permission the role doesn't.
  const groups = page.getByTestId(/^group-/)
  const ticked: { group: number; name: string }[] = []
  for (let index = 0; ticked.length < 2 && index < (await groups.count()); index++) {
    const group = groups.nth(index)
    await group.getByRole('button').first().click()
    await expect(group.getByRole('checkbox').first()).toBeVisible()
    const box = group.getByRole('checkbox', { checked: false, disabled: false }).first()
    if ((await box.count()) === 0) continue
    ticked.push({ group: index, name: (await box.getAttribute('aria-label')) ?? '' })
    await box.click()
  }
  expect(ticked).toHaveLength(2)
  await expect(page.getByText('Запазено')).toHaveCount(2)
  await expect(page).toHaveURL(address)
  await page.reload()
  await expect(page.getByTestId('role-view')).toBeVisible()
  await expect(page).toHaveURL(address)
  for (const { group: index, name } of ticked) {
    const group = groups.nth(index)
    await group.getByRole('button').first().click()
    await expect(group.getByRole('checkbox', { name, exact: true })).toBeChecked()
  }
  await context.close()
})

test('Alerts: a Telegram that is not set up is said plainly', async ({ browser }) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('alerts'))
  await expect(page.getByRole('heading', { name: 'Известия', level: 2 })).toBeVisible()
  await page.getByRole('button', { name: 'Свържи група в Telegram' }).click()
  await expect(
    page.locator('[data-sonner-toast]').filter({ hasText: 'Telegram още не е настроен' }),
  ).toBeVisible()
  await context.close()
})

test('Tonight › Log › Export: two CSV files in the end-of-night CSV’s format', async ({
  browser,
}) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(`/venues/${venueId}/tonight?view=log`)
  await page.getByTestId('log-export').click()
  for (const kind of ['sent', 'log'] as const) {
    const href = await page
      .getByTestId(kind === 'sent' ? 'export-sent' : 'export-log')
      .getAttribute('href')
    expect(href).toContain(`kind=${kind}`)
    const response = await page.request.get(href ?? '')
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('text/csv')
    expect(response.headers()['content-disposition']).toContain('.csv')
    const body = await response.text()
    expect(
      body.startsWith(
        '﻿section,time,table,reference,what,state,reason,answer,who,amount,tip,detail',
      ),
    ).toBe(true)
  }
  const bad = await page.request.get(
    `/api/venues/${venueId}/export?kind=log&from=2026-10-27&to=2026-10-01`,
  )
  expect(bad.status()).toBe(404)
  await context.close()
})

for (const scheme of ['light', 'dark'] as const) {
  for (const [label, size] of [
    ['mobile', { width: 390, height: 844 }],
    ['desktop', { width: 1280, height: 900 }],
  ] as const) {
    test(`every section fits the screen: ${label}, ${scheme}`, async ({ browser }) => {
      const { context, page } = await open(browser, { ...size, colorScheme: scheme })
      for (const name of ['hours', 'ordering', 'staff', 'alerts']) {
        await page.goto(section(name))
        await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible()
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        )
        expect(overflow, `${name} at ${label}`).toBeLessThanOrEqual(1)
        await snapshot(page, `settings-${name}-bg-${scheme}-${label}.png`)
      }
      await context.close()
    })
  }
}

test('every section fits a 1024 px screen with the sidebar open (S3)', async ({ browser }) => {
  const { context, page } = await open(browser, {
    width: 1024,
    height: 768,
    colorScheme: 'light',
  })
  // The sections every owner has. Publish (a till) and Paying (a card-taking POS) depend on the
  // venue, and a missing one would land on its module's first section (S26), so they are left out.
  // Each with what it draws once its data is in (General and Versioning have no h2 of their own:
  // their cards' titles are h3).
  for (const [name, drawn] of [
    ['general', 'settings-general'],
    ['hours', 'hours-panel'],
    ['ordering', 'ordering-panel'],
    ['reservations', 'reservations-panel'],
    ['staff', 'staff-panel'],
    ['alerts', 'alerts-panel'],
    ['versioning', 'settings-versioning'],
  ] as const) {
    await page.goto(section(name))
    // The section asked for, not its module's first after a redirect.
    await expect(page).toHaveURL(sectionAddress(name))
    await expect(page.getByTestId(drawn)).toBeVisible()
    const fits = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    )
    expect(fits, `${name} at 1024 px`).toBe(true)
  }
  // Each module's Settings holds its own few sections (D156), so at 1024 px the Venue's fit one
  // row beside the sidebar: full height, from its first section to its last (N1).
  await page.goto(section('general'))
  await expect(page.getByTestId('settings-general')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Смяна на секцията' })).toBeHidden()
  const list = page.getByRole('tablist', { name: 'Смяна на секцията' })
  await expect(list).toBeVisible()
  const tabs = list.getByRole('tab')
  await expect(tabs.first()).toHaveText('Общи')
  for (const tab of [tabs.first(), tabs.last()]) {
    await tab.scrollIntoViewIfNeeded()
    await expect(tab).toBeVisible()
    const [box, row] = [await tab.boundingBox(), await list.boundingBox()]
    if (box === null || row === null) throw new Error('the section row is not drawn')
    expect(box.x).toBeGreaterThanOrEqual(row.x)
    expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width + 0.5)
    expect(box.height).toBeGreaterThanOrEqual(32)
  }
  await tabs.last().click()
  await expect(page).toHaveURL(/[?&]section=versioning(?:&|$)/)
  await context.close()
})

test('from 1280 px the section row starts at its first tab and reaches its last (S3, N1)', async ({
  browser,
}) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('versioning'))
  await expect(page.getByTestId('settings-versioning')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Смяна на секцията' })).toBeHidden()
  const list = page.getByRole('tablist', { name: 'Смяна на секцията' })
  await expect(list).toBeVisible()
  await expect(page.locator('[data-slot="sidebar"]')).toHaveAttribute('data-state', 'expanded')
  const tabs = list.getByRole('tab')
  // Labels longer than any today (a longer wording tipped the row 59 px past a 1280 px page when
  // a container above it lacked min-w-0): the row scrolls inside itself, the page does not widen.
  // Each module's row holds its own few sections (D156), so every label after the first (checked
  // below) is stretched to overflow it.
  await tabs.evaluateAll((all) => {
    for (const tab of all.slice(1)) {
      tab.append(' Синхронизиране и публикуване на менюто и настройките му')
    }
  })
  const row = await list.evaluate((element) => ({
    scrollWidth: element.scrollWidth,
    clientWidth: element.clientWidth,
  }))
  expect(row.scrollWidth, 'the stretched row overflows its own box').toBeGreaterThan(
    row.clientWidth,
  )
  const contained = await page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  )
  expect(contained, 'the page at 1280 px with a long section label').toBe(true)
  for (const tab of [tabs.first(), tabs.last()]) {
    await tab.scrollIntoViewIfNeeded()
    await expect(tab).toBeVisible()
    const [box, row] = [await tab.boundingBox(), await list.boundingBox()]
    if (box === null || row === null) throw new Error('the section row is not drawn')
    // Inside the row, not cut off at its start (a centred row that overflows clips it) or end.
    expect(box.x).toBeGreaterThanOrEqual(row.x)
    expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width + 0.5)
    // No scrollbar takes the tabs' height.
    expect(box.height).toBeGreaterThanOrEqual(32)
  }
  await expect(tabs.first()).toHaveText('Общи')
  await tabs.first().click()
  // The first section is written as no `section` at all: the venue's Settings' own address.
  await expect(page).toHaveURL(sectionAddress('general'))
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  expect(fits, 'the page at 1280 px').toBe(true)
  await context.close()
})

test('a section this venue does not have opens General instead (S26)', async ({ browser }) => {
  const { context, page } = await open(browser, { width: 1280, height: 900, colorScheme: 'light' })
  await page.goto(section('no-such-section'))
  await expect(page).toHaveURL(sectionAddress('general'))
  await context.close()
})
