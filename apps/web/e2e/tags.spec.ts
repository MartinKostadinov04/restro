import { expect, type Locator, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL } from './support'

// Tags in the Studio (brief S3-06, D60, D217) on a production build, in Bulgarian, against the demo
// menu: create a tag in the Tags view and name it in the other language, give it to five items with
// "Add items", take it off one and undo that, add a second tag from the item sheet while naming it
// there, publish the menu the real way and read the snapshot file back from /cdn, then archive and
// restore. Every tag it makes is archived again and taken off the items before the last test ends
// (a tag cannot be deleted, only archived), under names that are new on each run.
test.describe.configure({ mode: 'serial' })

const stamp = Date.now().toString(36)
const TAG_BG = `Фирмено ${stamp}`
const TAG_EN = `Signature ${stamp}`
const SECOND_BG = `Местно ${stamp}`
const SECOND_EN = `Local ${stamp}`
// About 35 letters: wider than a phone's picker.
const LONG_BG = `Препоръчано от нашия барман ${stamp}`

let page: Page

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage({ viewport: { width: 1280, height: 1100 } })
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/ })
  await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page.getByTestId('composer')).toBeVisible()
})

test.afterAll(async () => {
  await page.close()
})

// --- helpers ---------------------------------------------------------------------------------
const itemRow = (name: string): Locator =>
  page.getByTestId('item-row').filter({ has: page.getByRole('button', { name, exact: true }) })
const itemNames = () => page.getByTestId('item-open').allTextContents()

/** Waits until the pending server action has answered, so that a reload shows what was saved. */
async function settle() {
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
}

async function openSection(name: string) {
  await page.getByTestId('section-select').getByText(name, { exact: true }).click()
  await expect(page.getByTestId('pane-title')).toHaveText(name)
}

const tagRow = (name: string) => page.getByTestId('tag-row').filter({ hasText: name })
const tagged = () => page.getByTestId('tag-item')

async function openTags() {
  await page.getByRole('tab', { name: 'Тагове' }).click()
  await expect(page.getByTestId('tags-view')).toBeVisible()
}

async function openStructure() {
  await page.getByRole('tab', { name: 'Структура' }).click()
  await expect(page.getByTestId('composer')).toBeVisible()
}

/** Opens a tag of the list, so that its items are on the right. */
async function pickTag(name: string) {
  await tagRow(name).getByTestId('tag-pick').click()
  await expect(page.getByTestId('tag-detail').getByRole('heading', { level: 2 })).toHaveText(name)
}

/** Ticks or unticks these items in "Add items" of the open tag, and saves once. */
async function setItems(names: readonly string[], on: boolean) {
  await page.getByTestId('tag-add-items').click()
  const sheet = page.getByTestId('add-items-sheet')
  for (const name of names) {
    await sheet.getByRole('checkbox', { name, exact: true }).setChecked(on)
  }
  await sheet.getByTestId('add-items-save').click()
  await expect(sheet).toHaveCount(0)
  await settle()
}

// --- tests -----------------------------------------------------------------------------------
test('the Tags view creates a tag, names it in the other language and recolours it', async () => {
  await openTags()
  const before = await page.getByTestId('tag-row').count()
  await page.getByTestId('tag-new').click()
  await page.getByRole('textbox', { name: 'Име на тага' }).fill(TAG_BG)
  await page.getByTestId('tag-add').click()
  await expect(page.getByTestId('tag-row')).toHaveCount(before + 1)
  await settle()

  // Guests who read in English do not see it until it has an English name (D220).
  await expect(tagRow(TAG_BG).getByTestId('tag-gap')).toHaveText('Няма превод на английски')
  await expect(page.getByTestId('tag-detail').getByTestId('tag-gap')).toHaveText(
    'Гостите, които четат на английски, не виждат този таг.',
  )
  await page.getByTestId('tag-names').click()
  await page.getByRole('textbox', { name: /английски/i }).fill(TAG_EN)
  await page.getByRole('button', { name: 'Запази', exact: true }).click()
  await expect(page.getByTestId('tag-detail')).toContainText(TAG_EN)
  await expect(tagRow(TAG_BG).getByTestId('tag-gap')).toHaveCount(0)
  await expect(page.getByTestId('tag-detail').getByTestId('tag-gap')).toHaveCount(0)
  await page.getByTestId('tag-colour-accent').click()
  await settle()

  // It is saved: a reload finds it, and it is still the Tags view (its own address).
  await page.reload()
  await expect(page).toHaveURL(/[?&]sub=tags/)
  await expect(tagRow(TAG_BG).getByTestId('tag-chip')).toHaveAttribute('data-color', 'accent')

  // Back goes to the view before.
  await openStructure()
  await page.goBack()
  // One, not two: while the page is swapped in, a hidden copy of the view can stand beside it.
  await expect(page.getByTestId('tags-view')).toHaveCount(1)
  await expect(page.getByTestId('tags-view')).toBeVisible()
  await openStructure()
})

test('"Add items" gives the tag to five items at once; one is taken off and put back', async () => {
  await openSection('Коктейли')
  await expect(page.getByTestId('item-row')).toHaveCount(7)
  // Ticks are there for "Move to…" (#1450), whether or not paying can be set.
  await expect(page.getByTestId('item-select')).toHaveCount(7)
  const five = (await itemNames()).slice(0, 5)

  await openTags()
  await pickTag(TAG_BG)
  await setItems(five, true)
  await expect(tagged()).toHaveCount(5)
  await expect(tagRow(TAG_BG)).toContainText('5 артикула')

  // The change is saved, not only shown.
  await page.reload()
  await pickTag(TAG_BG)
  await expect(tagged()).toHaveCount(5)

  await page.getByRole('button', { name: `Махни тага от ${five[0]}`, exact: true }).click()
  await expect(tagged()).toHaveCount(4)
  await page.getByRole('button', { name: 'Отмени', exact: true }).click()
  await expect(tagged()).toHaveCount(5)
  await settle()
  await openStructure()
})

test('the item sheet picks tags as chips and makes a new one on the spot', async () => {
  await openSection('Коктейли')
  const names = await itemNames()
  const sixth = names[5] as string
  await itemRow(sixth).getByTestId('item-open').click()
  const sheet = page.getByTestId('item-sheet')
  await expect(sheet).toBeVisible()
  await expect(page.getByTestId('item-sheet-title')).toHaveText(sixth)

  const editor = sheet.getByTestId('tags-editor')
  await expect(editor).toBeVisible()
  // The first tag is in the list but off on this item; switch it on.
  const first = editor.getByTestId('tag-toggle').filter({ hasText: TAG_BG })
  await expect(first).toHaveAttribute('aria-pressed', 'false')
  await first.click()
  await expect(first).toHaveAttribute('aria-pressed', 'true')

  // A new tag, named in both languages, saved first and then switched on.
  await editor.getByTestId('tag-create-inline').click()
  await editor.getByTestId('tag-name-bg_BG').fill(SECOND_BG)
  await editor.getByTestId('tag-name-en_US').fill(SECOND_EN)
  await editor.getByTestId('tag-color-muted').check({ force: true })
  await editor.getByTestId('tag-form-save').click()
  await expect(editor.getByTestId('tag-toggle').filter({ hasText: SECOND_BG })).toHaveAttribute(
    'aria-pressed',
    'true',
  )

  await sheet.getByTestId('item-panel-bar').getByRole('button', { name: 'Запази' }).click()
  await expect(sheet.getByTestId('item-panel-bar')).toHaveCount(0)
  for (const name of [TAG_BG, SECOND_BG]) {
    await expect(editor.getByTestId('tag-toggle').filter({ hasText: name })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  }
  await settle()

  // Closing the sheet refreshes the list: the item now holds both tags.
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await settle()
  await openTags()
  for (const name of [TAG_BG, SECOND_BG]) {
    await pickTag(name)
    await expect(tagged().filter({ hasText: sixth })).toHaveCount(1)
  }
  await openStructure()
})

test('publishing puts the tags in the snapshot file: the vocabulary and the ids on the items', async ({
  request,
}) => {
  const printed = runScript('./scripts/publish-e2e.ts')
  const line = printed
    .split('\n')
    .reverse()
    .find((candidate) => candidate.startsWith('{"status"'))
  if (!line) throw new Error(`publish-e2e printed no result:\n${printed}`)
  const published = JSON.parse(line) as { status: string; snapshotId: string }
  expect(published.status).toBe('published')

  const response = await request.get(`/cdn/snap/${published.snapshotId}.json`)
  expect(response.ok()).toBe(true)
  const snapshot = (await response.json()) as {
    tags: Record<string, { label: Record<string, string>; color?: string; order?: number }>
    items: Record<string, { name: Record<string, string>; tags: string[] }>
  }
  const entries = Object.entries(snapshot.tags)
  const first = entries.find(([, tag]) => tag.label.bg_BG === TAG_BG)
  const second = entries.find(([, tag]) => tag.label.bg_BG === SECOND_BG)
  expect(first?.[1]).toEqual({
    label: { bg_BG: TAG_BG, en_US: TAG_EN },
    color: 'accent',
    order: expect.any(Number),
  })
  expect(second?.[1]).toEqual({
    label: { bg_BG: SECOND_BG, en_US: SECOND_EN },
    color: 'muted',
    order: expect.any(Number),
  })
  // Each tag's place in the venue's order (#817): the second was made after the first, so it comes
  // after it, and no two tags share a place.
  expect(first?.[1].order ?? -1).toBeLessThan(second?.[1].order ?? -1)
  const places = entries.map(([, tag]) => tag.order)
  expect(new Set(places).size).toBe(places.length)

  // The first tag is on exactly the six items it was given; the second on one; no id is made up.
  const tagged = (id: string | undefined) =>
    Object.values(snapshot.items).filter((item) => id !== undefined && item.tags.includes(id))
  expect(tagged(first?.[0])).toHaveLength(6)
  expect(tagged(second?.[0])).toHaveLength(1)
  for (const item of Object.values(snapshot.items)) {
    for (const id of item.tags) expect(Object.keys(snapshot.tags)).toContain(id)
  }
})

test('an archived tag keeps its items; restoring brings it back', async () => {
  await openTags()
  await tagRow(SECOND_BG).getByTestId('tag-menu').click()
  await page.getByTestId('tag-archive').click()
  await settle()
  await expect(tagRow(SECOND_BG)).toHaveCount(0)
  await page.getByTestId('tag-archived-fold').click()
  const archived = page.getByTestId('tag-archived-row').filter({ hasText: SECOND_BG })
  await archived.getByTestId('tag-pick').click()
  await expect(tagged()).toHaveCount(1)
  await expect(page.getByTestId('tag-add-items')).toHaveCount(0)

  await archived.getByTestId('tag-menu').click()
  await page.getByTestId('tag-restore').click()
  await settle()
  await expect(tagRow(SECOND_BG)).toContainText('1 артикул')
})

test('on a touch tablet the drag handle covers none of a tag’s own button', async ({ browser }) => {
  const context = await browser.newContext({
    storageState: await page.context().storageState(),
    // Held sideways: the rows are drawn from 1024 px.
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
  })
  try {
    const tablet = await context.newPage()
    await tablet.goto(page.url())
    const pick = tablet.getByTestId('tag-row').first().getByTestId('tag-pick')
    await expect(pick).toBeVisible()
    const atLeftEdge = await pick.evaluate((element) => {
      const box = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(box.left + 1, box.top + box.height / 2))
    })
    expect(atLeftEdge).toBe(true)
  } finally {
    await context.close()
  }
})

test('at 320 px a long tag name is cut in the picker and the page has no sideways scroll', async () => {
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  await openTags()
  await page.getByTestId('tag-new').click()
  await page.getByRole('textbox', { name: 'Име на тага' }).fill(LONG_BG)
  await page.getByTestId('tag-add').click()
  await expect(tagRow(LONG_BG)).toHaveCount(1)
  await settle()
  try {
    await page.setViewportSize({ width: 320, height: 800 })
    const value = page.getByTestId('tag-select').locator('[data-slot="select-value"]')
    await expect(value).toContainText(LONG_BG)
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
    expect(scrollWidth).toBeLessThanOrEqual(320)
    const cut = await value.evaluate((element) => ({
      ellipsis: getComputedStyle(element).textOverflow,
      longer: element.scrollWidth > element.clientWidth,
    }))
    expect(cut).toEqual({ ellipsis: 'ellipsis', longer: true })

    // The open list with what the tag lacks stays inside the phone too.
    await page.getByTestId('tag-select').click()
    const option = page.getByRole('option').filter({ hasText: LONG_BG })
    await expect(option.getByTestId('tag-gap')).toBeVisible()
    const box = await page.locator('[data-slot="select-content"]').boundingBox()
    expect(box?.x).toBeGreaterThanOrEqual(0)
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(320)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('option')).toHaveCount(0)
  } finally {
    await page.setViewportSize(size)
  }
})

test('on a tablet held upright the tags are one picker, not a column of rows', async () => {
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  try {
    await page.setViewportSize({ width: 768, height: 1024 })
    await expect(page.getByTestId('tag-select')).toContainText(LONG_BG)
    await expect(page.getByTestId('tag-row').first()).toBeHidden()
    const sideways = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(sideways).toBeLessThanOrEqual(0)
  } finally {
    await page.setViewportSize(size)
  }
  // Archived again, as the other tags are at the end.
  await tagRow(LONG_BG).getByTestId('tag-menu').click()
  await page.getByTestId('tag-archive').click()
  await expect(tagRow(LONG_BG)).toHaveCount(0)
  await settle()
})

test('cleans up: takes the tags off the items and archives them', async () => {
  for (const tagName of [TAG_BG, SECOND_BG]) {
    await pickTag(tagName)
    const names = await tagged().locator('span span:first-child').allTextContents()
    await setItems(names, false)
    await expect(tagged()).toHaveCount(0)
    await tagRow(tagName).getByTestId('tag-menu').click()
    await page.getByTestId('tag-archive').click()
    await expect(tagRow(tagName)).toHaveCount(0)
    await settle()
  }
  await page.reload()
  await page.getByTestId('tag-archived-fold').click()
  await expect(page.getByTestId('tag-archived-row').filter({ hasText: TAG_BG })).toBeVisible()
})
