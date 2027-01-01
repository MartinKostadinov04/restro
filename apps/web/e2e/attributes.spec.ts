import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { addressOfVenue } from './menu-path'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL, GUEST_SLUG } from './support'

// A venue's own attributes (#1447) on a production build, against the demo menu: translate one in
// Studio > Tags, write a text under it on an item by hand, publish the menu the real way and read
// the guest page in both languages; then only staff see it, and it is in no published file.
test.describe.configure({ mode: 'serial' })

const stamp = Date.now().toString(36)
const REGION_BG = `Регион ${stamp}`
const REGION_EN = `Region ${stamp}`
// Never translated: guests who read in English don't see it.
const GRAPE_BG = `Сорт ${stamp}`
const TEXT_BG = `Мелник ${stamp}`
const TEXT_EN = `Melnik ${stamp}`
const ITEM_BG = 'Негрони'
const ITEM_EN = 'Negroni'

// A guest's page is opened anew for each look.
const GUEST_WAIT = { timeout: 15_000 }

let page: Page
let guestPath: string

test.beforeAll(async ({ browser }) => {
  runScript('./scripts/seed-attributes-e2e.ts', 'seed', REGION_BG, GRAPE_BG)
  guestPath = (await addressOfVenue({ slug: GUEST_SLUG })).path
  page = await browser.newPage({ viewport: { width: 1280, height: 1100 } })
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/ })
  await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page.getByTestId('composer')).toBeVisible()
})

test.afterAll(async () => {
  await page?.close()
  runScript('./scripts/seed-attributes-e2e.ts', 'clear')
  publish()
})

const attributeRow = (name: string) => page.getByTestId('attribute-row').filter({ hasText: name })
const value = (name: string) =>
  page.getByTestId('attribute-value').filter({ hasText: name }).getByRole('textbox')

async function openTags() {
  await page.getByRole('tab', { name: 'Тагове' }).click()
  await expect(page.getByTestId('attributes-section')).toBeVisible()
}

/** Publishes the demo menu as the worker does, and answers with the new file's id. */
function publish(): string {
  const printed = runScript('./scripts/publish-e2e.ts')
  const line = printed
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith('{"status"'))
  if (!line) throw new Error(`publish-e2e printed no result:\n${printed}`)
  return (JSON.parse(line) as { snapshotId: string }).snapshotId
}

/** The text of the item's card on the guest page in this language, for a guest of their own. */
async function guestReads(browser: Browser, lang: 'bg' | 'en', item: string) {
  const guest = await browser.newPage()
  try {
    await guest.goto(`${guestPath}?lang=${lang}`)
    const card = guest
      .locator('[data-item]')
      .filter({ has: guest.getByRole('heading', { name: item, exact: true }) })
      .first()
    await expect(card).toBeVisible()
    return await card.textContent()
  } finally {
    await guest.close()
  }
}

test('the Tags view lists the attributes, and one is named in the other language', async () => {
  await openTags()
  await expect(page.getByTestId('attribute-row')).toHaveCount(2)
  await expect(attributeRow(REGION_BG)).toContainText('На 0 артикула')
  await expect(attributeRow(REGION_BG).getByTestId('tag-gap')).toHaveText(
    'Няма превод на английски',
  )
  await attributeRow(REGION_BG).getByTestId('attribute-pick').click()
  await page.getByTestId('attribute-names').click()
  await page.getByRole('textbox', { name: /английски/i }).fill(REGION_EN)
  await page.getByRole('button', { name: 'Запази', exact: true }).click()
  await expect(page.getByTestId('attribute-detail')).toContainText(REGION_EN)
  await expect(attributeRow(REGION_BG).getByTestId('tag-gap')).toHaveCount(0)
})

test('an item’s text is written by hand and published; guests read it in both languages', async ({
  browser,
}) => {
  await page.getByRole('tab', { name: 'Структура' }).click()
  await page.getByTestId('section-select').getByText('Коктейли', { exact: true }).click()
  await page
    .getByTestId('item-row')
    .filter({ has: page.getByRole('button', { name: ITEM_BG, exact: true }) })
    .getByTestId('item-open')
    .click()
  const sheet = page.getByTestId('item-sheet')
  const language = (name: RegExp) =>
    sheet.getByTestId('language-switch').getByRole('button', { name }).click()
  const save = async () => {
    const bar = sheet.getByTestId('item-panel-bar')
    await bar.getByRole('button', { name: 'Запази' }).click()
    await expect(bar).toHaveCount(0)
  }

  await language(/български/i)
  await value(REGION_BG).fill(TEXT_BG)
  await value(GRAPE_BG).fill('Мавруд')
  await expect(
    page.getByTestId('attribute-value').filter({ hasText: GRAPE_BG }).getByTestId('tag-gap').last(),
  ).toHaveText('Гостите, които четат на английски, не виждат този атрибут.')
  await language(/английски/i)
  await value(REGION_BG).fill(TEXT_EN)
  await value(GRAPE_BG).fill('Mavrud')
  await save()

  publish()
  await expect
    .poll(() => guestReads(browser, 'bg', ITEM_BG), GUEST_WAIT)
    .toContain(`${REGION_BG} ${TEXT_BG}`)
  expect(await guestReads(browser, 'bg', ITEM_BG)).toContain(`${GRAPE_BG} Мавруд`)
  await expect
    .poll(() => guestReads(browser, 'en', ITEM_EN), GUEST_WAIT)
    .toContain(`${REGION_EN} ${TEXT_EN}`)
  const inEnglish = await guestReads(browser, 'en', ITEM_EN)
  expect(inEnglish).not.toContain('Mavrud')
  expect(inEnglish).not.toContain(GRAPE_BG)

  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
})

test('what only staff see is in no published file after the next publish', async ({
  browser,
  request,
}) => {
  await openTags()
  await expect(attributeRow(REGION_BG)).toContainText('На 1 артикул')
  await attributeRow(REGION_BG).getByTestId('attribute-pick').click()
  const saved = page.waitForResponse((response) => response.request().method() === 'POST')
  await page
    .getByTestId('attribute-detail')
    .getByRole('button', { name: 'Вижда го само персоналът' })
    .click()
  await saved
  await expect(page.getByTestId('attribute-after-publish')).toHaveText(
    'Гостите ще видят промяната, след като публикувате.',
  )
  await page.waitForLoadState('networkidle')
  // Saved, not only shown.
  await page.reload()
  await attributeRow(REGION_BG).getByTestId('attribute-pick').click()
  await expect(page.getByRole('button', { name: 'Вижда го само персоналът' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  const afterPublish = page.getByTestId('attribute-after-publish')
  await expect(afterPublish).toHaveText('Гостите ще видят промяната, след като публикувате.')

  const response = await request.get(`/cdn/snap/${publish()}.json`)
  expect(response.ok()).toBe(true)
  const file = await response.text()
  for (const text of [REGION_BG, REGION_EN, TEXT_BG, TEXT_EN]) expect(file).not.toContain(text)
  expect(file).toContain(GRAPE_BG)
  await expect.poll(() => guestReads(browser, 'bg', ITEM_BG), GUEST_WAIT).not.toContain(TEXT_BG)
  // Published: nothing waits any more.
  await page.reload()
  await attributeRow(REGION_BG).getByTestId('attribute-pick').click()
  await expect(page.getByTestId('attribute-detail')).toContainText(REGION_EN)
  await expect(afterPublish).toHaveText('')
})
