import { readFile } from 'node:fs/promises'

import { expect, type Locator, type Page, test } from '@playwright/test'

import { ML, num, text, workbook } from '../src/fill/excel-test-data'
import { runScript } from './global-setup'
import { signInAs } from './sign-in'

// "Fill in from a file" (D208, #1223), end to end on a made-up menu, in Bulgarian: a list with
// its own headings, one column and one row put right, the item that would lose a text left as it
// was, Save, the texts in the item sheet, Undo; the list of the menu; a phone's width and the
// keyboard alone. The taps counted are the ticket's targets (choosing a file in the computer's own
// window is not one).
test.describe.configure({ mode: 'serial' })

const OWNER_EMAIL = 'fill-owner@demo-club.test'
const NEW_TARATOR = 'Студен таратор с орехи'
const AS_BEFORE = 'Както си беше'
const TARATOR = 'nd_E2eFillTarator'.padEnd(25, '0')
const LEMONADE = 'nd_E2eFillLemonade'.padEnd(25, '0')

const LIST = [
  'Напитка;За нея;Колич.',
  'Лимонада;Нова лимонада с мента;330 ml',
  `Дядова супа;${NEW_TARATOR};250 ml`,
  'Торта;Шоколадова торта;120 g',
]

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

let venueId = ''
let menuId = ''
const studio = (item?: string) =>
  `/venues/${venueId}/studio?menu=${menuId}${item ? `&item=${item}` : ''}`

test.beforeAll(() => {
  test.setTimeout(120_000)
  const out = runScript('./scripts/seed-fill-e2e.ts', 'seed')
  const done = out.split('\n').find((line) => line.includes('seed_fill_e2e_done'))
  ;({ venueId, menuId } = JSON.parse(done ?? '{}') as { venueId: string; menuId: string })
})

let taps = 0
async function tap(target: Locator) {
  taps += 1
  await target.click()
}

/** Chooses the list in the file window that `opener` opens: a CSV's lines, or a workbook's bytes. */
async function addList(page: Page, opener: () => Promise<void>, list: string[] | Uint8Array) {
  const chooser = page.waitForEvent('filechooser')
  await opener()
  await (await chooser).setFiles(
    Array.isArray(list)
      ? { name: 'spisak.csv', mimeType: 'text/csv', buffer: Buffer.from(list.join('\r\n')) }
      : { name: 'spisak.xlsx', mimeType: XLSX, buffer: Buffer.from(list) },
  )
}

const chooseFiles = (page: Page) => page.getByRole('button', { name: 'Избери файлове' })
const fillLink = (page: Page) => page.getByRole('link', { name: 'Попълни от файл' })

/** The item sheet of one item, opened by its address, and the text of one of its fields. */
async function field(page: Page, item: string, key: 'description' | 'portion') {
  await page.goto(studio(item))
  const row = page.getByTestId('item-sheet').locator(`[data-field-key="${key}"]`)
  await expect(row).toBeVisible()
  return row
}

test('puts a list on the menu, shows it, and takes it back', async ({ page, context }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  taps = 0

  await tap(fillLink(page))
  await expect(page.getByTestId('venue-screen-title')).toHaveText('Попълване от файл')
  await addList(page, () => tap(chooseFiles(page)), LIST)

  // One column Restro did not recognise, and one row.
  const column = page.getByRole('combobox', { name: /За нея/ })
  await expect(column).toContainText('Не се използва')
  await tap(column)
  await tap(page.getByRole('option', { name: /^Описание, български$/i }))
  await tap(page.getByRole('button', { name: /^Дядова супа/ }))
  await tap(page.getByRole('option', { name: /^Таратор/ }))
  const card = page.getByTestId('fill-example-card')
  await expect(card).toContainText('Таратор')
  await expect(card).toContainText(NEW_TARATOR)
  await expect(card).toContainText('идва от файла')
  await expect(page.getByText('Всичко е разпределено.')).toBeVisible()

  await tap(page.getByRole('button', { name: 'Избери артикулите' }))
  const lemonade = page.getByRole('checkbox', { name: 'Лимонада' })
  await expect(lemonade).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Таратор' })).toBeChecked()
  await expect(page.getByText('Незаписано. Избрани артикули: 2')).toBeVisible()
  await tap(page.getByRole('button', { name: 'Запази' }))
  await expect(page.getByText('Записано. Попълнени артикули: 2')).toBeVisible()
  // 4 for the whole list, and 2 for each of the two that were wrong.
  expect(taps).toBe(8)

  const sheet = await context.newPage()
  await expect(await field(sheet, TARATOR, 'description')).toContainText(NEW_TARATOR)
  await expect(await field(sheet, TARATOR, 'portion')).toContainText('250')
  await expect(await field(sheet, LEMONADE, 'description')).toContainText(AS_BEFORE)

  taps = 0
  await tap(page.getByRole('button', { name: 'Върни' }))
  await expect(page.getByText('2 артикула са върнати както бяха.')).toBeVisible()
  expect(taps).toBe(1)
  await expect(await field(sheet, TARATOR, 'description')).not.toContainText(NEW_TARATOR)
  await expect(await field(sheet, TARATOR, 'portion')).not.toContainText('250')
  await sheet.close()
})

test('takes an Excel list, and takes it back later from the earlier ones', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  await fillLink(page).click()
  await addList(
    page,
    () => chooseFiles(page).click(),
    workbook([
      [text('Напитка'), text('Колич.')],
      [text('Торта'), num(150, ML)],
    ]),
  )
  // The number as Excel shows it, with the text of its format.
  await expect(page.getByTestId('fill-example-card')).toContainText('150 ml')
  await page.getByRole('button', { name: 'Избери артикулите' }).click()
  await page.getByRole('button', { name: 'Запази' }).click()
  await expect(page.getByText('Записано. Попълнени артикули: 1')).toBeVisible()
  await page.getByRole('link', { name: 'Към студиото' }).click()

  taps = 0
  await tap(fillLink(page))
  const uploads = page.getByTestId('fill-uploads')
  await tap(uploads.getByRole('button', { name: 'Върни' }))
  await expect(uploads.getByText('1 артикул е върнат както беше.')).toBeVisible()
  expect(taps).toBe(2)
})

test('gives the list of the menu', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  taps = 0
  await tap(fillLink(page))
  const download = page.waitForEvent('download')
  await tap(page.getByRole('button', { name: 'Изтегли за Excel (CSV)' }))
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^restro-menu-fill-club-\d{4}-\d{2}-\d{2}\.csv$/)
  const text = await readFile(await file.path(), 'utf8')
  expect(text).toContain('Име [name]')
  expect(text).toContain(AS_BEFORE)
  expect(taps).toBe(2)
})

/** Nothing on the page scrolls sideways. */
async function expectNoSidewaysScroll(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(0)
}

test('fits a phone, the example above the lists', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signInAs(page, OWNER_EMAIL)
  await page.goto(`/venues/${venueId}/studio/fill?menu=${menuId}`)
  await expect(chooseFiles(page)).toBeVisible()
  await expectNoSidewaysScroll(page)

  await addList(page, () => chooseFiles(page).click(), [
    'Напитка;Описание;Колич.',
    `Лимонада;${'много'.repeat(60)};330 ml`,
    'Дядова супа с много дълго име, което не се побира на един ред;x;1 чаша',
    'Торта;Шоколадова;1 парче',
  ])
  const columns = page.getByTestId('fill-columns')
  await expect(columns).toBeVisible()
  await expectNoSidewaysScroll(page)
  const example = await page.getByTestId('fill-example').boundingBox()
  const lists = await columns.boundingBox()
  expect(example?.y).toBeLessThan(lists?.y ?? 0)

  await page.getByRole('button', { name: 'Избери артикулите' }).click()
  await expect(page.getByRole('checkbox', { name: 'Лимонада' })).toBeVisible()
  await expectNoSidewaysScroll(page)
})

test('makes every choice with the keyboard alone, the focus staying', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(`/venues/${venueId}/studio/fill?menu=${menuId}`)
  await addList(page, () => chooseFiles(page).press('Enter'), LIST)

  const column = page.getByRole('combobox', { name: /За нея/ })
  await column.press('Enter')
  const described = page.getByRole('option', { name: /^Описание, български$/i })
  // "Not used" has the focus; the descriptions come after what finds an item.
  await expect(page.getByRole('option', { name: 'Не се използва' })).toBeFocused()
  // The menu moves its focus just after a key press: the next press waits for it.
  for (const next of [/^Име/, /^Код/, /^Секция/, /^Цена/]) {
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('option', { name: next })).toBeFocused()
  }
  await page.keyboard.press('ArrowDown')
  await expect(described).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(column).toContainText(/Описание, български/i)
  await expect(column).toBeFocused()

  // The row nobody had goes to an item another row has: the two swap, and the focus stays.
  const row = page.getByRole('button', { name: /^Дядова супа/ })
  await row.press('Enter')
  const search = page.getByRole('combobox', { name: 'Търсене в менюто' })
  await expect(search).toBeFocused()
  await search.fill('Торта')
  await page.keyboard.press('Enter')
  await expect(row).toContainText('Торта')
  await expect(row).toBeFocused()

  await page.getByRole('button', { name: 'Избери артикулите' }).press('Enter')
  const lemonade = page.getByRole('checkbox', { name: 'Лимонада' })
  await expect(lemonade).not.toBeChecked()
  await lemonade.press('Space')
  await expect(lemonade).toBeChecked()
  await expect(lemonade).toBeFocused()
})
