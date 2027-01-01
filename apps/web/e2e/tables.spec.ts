import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import {
  type BrowserContext,
  devices,
  expect,
  type Locator,
  type Page,
  test,
} from '@playwright/test'
import QRCode from 'qrcode'

import { svgFromDataUri } from '../src/tables/svg-uri'
import { runScript, startScript } from './global-setup'
import { addressOfVenue, type VenueAddress } from './menu-path'
import { LANDS_IN_ONE_VENUE, signInAs } from './sign-in'
import { ADMIN_EMAIL, expectHydrated, expectLayersClosed, GUEST_SLUG } from './support'
import { openTableFolds } from './tables-folds'

/** The plain member `seed-tables-e2e.ts member` adds to the demo organisation. */
const MEMBER_EMAIL = 'tables-member@demo-club.test'

// The Table manager on a production build (briefs S3-07 and S5; D94, D95), in Bulgarian, against
// the demo venue with eight barsy tables (scripts/seed-tables-e2e.ts):
//
//   1. every table the POS lists starts Not assigned, with New and no code (D194); the areas' own
//      settings sit below the list; "Tick all" tags the tables Guest, which gives each its code;
//      "Print sheet" is then the main action; the code in a card IS the address
//      <base>/t/<token> (the SVG is compared with what the `qrcode` library makes for that text,
//      error correction M, margin 2, black on white);
//   2. nothing is public until the worker has run (the web app never writes the publish store):
//      before it, /t/<token> says "not active"; after it, it leads to the menu with "Маса 1";
//   3. a new name reaches the guest page; an area is renamed and moved; a table is hidden (its file
//      goes), shown again and moved; "New code" makes the old sticker say "not active";
//   4. a menu chosen for a table, then for an area, reaches the table files after the job (the
//      most specific wins), and taking the choice away goes back to the venue's live menu;
//   5. the address card only says where the codes lead; its test link is opened by the browser;
//   6. the print sheet has six cards on an A4 page (counted when printed and in a real PDF), leaves
//      a hidden table out, is named after the venue, and fits a phone's screen;
//   7. downloads, turning a code off, and the picture in both languages and themes;
//   8. a plain member reads the areas and tables but is told their role does not include the codes
//      (no codes, no "create", no print sheet), on the tab and on the print page (screen review
//      11-18, S25).
//
// The worker does not run here: `seed-tables-e2e.ts worker` takes the queued jobs and runs the
// worker's own `writeTableTokenFiles` for them. Screenshots go to `.local/screenshots/s5/`
// (E2E_SCREENSHOT_DIR elsewhere), as s5-*.png.
test.describe.configure({ mode: 'serial' })

const SHOTS = (
  process.env.E2E_SCREENSHOT_DIR ??
  fileURLToPath(new URL('../../../.local/screenshots/s5/', import.meta.url))
).replace(/[\\/]+$/, '')
mkdirSync(SHOTS, { recursive: true })
const shot = (name: string) => `${SHOTS}/s5-${name}.png`

/** Exactly how the app draws a code: error correction M, a quiet zone of 2, black on white. */
const QR_OPTIONS = {
  errorCorrectionLevel: 'M',
  margin: 2,
  color: { dark: '#000000', light: '#ffffff' },
} as const
const svgOf = (text: string, width?: number) =>
  QRCode.toString(text, { ...QR_OPTIONS, type: 'svg', ...(width === undefined ? {} : { width }) })

const TOKEN = /^[0-9A-Za-z]{22}$/

let context: BrowserContext
let page: Page
/** Table manager, `/venues/<id>/tables`, with the origin. */
let tabUrl: string
/** The venue's own address, `/venues/<id>`, with the origin; each screen has a path under it. */
let venueUrl: string
let origin: string
/** The demo venue's address of before, `/m/<slug>-<code>` (D68); its files know the organisation. */
let venue: VenueAddress
/** The address a table's code leads to (D84): the demo organisation's slug and the venue's. */
const GUEST_PATH = `/m/demo-club/${GUEST_SLUG}`

// --- helpers ---------------------------------------------------------------------------------
const rows = () => page.getByTestId('table-card')
/** A card by the till's number (the card says it only when the table is called otherwise, S14). */
const rowOf = (number: string): Locator =>
  page.locator(`[data-testid="table-card"][data-number="${number}"]`)
/**
 * The area section of the table with this number: the area's own settings (its name, menu, hide),
 * which sit below the list of tables (D194), found by the numbers of its tables.
 */
const areaOf = (number: string): Locator =>
  page.locator(`[data-testid="hall"][data-numbers*="|${number}|"]`)
const hallNames = () =>
  page.getByTestId('hall-name').evaluateAll((all) => all.map((element) => element.textContent))

/** The compact row of a Not assigned table, by the POS's name for it; opens the group if it is closed. */
async function posRowOf(name: string): Promise<Locator> {
  const group = page.getByTestId('group-not-assigned')
  const trigger = group.getByTestId('group-trigger')
  if ((await trigger.getAttribute('data-state')) === 'closed') await trigger.click()
  return group
    .getByTestId('pos-row')
    .filter({ has: page.getByTestId('pos-row-name').getByText(name, { exact: true }) })
}

/** Signs in on a fresh page. */
async function signIn(target: Page, email: string) {
  await signInAs(target, email, { lands: /\/venues$/ })
}

/**
 * Does something in the tab that calls a server action, and waits until the action has answered
 * and the page has the fresh data, so that what the test reads next is what was saved.
 */
async function act(trigger: () => Promise<unknown>) {
  const answered = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().headers()['next-action'] !== undefined,
  )
  // Together, so a failure in either is always handled and a test's `finally` clean-up can run.
  await Promise.all([answered, trigger()])
  await page.waitForLoadState('networkidle')
}

/** Opens a card's (or an area's) "more" menu and does one of its actions. */
async function menuAction(owner: Locator, menuId: 'table-menu' | 'hall-menu', actionId: string) {
  const menu = owner.getByTestId(menuId).first()
  // A click before React has hydrated the menu button opens no menu.
  await expectHydrated(menu)
  // The previous action's refresh may still be pending: the menu is disabled until it is done.
  await expect(menu).toBeEnabled()
  // The same menu still closing hears the press as one outside it and closes the menu again,
  // while its old item is still visible (#1235).
  await expectLayersClosed(page)
  await menu.click()
  const item = page.getByTestId(actionId)
  await expect(item).toBeVisible()
  await expect(item).not.toHaveAttribute('data-disabled')
  await act(() => item.click())
}

/** The address in a row's code, read from the enlarged picture's dialog. */
async function addressOf(row: Locator): Promise<string> {
  const dialog = page.getByTestId('qr-dialog')
  const thumb = row.getByTestId('qr-thumb')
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
  return address
}
const tokenOf = async (row: Locator) => (await addressOf(row)).split('/').at(-1) ?? ''
/** A code's published file and its tombstone are named after its SHA-256 (#70), never the code. */
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

/** The SVG the row shows, from its `<img>`. */
async function pictureOf(row: Locator): Promise<string> {
  const src = (await row.getByTestId('qr-picture').first().getAttribute('src')) ?? ''
  const svg = svgFromDataUri(src)
  if (svg === null) throw new Error('the row’s code is not an SVG data picture')
  return svg
}

interface WorkerJob {
  retired: string[]
  result: { status: string; written?: number; removed?: number }
}

/**
 * `seed-tables-e2e.ts serve`, started once for the spec: loading the platform's code takes several
 * seconds, and a test that waits for the worker three or six times (this one runs on a busy CI
 * machine, one test at a time) spent most of its 30 s on starts, not on the worker.
 */
interface WorkerHelper {
  /** Asks for the `worker` report and waits for it, at most WORKER_ANSWER_MS. */
  ask: () => Promise<WorkerJob[]>
  stop: () => void
}

/**
 * How long the helper may take to answer one request. A healthy answer takes a second or two (the
 * worker's job for the few tables the tab queued); without a bound, a helper that took the request
 * and neither answered nor ended would hang the test until its whole budget ran out, and the report
 * would name the test, not the helper (#591).
 */
const WORKER_ANSWER_MS = 60_000

function startWorkerHelper(): WorkerHelper {
  const child = startScript('./scripts/seed-tables-e2e.ts', 'serve')
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  // The helper answers in the order it was asked. A request that ran out of time stays in the
  // queue, settled already, so a late answer to it is not taken for the next request's.
  const waiting: { resolve: (jobs: WorkerJob[]) => void; reject: (error: Error) => void }[] = []
  let jobs: WorkerJob[] = []
  let ended = false
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (!line.startsWith('{')) return
    const message = JSON.parse(line) as { done?: boolean; error?: string; job?: string }
    if (message.job !== undefined) jobs.push(message as unknown as WorkerJob)
    if (message.error !== undefined) {
      waiting.shift()?.reject(new Error(`the worker helper failed: ${message.error}`))
      jobs = []
    } else if (message.done === true) {
      waiting.shift()?.resolve(jobs)
      jobs = []
    }
  })
  child.on('exit', () => {
    ended = true
    for (const request of waiting.splice(0)) {
      request.reject(new Error(`the worker helper ended: ${stderr}`))
    }
  })
  return {
    ask: () =>
      new Promise<WorkerJob[]>((resolve, reject) => {
        if (ended) return reject(new Error(`the worker helper ended: ${stderr}`))
        const timer = setTimeout(() => {
          reject(
            new Error(
              `the worker helper did not answer the request "worker" within ${WORKER_ANSWER_MS / 1000} s: ${stderr}`,
            ),
          )
        }, WORKER_ANSWER_MS)
        waiting.push({
          resolve: (jobs) => {
            clearTimeout(timer)
            resolve(jobs)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        })
        child.stdin.write('worker\n')
      }),
    stop: () => {
      child.stdin.end()
    },
  }
}

let workerHelper: WorkerHelper | undefined

/** Runs the worker's job for what the tab queued; returns what each job was asked to do. */
async function runWorker(): Promise<WorkerJob[]> {
  if (workerHelper === undefined) throw new Error('the worker helper is not started')
  return workerHelper.ask()
}

/** What the published file of a code says. */
async function fileOf(token: string) {
  const response = await page.request.get(`/cdn/t/${hashOf(token)}.json`)
  expect(response.status()).toBe(200)
  return (await response.json()) as { table_label: string; menu_id: string | null }
}

async function toast(text: string | RegExp) {
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: text }).first()).toBeVisible()
}

/** A guest's phone, in Bulgarian, in a context of its own. */
async function guestPhone(browserContext: BrowserContext): Promise<Page> {
  const browser = browserContext.browser()
  if (!browser) throw new Error('no browser')
  return (await browser.newContext({ ...devices['Pixel 7'], locale: 'bg-BG' })).newPage()
}

test.beforeAll(async ({ browser }) => {
  // Its own budget, as the other signing-in specs have: a seed, the helper's start and a sign-in,
  // which may wait for Better Auth's limiter (sign-in.ts allows it 90 s at most).
  test.setTimeout(120_000)
  runScript('./scripts/seed-tables-e2e.ts', 'seed')
  workerHelper = startWorkerHelper()
  venue = await addressOfVenue({ slug: GUEST_SLUG })
  context = await browser.newContext({ viewport: { width: 1280, height: 1100 }, locale: 'bg-BG' })
  page = await context.newPage()
  // With a session kept from an earlier spec, or through the form (`signInAs` waits for room in
  // Better Auth's limit when it has to).
  await signIn(page, ADMIN_EMAIL)
  // By name: a database seeded with `pnpm db:seed:dev` also lists a Demo Bar, and it sorts first.
  await page
    .getByTestId('venue-card')
    .filter({ hasText: 'Demo Club Sofia' })
    .getByRole('link', { name: 'Отвори' })
    .click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/studio$/)
  origin = new URL(page.url()).origin
  venueUrl = /^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''
  tabUrl = `${venueUrl}/tables`
  await page.goto(tabUrl)
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
})

test.afterAll(async () => {
  workerHelper?.stop()
  // The second menu belongs to this spec only: the other specs see the demo venue with one menu.
  runScript('./scripts/seed-tables-e2e.ts', 'second-menu-remove')
  // The area test's own `finally` cannot run once its page is gone (a timeout): put the areas back
  // here, from the database, so the other specs see the demo venue as the till has it.
  runScript('./scripts/seed-tables-e2e.ts', 'areas-restore')
  await context.close()
})

test('lists the barsy tables Not assigned and New, and tagging them Guest gives them codes', async () => {
  // The areas' own settings sit below the list of tables.
  await expect(page.getByTestId('hall-name')).toHaveCount(4)
  const names = await hallNames()
  // Tables the till puts in no hall land in an area called "Tables", last (D95).
  expect(names.at(-1)).toBe('Tables')
  expect([...names].sort()).toEqual(['VIP зона', 'Tables', 'Главна зала', 'Тераса'].sort())
  // Every table starts Not assigned, with New and no code: no card yet (D194).
  await expect(rows()).toHaveCount(0)
  await expect(page.getByTestId('pos-row')).toHaveCount(8)
  await expect(page.getByTestId('new-badge')).toHaveCount(8)
  await expect(page.getByTestId('code-status').filter({ hasText: 'Няма код' })).toHaveCount(8)
  await expect(page.getByTestId('tables-summary')).toHaveText('0 маси, 0 с код')
  // The tag gives a table its code: there is no "create the missing codes". Nothing to print yet (R2).
  await expect(page.getByTestId('create-all')).toHaveCount(0)
  await expect(page.getByTestId('print-sheet-link')).toHaveCount(0)

  // The address card only says where the codes lead: this installation's address. Nothing to type.
  const card = page.getByTestId('qr-address-card')
  await expect(page.getByTestId('qr-address')).toHaveText(`${origin}/t/<code>`)
  await expect(card.locator('input')).toHaveCount(0)
  await expect(page.getByTestId('qr-address-warning')).toContainText(
    'Вече отпечатаните стикери запазват адреса',
  )
  await expect(page.getByTestId('open-test-link')).toBeDisabled()

  // "Tick all", then the hidden table (4) is left out: it stays Not assigned, as the demo venue's
  // other specs expect.
  await page.getByTestId('tick-all').click()
  await (await posRowOf('4')).getByTestId('tick-row').click()
  await expect(page.getByTestId('ticked-bar')).toContainText('7 избрани маси')
  await page.getByTestId('tag-ticked-guest').click()
  // Seven tables go into areas that are folded: the toast says where they went, not that they were tagged.
  await toast(/^7 маси вече са в /)
  // Each area's new list of cards starts folded: open them as they appear.
  await expect(async () => {
    await openTableFolds(page)
    await expect(rows()).toHaveCount(7, { timeout: 1000 })
  }).toPass()
  // A working code has no badge (S5).
  await expect(page.getByTestId('code-status').filter({ hasText: 'Кодът е активен' })).toHaveCount(
    0,
  )
  await expect(page.getByTestId('tables-summary')).toHaveText('7 маси, 7 с код')
  // The table left out is still Not assigned, hidden, with its New badge: nobody pressed its row.
  await expect(page.getByTestId('pos-row')).toHaveCount(1)
  // The name field says it is the name guests see; until one is given it shows the till's number,
  // which the card then does not repeat (S14).
  await rowOf('5').getByTestId('table-rename-open').click()
  await expect(rowOf('5').getByLabel('Име, което виждат гостите')).toHaveAttribute(
    'placeholder',
    'Като в barsy (5)',
  )
  await page.keyboard.press('Escape')
  await expect(rowOf('5').getByTestId('table-number')).toHaveCount(0)
  // Each table says which menu its code opens: the venue's live one, nobody chose another.
  await expect(page.getByTestId('venue-menu')).toHaveCount(0)
  // A card draws a line only for its own choice, and its picker is behind its "…".
  await expect(rowOf('5').getByTestId('route-select')).toHaveCount(0)
  await expect(rowOf('5').getByTestId('table-own-menu')).toHaveCount(0)
  await expect(areaOf('5').getByTestId('route-select').first()).toContainText(
    'Менюто на заведението',
  )
  await expect(page.getByTestId('menu-overrides')).toHaveCount(0)

  // Every table that can have a code has one, so the print sheet is the main action.
  const print = page.getByTestId('print-sheet-link')
  await expect(print).toHaveAttribute('href', `${new URL(venueUrl).pathname}/tables/print`)
  await expect(print).toHaveAttribute('data-primary', 'true')
  await page.screenshot({ path: shot('tables-bg-light'), fullPage: true })
})

test('the code in each card encodes <base>/t/<token>, black on white, error correction M, margin 2', async () => {
  const count = await rows().count()
  const seen = new Set<string>()
  for (let index = 0; index < count; index += 1) {
    const row = rows().nth(index)
    const address = await addressOf(row)
    const token = address.split('/').at(-1) ?? ''
    expect(address).toBe(`${origin}/t/${token}`)
    expect(token).toMatch(TOKEN)
    expect(seen.has(token)).toBe(false)
    seen.add(token)

    // The picture is what the library makes for exactly that address.
    const svg = await pictureOf(row)
    expect(svg).toBe(await svgOf(address))
    expect(svg).toContain('fill="#ffffff"')
    expect(svg).toContain('stroke="#000000"')
    const modules = QRCode.create(address, { errorCorrectionLevel: 'M' }).modules.size
    expect(svg).toContain(`viewBox="0 0 ${modules + 4} ${modules + 4}"`)
  }
  expect(seen.size).toBe(7)

  // A token holds nothing of the barsy place ids (90000001 … 90000008): long enough that a random
  // token does not hold one by chance.
  for (const token of seen) expect(token).not.toMatch(/9000000[1-8]/)

  await rows().first().getByTestId('qr-thumb').click()
  await expect(page.getByTestId('qr-dialog')).toBeVisible()
  await page.screenshot({ path: shot('qr-enlarged-bg') })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('qr-dialog')).toBeHidden()
})

test('the worker publishes the codes; then /t/<token> leads to the menu with the table’s name', async () => {
  const token = await tokenOf(rowOf('1'))
  // The web app only queues the job (it never writes the publish store); the real worker that runs
  // beside the e2e servers writes the files.
  const jobs = await runWorker()
  // The real worker may take quick edits as one job or several: check what the last one left.
  expect(jobs.length).toBeGreaterThanOrEqual(1)
  expect(jobs.at(-1)?.result.status).toBe('done')
  expect(jobs.at(-1)?.result.written).toBe(7)

  const redirect = await page.request.get(`/t/${token}`, { maxRedirects: 0 })
  expect(redirect.status()).toBe(302)
  expect(redirect.headers().location).toBe(`${GUEST_PATH}#t=${token}`)
  const file = await page.request.get(`/cdn/t/${hashOf(token)}.json`)
  // The file also says which menu the code opens (D95): the venue's live menu, published.
  expect(await file.json()).toEqual({
    venue_public_id: venue.publicId,
    venue_slug: GUEST_SLUG,
    organization_slug: 'demo-club',
    table_label: '1',
    menu_id: expect.stringMatching(/^nd_[0-9A-Za-z]{22}$/),
  })

  const guest = await guestPhone(context)
  await guest.goto(`${origin}/t/${token}`)
  await guest.waitForURL(`**${GUEST_PATH}#t=${token}`)
  await expect(guest.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(guest.getByText('Маса 1', { exact: true })).toBeVisible()
  await guest.screenshot({ path: shot('guest-table-1-bg') })
  await guest.context().close()
})

test('a name given in the tab reaches the guest page, shown as it is', async () => {
  const row = rowOf('5')
  await row.getByTestId('table-rename-open').click()
  const input = row.getByTestId('table-rename-input')
  await expect(input).toHaveAttribute('placeholder', 'Като в barsy (5)')
  await input.fill('Тераса Е5')
  await act(() => input.press('Enter'))
  await expect(row.getByTestId('table-name-text')).toHaveText('Тераса Е5')
  const token = await tokenOf(row)

  const jobs = await runWorker()
  expect(jobs.length).toBeGreaterThanOrEqual(1)
  expect(jobs.every((job) => job.retired.length === 0)).toBe(true)
  const file = await page.request.get(`/cdn/t/${hashOf(token)}.json`)
  expect(await file.json()).toEqual({
    venue_public_id: venue.publicId,
    venue_slug: GUEST_SLUG,
    organization_slug: 'demo-club',
    table_label: 'Тераса Е5',
    menu_id: expect.stringMatching(/^nd_[0-9A-Za-z]{22}$/),
  })

  const guest = await guestPhone(context)
  await guest.goto(`${origin}/t/${token}`)
  await expect(guest.getByText('Тераса Е5', { exact: true })).toBeVisible()
  await guest.context().close()

  // An empty name goes back to the till's number (the field closed on save: the pencil opens it again).
  await row.getByTestId('table-rename-open').click()
  await row.getByTestId('table-rename-input').fill('')
  await act(() => row.getByTestId('table-rename-input').press('Enter'))
  await runWorker()
  expect(await (await page.request.get(`/cdn/t/${hashOf(token)}.json`)).json()).toMatchObject({
    table_label: '5',
  })
})

test('an area is renamed and moved; a table is hidden (its file goes) and shown again', async () => {
  // A rename, a reload, area and table moves, a hide, five worker sent orders, a print sheet in a second
  // page: well over the default 30 s on a two-core runner that also runs `next dev`, the worker and
  // the simulator.
  test.setTimeout(180_000)
  await page.goto(tabUrl)
  await openTableFolds(page)
  const terrace = areaOf('6')
  const original = await terrace.getByTestId('hall-name').textContent()
  expect(original).toBe('Тераса')
  try {
    // The area's name is ours over the till's, opened with the pencil and saved with Enter.
    await terrace.getByTestId('hall-rename-open').click()
    const name = terrace.getByTestId('hall-rename-input')
    await name.fill('Покрив')
    await act(() => name.press('Enter'))
    await toast('Името на зоната е записано.')
    await page.reload()
    await openTableFolds(page)
    expect(await hallNames()).toContain('Покрив')
    expect(await hallNames()).not.toContain('Тераса')
    await page.screenshot({ path: shot('area-renamed-bg') })

    // The area moves up one place and back; the order is the area's own.
    const before = await hallNames()
    const roof = areaOf('6')
    const place = before.indexOf('Покрив')
    expect(place).toBeGreaterThan(0)
    await menuAction(roof, 'hall-menu', 'move-hall-up')
    await expect.poll(async () => (await hallNames()).indexOf('Покрив')).toBe(place - 1)
    await menuAction(areaOf('6'), 'hall-menu', 'move-hall-down')
    await expect.poll(hallNames).toEqual(before)

    // A table is hidden: its card says so, its picture goes, and the job takes its file away.
    const six = rowOf('6')
    const token = await tokenOf(six)
    await runWorker()
    expect((await page.request.get(`/t/${token}`, { maxRedirects: 0 })).status()).toBe(302)
    await menuAction(six, 'table-menu', 'toggle-hidden')
    await toast('Масата е скрита. Кодът ѝ е спрян.')
    await expect(six.getByTestId('table-hidden')).toHaveText('Скрита')
    await expect(six.getByTestId('code-status')).toHaveText('Кодът е спрян')
    await expect(six.getByTestId('qr-thumb')).toHaveCount(0)
    await expect(page.getByTestId('tables-summary')).toHaveText('7 маси, 6 с код')
    const hiding = (await runWorker()).find((job) => job.retired.includes(hashOf(token)))
    expect(hiding?.retired).toEqual([hashOf(token)])
    expect(hiding?.result.removed).toBe(1)
    expect((await page.request.get(`/cdn/t/${hashOf(token)}.json`)).status()).toBe(404)
    expect((await page.request.get(`/t/${token}`, { maxRedirects: 0 })).status()).toBe(404)

    // The print sheet leaves a hidden table out (and its code is not drawn there).
    const sheetPage = await context.newPage()
    await sheetPage.goto(`${venueUrl}/tables/print`)
    await expect(sheetPage.getByTestId('print-card')).toHaveCount(6)
    await sheetPage.close()

    // Shown again: the same code comes back with the next job.
    await menuAction(six, 'table-menu', 'toggle-hidden')
    await toast('Масата е показана.')
    await expect(six.getByTestId('code-status')).toHaveCount(0)
    await expect(page.getByTestId('tables-summary')).toHaveText('7 маси, 7 с код')
    await runWorker()
    expect(await tokenOf(six)).toBe(token)
    expect((await page.request.get(`/t/${token}`, { maxRedirects: 0 })).status()).toBe(302)
    expect(await fileOf(token)).toMatchObject({ table_label: '6' })
  } finally {
    // Leave the demo venue as it was, whatever happened above.
    await page.goto(tabUrl)
    await openTableFolds(page)
    const roof = areaOf('6')
    if ((await roof.getByTestId('hall-name').textContent()) !== original) {
      await roof.getByTestId('hall-rename-open').click()
      const field = roof.getByTestId('hall-rename-input')
      await field.fill(original ?? '')
      await act(() => field.press('Enter'))
    }
  }
})

/** A table's menu picker is behind its "…": the menu, the Menu item, then the dialog's Select. */
async function openTableRoute(card: Locator) {
  await card.getByTestId('table-menu').click()
  await page.getByTestId('pick-menu').click()
  return page.getByTestId('picker-dialog').getByTestId('route-select')
}
/** A pick closes the dialog by itself, with focus back on the card's "…". */
async function pickedAndClosed(card: Locator) {
  await expect(page.getByTestId('picker-dialog')).toHaveCount(0)
  await expect(card.getByTestId('table-menu')).toBeFocused()
}

test('a menu chosen for an area or a table reaches the files of the codes after the job', async () => {
  const created = runScript('./scripts/seed-tables-e2e.ts', 'second-menu')
    .split('\n')
    .map((line) => (line.startsWith('{') ? (JSON.parse(line) as { menuId?: string }) : {}))
    .find((line) => line.menuId !== undefined)
  const late = created?.menuId ?? ''
  expect(late).toMatch(/^nd_[0-9A-Za-z]{22}$/)

  await page.goto(tabUrl)
  await openTableFolds(page)
  const three = rowOf('3')
  const one = rowOf('1')
  const hall = areaOf('3')
  const tokens = { one: await tokenOf(one), three: await tokenOf(three) }
  await runWorker()
  const live = (await fileOf(tokens.three)).menu_id
  expect(live).toMatch(/^nd_/)
  expect(live).not.toBe(late)

  // The venue's menus are offered by name, the live one marked; the others by their own name.
  await (await openTableRoute(three)).click()
  const offered = await page.getByRole('option').allTextContents()
  expect(offered[0]).toBe('Като зоната')
  expect(offered).toContain('Late night')
  expect(offered.some((text) => text.endsWith('(на живо)'))).toBe(true)
  // No pick: the first Escape closes only the open list, the second the dialog.
  await page.keyboard.press('Escape')
  await expect(page.getByRole('option').first()).toBeHidden()
  await expect(page.getByTestId('picker-dialog')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('picker-dialog')).toHaveCount(0)
  await expect(three.getByTestId('table-menu')).toBeFocused()

  // A table's own choice: the card says it overrides, and only its file changes.
  await (await openTableRoute(three)).click()
  await act(() => page.getByRole('option', { name: 'Late night' }).click())
  await toast('Менюто е записано.')
  await pickedAndClosed(three)
  await expect(three.getByTestId('table-own-menu')).toContainText('Late night')
  await runWorker()
  expect((await fileOf(tokens.three)).menu_id).toBe(late)
  expect((await fileOf(tokens.one)).menu_id).toBe(live)
  await page.screenshot({ path: shot('menu-route-table-bg') })

  // An area's choice: its other tables follow it, and the table that chose for itself keeps its own.
  await hall.getByTestId('route-select').first().click()
  await act(() => page.getByRole('option', { name: 'Late night' }).click())
  await expect(hall.getByTestId('menu-overrides').first()).toHaveText('Заменя')
  await runWorker()
  expect((await fileOf(tokens.one)).menu_id).toBe(late)
  expect((await fileOf(tokens.three)).menu_id).toBe(late)
  // The table's choice beats the area's: back to the venue's live menu for table 3 alone.
  await (await openTableRoute(three)).click()
  await act(() => page.getByRole('option', { name: /\(на живо\)$/ }).click())
  await pickedAndClosed(three)
  await runWorker()
  expect((await fileOf(tokens.three)).menu_id).toBe(live)
  expect((await fileOf(tokens.one)).menu_id).toBe(late)
  await page.screenshot({ path: shot('menu-route-area-bg') })

  // Taking the choices away: every code goes back to the venue's live menu.
  await (await openTableRoute(three)).click()
  await act(() => page.getByRole('option', { name: 'Като зоната', exact: true }).click())
  await pickedAndClosed(three)
  await hall.getByTestId('route-select').first().click()
  await act(() => page.getByRole('option', { name: 'Менюто на заведението', exact: true }).click())
  await expect(page.getByTestId('menu-overrides')).toHaveCount(0)
  await expect(page.getByTestId('table-own-menu')).toHaveCount(0)
  await runWorker()
  expect((await fileOf(tokens.one)).menu_id).toBe(live)
  expect((await fileOf(tokens.three)).menu_id).toBe(live)
})

test('"New code" asks first, and the old sticker then says the code is not active', async () => {
  const row = rowOf('2')
  const oldToken = await tokenOf(row)
  await runWorker()
  expect((await page.request.get(`/t/${oldToken}`, { maxRedirects: 0 })).status()).toBe(302)

  await row.getByTestId('table-menu').click()
  await page.getByTestId('new-code').click()
  const dialog = page.getByTestId('confirm-new-code')
  await expect(dialog).toContainText('Да направя ли нов код за маса 2?')
  await expect(dialog).toContainText('Стикерите, вече отпечатани със стария код, спират да работят')
  await page.screenshot({ path: shot('new-code-confirm-bg') })
  // Keeping the old code changes nothing.
  await dialog.getByRole('button', { name: 'Остави стария код' }).click()
  await expect(dialog).toBeHidden()
  expect(await tokenOf(row)).toBe(oldToken)

  await row.getByTestId('table-menu').click()
  await page.getByTestId('new-code').click()
  await act(() =>
    page.getByTestId('confirm-new-code').getByRole('button', { name: 'Направи нов код' }).click(),
  )
  await toast('Новият код е готов. Старият вече не работи.')
  // The page brings the new code a moment after the action answers.
  await expect.poll(() => tokenOf(row)).not.toBe(oldToken)
  const newToken = await tokenOf(row)
  expect(newToken).toMatch(TOKEN)

  // The job the tab queued names the old token: the worker takes its file out.
  const jobs = await runWorker()
  const retiring = jobs.find((job) => job.retired.includes(hashOf(oldToken)))
  expect(retiring?.retired).toEqual([hashOf(oldToken)])
  expect(retiring?.result.removed).toBe(1)
  expect((await page.request.get(`/cdn/t/${hashOf(oldToken)}.json`)).status()).toBe(404)
  expect((await page.request.get(`/t/${oldToken}`, { maxRedirects: 0 })).status()).toBe(404)
  expect((await page.request.get(`/t/${newToken}`, { maxRedirects: 0 })).status()).toBe(302)

  const guest = await guestPhone(context)
  await guest.goto(`${origin}/t/${oldToken}`)
  await expect(guest.getByText('Този код за маса не е активен.')).toBeVisible()
  await expect(guest.getByText('This table code is not active.')).toBeVisible()
  await guest.screenshot({ path: shot('old-code-not-active') })
  await guest.context().close()
})

test('the address card is read-only, and its test link is opened by the browser', async () => {
  await page.goto(tabUrl)
  await openTableFolds(page)
  const card = page.getByTestId('qr-address-card')
  await expect(page.getByTestId('qr-address')).toHaveText(`${origin}/t/<code>`)
  // Nothing to type, choose or save in it; a domain of your own is announced for later.
  await expect(card.locator('input, select, textarea')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Запази адреса' })).toHaveCount(0)
  await expect(page.getByTestId('qr-address-domain')).toHaveText(
    'Собствен домейн за кодовете ще има по-късно.',
  )

  // The test link is the address of the first table with a code, opened in a new tab.
  // A working code has no badge (S5): the first card with a picture and no code-status badge.
  const firstCoded = rows()
    .filter({ has: page.getByTestId('qr-picture') })
    .filter({ hasNot: page.getByTestId('code-status') })
    .first()
  const token = await tokenOf(firstCoded)
  const expected = `${origin}/t/${token}`
  const link = page.getByTestId('open-test-link')
  await expect(link).toHaveAttribute('href', expected)
  await expect(link).toHaveAttribute('target', '_blank')
  await page.screenshot({ path: shot('address-card-bg') })
  await runWorker()
  const [popup] = await Promise.all([context.waitForEvent('page'), link.click()])
  await popup.waitForURL(`**${GUEST_PATH}#t=${token}`)
  await popup.close()
})

test('the print sheet has six cards on an A4 page, in a real PDF too, and stays white in a dark theme', async () => {
  const sheetPage = await context.newPage()
  await sheetPage.setViewportSize({ width: 1100, height: 1300 })
  await sheetPage.goto(`${venueUrl}/tables/print`)
  await expect(sheetPage.getByTestId('print-page')).toBeVisible()
  // The tab's title names the sheet, so "Save as PDF" offers a file named after it (R4).
  await expect(sheetPage).toHaveTitle('QR кодове · Demo Club Sofia · Restro')

  const sheets = sheetPage.getByTestId('print-sheet')
  await expect(sheets).toHaveCount(2)
  const cards = sheetPage.getByTestId('print-card')
  await expect(cards).toHaveCount(7)
  expect(await sheets.evaluateAll((all) => all.map((sheet) => sheet.dataset.cards))).toEqual([
    '6',
    '1',
  ])
  await expect(sheetPage.getByTestId('print-pages')).toHaveText('7 кода на 2 страници')

  // The cards go area by area, in the areas' order: the areas on the cards read as runs.
  const areas = await sheetPage.getByTestId('print-area').allTextContents()
  expect(areas).toHaveLength(7)
  const runs = areas.filter((area, index) => index === 0 || area !== areas[index - 1])
  expect(new Set(runs).size).toBe(runs.length)

  // Every card: the venue, "Маса / Table", the table, the code, the address as text, the scan line.
  const host = origin.replace(/^https?:\/\//, '')
  for (let index = 0; index < 7; index += 1) {
    const card = cards.nth(index)
    // The card shows the venue's logo, with its name as the text alternative, or the name itself
    // when the venue has no logo (the demo venue has none unless a test has given it one).
    const logo = card.getByRole('img', { name: 'Demo Club Sofia' })
    await expect(logo.or(card.getByText('Demo Club Sofia', { exact: true }))).toBeVisible()
    if ((await logo.count()) > 0) {
      expect(await logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(
        0,
      )
    }
    await expect(card).toContainText('Маса / Table')
    await expect(card).toContainText('Сканирайте за менюто / Scan for the menu')
    const text = (await card.getByTestId('print-address').textContent()) ?? ''
    expect(text).toMatch(new RegExp(`^${host}/t/[0-9A-Za-z]{22}$`))
    // The code on the card is the code of that very address.
    const svg = svgFromDataUri((await card.getByTestId('print-qr').getAttribute('src')) ?? '')
    expect(svg).toBe(await svgOf(`${origin.split('//')[0]}//${text}`))
  }
  const firstSvg = (await cards.first().getByTestId('print-qr').getAttribute('src')) ?? ''

  await sheetPage.screenshot({ path: shot('print-sheet-bg'), fullPage: true })

  // Printed, a sheet is an A4 page (210 × 296 mm at 96 dpi), laid out two across, three down.
  await sheetPage.emulateMedia({ media: 'print' })
  const box = await sheets.first().boundingBox()
  expect(Math.round(box?.width ?? 0)).toBe(Math.round((210 / 25.4) * 96))
  expect(Math.round(box?.height ?? 0)).toBe(Math.round((296 / 25.4) * 96))
  const positions = await cards.evaluateAll((all) =>
    all.slice(0, 6).map((card) => {
      const rect = card.getBoundingClientRect()
      return [Math.round(rect.x), Math.round(rect.y)]
    }),
  )
  expect(new Set(positions.map(([x]) => x)).size).toBe(2)
  expect(new Set(positions.map(([, y]) => y)).size).toBe(3)

  // A real PDF, as the browser's "Save as PDF" makes it: two A4 pages.
  const pdf = await sheetPage.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true })
  expect(pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).toHaveLength(2)
  writeFileSync(`${SHOTS}/s5-print-sheet.pdf`, pdf)
  // The toolbar is for the screen only.
  await expect(sheetPage.locator('.pc-toolbar')).toBeHidden()
  await sheetPage.emulateMedia({ media: null })

  // The same sheet on a dark screen is still black on white: a code must scan whatever the theme is.
  await sheetPage.emulateMedia({ colorScheme: 'dark' })
  await sheetPage.reload()
  await expect(sheetPage.getByTestId('print-page')).toBeVisible()
  expect(
    await sheetPage.evaluate(
      () => getComputedStyle(document.querySelector('.pc-root') as Element).backgroundColor,
    ),
  ).toBe('rgb(255, 255, 255)')
  expect(await cards.first().getByTestId('print-qr').getAttribute('src')).toBe(firstSvg)
  await sheetPage.screenshot({ path: shot('print-sheet-dark') })
  await sheetPage.emulateMedia({ colorScheme: 'light' })

  // On a phone the sheet is as wide as the screen and its cards stack: nothing scrolls sideways (S22).
  await sheetPage.setViewportSize({ width: 390, height: 844 })
  await sheetPage.reload()
  await expect(sheetPage.getByTestId('print-page')).toBeVisible()
  expect(
    await sheetPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true)
  await sheetPage.screenshot({ path: shot('print-sheet-phone'), fullPage: true })
  await sheetPage.close()
})

test('downloads the code as PNG and SVG, and gives nothing to a stranger', async () => {
  await page.goto(tabUrl)
  await openTableFolds(page)
  const row = rowOf('3')
  // The downloads are in the enlarged picture's dialog.
  await row.getByTestId('qr-thumb').click()
  const dialog = page.getByTestId('qr-dialog')
  await expect(dialog).toBeVisible()
  const address = (await dialog.getByTestId('qr-dialog-address').textContent()) ?? ''

  const [png] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByTestId('download-png').click(),
  ])
  expect(png.suggestedFilename()).toBe('restro-table-3.png')
  const pngBytes = readFileSync((await png.path()) as string)
  expect([...pngBytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  // 1024 pixels wide: the width is in the PNG header.
  expect(pngBytes.readUInt32BE(16)).toBe(1024)

  const [svg] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByTestId('download-svg').click(),
  ])
  expect(svg.suggestedFilename()).toBe('restro-table-3.svg')
  const text = readFileSync((await svg.path()) as string, 'utf8')
  expect(text).toBe(await svgOf(address, 1024))
  await page.keyboard.press('Escape')

  expect((await page.request.get('/api/tables/tb_nope/qr?format=png')).status()).toBe(404)
  const tableId = (await row.getAttribute('data-table-id')) ?? ''
  const stranger = await (await context.browser()?.newContext())?.newPage()
  if (!stranger) throw new Error('no page')
  expect(
    (await stranger.request.get(`${origin}/api/tables/${tableId}/qr?format=png`)).status(),
  ).toBe(401)
  await stranger.context().close()
})

test('taking a table out of Guest asks first, and the sticker then says the code is not active', async () => {
  await page.goto(tabUrl)
  await openTableFolds(page)
  const row = rowOf('6')
  const token = await tokenOf(row)
  await runWorker()
  expect((await page.request.get(`/t/${token}`, { maxRedirects: 0 })).status()).toBe(302)

  await row.getByTestId('tag-not_assigned').click()
  const dialog = page.getByTestId('confirm-leave-guest')
  await expect(dialog).toContainText('Отпечатаният код на маса 6 ще спре да работи.')
  // Cancel changes nothing.
  await dialog.getByRole('button', { name: 'Отказ' }).click()
  await expect(dialog).toBeHidden()
  await expect(rows()).toHaveCount(7)

  await row.getByTestId('tag-not_assigned').click()
  await page
    .getByTestId('confirm-leave-guest')
    .getByRole('button', { name: 'Махни от „За гости“' })
    .click()
  // The table is a compact row of the Not assigned group now, with no code.
  await expect(rows()).toHaveCount(6)
  await expect(page.getByTestId('tables-summary')).toHaveText('6 маси, 6 с код')

  const jobs = await runWorker()
  expect(jobs.find((job) => job.retired.includes(hashOf(token)))?.retired).toEqual([hashOf(token)])
  expect((await page.request.get(`/t/${token}`, { maxRedirects: 0 })).status()).toBe(404)

  // And the Guest tag gives it a code again, a different one.
  await (await posRowOf('6')).getByTestId('tag-guest').click()
  await expect(async () => {
    await openTableFolds(page)
    await expect(rows()).toHaveCount(7, { timeout: 1000 })
  }).toPass()
  await expect(rowOf('6').getByTestId('code-status')).toHaveCount(0)
  await runWorker()
  await expect.poll(() => tokenOf(rowOf('6'))).not.toBe(token)
  const again = await tokenOf(rowOf('6'))
  expect((await page.request.get(`/t/${again}`, { maxRedirects: 0 })).status()).toBe(302)
})

test('screenshots: English, dark, and a phone', async () => {
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: origin }])
  await page.goto(tabUrl)
  await openTableFolds(page)
  await expect(page.getByTestId('tables-summary')).toHaveText('7 tables, 7 with a code')
  await expect(page.getByText('Address in the codes')).toBeVisible()
  await rowOf('5').getByTestId('table-rename-open').click()
  await expect(rowOf('5').getByTestId('table-rename-input')).toHaveAttribute(
    'placeholder',
    'Same as in barsy (5)',
  )
  await page.keyboard.press('Escape')
  await page.screenshot({ path: shot('tables-en-light'), fullPage: true })

  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await page.screenshot({ path: shot('tables-en-dark'), fullPage: true })
  // A code is black on white in a dark theme too: its picture carries its own white.
  expect(await pictureOf(rows().first())).toContain('fill="#ffffff"')

  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await openTableFolds(page)
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
  await page.screenshot({ path: shot('tables-en-phone'), fullPage: true })

  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'bg', url: origin }])
  await page.setViewportSize({ width: 1280, height: 1100 })
  await page.reload()
  await openTableFolds(page)
  await expect(page.getByTestId('tables-summary')).toHaveText('7 маси, 7 с код')
})

test('on a phone every area starts folded, the "…" sits on the area name, Print sheet is primary (#1172)', async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  try {
    // No openTableFolds: the screen is looked at as it first opens.
    await page.goto(tabUrl)
    await expect(page.getByTestId('tables-tab')).toBeVisible()
    await expect(page.getByTestId('fold-toggle').first()).toBeVisible()
    for (const toggle of await page.getByTestId('fold-toggle').all()) {
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    }
    for (const trigger of await page.getByTestId('group-trigger').all()) {
      await expect(trigger).toHaveAttribute('data-state', 'closed')
    }
    await expect(rows()).toHaveCount(0)
    // Folded, the page is shorter than with every list open: the cards are what the fold hides.
    // (This venue has 7 tables and the 76-table demo club is not reachable from this spec, so the
    // check is relative, on one venue; the unit test "folded, the screen does not grow with the
    // tables" covers the count.)
    const folded = await page.evaluate(() => document.documentElement.scrollHeight)
    await openTableFolds(page)
    await expect(rows().first()).toBeVisible()
    const opened = await page.evaluate(() => document.documentElement.scrollHeight)
    expect(folded).toBeLessThan(opened)
    await page.reload()
    await expect(page.getByTestId('tables-tab')).toBeVisible()

    // The area's "…" is on the line of its name, not under its pickers.
    const hall = page.getByTestId('hall').first()
    const name = await hall.getByTestId('hall-name').boundingBox()
    const menu = await hall.getByTestId('hall-menu').boundingBox()
    expect(name).not.toBeNull()
    expect(menu).not.toBeNull()
    if (name !== null && menu !== null) {
      expect(Math.abs(menu.y + menu.height / 2 - (name.y + name.height / 2))).toBeLessThan(
        Math.max(name.height, menu.height),
      )
    }

    // Every table has a code: printing is what is left, so it is the main button.
    await expect(page.getByTestId('tables-summary')).toHaveText('7 маси, 7 с код')
    await expect(page.getByTestId('print-sheet-link')).toHaveAttribute('data-primary', 'true')
  } finally {
    await page.setViewportSize({ width: 1280, height: 1100 })
  }
})

test('a plain member reads the tables, is told their role does not include the codes, and gets none', async ({
  browser,
}) => {
  runScript('./scripts/seed-tables-e2e.ts', 'member')
  const memberContext = await browser.newContext({
    viewport: { width: 1280, height: 1100 },
    locale: 'bg-BG',
  })
  try {
    const member = await memberContext.newPage()
    // Their one venue role takes them straight into the venue.
    await signInAs(member, MEMBER_EMAIL, { lands: LANDS_IN_ONE_VENUE })
    await member.goto(tabUrl)
    await openTableFolds(member)
    await expect(member.getByTestId('tables-tab')).toBeVisible()
    // The areas and tables are there to read; the codes are not, and the tab says why (S25).
    await expect(member.getByTestId('table-card')).toHaveCount(7)
    await expect(member.getByTestId('tables-codes-hidden')).toHaveText(
      'Ролята ви не включва преглед на кодовете. Обърнете се към човек, чиято роля го позволява.',
    )
    await expect(member.getByTestId('create-all')).toHaveCount(0)
    await expect(member.getByTestId('print-sheet-link')).toHaveCount(0)
    await expect(member.getByTestId('qr-address-card')).toHaveCount(0)
    await expect(member.getByTestId('qr-thumb')).toHaveCount(0)
    await expect(member.getByTestId('route-select')).toHaveCount(0)
    // Who cannot open the picker reads which menu, by name.
    await expect(member.getByTestId('route-text').first()).toContainText('Менюто на заведението (')
    // Nor can a member fetch a code's picture by its address.
    const tableId =
      (await member
        .locator('[data-testid="table-card"][data-number="1"]')
        .getAttribute('data-table-id')) ?? ''
    expect(tableId).toMatch(/^tb_/)
    expect((await member.request.get(`/api/tables/${tableId}/qr?format=png`)).status()).toBe(404)
    await member.screenshot({ path: shot('tables-member-bg'), fullPage: true })

    // The print page, opened by its address, says the same and prints nothing.
    await member.goto(`${venueUrl}/tables/print`)
    await expect(member.getByTestId('print-codes-hidden')).toHaveText(
      'Ролята ви не включва преглед на кодовете. Обърнете се към човек, чиято роля го позволява.',
    )
    await expect(member.getByTestId('print-card')).toHaveCount(0)
  } finally {
    await memberContext.close()
  }
})
