import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test'
import pg from 'pg'

import { runScript } from './global-setup'
import { addressOfVenue } from './menu-path'
import { LANDS_IN_ONE_VENUE, signInAs } from './sign-in'
import { expectHydrated } from './support'

// Sold out tonight, end to end on a production build with the REAL worker running beside it (brief
// S3-08, D46, rule 5). The venue is the fixture of scripts/seed-sold-out-e2e.ts: three hand-made
// cocktails, a lager, a Campari that barsy has OFF SALE and a draught beer it sells with a group of
// options, published to /m/sold-out-club. In
// Bulgarian, the admin's default. Steps:
//
//   a manager marks a drink in the row menu -> badge and the "Изчерпани (1)" chip; within 20 s the
//   drink leaves the guest page (D131), with no new menu version (the pointer file is the same)
//   the chip's list puts it back on sale -> the guest page is back to normal
//   the Campari barsy has off sale: its own badge and NO control anywhere, in the row or the sheet
//   the item sheet marks and unmarks too
//   a plain member sees the marks and can change nothing
//   the service day ends (moved with the venue's setting): the real worker's tick remakes live.json
//   without the mark, and the composer shows the item on sale again
//   last, because it publishes again: the group's heading, which the POS sends in Bulgarian only, is
//   translated in Studio > Tags, and guests read it in English (#1447)
//
// The screenshots go to `.local/screenshots/s3/s3-08-*.png`.
test.describe.configure({ mode: 'serial' })
test.setTimeout(150_000)

const SHOTS = fileURLToPath(new URL('../../../.local/screenshots/s3/', import.meta.url))
mkdirSync(SHOTS, { recursive: true })
const shotPath = (name: string) => `${SHOTS}s3-08-${name}.png`

const OWNER_EMAIL = 'sold-out-owner@demo-club.test'
const MEMBER_EMAIL = 'sold-out-member@demo-club.test'
const SLUG = 'sold-out-club'
/** What the guest page waits for: the brief says 20 s; the worker needs one to three. */
const GUEST_WAIT = { timeout: 20_000, intervals: [1_000, 1_000, 2_000] }
/** The fixed node ids of scripts/seed-sold-out-e2e.ts. */
const NEGRONI = `nd_${'E2eSoNegroni'.padEnd(22, '0')}`
const CAMPARI = `nd_${'E2eSoCampari'.padEnd(22, '0')}`

let owner: BrowserContext
let page: Page
let venueId = ''
let menuId = ''
let tenantId = ''
/** The venue's guest address, `/m/<slug>-<code>` (D68). */
let guestPath = ''
let db: pg.Pool
let ownerState: Awaited<ReturnType<BrowserContext['storageState']>>
let memberState: Awaited<ReturnType<BrowserContext['storageState']>>

async function signIn(target: Page, email: string) {
  await signInAs(target, email, { lands: /\/venues$/ })
}

const composerUrl = () => `/venues/${venueId}/studio`
async function openComposer(target: Page = page) {
  await target.goto(composerUrl())
  await expect(target.getByTestId('composer')).toBeVisible()
  await expect(target.getByTestId('item-row').first()).toBeVisible()
  // The composer is one client tree: once a control in it is hydrated, the rest answers clicks.
  await expectHydrated(target.getByTestId('item-menu').first())
}

const rowOf = (target: Page, name: string) =>
  target.getByTestId('item-row').filter({ has: target.getByRole('button', { name, exact: true }) })

/**
 * Marks a drink from its row's menu and waits for the server action's answer, so that a page opened
 * next (a member's, a guest's) reads the mark from the database. The row shows it at once, before
 * the action has answered.
 */
async function markFromRowMenu(target: Page, name: string) {
  const menu = rowOf(target, name).getByTestId('item-menu')
  // A click before React has hydrated the button opens no menu.
  await expectHydrated(menu)
  await menu.click()
  const answered = target.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.request().headers()['next-action'] !== undefined,
  )
  await target.getByTestId('item-mark-sold-out').click()
  await answered
}

/**
 * Puts the evening back clean from the chip's list, and waits until the database holds no mark: the
 * chip goes at once, before the action has saved, and the next test's first page reads the
 * database. Without the wait it could still show the drink marked (a CI flake on 12-11, #1098: the
 * next test's row menu offered "back on sale" instead of "sold out"). It waits for the state the
 * next test reads rather than for a server action's answer, which another action, or a refusal,
 * would also give. Every earlier mark was unmarked, so no lapsed mark keeps the count above 0.
 */
async function unmarkFromChip(target: Page) {
  await target.getByTestId('sold-out-chip').click()
  await target.getByTestId('sold-out-entry-unmark').click()
  await expect(target.getByTestId('sold-out-chip')).toHaveCount(0)
  await expect
    .poll(async () => {
      const { rows } = await db.query<{ marks: string }>(
        `select count(*) as marks from restro.field_values where tenant_id = $1 and layer like 'edition:%'`,
        [tenantId],
      )
      return Number(rows[0]?.marks)
    }, GUEST_WAIT)
    .toBe(0)
}

/**
 * What a guest sees of one drink, on a fresh browser (no cached `live.json`): on the menu, or gone
 * (D131: a sold-out item leaves the page). Waits for the page's overlay to arrive first.
 */
async function guestState(browser: Browser, name: string): Promise<'available' | 'gone'> {
  const context = await browser.newContext()
  try {
    const guest = await context.newPage()
    const overlay = guest.waitForResponse((response) => response.url().includes('/live.json'))
    await guest.goto(`${guestPath}?lang=bg`)
    await expect(guest.getByRole('heading', { level: 1 })).toBeVisible()
    await overlay
    await expect(guest.locator('[data-item]').first()).toBeVisible()
    await guest.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)))
    const card = guest
      .locator('[data-item]')
      .filter({ has: guest.getByRole('heading', { name, exact: true }) })
    return (await card.count()) === 0 ? 'gone' : 'available'
  } finally {
    await context.close()
  }
}

async function snapshotRows() {
  const { rows } = await db.query<{ version: number; status: string }>(
    `select version, status from restro.snapshots where tenant_id = $1 order by version`,
    [tenantId],
  )
  return rows
}

/** A published file through the app's own `/cdn` route (the page the guests use). */
async function cdnJson(target: Page, file: string): Promise<unknown> {
  const response = await target.request.get(`/cdn/${file}`)
  expect(response.status(), file).toBe(200)
  return response.json()
}
const liveFile = () => `m/${menuId}/${venueId}/live.json`
const currentFile = () => `m/${menuId}/${venueId}/current.json`

async function clearMarks() {
  await db.query(
    `delete from restro.field_values where tenant_id = $1 and layer like 'edition:%'`,
    [tenantId],
  )
}

async function shoot(
  browser: Browser,
  name: string,
  options: {
    scheme?: 'light' | 'dark'
    phone?: boolean
    state?: typeof ownerState
    before?: (target: Page) => Promise<void>
    open?: (target: Page) => Promise<void>
  } = {},
) {
  const context = await browser.newContext({
    storageState: options.state ?? ownerState,
    colorScheme: options.scheme ?? 'light',
    ...(options.phone
      ? {
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          isMobile: true,
          hasTouch: true,
        }
      : { viewport: { width: 1280, height: 900 } }),
  })
  try {
    const target = await context.newPage()
    await (options.open ?? openComposer)(target)
    await options.before?.(target)
    await target.screenshot({ path: shotPath(name), fullPage: false })
  } finally {
    await context.close()
  }
}

test.beforeAll(async ({ browser }) => {
  runScript('./scripts/seed-sold-out-e2e.ts', 'seed')
  db = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 })
  owner = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  page = await owner.newPage()
  await signIn(page, OWNER_EMAIL)
  await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}/)
  venueId = /\/venues\/(vn_[0-9A-Za-z]+)/.exec(page.url())?.[1] ?? ''
  expect(venueId).not.toBe('')
  const { rows } = await db.query<{ tenant_id: string; menu_id: string }>(
    `select v.tenant_id, m.id as menu_id from restro.venues v
       join restro.menus m on m.venue_id = v.id where v.id = $1`,
    [venueId],
  )
  tenantId = rows[0]?.tenant_id ?? ''
  menuId = rows[0]?.menu_id ?? ''
  expect(tenantId).not.toBe('')
  const address = await addressOfVenue({ venueId })
  expect(address.slug).toBe(SLUG)
  guestPath = address.path
  ownerState = await owner.storageState()

  const memberContext = await browser.newContext()
  const memberPage = await memberContext.newPage()
  // Their one venue role takes them straight into the venue.
  await signInAs(memberPage, MEMBER_EMAIL, { lands: LANDS_IN_ONE_VENUE })
  memberState = await memberContext.storageState()
  await memberContext.close()
})

test.afterAll(async () => {
  // Leave the venue as the seed does: a normal service day and no marks.
  if (venueId) {
    runScript('./scripts/seed-sold-out-e2e.ts', 'day-ends', '07:00')
    await clearMarks()
  }
  await owner?.close()
  await db?.end()
})

test('a manager marks a drink: badge and chip at once, guests within 20 s, no new menu version', async ({
  browser,
}) => {
  await openComposer()
  expect(await snapshotRows()).toMatchObject([{ version: 1, status: 'published' }])
  const pointer = await cdnJson(page, currentFile())
  expect(await guestState(browser, 'Негрони')).toBe('available')
  await expect(page.getByTestId('sold-out-chip')).toHaveCount(0)

  // A guest who already has the menu open:
  // the page asks for the overlay itself every 15 seconds, so the mark must reach it without a
  // reload. `window.openGuestPage` is the page's own marker: it is gone if the page reloads.
  const watcherContext = await browser.newContext()
  const watcher = await watcherContext.newPage()
  await watcher.goto(`${guestPath}?lang=bg`)
  await expect(watcher.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(watcher.locator('[data-face]:not([data-testid])')).toHaveAttribute(
    'data-face',
    'editorial-market',
  )
  await watcher.evaluate(() => {
    ;(window as unknown as { openGuestPage: boolean }).openGuestPage = true
  })
  const watched = watcher
    .locator('[data-item]')
    .filter({ has: watcher.getByRole('heading', { name: 'Негрони', exact: true }) })
    .first()
  await expect(watched).toHaveAttribute('data-state', 'available')

  await markFromRowMenu(page, 'Негрони')
  await expect(rowOf(page, 'Негрони').getByTestId('item-reason')).toContainText(
    'Изчерпано тази вечер',
  )
  await expect(page.getByTestId('sold-out-chip')).toHaveText('Изчерпани (1)')
  // The row's switch is off with the way back beside it (#1365).
  await expect(rowOf(page, 'Негрони').getByTestId('item-visible')).toBeDisabled()
  await expect(rowOf(page, 'Негрони').getByTestId('item-back-on-sale')).toBeVisible()
  await page.screenshot({ path: shotPath('bg-light-desktop-marked') })

  // Within 20 s the drink is off the guest page (D131): the worker rewrote live.json, nothing else.
  await expect.poll(() => guestState(browser, 'Негрони'), GUEST_WAIT).toBe('gone')
  expect(await guestState(browser, 'Мохито')).toBe('available')
  // It leaves the page that was already open too, within its own 15-second refresh (the worker has
  // rewritten live.json by now), and that page was not reloaded to do it.
  await expect(watched).toHaveCount(0, { timeout: 30_000 })
  expect(
    await watcher.evaluate(
      () => (window as unknown as { openGuestPage?: boolean }).openGuestPage === true,
    ),
  ).toBe(true)
  await watcherContext.close()
  // live.json lists the marked drink and the Campari (barsy has it off sale), and is for version 1.
  const live = (await cdnJson(page, liveFile())) as { version: number; items: object }
  expect(live.version).toBe(1)
  expect(Object.keys(live.items).sort()).toEqual([NEGRONI, CAMPARI].sort())
  // No new snapshot, the pointer file is the same one.
  expect(await snapshotRows()).toMatchObject([{ version: 1, status: 'published' }])
  expect(await cdnJson(page, currentFile())).toEqual(pointer)

  // A fresh load of the admin shows the mark from the database, not from memory.
  await page.reload()
  await expect(rowOf(page, 'Негрони').getByTestId('item-reason')).toContainText(
    'Изчерпано тази вечер',
  )
  const guest = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  })
  try {
    const phone = await guest.newPage()
    await phone.goto(`${guestPath}?lang=bg`)
    await expect(phone.getByRole('heading', { level: 1 })).toBeVisible()
    await phone.screenshot({ path: shotPath('bg-light-phone-guest-sold-out') })
  } finally {
    await guest.close()
  }
})

test('the chip opens the list, and "Върни в продажба" puts the drink back; guests follow', async ({
  browser,
}) => {
  await openComposer()
  await page.getByTestId('sold-out-chip').click()
  const list = page.getByTestId('sold-out-list')
  await expect(list.getByTestId('sold-out-entry')).toHaveCount(1)
  await expect(list.getByTestId('sold-out-entry')).toContainText('Негрони')
  await page.waitForTimeout(400)
  await page.screenshot({ path: shotPath('bg-light-desktop-list') })

  await list.getByTestId('sold-out-entry-unmark').click()
  // The list empties and closes with its last entry; the row loses its reason line.
  await expect(page.getByTestId('sold-out-chip')).toHaveCount(0)
  await expect(rowOf(page, 'Негрони').getByTestId('item-reason')).toHaveCount(0)
  await expect.poll(() => guestState(browser, 'Негрони'), GUEST_WAIT).toBe('available')
  expect(Object.keys(((await cdnJson(page, liveFile())) as { items: object }).items)).toHaveLength(
    1,
  )
  expect(await snapshotRows()).toMatchObject([{ version: 1, status: 'published' }])
})

test('an item barsy has off sale says so and has no control, in the row and in the sheet (rule 5)', async ({
  browser,
}) => {
  await openComposer()
  const campari = rowOf(page, 'Кампари')
  await expect(campari.getByTestId('item-reason')).toHaveText('Не се продава в barsy')
  await campari.getByTestId('item-menu').click()
  await expect(page.getByRole('menuitem', { name: /Отвори/ })).toBeVisible()
  await expect(page.getByTestId('item-mark-sold-out')).toHaveCount(0)
  await expect(page.getByTestId('item-unmark-sold-out')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // It is off the guests' menu all the time: it is in the snapshot, whatever the managers do.
  expect(await guestState(browser, 'Кампари')).toBe('gone')

  await campari.getByTestId('item-open').click()
  const card = page.getByTestId('panel-now')
  await expect(card).toBeVisible()
  await expect(card.getByTestId('panel-reason')).toHaveText('Не се продава в barsy')
  await expect(card.getByTestId('panel-visible')).toBeDisabled()
  await expect(card.getByTestId('sale-mark')).toHaveCount(0)
  await expect(card.getByTestId('sale-unmark')).toHaveCount(0)
  await expect(page.getByText('Върни в продажба')).toHaveCount(0)
  await page.waitForTimeout(600)
  await page.screenshot({ path: shotPath('bg-light-desktop-sheet-barsy-off') })
  await page.keyboard.press('Escape')
})

test('the item sheet marks and unmarks too', async ({ browser }) => {
  await openComposer()
  await rowOf(page, 'Мохито').getByTestId('item-open').click()
  const card = page.getByTestId('panel-now')
  await expect(card.getByTestId('sale-mark')).toHaveText('Изчерпано тази вечер')
  await card.getByTestId('sale-mark').click()
  await expect(card.getByTestId('sale-unmark')).toBeVisible()
  await expect(card.getByTestId('sale-mark')).toHaveCount(0)
  await page.waitForTimeout(600)
  await page.screenshot({ path: shotPath('bg-light-desktop-sheet-marked') })
  await expect.poll(() => guestState(browser, 'Мохито'), GUEST_WAIT).toBe('gone')

  await card.getByTestId('sale-unmark').click()
  await expect(card.getByTestId('sale-mark')).toBeVisible()
  await expect.poll(() => guestState(browser, 'Мохито'), GUEST_WAIT).toBe('available')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('item-sheet')).toHaveCount(0)
  await expect(rowOf(page, 'Мохито').getByTestId('item-reason')).toHaveCount(0)
})

test('a plain member sees the marks and the chip, and can change nothing', async ({ browser }) => {
  await openComposer()
  await markFromRowMenu(page, 'Шприц')
  await expect(page.getByTestId('sold-out-chip')).toHaveText('Изчерпани (1)')

  const context = await browser.newContext({ storageState: memberState })
  try {
    const member = await context.newPage()
    await openComposer(member)
    await expect(rowOf(member, 'Шприц').getByTestId('item-reason')).toContainText(
      'Изчерпано тази вечер',
    )
    await member.getByTestId('sold-out-chip').click()
    await expect(member.getByTestId('sold-out-entry')).toHaveCount(1)
    await expect(member.getByTestId('sold-out-entry-unmark')).toHaveCount(0)
    await member.keyboard.press('Escape')
    await rowOf(member, 'Мохито').getByTestId('item-menu').click()
    await expect(member.getByRole('menuitem', { name: /Отвори/ })).toBeVisible()
    await expect(member.getByTestId('item-mark-sold-out')).toHaveCount(0)
    await member.keyboard.press('Escape')
    await rowOf(member, 'Мохито').getByTestId('item-open').click()
    await expect(member.getByTestId('panel-now')).toBeVisible()
    await expect(member.getByTestId('panel-visible')).toBeDisabled()
    await expect(member.getByTestId('sale-mark')).toHaveCount(0)
    await expect(member.getByTestId('item-panel-bar')).toHaveCount(0)
    await member.waitForTimeout(600)
    await member.screenshot({ path: shotPath('bg-light-desktop-member-sheet') })
  } finally {
    await context.close()
  }
  await openComposer()
  await unmarkFromChip(page)
})

test('on a phone: the row menu marks, the chip and its list fit the screen', async ({
  browser,
}) => {
  await shoot(browser, 'bg-light-phone-composer', {
    phone: true,
    before: async (target) => {
      await markFromRowMenu(target, 'Негрони')
      await expect(target.getByTestId('sold-out-chip')).toBeVisible()
      await target.getByTestId('sold-out-chip').click()
      await expect(target.getByTestId('sold-out-list')).toBeVisible()
      // The dialog fades in: shoot it once it is there.
      await target.waitForTimeout(600)
    },
  })
  await shoot(browser, 'bg-dark-desktop-marked', { scheme: 'dark' })
  // Back to a clean evening for the next test.
  await openComposer()
  await unmarkFromChip(page)
})

test('on a narrow phone "Върни в продажба" stays clear of the switch and the menu', async () => {
  await openComposer()
  await markFromRowMenu(page, 'Негрони')
  const size = page.viewportSize()
  try {
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 })
      await openComposer()
      const row = rowOf(page, 'Негрони')
      // The server draws the wide row; the phone's replaces the line and its button once the
      // browser has answered. Measure that one, never the button on its way out.
      await expect(row.getByTestId('item-reason')).toHaveClass(/order-last/)
      const button = await row.getByTestId('item-back-on-sale').boundingBox()
      expect(button?.height).toBeGreaterThanOrEqual(44)
      for (const id of ['item-visible', 'item-menu']) {
        const other = await row.getByTestId(id).boundingBox()
        const apart =
          !!button &&
          !!other &&
          (button.x + button.width <= other.x ||
            other.x + other.width <= button.x ||
            button.y + button.height <= other.y ||
            other.y + other.height <= button.y)
        expect(apart, `${id} at ${width}`).toBe(true)
      }
    }
  } finally {
    if (size) await page.setViewportSize(size)
  }
  await openComposer()
  await unmarkFromChip(page)
})

test("the mark lapses with the service day: the real worker's tick remakes live.json without it", async ({
  browser,
}) => {
  // Moving the end of the service day to 23:59 puts "now" in the PREVIOUS service day, which is
  // what 07:00 does to last night. Only true between 07:00 and 23:00 Sofia time: before 07:00 both
  // ends give the previous day (no rollover can happen), and from 23:00 on neither moves it. Skip.
  const localHour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Sofia',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(new Date()),
  )
  test.skip(
    localHour >= 23 || localHour < 7,
    'the service day end can only be moved past "now" between 07:00 and 23:00 Sofia time',
  )

  await openComposer()
  await markFromRowMenu(page, 'Негрони')
  await expect.poll(() => guestState(browser, 'Негрони'), GUEST_WAIT).toBe('gone')

  runScript('./scripts/seed-sold-out-e2e.ts', 'day-ends', '23:59')
  // The worker's tick runs every minute: within about 90 s live.json no longer lists the drink.
  await expect
    .poll(
      async () =>
        Object.keys(((await cdnJson(page, liveFile())) as { items: object }).items).length,
      { timeout: 100_000, intervals: [3_000] },
    )
    .toBe(1) // only the Campari, which barsy has off sale
  await expect.poll(() => guestState(browser, 'Негрони'), GUEST_WAIT).toBe('available')
  // The composer reads the same clock: yesterday's mark is out of context, the drink is on sale.
  await page.reload()
  await expect(rowOf(page, 'Негрони').getByTestId('item-reason')).toHaveCount(0)
  await expect(page.getByTestId('sold-out-chip')).toHaveCount(0)
  // And no snapshot was made on the way.
  expect(await snapshotRows()).toMatchObject([{ version: 1, status: 'published' }])
})

test('a heading of options the POS sends in Bulgarian is translated, and guests read it in English', async ({
  browser,
}) => {
  /** The beer's card on the guest page in this language, for a guest of their own. */
  const beer = async (lang: 'bg' | 'en', name: string) => {
    const guest = await browser.newPage()
    try {
      await guest.goto(`${guestPath}?lang=${lang}`)
      const card = guest
        .locator('[data-item]')
        .filter({ has: guest.getByRole('heading', { name, exact: true }) })
        .first()
      await expect(card).toBeVisible()
      return await card.textContent()
    } finally {
      await guest.close()
    }
  }
  expect(await beer('en', 'Draught beer')).toContain('Избери чаша')

  await openComposer()
  await page.getByRole('tab', { name: 'Тагове' }).click()
  const heading = page.getByTestId('heading-row').filter({ hasText: 'Избери чаша' })
  await expect(heading.getByTestId('tag-gap')).toHaveText('Няма превод на английски')
  await heading.getByTestId('heading-names').click()
  const names = page.getByTestId('names-panel')
  await names.getByRole('textbox', { name: /английски/i }).fill('Choose your glass')
  await names.getByRole('button', { name: 'Запази', exact: true }).click()
  await expect(heading).toContainText('Choose your glass')
  await expect(heading.getByTestId('tag-gap')).toHaveCount(0)
  await expect(names).toHaveCount(0)

  await page.getByTestId('publish-button').click()
  await page.getByTestId('publish-confirm').click()
  await expect(page.getByTestId('publish-outcome-title')).toHaveText('Версия 2 е на живо', {
    timeout: 45_000,
  })
  await expect.poll(() => beer('en', 'Draught beer'), GUEST_WAIT).toContain('Choose your glass')
  expect(await beer('en', 'Draught beer')).not.toContain('Избери чаша')
  expect(await beer('bg', 'Наливна бира')).toContain('Избери чаша')
})
