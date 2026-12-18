import { expect, type Locator, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL, expectHydrated, expectLayersClosed } from './support'
import { openTableFolds } from './tables-folds'

// The Table manager's own flows (#961; D194, D195) on a production build, in Bulgarian, against the
// demo venue with eight POS tables (scripts/seed-tables-e2e.ts): every table starts Not assigned
// with the New badge and no code.
//
//   1. tagging a Not assigned table Guest gives it a card with its code, and clears New;
//   2. "Change" on a Guest table links it to another POS table: its code stays the same, and the
//      table it took over leaves the list;
//   3. a table gone from the POS is counted in one line and never listed; "Remove now" asks, then
//      archives it, and the line goes.
//
// The spec seeds the venue again when it ends, so the other specs find it as they always did.
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

let page: Page
let tabUrl = ''
let origin = ''

const TOKEN = /^[0-9A-Za-z]{22}$/

/** A Guest table's card, by the POS's number for it. */
const cardOf = (number: string): Locator =>
  page.locator(`[data-testid="table-card"][data-number="${number}"]`)

/** The compact row of a Not assigned table; opens the group first if it is closed. */
async function posRowOf(name: string): Promise<Locator> {
  const group = page.getByTestId('group-not-assigned')
  const trigger = group.getByTestId('group-trigger')
  if ((await trigger.getAttribute('data-state')) === 'closed') await trigger.click()
  return group
    .getByTestId('pos-row')
    .filter({ has: page.getByTestId('pos-row-name').getByText(name, { exact: true }) })
}

async function toast(text: string | RegExp) {
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: text }).first()).toBeVisible()
}

/** The token in a card's code, read from the enlarged picture's dialog. */
async function tokenOf(card: Locator): Promise<string> {
  const dialog = page.getByTestId('qr-dialog')
  const thumb = card.getByTestId('qr-thumb')
  // A click before React has hydrated the thumbnail opens nothing.
  await expectHydrated(thumb)
  // A menu still closing (an area's or a table's "…") would take the Escape below.
  await expectLayersClosed(page)
  await thumb.click()
  await expect(dialog).toBeVisible()
  const address = (await dialog.getByTestId('qr-dialog-address').textContent()) ?? ''
  // With no other layer on the page, Escape is the dialog's by the time focus moves into it.
  await expect(page.locator('[data-testid="qr-dialog"]:focus-within')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(address.startsWith(`${origin}/t/`)).toBe(true)
  return address.split('/').at(-1) ?? ''
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000)
  runScript('./scripts/seed-tables-e2e.ts', 'seed')
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1100 },
    locale: 'bg-BG',
  })
  page = await context.newPage()
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/ })
  // By name: a database seeded with `pnpm db:seed:dev` also lists a Demo Bar, and it sorts first.
  await page
    .getByTestId('venue-card')
    .filter({ hasText: 'Demo Club Sofia' })
    .getByRole('link', { name: 'Отвори' })
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/studio$/)
  origin = new URL(page.url()).origin
  tabUrl = `${/^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''}/tables`
})

test.afterAll(async () => {
  // The tables go back to Not assigned and listed, with no codes, for the specs that follow.
  runScript('./scripts/seed-tables-e2e.ts', 'seed')
  await page.context().close()
})

let token = ''

test('tags a Not assigned table Guest, and its code shows', async () => {
  await page.goto(tabUrl)
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await expect(page.getByTestId('pos-row')).toHaveCount(8)
  await expect(page.getByTestId('new-badge')).toHaveCount(8)
  await expect(page.getByTestId('table-card')).toHaveCount(0)

  const row = await posRowOf('1')
  await expect(row.getByTestId('new-badge')).toHaveText('Нова')
  await expect(row.getByTestId('code-status')).toHaveText('Няма код')
  await row.getByTestId('tag-guest').click()
  // Its area is folded, so the toast says where the table went.
  await toast(/^Маса 1 вече е в /)
  // The table's area has no list of cards open yet: its new fold starts closed.
  const card = cardOf('1')
  await expect(async () => {
    await openTableFolds(page)
    await expect(card).toBeVisible({ timeout: 1000 })
  }).toPass()
  // A working code has no badge (S5).
  await expect(card.getByTestId('code-status')).toHaveCount(0)
  await expect(card.getByTestId('tag-guest')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('tables-summary')).toHaveText('1 маса, 1 с код')
  // It has left the Not assigned group, and its New badge went with the tag.
  await expect(page.getByTestId('pos-row')).toHaveCount(7)
  await expect(page.getByTestId('new-badge')).toHaveCount(7)
  token = await tokenOf(card)
  expect(token).toMatch(TOKEN)
})

test('changes a Guest table’s POS table, and its code stays the same', async () => {
  await page.goto(tabUrl)
  await openTableFolds(page)
  const card = cardOf('1')
  await card.getByTestId('change-table').click()
  const dialog = page.getByTestId('change-dialog')
  // Not assigned tables only: the Guest table itself is not offered.
  await expect(dialog.getByTestId('change-option')).toHaveCount(7)
  await expect(dialog.getByTestId('change-option').filter({ hasText: /^1/ })).toHaveCount(0)
  await dialog
    .getByTestId('change-option')
    .filter({ has: page.getByText('2', { exact: true }) })
    .click()
  await toast('Маса 1 вече отговаря на маса 2. Кодът ѝ е същият.')
  await expect(dialog).toBeHidden()

  // The card now stands for POS table 2, with the very same code; table 2 has left the list.
  await expect(cardOf('2')).toBeVisible()
  await expect(cardOf('1')).toHaveCount(0)
  expect(await tokenOf(cardOf('2'))).toBe(token)
  await expect(page.getByTestId('pos-row')).toHaveCount(6)
  await expect(page.getByTestId('tables-summary')).toHaveText('1 маса, 1 с код')
})

test('counts the tables gone from the POS in one line, and Remove now archives them', async () => {
  runScript('./scripts/seed-tables-e2e.ts', 'gone')
  await page.goto(tabUrl)
  await openTableFolds(page)
  const line = page.getByTestId('gone-line')
  await expect(line).toContainText('2 маси изчезнаха от barsy.')
  // Gone tables are not listed: tables 5 and 6 were two of the six Not assigned ones.
  await expect(page.getByTestId('pos-row')).toHaveCount(4)
  const names = await page.getByTestId('pos-row-name').allTextContents()
  expect(names).not.toContain('5')
  expect(names).not.toContain('6')

  await line.getByRole('button', { name: /^Премахни сега:/ }).click()
  const dialog = page.getByTestId('confirm-remove-gone')
  await expect(dialog).toContainText(
    'Отпечатаните кодове на тези маси, ако има такива, ще спрат да работят.',
  )
  await dialog.getByRole('button', { name: 'Премахни сега', exact: true }).click()
  await toast('2 маси са премахнати.')
  await expect(line).toHaveCount(0)

  // Archived, not only hidden: after a reload nobody counts them any more.
  await page.reload()
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await expect(page.getByTestId('gone-line')).toHaveCount(0)
  await expect(page.getByTestId('pos-row')).toHaveCount(4)
})
