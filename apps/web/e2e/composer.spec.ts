import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { expect, type Locator, type Page, type Response, test } from '@playwright/test'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL } from './support'

// The composer on a production build, in Bulgarian, against the demo menu that `pnpm db:seed:dev`
// builds (four sections, 20 items, one hidden by barsy, two unsorted). One sign-in, one page, the
// tests in order. Every change a test makes is undone before it ends (moves go back, switches
// flip back, the menu layout goes back to two columns with the switch, the section a test creates
// is deleted again).
// Brief S6 (D92): the composer has two subtabs, Structure and Design (`?sub=`), and works on the
// menu its URL names (`?menu=`). With SCREENSHOT_DIR set, the last tests save the screenshots of
// the brief (BG light, EN dark, mobile) there.
test.describe.configure({ mode: 'serial' })

let page: Page

const SECTIONS = ['Коктейли', 'Бира', 'Безалкохолни', 'Храна']

test.beforeAll(async ({ browser }) => {
  // Tall enough that a whole section of the demo menu is on screen, under the subtabs and the menu
  // bar (S6): a mouse drag can only start on a handle that is inside the viewport.
  page = await browser.newPage({ viewport: { width: 1280, height: 1300 } })
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/ })
  await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page.getByTestId('composer')).toBeVisible()
})

test.afterAll(async () => {
  // A keyboard reorder that failed mid-way (T75) leaves "Храна" moved; put it back, best effort,
  // so the guest page's seed, which runs after this file, publishes the demo order.
  try {
    if ((await topSections())[2] === 'Храна') await keyboardDrag('Плъзни Храна', 'ArrowDown', 1)
  } catch {
    // The page may be gone after a timeout; the next run's seed starts clean anyway.
  }
  await page.close()
})

// --- helpers ---------------------------------------------------------------------------------
const treeRow = (name: string): Locator =>
  page.getByTestId('section-row').filter({ has: page.getByRole('button', { name, exact: true }) })
const itemRow = (name: string): Locator =>
  page.getByTestId('item-row').filter({ has: page.getByRole('button', { name, exact: true }) })

async function openSection(name: string) {
  await page.getByTestId('section-select').getByText(name, { exact: true }).click()
  await expect(page.getByTestId('pane-title')).toHaveText(name)
}

async function openUnsorted() {
  await page.getByTestId('unsorted-select').click()
  await expect(page.getByTestId('pane-title')).toHaveText('Неподредени')
}

/** The names of the items in the open list, in order. */
const itemNames = () => page.getByTestId('item-open').allTextContents()

/** The top-level sections of the tree, in order. */
const topSections = () =>
  page
    .locator('nav[data-testid=section-tree] > ul > li > [data-testid=section-row]')
    .getByTestId('section-select')
    .allTextContents()

/** True for a Next.js server action call (a POST carrying the `Next-Action` header). */
function isServerAction(response: Response): boolean {
  const request = response.request()
  return request.method() === 'POST' && request.headers()['next-action'] !== undefined
}

/** Waits until the pending server action has answered, so that a reload shows what was saved. */
async function settle() {
  await page.waitForLoadState('networkidle')
  await page.waitForTimeout(300)
}

/** Lifts a row by its handle with the keyboard (the library's own, accessible way) and moves it. */
async function keyboardDrag(handleName: string, key: 'ArrowUp' | 'ArrowDown', times: number) {
  const handle = page.getByRole('button', { name: handleName, exact: true })
  await handle.focus()
  await page.keyboard.press('Space')
  await page.waitForTimeout(250)
  for (let i = 0; i < times; i += 1) {
    await page.keyboard.press(key)
    await page.waitForTimeout(250)
  }
  // Every keyboard drag here moves something, so a save follows the drop; wait for its answer
  // (network-idle alone can pass before the drop animation starts the save). When the save landed
  // before the drop was seen (T75: it happens under load), go on: the reload that follows every
  // drag checks what was kept.
  const saved = page.waitForResponse(isServerAction, { timeout: 10_000 }).catch(() => null)
  await page.keyboard.press('Space')
  await saved
  await settle()
}

/** Drags an item by its handle with the mouse onto the row of a section in the tree. */
async function mouseDragItemToSection(itemName: string, sectionName: string) {
  // The mouse only acts on what is on screen, so both ends of the drag must be in view at once: a long
  // page can put the tree off the top when a low row is scrolled to, so the window is as tall as the
  // page for the drag.
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  const height = await page.evaluate(() => document.documentElement.scrollHeight)
  await page.setViewportSize({ width: size.width, height })
  try {
    const handle = page.getByRole('button', { name: `Плъзни ${itemName}`, exact: true })
    const from = await handle.boundingBox()
    const to = await treeRow(sectionName).boundingBox()
    if (!from || !to) throw new Error('nothing to drag')
    const startX = from.x + from.width / 2
    const startY = from.y + from.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + 12, startY + 12, { steps: 4 })
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 30 })
    await page.waitForTimeout(400)
    // The drop animation runs before the save starts, so network-idle alone can come too early:
    // wait for the server action's own answer before anyone reloads.
    const saved = page.waitForResponse(isServerAction)
    await page.mouse.up()
    await saved
    await settle()
  } finally {
    await page.setViewportSize(size)
  }
}

async function snapshot(fileName: string, target: Page = page) {
  const dir = process.env.SCREENSHOT_DIR
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  await target.screenshot({ path: path.join(dir, fileName), fullPage: true })
}

/** The venue's own address, `/venues/<id>` (the demo venue), whichever of its screens is open. */
const venuePath = () => /^\/venues\/vn_[^/?]+/.exec(new URL(page.url()).pathname)?.[0] ?? ''

// --- tests -----------------------------------------------------------------------------------
test('opens on the Studio tab with the demo menu: sections, items, what is left to finish', async () => {
  // D92: the Studio opens on its Structure subtab, on the venue's live menu.
  await expect(page.getByRole('tab', { name: 'Структура' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByTestId('menu-switcher')).toContainText('Demo Club Sofia')
  expect((await topSections()).slice(0, 4)).toEqual(SECTIONS)
  await expect(page.getByTestId('pane-title')).toHaveText('Коктейли')
  expect((await itemNames()).slice(0, 2)).toEqual(['Негрони', 'Аперол Шприц'])
  await expect(page.getByTestId('item-row')).toHaveCount(7)
  // Rows carry no badge (#1366): the line over the list says what is left, and narrows the list.
  await expect(itemRow('Мохито').locator('[data-slot=badge]')).toHaveCount(0)
  const noEnglish = page.locator('[data-testid=finish-kind][data-kind="translation:en_US"]')
  await noEnglish.click()
  await expect(noEnglish).toHaveAttribute('aria-pressed', 'true')
  await expect(itemRow('Мохито')).toBeVisible()
  await expect(itemRow('Негрони')).toHaveCount(0)
  await page.getByTestId('finish-clear').click()
  await expect(noEnglish).toBeFocused()
  await expect(page.getByTestId('item-row')).toHaveCount(7)
  // The open section is in the URL.
  await expect(page.getByTestId('section-row').first()).toHaveAttribute('data-selected', 'true')
  await snapshot('composer-bg-light-desktop.png')
})

test('the Studio holds Structure and Tags; Design is a page of its own; old links land there', async () => {
  // The venue's sidebar has no Design entry (D92, D129, D161): Design is the Studio's second subtab.
  const venueNav = page.getByRole('navigation', { name: 'Навигация в заведението' })
  await expect(venueNav.getByRole('link', { name: 'Студио' })).toBeVisible()
  await expect(venueNav.getByRole('link', { name: 'Дизайн' })).toHaveCount(0)
  // The venue's address, kept: each screen's path is under it (the Studio's `/studio`, `/design`).
  const venue = venuePath()
  await page.goto(`${venue}/studio`)
  await expect(page.getByRole('tab', { name: 'Структура' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(page.getByTestId('composer')).toBeVisible()
  // The guests' filter is on top of the Tags view (D217), and nowhere on Structure.
  await expect(page.getByTestId('guest-filter-line')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Тагове' }).click()
  await expect(page.getByTestId('guest-filter-line')).toBeVisible()
  await page.goBack()
  await expect(page.getByTestId('composer')).toBeVisible()
  // The services at the table are Ordering's "For guests" card (#462): the Studio keeps no copy.
  await expect(page.getByTestId('guest-features-card')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Дизайн' }).click()
  await expect(page).toHaveURL(new RegExp(`${venue}/design`))
  await expect(page.getByTestId('design-panel')).toBeVisible()
  await page.getByTestId('design-back').click()
  await expect(page).toHaveURL(new RegExp(`${venue}/studio(\\?|$)`))
  await expect(page.getByTestId('composer')).toBeVisible()

  // Old links.
  for (const old of ['?tab=design', '?tab=composer&sub=design', '?tab=studio&sub=design']) {
    await page.goto(`${venue}${old}`)
    await expect(page, old).toHaveURL(new RegExp(`${venue}/design`))
  }
  await page.goto(`${venue}?tab=composer&sub=structure`)
  // The Studio's own `sub` is kept (D161's one address per screen keeps a screen's parameters).
  await expect(page).toHaveURL(new RegExp(`${venue}/studio\\?sub=structure$`))
  await expect(page.getByTestId('composer')).toBeVisible()
  await page.goto(`${venue}?tab=composer`)
  await expect(page).toHaveURL(new RegExp(`${venue}/studio$`))
  await expect(page.getByTestId('composer')).toBeVisible()
})

test('a menu’s ">" in Settings opens it in the Studio, named in the URL', async () => {
  await page.goto(`${venuePath()}/settings`)
  const open = page.locator('a[href*="/studio?menu=nd_"]').first()
  const href = (await open.getAttribute('href')) ?? ''
  const menuId = /menu=(nd_[0-9A-Za-z]{22})/.exec(href)?.[1]
  expect(menuId).toBeTruthy()
  await open.click()
  await expect(page).toHaveURL(new RegExp(`[?&]menu=${menuId}`))
  await expect(page.getByTestId('composer')).toBeVisible()
  // The menu's name lists the venue's menus, the live one marked.
  await page.getByTestId('menu-switcher').click()
  const options = page.getByTestId('menu-option')
  await expect(options.first()).toContainText('Demo Club Sofia')
  await expect(page.getByRole('menu').getByTestId('menu-live')).toHaveCount(1)
  await page.keyboard.press('Escape')
  expect((await topSections()).slice(0, 4)).toEqual(SECTIONS)
})

test('the item barsy hides cannot be shown from the composer', async () => {
  await openSection('Бира')
  const row = itemRow('Гинес 440 мл')
  await expect(row).toHaveAttribute('data-hidden-by', 'till')
  await expect(row.getByTestId('item-visible')).toBeDisabled()
  // The switch shows what guests see, not only the owner's own choice (#1365).
  await expect(row.getByTestId('item-visible')).not.toBeChecked()
  await expect(row).toContainText('Скрито в barsy. Показвайте го там.')
  await row.getByTestId('item-visible').click({ force: true })
  await settle()
  await page.reload()
  await openSection('Бира')
  await expect(itemRow('Гинес 440 мл')).toHaveAttribute('data-hidden-by', 'till')
})

test('hides an item and shows it again; the choice survives a reload', async () => {
  await openSection('Коктейли')
  const row = itemRow('Космополитан')
  await expect(row).not.toHaveAttribute('data-hidden-by', /.+/)
  await row.getByTestId('item-visible').click()
  await expect(row).toHaveAttribute('data-hidden-by', 'builder')
  await expect(row.getByTestId('item-visible')).not.toBeChecked()
  await settle()

  await page.reload()
  await expect(itemRow('Космополитан')).toHaveAttribute('data-hidden-by', 'builder')

  await itemRow('Космополитан').getByTestId('item-visible').click()
  await expect(itemRow('Космополитан')).not.toHaveAttribute('data-hidden-by', /.+/)
  await settle()
  await page.reload()
  await expect(itemRow('Космополитан')).not.toHaveAttribute('data-hidden-by', /.+/)
})

test('reorders an item with the keyboard; the order survives a reload', async () => {
  await openSection('Бира')
  const before = await itemNames()
  expect(before.length).toBeGreaterThanOrEqual(2)
  const last = before[before.length - 1] as string
  const swapped = [...before.slice(0, -2), last, before[before.length - 2] as string]

  await keyboardDrag(`Плъзни ${last}`, 'ArrowUp', 1)
  expect(await itemNames()).toEqual(swapped)

  await page.reload()
  await openSection('Бира')
  expect(await itemNames()).toEqual(swapped)

  // And back.
  await keyboardDrag(`Плъзни ${last}`, 'ArrowDown', 1)
  expect(await itemNames()).toEqual(before)
  await page.reload()
  await openSection('Бира')
  expect(await itemNames()).toEqual(before)
})

test('moves an item to another section by dragging it onto the section; the move survives a reload', async () => {
  await openSection('Коктейли')
  const names = await itemNames()
  const moved = names[names.length - 1] as string
  const beerBefore = await (async () => {
    await openSection('Бира')
    const list = await itemNames()
    await openSection('Коктейли')
    return list
  })()

  await mouseDragItemToSection(moved, 'Бира')
  await expect(itemRow(moved)).toHaveCount(0)
  expect(await itemNames()).toEqual(names.slice(0, -1))
  await openSection('Бира')
  expect(await itemNames()).toEqual([...beerBefore, moved])

  await page.reload()
  await openSection('Бира')
  expect(await itemNames()).toEqual([...beerBefore, moved])
  await openSection('Коктейли')
  expect(await itemNames()).toEqual(names.slice(0, -1))

  // Back with the "Move to" menu: it goes to the end of the section, where it was.
  await openSection('Бира')
  await itemRow(moved).getByTestId('item-menu').click()
  await page.getByRole('menuitem', { name: 'Премести в…' }).click()
  await page
    .getByTestId('move-target')
    .filter({ hasText: /^Коктейли$/ })
    .click()
  await settle()
  await openSection('Коктейли')
  expect(await itemNames()).toEqual(names)
  await page.reload()
  await openSection('Коктейли')
  expect(await itemNames()).toEqual(names)
})

// #1450: several items at once. Every move is undone, so the sections end as they began.
test('moves a whole section at once and takes it back, by pointer and by keyboard alone', async () => {
  await openSection('Коктейли')
  const there = await itemNames()
  await openSection('Бира')
  const names = await itemNames()
  const moved = `${names.length} артикула са преместени в „Коктейли“`
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: moved })

  await page.getByTestId('select-all').check()
  await page.getByTestId('move-selected').click()
  await page
    .getByTestId('move-target')
    .filter({ hasText: /^Коктейли$/ })
    .click()
  await expect(page.getByTestId('item-row')).toHaveCount(0)
  await expect(page.getByTestId('selection-bar')).toHaveCount(0)
  await settle()
  await openSection('Коктейли')
  expect(await itemNames()).toEqual([...there, ...names])
  await openSection('Бира')
  await toast.getByRole('button', { name: 'Отмяна' }).click()
  await expect(page.getByTestId('item-row')).toHaveCount(names.length)
  await settle()
  await page.reload()
  await openSection('Бира')
  expect(await itemNames()).toEqual(names)

  // The keyboard alone: Space ticks all, Enter opens "Move to…" and takes its first place.
  await page.getByTestId('select-all').focus()
  await page.keyboard.press('Space')
  await page.getByTestId('move-selected').focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('move-target').first()).toBeFocused()
  await expect(page.getByTestId('move-target').first()).toHaveText('Коктейли')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('item-row')).toHaveCount(0)
  await expect(page.getByTestId('item-pane')).toBeFocused()
  await settle()
  await toast.getByRole('button', { name: 'Отмяна' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('item-row')).toHaveCount(names.length)
  await settle()
  await page.reload()
  await openSection('Бира')
  expect(await itemNames()).toEqual(names)
  await openSection('Коктейли')
  expect(await itemNames()).toEqual(there)

  // At 320 px the bar holds its buttons inside the screen.
  await page.setViewportSize({ width: 320, height: 800 })
  await page.getByTestId('select-all').check()
  for (const id of ['move-selected', 'clear-selection']) {
    const box = await page.getByTestId(id).boundingBox()
    if (!box) throw new Error(`${id} is not on screen`)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(320)
  }
  await page.getByTestId('clear-selection').click()
  await page.setViewportSize({ width: 1280, height: 1300 })
})

test('Unsorted holds the items in no section, one of them made here', async () => {
  await openUnsorted()
  const names = await itemNames()
  expect(names).toEqual(expect.arrayContaining(['Лимонада на къщата', 'Текила шот']))
  // Drop one into a section, then take it out again.
  await mouseDragItemToSection('Текила шот', 'Безалкохолни')
  await expect(itemRow('Текила шот')).toHaveCount(0)
  await openSection('Безалкохолни')
  expect(await itemNames()).toContain('Текила шот')
  await itemRow('Текила шот').getByTestId('item-menu').click()
  await page.getByRole('menuitem', { name: 'Премести в „Неподредени“' }).click()
  await settle()
  await openUnsorted()
  expect(await itemNames()).toEqual(names)
})

test('reorders a section among its siblings with the keyboard', async () => {
  // An earlier attempt that timed out mid-way (T75) leaves the section moved: put it back first,
  // so a retry, and the guest page's seed after this file, see the demo order.
  if ((await topSections())[2] === 'Храна') {
    await keyboardDrag('Плъзни Храна', 'ArrowDown', 1)
    await page.reload()
  }
  const before = (await topSections()).slice(0, 4)
  expect(before).toEqual(SECTIONS)
  await keyboardDrag('Плъзни Храна', 'ArrowUp', 1)
  expect((await topSections()).slice(0, 4)).toEqual(['Коктейли', 'Бира', 'Храна', 'Безалкохолни'])
  await page.reload()
  await settle()
  expect((await topSections()).slice(0, 4)).toEqual(['Коктейли', 'Бира', 'Храна', 'Безалкохолни'])
  // Settled: a drag right after the reload, before the tree is interactive, moves nothing (T75).
  await keyboardDrag('Плъзни Храна', 'ArrowDown', 1)
  await page.reload()
  await settle()
  expect((await topSections()).slice(0, 4)).toEqual(SECTIONS)
})

test('lays a section out as a horizontal row (D92); the choice survives a reload', async () => {
  await openSection('Безалкохолни')
  const toggle = page.getByTestId('section-layout')
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await expect(treeRow('Безалкохолни').getByTestId('section-horizontal')).toBeVisible()
  await settle()
  await page.reload()
  await openSection('Безалкохолни')
  await expect(page.getByTestId('section-layout')).toHaveAttribute('aria-checked', 'true')

  // And back.
  await page.getByTestId('section-layout').click()
  await expect(treeRow('Безалкохолни').getByTestId('section-horizontal')).toHaveCount(0)
  await settle()
  await page.reload()
  await openSection('Безалкохолни')
  await expect(page.getByTestId('section-layout')).toHaveAttribute('aria-checked', 'false')
})

test('a section or item of the till is never deleted here; an item made here can be', async () => {
  await openSection('Бира')
  await page.getByTestId('item-pane').getByTestId('section-menu').click()
  await expect(page.getByTestId('section-rename')).toBeVisible()
  await expect(page.getByTestId('section-delete')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await itemRow('Гинес 440 мл').getByTestId('item-menu').click()
  await expect(page.getByRole('menuitem', { name: /^Отвори/ })).toBeVisible()
  await expect(page.getByTestId('item-rename')).toHaveCount(0)
  await expect(page.getByTestId('item-delete')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await openUnsorted()
  await itemRow('Лимонада на къщата').getByTestId('item-menu').click()
  await expect(page.getByTestId('item-rename')).toBeVisible()
  await expect(page.getByTestId('item-delete')).toBeVisible()
  await page.keyboard.press('Escape')
})

const newSectionName = `Тест ${Date.now()}`

test('creates a section of our own, nests it under another and hides it', async () => {
  await page.getByTestId('new-section').click()
  await page.getByTestId('new-section-name-bg_BG').fill(newSectionName)
  await page.getByTestId('new-section-name-en_US').fill('E2E section')
  await page.getByTestId('new-section-submit').click()

  await expect(page.getByTestId('pane-title')).toHaveText(newSectionName)
  await expect(page.getByTestId('origin-badge')).toHaveText('Създадено тук')
  await expect(page.getByTestId('item-list-empty')).toContainText('Тук още няма артикули')
  await settle()
  await page.reload()
  await expect(page.getByTestId('pane-title')).toHaveText(newSectionName)
  expect(await topSections()).toContain(newSectionName)

  // Under "Коктейли" with its menu, then back to the top level.
  await treeRow(newSectionName).getByTestId('section-menu').click()
  await page.getByRole('menuitem', { name: 'Премести в…' }).click()
  await page
    .getByTestId('move-target')
    .filter({ hasText: /^Коктейли$/ })
    .click()
  await settle()
  await expect(
    page
      .getByTestId('section-node')
      .filter({ has: page.getByRole('button', { name: 'Коктейли', exact: true }) })
      .first()
      .getByTestId('section-row')
      .filter({ hasText: newSectionName }),
  ).toHaveCount(1)
  expect(await topSections()).not.toContain(newSectionName)

  await treeRow(newSectionName).getByTestId('section-menu').click()
  await page.getByRole('menuitem', { name: 'Премести в…' }).click()
  await page
    .getByTestId('move-target')
    .filter({ hasText: /^Най-горно ниво$/ })
    .click()
  await settle()
  await page.reload()
  expect(await topSections()).toContain(newSectionName)

  // Hide it: guests would not see it, and it has no items anyway.
  await openSection(newSectionName)
  await page.getByTestId('section-visible').click()
  await expect(page.getByTestId('hidden-badge')).toHaveText('Скрито')
  await settle()
  await page.reload()
  await expect(page.getByTestId('hidden-badge')).toHaveText('Скрито')

  // Rename it in place.
  const renamed = `${newSectionName} нов`
  await page.getByTestId('section-rename-start').click()
  const field = page.getByTestId('section-rename-field-input')
  await field.fill(renamed)
  await field.press('Enter')
  await expect(page.getByTestId('pane-title')).toHaveText(renamed)
  await settle()
  await page.reload()
  await openSection(renamed)

  // And delete it (D92: a section of the venue's own can be deleted). Nothing is asked: the toast
  // takes it back (D107), and the section comes back where it was.
  await page.getByTestId('item-pane').getByTestId('section-menu').click()
  await page.getByTestId('section-delete').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(treeRow(renamed)).toHaveCount(0)
  const toast = page
    .locator('[data-sonner-toast]')
    .filter({ hasText: 'артикулите ѝ са в „Неподредени“' })
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: 'Отмяна' }).click()
  await expect(treeRow(renamed)).toHaveCount(1)
  await settle()

  // Delete it for good this time.
  await openSection(renamed)
  await page.getByTestId('item-pane').getByTestId('section-menu').click()
  await page.getByTestId('section-delete').click()
  await expect(treeRow(renamed)).toHaveCount(0)
  await settle()
  await page.reload()
  expect(await topSections()).not.toContain(renamed)
})

test('at 320 px nothing covers a row’s controls, and a section is named in every language', async () => {
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  await page.setViewportSize({ width: 320, height: 800 })
  try {
    await page.goto(`${venuePath()}/studio`)
    await expect(page.getByTestId('composer')).toBeVisible()
    await expect(page.getByTestId('finish-line')).toBeVisible()
    const row = itemRow('Негрони')
    // The price stands under the name; the switch and "…" keep 44 px and nothing lies over them.
    await expect(row.getByTestId('item-open').getByTestId('item-price')).toBeVisible()
    for (const testId of ['item-visible', 'item-menu']) {
      const control = row.getByTestId(testId)
      await control.scrollIntoViewIfNeeded()
      const uncovered = await control.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return hit !== null && element.contains(hit) && box.right <= window.innerWidth
      })
      expect(uncovered, testId).toBe(true)
    }
    const sideways = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
    expect(await sideways()).toBeLessThanOrEqual(0)

    await page.getByTestId('item-pane').getByTestId('section-menu').click()
    await page.getByTestId('section-names').click()
    const panel = page.getByTestId('names-panel')
    const save = panel.getByRole('button', { name: 'Запази', exact: true })
    await expect(save).toBeDisabled()
    const english = panel.locator('input[lang=en]')
    const before = await english.inputValue()
    await english.fill('Signature cocktails')
    await save.click()
    await expect(panel).toBeHidden()
    await expect(page.getByTestId('item-pane').getByTestId('section-menu')).toBeFocused()
    await settle()
    await page.reload()
    await page.getByTestId('item-pane').getByTestId('section-menu').click()
    await page.getByTestId('section-names').click()
    await expect(english).toHaveValue('Signature cocktails')
    // Back as it was, for the tests after this one.
    await english.fill(before)
    await save.click()
    await expect(panel).toBeHidden()
    await settle()
    expect(await sideways()).toBeLessThanOrEqual(0)
  } finally {
    await page.setViewportSize(size)
  }
})

test('a long menu name is cut on a phone and read out whole; title, views and Publish fit (#1367)', async () => {
  const size = page.viewportSize()
  if (!size) throw new Error('no viewport')
  const venue = venuePath()
  // The live menu's name, set in Settings (the rename in the menus card): wider than a phone, in Bulgarian.
  const LONG_NAME = 'Лятно меню за терасата и градината'
  async function renameLiveMenu(name: string) {
    await page.goto(`${venue}/settings`)
    const row = page
      .getByTestId('menu-row')
      .filter({ has: page.getByTestId('menu-live-badge') })
      .first()
    await row.getByTestId('menu-rename').click()
    await page.getByTestId('menu-name-input').fill(name)
    const saved = page.waitForResponse(isServerAction)
    await page.getByTestId('menu-name-save').click()
    await saved
    await settle()
  }
  /** No sideways scroll, and Publish wholly on the screen. */
  async function expectFits(width: number) {
    await expect(page.getByTestId('publish-button')).toBeVisible()
    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
    expect(scrollWidth, `${width}px`).toBeLessThanOrEqual(width)
    const publish = await page.getByTestId('publish-button').boundingBox()
    expect((publish?.x ?? 0) + (publish?.width ?? width + 1)).toBeLessThanOrEqual(width)
  }
  await renameLiveMenu(LONG_NAME)
  try {
    await page.goto(`${venue}/studio`)
    await expect(page.getByTestId('composer')).toBeVisible()
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const button = page.getByRole('button', { name: LONG_NAME })
      await expect(button).toBeVisible()
      expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(44)
      const cut = await button.locator('span').evaluate((element) => ({
        ellipsis: getComputedStyle(element).textOverflow,
        longer: element.scrollWidth > element.clientWidth,
      }))
      expect(cut).toEqual({ ellipsis: 'ellipsis', longer: true })
      await expect(page.getByRole('tab', { name: 'Структура' })).toBeVisible()
      await expectFits(width)
    }
    // The same title on Design.
    await page.getByRole('tab', { name: 'Дизайн' }).click()
    await expect(page.getByTestId('design-panel')).toBeVisible()
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(page.getByRole('button', { name: LONG_NAME })).toBeVisible()
      await expectFits(width)
    }
  } finally {
    await page.setViewportSize(size)
    // Back to no name of its own: the menu reads as the venue again, as the later tests expect.
    await renameLiveMenu('')
  }
})

test('saves the screenshots of the brief when SCREENSHOT_DIR is set', async ({ browser }) => {
  test.skip(!process.env.SCREENSHOT_DIR, 'SCREENSHOT_DIR is not set')
  const state = await page.context().storageState()
  const base = new URL(page.url())

  // English, dark, desktop.
  const dark = await browser.newContext({
    storageState: state,
    colorScheme: 'dark',
    viewport: { width: 1440, height: 900 },
  })
  await dark.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: base.origin }])
  const darkPage = await dark.newPage()
  await darkPage.goto(base.pathname)
  await expect(darkPage.getByTestId('composer')).toBeVisible()
  await expect(darkPage.getByTestId('pane-title')).toHaveText('Cocktails')
  await snapshot('composer-en-dark-desktop.png', darkPage)
  await dark.close()

  // Bulgarian, light, phone.
  const phone = await browser.newContext({
    storageState: state,
    colorScheme: 'light',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  })
  const phonePage = await phone.newPage()
  await phonePage.goto(base.pathname)
  await expect(phonePage.getByTestId('composer')).toBeVisible()
  // The picker fills in as the page hydrates.
  await expect(phonePage.getByTestId('section-picker')).toContainText('Коктейли')
  await snapshot('composer-bg-light-mobile.png', phonePage)
  await phone.close()

  // Bulgarian, light, desktop, Unsorted and the open item sheet stub.
  await openUnsorted()
  await snapshot('composer-bg-light-unsorted.png')
})
