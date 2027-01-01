import { readFile } from 'node:fs/promises'

import { expect, type Locator, type Page, test } from '@playwright/test'

import { makePng } from '../../../packages/assets/src/test-images'
import { excelGrids } from '../src/fill/excel'
import { ML, num, text, workbook } from '../src/fill/excel-test-data'
import { runScript } from './global-setup'
import { addressOfVenue } from './menu-path'
import { signInAs } from './sign-in'

// "Fill in from a file" (D208, #1223, #1224), end to end on a made-up menu, in Bulgarian: a list
// with its own headings and three pictures, one column, one row and one picture put right, the item
// that would lose a text left as it was, Save, the texts and pictures in the item sheet, Undo;
// pictures with no list; the list of the menu; a phone's width and the keyboard alone; a column nobody
// knows as a new attribute (#1448). The whole way at the end (#1443): the list downloaded, filled in under the person's own headings,
// saved, published, read by a guest in two languages, and taken back. The taps
// counted are the tickets' targets (choosing a file in the computer's own window is not one).
test.describe.configure({ mode: 'serial' })

const OWNER_EMAIL = 'fill-owner@demo-club.test'
const NEW_TARATOR = 'Студен таратор с орехи'
const AS_BEFORE = 'Както си беше'
const TRACES = 'може да съдържа следи от черупкови ядки'
const TARATOR = 'nd_E2eFillTarator'.padEnd(25, '0')
const LEMONADE = 'nd_E2eFillLemonade'.padEnd(25, '0')
const CAKE = 'nd_E2eFillCake'.padEnd(25, '0')
const AYRAN = 'nd_E2eFillAyran'.padEnd(25, '0')

const LIST = [
  'Напитка;За нея;Колич.',
  'Лимонада;Нова лимонада с мента;330 ml',
  `Дядова супа;${NEW_TARATOR};250 ml`,
  'Торта;Шоколадова торта;120 g',
]

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** A made-up picture, each of its own colour. */
const png = (name: string, red: number) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.from(makePng(320, 240, [red, 72, 153])),
})
/** One a row names with other capital letters, one its own name says, one nobody's. */
const NAMED = png('dsc_001.png', 40)
const OWN_NAME = png('torta.png', 140)
const BY_HAND = png('IMG_2041.png', 240)
const LIST_WITH_PICTURES = LIST.map(
  (line, at) => `${line};${['Снимка', '', 'DSC_001.PNG', ''][at]}`,
)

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

/** Chooses the list (a CSV's lines, or a workbook's bytes), the pictures or both in the file window
 * that `opener` opens. */
async function addFiles(
  page: Page,
  opener: () => Promise<void>,
  list: string[] | Uint8Array | null,
  pictures: ReturnType<typeof png>[] = [],
) {
  const chooser = page.waitForEvent('filechooser')
  await opener()
  const file =
    list &&
    (Array.isArray(list)
      ? { name: 'spisak.csv', mimeType: 'text/csv', buffer: Buffer.from(list.join('\r\n')) }
      : { name: 'spisak.xlsx', mimeType: XLSX, buffer: Buffer.from(list) })
  await (await chooser).setFiles(file ? [file, ...pictures] : pictures)
}

const chooseFiles = (page: Page) => page.getByRole('button', { name: 'Избери файлове' })
/** "Fill in from a file" from the Studio: the menu's name, then the entry (#1367). */
async function openFill(page: Page, press = (target: Locator) => target.click()) {
  await press(page.getByTestId('menu-switcher'))
  await press(page.getByRole('menuitem', { name: 'Попълни от файл' }))
}

/** The item sheet of one item, opened by its address, and one of its values. */
async function field(page: Page, item: string, key: 'description' | 'portion') {
  await page.goto(studio(item))
  const sheet = page.getByTestId('item-sheet')
  // The description is a box on the page; the portion shows on its folded line.
  const value =
    key === 'description'
      ? sheet.locator('[data-field-key="description"] textarea')
      : sheet.locator('[data-fold="portion"]')
  await expect(value).toBeVisible()
  return value
}

/** The sheet has loaded and holds no photo. */
async function expectNoPhoto(photo: Locator) {
  await expect(photo).toBeVisible()
  await expect(photo.getByTestId('item-image')).toHaveCount(0)
}

/** The photo of one item's sheet, opened by its address. */
async function media(page: Page, item: string) {
  await page.goto(studio(item))
  return page.getByTestId('item-sheet').getByTestId('item-sheet-media')
}

test('puts a list and pictures on the menu, shows them, and takes them back', async ({
  page,
  context,
}) => {
  // The pictures wait for the worker's phone sizes.
  test.setTimeout(150_000)
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  taps = 0

  await openFill(page, tap)
  await expect(page.getByTestId('venue-screen-title')).toHaveText('Попълване от файл')
  const pictures = [NAMED, OWN_NAME, BY_HAND]
  await addFiles(page, () => tap(chooseFiles(page)), LIST_WITH_PICTURES, pictures)

  // One column Restro did not recognise, one row, and one picture.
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
  // The other two pictures have their items already: the row's one went with its row.
  await expect(page.getByRole('button', { name: /^dsc_001\.png/ })).toContainText('Таратор')
  await expect(page.getByRole('button', { name: /^torta\.png/ })).toContainText('Торта')
  await tap(page.getByRole('button', { name: /^IMG_2041\.png/ }))
  await tap(page.getByRole('option', { name: /^Айрян/ }))
  await expect(page.getByText('Всичко е разпределено.')).toBeVisible()

  await tap(page.getByRole('button', { name: 'Избери артикулите' }))
  const lemonade = page.getByRole('checkbox', { name: 'Лимонада' })
  await expect(lemonade).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Таратор' })).toBeChecked()
  await expect(page.getByText('Незаписано. Избрани артикули: 3')).toBeVisible()
  await tap(page.getByRole('button', { name: 'Запази' }))
  await expect(page.getByText('Записано. Попълнени артикули: 3')).toBeVisible({ timeout: 60_000 })
  // 4 for the whole upload, and 2 for each of the three that were wrong.
  expect(taps).toBe(11)

  const sheet = await context.newPage()
  await expect(await field(sheet, TARATOR, 'description')).toHaveValue(new RegExp(NEW_TARATOR))
  await expect(await field(sheet, TARATOR, 'portion')).toContainText('250')
  await expect(await field(sheet, LEMONADE, 'description')).toHaveValue(new RegExp(AS_BEFORE))
  for (const item of [TARATOR, CAKE, AYRAN]) {
    await expect((await media(sheet, item)).getByTestId('item-image')).toBeVisible()
  }

  taps = 0
  await tap(page.getByRole('button', { name: 'Върни' }))
  await expect(page.getByText('3 артикула са върнати както бяха.')).toBeVisible()
  expect(taps).toBe(1)
  await expect(await field(sheet, TARATOR, 'description')).not.toHaveValue(new RegExp(NEW_TARATOR))
  await expect(await field(sheet, TARATOR, 'portion')).not.toContainText('250')
  for (const item of [TARATOR, CAKE, AYRAN]) {
    await expectNoPhoto(await media(sheet, item))
  }
  await sheet.close()
})

test('takes pictures with no list, and sends none it has already', async ({ page, context }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  const sent: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/assets') sent.push(request.method())
  })
  taps = 0

  await openFill(page, tap)
  // The same bytes as before: the store has them.
  await addFiles(page, () => tap(chooseFiles(page)), null, [OWN_NAME])
  await expect(page.getByTestId('fill-pictures')).toBeVisible()
  await expect(page.getByTestId('fill-columns')).toHaveCount(0)
  await expect(page.getByTestId('fill-rows')).toHaveCount(0)
  await tap(page.getByRole('button', { name: 'Избери артикулите' }))
  await expect(page.getByRole('checkbox', { name: 'Торта' })).toBeChecked()
  await tap(page.getByRole('button', { name: 'Запази' }))
  await expect(page.getByText('Записано. Попълнени артикули: 1')).toBeVisible({ timeout: 60_000 })
  expect(taps).toBe(5)
  expect(sent).toEqual([])

  const sheet = await context.newPage()
  await expect((await media(sheet, CAKE)).getByTestId('item-image')).toBeVisible()
  await page.getByRole('button', { name: 'Върни' }).click()
  await expect(page.getByText('1 артикул е върнат както беше.')).toBeVisible()
  await expectNoPhoto(await media(sheet, CAKE))
  await sheet.close()
})

test('takes an Excel list, and takes it back later from the earlier ones', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  await openFill(page)
  await addFiles(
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
  await openFill(page, tap)
  const uploads = page.getByTestId('fill-uploads')
  await tap(uploads.getByRole('button', { name: 'Върни' }))
  await expect(uploads.getByText('1 артикул е върнат както беше.')).toBeVisible()
  expect(taps).toBe(3)
})

test('gives the list of the menu', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  taps = 0
  await openFill(page, tap)
  const download = page.waitForEvent('download')
  await tap(page.getByRole('button', { name: 'Изтегли като CSV' }))
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^restro-menu-fill-club-\d{4}-\d{2}-\d{2}\.csv$/)
  const text = await readFile(await file.path(), 'utf8')
  expect(text).toContain('Име [name]')
  expect(text).toContain(AS_BEFORE)
  expect(taps).toBe(3)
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

  const lines = [
    'Напитка;Описание;Колич.;Алергени',
    `Лимонада;${'много'.repeat(60)};330 ml;`,
    'Дядова супа с много дълго име, което не се побира на един ред;x;1 чаша;',
    `Торта;Шоколадова;1 парче;${TRACES}`,
  ]
  const long = png(`${'snimka-s-mnogo-dalgo-ime-'.repeat(6)}torta.png`, 90)
  await addFiles(page, () => chooseFiles(page).click(), lines, [long])
  const columns = page.getByTestId('fill-columns')
  await expect(columns).toBeVisible()
  await expectNoSidewaysScroll(page)
  const example = await page.getByTestId('fill-example').boundingBox()
  const lists = await columns.boundingBox()
  expect(example?.y).toBeLessThan(lists?.y ?? 0)

  // The longest words of allergens, on the narrowest phone.
  await page.setViewportSize({ width: 320, height: 640 })
  await page.getByRole('button', { name: 'Думи', exact: true }).click()
  await expect(page.getByText(TRACES)).toBeVisible()
  await expectNoSidewaysScroll(page)
  await page.getByRole('button', { name: 'Да, Ядки' }).click()
  await page.getByRole('button', { name: 'Избери артикулите' }).click()
  await expect(page.getByRole('checkbox', { name: 'Лимонада' })).toBeVisible()
  await expectNoSidewaysScroll(page)
})

test('makes every choice with the keyboard alone, the focus staying', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(`/venues/${venueId}/studio/fill?menu=${menuId}`)
  await addFiles(page, () => chooseFiles(page).press('Enter'), LIST)

  const column = page.getByRole('combobox', { name: /За нея/ })
  await column.press('Enter')
  const described = page.getByRole('option', { name: /^Описание, български$/i })
  // "Not used" has the focus; the descriptions come after what finds an item and its names.
  await expect(page.getByRole('option', { name: 'Не се използва' })).toBeFocused()
  // The menu moves its focus just after a key press: the next press waits for it.
  const finders = [/^Име \(/, /^Код/, /^Секция/, /^Цена/]
  const names = [/^Име в менюто, български/, /^Име в менюто, английски/, /^Алкохол/]
  for (const next of [/^Нов атрибут/, ...finders, ...names]) {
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

test('makes an attribute of a column nobody knows, in two more taps, on a narrow phone', async ({
  page,
}) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto(studio())
  taps = 0
  await openFill(page, tap)
  await page.setViewportSize({ width: 320, height: 640 })
  // A heading of 60 letters: more than a name may have, so the name ends at a word.
  const heading = 'Температура на сервиране според производителя и според сезона'
  await addFiles(page, () => tap(chooseFiles(page)), [
    `Напитка;${heading};Ед. цена`,
    'Торта;Добре охладена;7,00 лв.',
  ])
  const column = page.getByRole('combobox', { name: /^Температура/ })
  await expect(column).toContainText('Не се използва')
  await expect(
    page.getByText('Цена не може да бъде атрибут, защото гостите биха виждали две цени.'),
  ).toBeVisible()
  await tap(column)
  await tap(page.getByRole('option', { name: 'Нов атрибут' }))
  const fields = page.getByTestId('fill-column-1-attribute')
  const name = 'Температура на сервиране според'
  await expect(fields.getByRole('textbox', { name: 'Име на атрибута' })).toHaveValue(name)
  await expect(fields.getByRole('combobox', { name: 'Език на колоната' })).toContainText(
    /български/i,
  )
  await expect(
    fields.getByText('Гостите ще го виждат, след като публикувате менюто.'),
  ).toBeVisible()
  await expectNoSidewaysScroll(page)
  await tap(page.getByRole('button', { name: 'Избери артикулите' }))
  await expect(page.getByRole('checkbox', { name: 'Торта' })).toBeChecked()
  await expectNoSidewaysScroll(page)
  await tap(page.getByRole('button', { name: 'Запази' }))
  await expect(page.getByText('Записано. Попълнени артикули: 1')).toBeVisible()
  expect(taps).toBe(7)

  await page.getByRole('button', { name: 'Върни' }).click()
  await expect(
    page.getByText(`Атрибутът „${name}“ остава в списъка ви, без стойности.`),
  ).toBeVisible()
  await expectNoSidewaysScroll(page)
})

/** The two sheets of the menu's Excel file that hold it: items, then sections, headings first. */
async function excelOfMenu(page: Page) {
  await page.goto(`/venues/${venueId}/studio/fill?menu=${menuId}`)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Изтегли за Excel', exact: true }).click()
  const file = await download
  expect(file.suggestedFilename()).toMatch(/^restro-menu-fill-club-\d{4}-\d{2}-\d{2}\.xlsx$/)
  const [items, sections] = await excelGrids(await readFile(await file.path()), 2)
  if (items === undefined || sections === undefined) throw new Error('a sheet is missing')
  return { items, sections }
}

/** Where the column with this key of Restro's stands. */
function columnOf([headings = []]: string[][], key: string): number {
  const at = headings.findIndex((heading) => heading.endsWith(`[${key}]`))
  if (at < 0) throw new Error(`no column ${key}`)
  return at
}

/** The menu as the JSON list prints it, every item and section with every column. */
async function listOfMenu(page: Page) {
  await page.goto(`/venues/${venueId}/studio/fill?menu=${menuId}`)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Изтегли за AI (JSON)' }).click()
  const list = await readFile(await (await download).path(), 'utf8')
  return JSON.parse(list) as Record<'items' | 'sections', Record<string, string>[]> & {
    /** The venue's attributes, by key. */
    attributes: Record<string, string>
  }
}

// Allergens, labels and tags with one unknown allergen and one new tag (#1444), and the names of
// options with one more than the item has options (#1446), and a column nobody knows, in two
// languages, as one new attribute (#1448). The next kinds of information add their columns here.
test('the whole way: a list is filled in, saved, published, read by a guest and taken back', async ({
  page,
  browser,
  context,
}) => {
  // The worker writes the published files.
  test.setTimeout(150_000)
  await signInAs(page, OWNER_EMAIL)
  const before = await listOfMenu(page)
  // Filled in on the person's own computer, in the Excel file Restro gave them: every other item
  // goes back untouched, and changes nothing.
  const sheets = await excelOfMenu(page)
  const rowOf = (grid: string[][], key: string, value: string) => {
    const at = columnOf(grid, key)
    const row = grid.find((one) => one[at] === value)
    if (row === undefined) throw new Error(`${value} is not in the file`)
    return row
  }
  const write = (grid: string[][], row: string[], cells: Record<string, string>) => {
    for (const [key, value] of Object.entries(cells)) row[columnOf(grid, key)] = value
  }
  write(sheets.items, rowOf(sheets.items, 'name', 'Сайдер'), {
    'menu_name.bg_BG': 'Ябълков сайдер',
    'menu_name.en_US': 'Apple cider',
    abv: '4,8',
    // Somebody's own price: it changes nothing.
    price: '0,01',
    allergens: 'сулфити, ядкки',
    labels: 'Веган; Домашно',
  })
  // Its options_now says what its options were then.
  write(sheets.items, rowOf(sheets.items, 'name', 'Айрян'), {
    'menu_name.en_US': 'Ayran',
    abv: '0',
    'options.en_US': 'Small; Medium; Large',
  })
  write(sheets.sections, rowOf(sheets.sections, 'section', 'Кухня'), {
    'section_name.en_US': 'Food',
  })
  // Two columns of their own beside Restro's.
  const ciderRow = rowOf(sheets.items, 'name', 'Сайдер')
  const itemRows = sheets.items.map((row) => [
    ...row,
    ...(row === sheets.items[0]
      ? ['Производител', 'Maker EN']
      : row === ciderRow
        ? ['Изба Измислена', 'Made Up Cellar']
        : ['', '']),
  ])
  const filledIn = workbook(
    itemRows.map((row) => row.map(text)),
    sheets.sections.map((row) => row.map(text)),
  )
  await addFiles(page, () => chooseFiles(page).click(), filledIn)
  // The downloaded file has many columns: the ones Restro knows itself are folded.
  await page.getByRole('button', { name: /^Покажи всички/ }).click()
  // Two columns nobody knows are one attribute, in two languages.
  await page.getByRole('combobox', { name: /^Производител/ }).click()
  await page.getByRole('option', { name: 'Нов атрибут' }).click()
  const other = page.getByRole('combobox', { name: /^Maker EN/ })
  await other.click()
  await page.getByRole('option', { name: 'Производител, английски' }).click()
  await expect(other).toContainText('Производител, английски')
  await expect(page.getByRole('textbox', { name: 'Име на атрибута' })).toHaveCount(2)
  await expect(page.getByTestId('fill-section-columns')).toContainText('Име на секцията, английски')
  await expect(page.getByTestId('fill-section-rows')).toContainText('Кухня')

  // One word of an allergen is unknown, and the way on is closed until the person settles it.
  await page.getByRole('button', { name: 'Думи', exact: true }).click()
  const goOn = page.getByRole('button', { name: 'Избери артикулите' })
  await expect(goOn).toBeDisabled()
  await expect(page.getByText('Остава 1 дума')).toBeVisible()
  await expect(page.getByText('Домашно')).toBeVisible()
  await expect(page.getByText('Имахте предвид Ядки?')).toBeVisible()
  await page.getByRole('button', { name: 'Да, Ядки' }).click()

  // Three names for two sizes: nothing is chosen, and the way on waits for it on the narrowest phone.
  const sizes = page.getByTestId('fill-options')
  await expect(sizes).toContainText('В Restro са 2, във файла са 3. Посочете кое кое е.')
  const [small, large] = [/^Малка/, /^Голяма/].map((name) => sizes.getByRole('combobox', { name }))
  if (small === undefined || large === undefined) throw new Error('the sizes are not shown')
  await expect(small).toContainText('Изберете…')
  await page.setViewportSize({ width: 320, height: 640 })
  await expectNoSidewaysScroll(page)
  await page.setViewportSize({ width: 1280, height: 720 })
  await expect(goOn).toBeDisabled()
  await small.click()
  await page.getByRole('option', { name: 'Small' }).click()
  await expect(goOn).toBeDisabled()
  await large.click()
  await page.getByRole('option', { name: 'Large' }).click()
  await expect(sizes).toContainText('Не се използва: Medium')

  // The cider's name would be replaced, so it waits for its tick.
  await goOn.click()
  const cider = page.getByRole('checkbox', { name: 'Сайдер' })
  await expect(cider).not.toBeChecked()
  await cider.click()
  await page.getByRole('button', { name: 'Запази' }).click()
  await expect(page.getByText('Записано. Попълнени артикули: 2 · 1 секция')).toBeVisible({
    timeout: 60_000,
  })

  const studioPage = await context.newPage()
  await studioPage.goto(studio())
  // Streamed parts wait in hidden containers until React shows them.
  await expect(studioPage.locator('[hidden][id*="S:"]')).toHaveCount(0)
  await studioPage.getByTestId('publish-button').click()
  await studioPage.getByTestId('publish-confirm').click()
  await expect(studioPage.getByTestId('publish-outcome-title')).toHaveText(
    /^Версия \d+ е на живо$/,
    { timeout: 45_000 },
  )
  await studioPage.close()

  const { path } = await addressOfVenue({ venueId })
  const phone = await browser.newContext()
  try {
    const guest = await phone.newPage()
    const card = (name: string) =>
      guest
        .locator('[data-item]')
        .filter({ has: guest.getByRole('heading', { name, exact: true }) })
    const section = (name: string) =>
      guest.getByRole('main').getByRole('heading', { level: 2, name, exact: true })

    await guest.goto(`${path}?lang=bg`)
    await expect(card('Ябълков сайдер')).toContainText('4,8')
    await expect(card('Ябълков сайдер')).toContainText(/8,00\s?€/)
    await expect(card('Ябълков сайдер')).toContainText('Веган')
    await expect(card('Ябълков сайдер')).toContainText('Домашно')
    await expect(
      card('Ябълков сайдер').getByRole('button', { name: 'Алергени: Ядки, Сулфити' }),
    ).toBeVisible()
    await expect(section('Кухня')).toBeVisible()
    await expect(card('Ябълков сайдер')).toContainText(/Производител\s*Изба Измислена/)

    await guest.goto(`${path}?lang=en`)
    await expect(card('Apple cider')).toContainText('4.8')
    await expect(card('Apple cider')).toContainText(/Maker\s*Made Up Cellar/)
    await expect(card('Apple cider')).not.toContainText('Измислена')
    await expect(card('Ayran')).toHaveCount(1)
    await card('Ayran')
      .getByRole('button', { name: /^Ayran/ })
      .click()
    const dish = guest.getByRole('dialog', { name: 'Ayran' })
    // The heading has no English name of its own: Restro translates the common ones.
    await expect(dish).toContainText('Size')
    await expect(dish).toContainText('Small')
    await expect(dish).toContainText('Large')
    await expect(dish).not.toContainText('Medium')
    await guest.keyboard.press('Escape')
    await expect(section('Food')).toBeVisible()
  } finally {
    await phone.close()
  }

  await page.getByRole('button', { name: 'Върни' }).click()
  await expect(page.getByText('2 артикула са върнати както бяха. Върнато · 1 секция')).toBeVisible()
  await expect(
    page.getByText('Атрибутът „Производител“ остава в списъка ви, без стойности.'),
  ).toBeVisible()

  // The list is as it was, with the columns of the new attribute, which hold nothing.
  const after = await listOfMenu(page)
  const [made] = Object.keys(after.attributes).filter((key) => !(key in before.attributes))
  const added = { [`${made}.bg_BG`]: '', [`${made}.en_US`]: '' }
  expect(after).toEqual({
    ...before,
    attributes: { ...before.attributes, [String(made)]: 'Производител' },
    items: before.items.map((one) => ({ ...one, ...added })),
  })
})
