// Tonight's other three screens (#86; plans docs/deliverables/2026-10-27-tonight-{sent-orders,log,
// end-of-night}-plan.md), on a production build. Every story is done by tapping and the taps are
// counted against the plans' targets (typing is not a tap); the states of the plans' section 5 are
// checked, so are the permissions (the Log only with log.view, the CSV only with night.view_full),
// the 44 px targets, the phone at 390 px and both themes. The fixture is
// scripts/seed-tonight-e2e.ts (the `flow` night: one sent order in every state, its steps in the
// Log, a reason code with no word, an answered problem and an earlier night already closed; the
// `crowd` night: 230 sent orders). The admin is read in English.
//
// Three people: the owner (holds every permission), a waiter with a phone of their own (Staff:
// the end of the night's first sections, no Log) and the bar tablet's account (a shared device, so
// a PIN names who answers).
import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  expectHydrated,
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_TABLET_EMAIL,
  TONIGHT_WAITER_EMAIL,
} from './support'
import { openTableFolds } from './tables-folds'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const TABLET = { width: 1180, height: 820 }
const PHONE = { width: 390, height: 844 }

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

/** When the club's service day ends, as the seed set it: 07:00, or noon for a seeding near 07:00. */
let dayEndsAt = ''

function dayEndFrom(printed: string): string {
  const end = /"serviceDayEndsAt":"(\d\d:\d\d)"/.exec(printed)?.[1]
  if (end === undefined) throw new Error(`the seed printed no service day end:\n${printed}`)
  return end
}

async function signIn(page: Page, email: string) {
  await signInAs(page, email, { lands: /\/venues\/vn_[^/?]+|\/venues$/ })
  if (/\/venues\/vn_/.test(page.url())) return
  // The bar tablet's account holds no role at the venue, so it opens none of its screens until the
  // test makes its session the venue's shared device (D157); then `/venues` sends it to Tonight.
  if (email === TONIGHT_TABLET_EMAIL) return
  // The owner lands on the venues list: open the Tonight Club.
  // A staff-only account is sent on into its venue a moment after the list address shows, and the
  // link may be gone with the page it was on: then the address is the answer, not the click.
  await page
    .getByRole('link', { name: /Tonight Club/ })
    .first()
    .click({ timeout: 5_000 })
    .catch(() => undefined)
  await expect(page).toHaveURL(/\/venues\/vn_/, { timeout: 20_000 })
}

/** The taps of one story, counted: every click on a control goes through `tap`. */
class Taps {
  count = 0
  async tap(target: Locator) {
    this.count += 1
    await target.click()
  }
}

async function person(
  browser: import('@playwright/test').Browser,
  email: string,
  viewport: { width: number; height: number },
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport })
  const page = await context.newPage()
  await signIn(page, email)
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  return { context, page }
}

/** The venue's own address, `/venues/<id>`, from whichever of its screens the page is on. */
const venueUrl = (page: Page) => /^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''

async function open(page: Page, night: string | null, view = 'actions', extra = '') {
  if (night !== null) seed('night', night)
  const query = [view === 'actions' ? '' : `view=${view}`, extra.replace(/^&/, '')]
    .filter((part) => part !== '')
    .join('&')
  await page.goto(`${venueUrl(page)}/tonight${query === '' ? '' : `?${query}`}`)
  // The tab bar from 1024 px, a dropdown below it: whichever is drawn.
  await expect(page.locator('[aria-label="Sections of Tonight"]:visible').first()).toBeVisible()
}

const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })
const sentRows = (page: Page) => page.getByTestId('sent-row')
const refs = (page: Page) =>
  sentRows(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-reference')))
const innerTabs = (page: Page) =>
  page.getByRole('tablist', { name: 'Sections of Tonight' }).getByRole('tab')

/**
 * Picks a kind in the Log's Kind menu. A menu that is still closing from the last pick can eat
 * the click that opens it (slower on CI), so it opens again until the item is there.
 */
async function pickKind(page: Page, kind: string) {
  await expect(async () => {
    const item = page.getByTestId(`kind-${kind}`)
    if (!(await item.isVisible())) await page.getByTestId('kind-button').click()
    await item.click({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
}

/** Types a PIN on the sheet's pad with the keyboard; the sheet submits on the fourth digit. */
async function typePin(page: Page, pin: string) {
  await expect(page.getByTestId('pin-sheet')).toBeVisible()
  await page.keyboard.type(pin)
}

let owner: { context: BrowserContext; page: Page }
let waiter: { context: BrowserContext; page: Page }
let tablet: { context: BrowserContext; page: Page }

test.beforeAll(async ({ browser }) => {
  // Three sign-ins, which Better Auth's limiter may make wait for each other, so the hook needs
  // more than its own 30 seconds (a file's test.setTimeout does not reach a hook).
  test.setTimeout(240_000)
  dayEndsAt = dayEndFrom(seed('seed'))
  owner = await person(browser, TONIGHT_OWNER_EMAIL, TABLET)
  waiter = await person(browser, TONIGHT_WAITER_EMAIL, TABLET)
  tablet = await person(browser, TONIGHT_TABLET_EMAIL, TABLET)
  seed('device', TONIGHT_TABLET_EMAIL)
  // A shared device opens on Tonight (D122 §7).
  await tablet.page.goto('/venues')
  await expect(tablet.page).toHaveURL(/\/venues\/vn_[^/?]+\/tonight/)
})

test.afterAll(async () => {
  await owner?.context.close()
  await waiter?.context.close()
  await tablet?.context.close()
})

test('Tonight lists the Log and the end of the night only for roles that may open them', async () => {
  await open(owner.page, 'flow')
  await expect(innerTabs(owner.page)).toHaveText([
    'Actions and tables',
    'Sent orders',
    'Log',
    'End of night',
  ])
  await open(waiter.page, null)
  await expect(innerTabs(waiter.page)).toHaveText([
    'Actions and tables',
    'Sent orders',
    'End of night',
  ])
  // A link to the Log opens the first tab for a role without log.view.
  await waiter.page.goto(`${venueUrl(waiter.page)}/tonight?view=log`)
  await expect(waiter.page.getByRole('tab', { name: 'Actions and tables' })).toHaveAttribute(
    'aria-selected',
    'true',
  )
  await expect(waiter.page.getByTestId('tonight-log')).toHaveCount(0)
})

test.describe('sent orders', () => {
  test('lists the night newest first with each state and reason in words, and the tinted row alone', async () => {
    const { page } = waiter
    await open(page, 'flow', 'sent')
    await expect(page.getByTestId('tonight-sent')).toBeVisible()
    expect(await refs(page)).toEqual([
      'SO06',
      'K7F2',
      'AP42',
      'SO05',
      'WRD1',
      'SO04',
      'SO03',
      'SO02',
      'SO01',
    ])
    const row = (ref: string) => page.locator(`[data-testid="sent-row"][data-reference="${ref}"]`)
    await expect(row('SO06')).toContainText('Sending')
    await expect(row('K7F2')).toContainText('Check the bill')
    await expect(row('K7F2')).toContainText('Restro found it on the bill at')
    await expect(row('AP42')).toContainText('Approve it in the POS')
    await expect(row('SO05')).toContainText('Added')
    await expect(row('SO05')).toContainText('Found on the bill · Maria · via Telegram')
    await expect(row('SO04')).toContainText("Not sent · the POS didn't answer")
    await expect(row('SO03')).toContainText('Not sent · ordering was paused')
    await expect(row('SO02')).toContainText('Not sent · sold out')
    await expect(row('SO01')).toContainText('Added')
    // A code with no word shows "Not sent" alone, never the raw code.
    await expect(row('WRD1')).toContainText('Not sent')
    await expect(page.getByText('made_up_code')).toHaveCount(0)
    // The row shows the reference, the table, the item count and the total.
    await expect(row('SO01')).toContainText('Table 2')
    await expect(row('SO01')).toContainText('2 items')
    await expect(row('SO01')).toContainText('€18.00')
    // Only the Unconfirmed one is coloured.
    expect(
      await sentRows(page).evaluateAll((els) =>
        els
          .filter((el) => el.className.includes('bg-info'))
          .map((el) => el.getAttribute('data-reference')),
      ),
    ).toEqual(['K7F2'])
  })

  test('the search is the first control, focused on the tablet, and finds by reference or table in 2 taps + typing', async () => {
    const { page } = waiter
    await open(page, 'flow', 'actions')
    const taps = new Taps()
    await taps.tap(page.getByRole('tab', { name: 'Sent orders' }))
    const search = page.getByTestId('tonight-search')
    await expect(search).toBeFocused()
    await search.fill('k7')
    await expect.poll(() => refs(page)).toEqual(['K7F2'])
    // Two taps in all counting the focused field: the tab, then typing (the field needs no tap).
    expect(taps.count).toBe(1)
    await search.fill('')
    await search.fill('3')
    await expect.poll(() => refs(page)).toEqual(['WRD1', 'SO04', 'SO03'])
    await search.fill('zzzz')
    await expect(page.getByTestId('nothing-here')).toContainText(
      'No sent order matches "zzzz" tonight.',
    )
  })

  test('"Not added" keeps the two that never reached the bill, with the counts of the day', async () => {
    const { page } = waiter
    await open(page, 'flow', 'sent')
    await expect(page.getByTestId('filter-all')).toHaveText('All 9')
    await expect(page.getByTestId('filter-notAdded')).toHaveText('Not added 5')
    const taps = new Taps()
    await taps.tap(page.getByTestId('filter-notAdded'))
    await expect.poll(() => refs(page)).toEqual(['K7F2', 'WRD1', 'SO04', 'SO03', 'SO02'])
    expect(taps.count).toBe(1)
    await page.getByTestId('filter-notAdded').click()
  })

  test('one sent order has everything in a sheet, and an Unconfirmed one is answered from it in 2 taps', async () => {
    const { page } = waiter
    await open(page, 'flow', 'sent')
    const taps = new Taps()
    await taps.tap(page.locator('[data-testid="sent-row"][data-reference="K7F2"]'))
    const sheet = page.getByTestId('sent-sheet')
    await expect(sheet).toContainText('Sent order K7F2')
    await expect(sheet).toContainText('Table 1')
    await expect(sheet).toContainText('2 × Mojito (no mint)')
    await expect(sheet).toContainText('Note: no ice')
    await expect(sheet).toContainText('Total: €18.00')
    // The sheet names the bill by its table, never by the POS's own reference.
    await expect(sheet.getByTestId('sent-bill')).toContainText('On the bill of Table 1 in')
    await expect(sheet).not.toContainText('1042')
    expect(page.url()).not.toContain('1042')
    await expect(sheet.getByTestId('sent-steps').getByRole('listitem')).toHaveCount(5)
    await expect(sheet).toContainText('Restro found it on the bill at')
    await expect(
      sheet.getByRole('button', { name: /Found on the bill|Not on the bill/ }),
    ).toHaveText(['Found on the bill', 'Not on the bill'])
    await taps.tap(sheet.getByRole('button', { name: 'Found on the bill' }))
    await expect(toast(page, 'Saved: found on the bill')).toBeVisible()
    expect(taps.count).toBe(2)
    await expect(sheet.getByTestId('sent-sheet-answers')).toHaveCount(0)
    await expect(sheet).toContainText('Found on the bill · Tonight Waiter')
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    const row = page.locator('[data-testid="sent-row"][data-reference="K7F2"]')
    await expect(row).toContainText('Added')
    await expect(row).toContainText('Found on the bill · Tonight Waiter')
    await expect(row).not.toHaveClass(/bg-info/)
  })

  test("on the shared tablet the answer asks the person's own PIN and the list names them", async () => {
    const { page } = tablet
    await open(page, 'flow', 'sent')
    await page.locator('[data-testid="sent-row"][data-reference="K7F2"]').click()
    await page.getByTestId('sent-sheet').getByRole('button', { name: 'Not on the bill' }).click()
    await expect(page.getByTestId('pin-sheet')).toContainText(
      'The order counts as not sent and Table 1 can order again.',
    )
    await typePin(page, '1234')
    await expect(toast(page, 'Saved: not on the bill')).toBeVisible()
    await expect(page.getByTestId('sent-sheet')).toContainText('Not on the bill · Maria')
  })

  test('says so when nothing is sent yet, with one button to the first tab', async () => {
    const { page } = waiter
    await open(page, 'empty', 'sent')
    const empty = page.getByTestId('nothing-here')
    await expect(empty).toContainText('No orders sent tonight yet')
    await expect(empty).toContainText("Orders from phones show up here as soon as they're sent.")
    await empty.getByRole('button', { name: 'Go to Actions and tables' }).click()
    await expect(page.getByTestId('tonight')).toBeVisible()
    await expect(page.getByRole('tab', { name: 'Actions and tables' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
  })

  test('shows the newest 100 and "Show earlier" adds 100, while the search covers the whole night', async () => {
    const { page } = waiter
    await open(page, 'crowd', 'sent')
    await expect(page.getByTestId('filter-all')).toHaveText('All 230')
    await expect(sentRows(page)).toHaveCount(100)
    await page.getByTestId('show-earlier').click()
    await expect(sentRows(page)).toHaveCount(200)
    // Z229 is among the oldest: not loaded, yet the search finds it.
    await open(page, null, 'sent')
    await expect(sentRows(page)).toHaveCount(100)
    await page.getByTestId('tonight-search').fill('z229')
    await expect.poll(() => refs(page)).toEqual(['Z229'])
  })
})

test.describe('the Log', () => {
  test('is the day newest first, one sentence a line, who did it, and never a lease', async () => {
    const { page } = owner
    await open(page, 'flow', 'log')
    const lines = page.getByTestId('log-line')
    const kinds = await lines.evaluateAll((els) => els.map((el) => el.getAttribute('data-kind')))
    expect(kinds).not.toContain('lease.taken_over')
    // Newest first by the Log's own order (the seed wrote the settings change last).
    expect(kinds[0]).toBe('settings.changed')
    await expect(page.getByTestId('log-list')).toContainText('Sent order K7F2 found on the bill')
    // A sent order is one row at its newest step; the older steps open under it (S15).
    const k7 = lines.filter({ hasText: 'Sent order K7F2 found on the bill' })
    await expect(k7.getByTestId('log-steps-count')).toHaveText(' · 5 steps')
    await k7.getByTestId('log-steps-toggle').click()
    await expect(k7.getByTestId('log-step')).toHaveCount(4)
    await expect(k7.getByTestId('log-steps')).toContainText('Sent order K7F2: Checking')
    await expect(page.getByTestId('log-list')).toContainText('Sent order SO05: Found on the bill')
    await expect(page.getByTestId('log-list')).toContainText('Maria · via Telegram')
    await expect(page.getByTestId('log-list')).toContainText('Ordering paused: All bars · by Maria')
    await expect(page.getByTestId('log-list')).toContainText('Ordering back on: All bars')
    await expect(page.getByTestId('log-list')).toContainText(
      'A guard stopped an order over the limit',
    )
    await expect(page.getByTestId('log-list')).toContainText('Settings changed: a payment table')
    await expect(page.getByTestId('log-list')).toContainText('Table 2 asked for: Waiter')
    await expect(page.getByTestId('log-list')).toContainText("A guest's phone")
    await expect(page.getByTestId('log-list')).toContainText('Table 1 opened for phones')
    await expect(page.getByText('lease.taken_over')).toHaveCount(0)
    await expect(page.getByText(/Something happened/)).toHaveCount(0)
  })

  test("finds by reference or table, filters by kind, and opens a sent order's sheet", async () => {
    const { page } = owner
    await open(page, 'flow', 'actions')
    const taps = new Taps()
    await taps.tap(page.getByRole('tab', { name: 'Log' }))
    await expect(page.getByTestId('tonight-log')).toBeVisible()
    await page.getByTestId('tonight-search').fill('k7')
    // Its five lines are one row: the order once, at its newest step (S15).
    await expect(page.getByTestId('log-line')).toHaveCount(1)
    for (const kind of await page
      .getByTestId('log-line')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-kind')))) {
      expect(kind).toMatch(/^sent_order\./)
    }
    // The kind: the tab, the Kind menu, the kind (3 taps).
    await page.getByTestId('tonight-search').fill('')
    const kind = new Taps()
    await kind.tap(page.getByTestId('kind-button'))
    await kind.tap(page.getByTestId('kind-pauses'))
    expect(kind.count).toBe(2)
    await expect(page.getByTestId('kind-button')).toContainText('Kind: Pauses and alerts')
    await expect
      .poll(() =>
        page
          .getByTestId('log-line')
          .evaluateAll((els) => els.map((el) => el.getAttribute('data-kind'))),
      )
      .toEqual(['guard.tripped', 'pause.lifted', 'pause.started'])
    // A line about a sent order opens its sheet; the others do nothing.
    await pickKind(page, 'orders')
    await page.getByTestId('tonight-search').fill('SO05')
    await expect(page.getByTestId('log-line').first()).toBeVisible()
    await page.getByTestId('log-line').first().getByRole('button').first().click()
    await expect(page.getByTestId('sent-sheet')).toContainText('Sent order SO05')
    await page.keyboard.press('Escape')
    await page.getByTestId('tonight-search').fill('')
    await pickKind(page, 'pauses')
    await expect(page.getByTestId('kind-button')).toContainText('Kind: Pauses and alerts')
    await expect(page.getByTestId('log-line').first().getByRole('button')).toHaveCount(0)
  })

  test('reads an earlier night by its date, with the line about how long it is kept', async () => {
    const { page } = owner
    await open(page, 'flow', 'log')
    await expect(page.getByTestId('log-kept')).toHaveCount(0)
    const taps = new Taps()
    await taps.tap(page.getByTestId('day-button'))
    const earlier = page.locator(
      '[data-testid^="day-2"]:not([aria-disabled="true"]):not([data-disabled])',
    )
    // The list is newest first: tonight, then the earlier night that holds an entry.
    await taps.tap(earlier.nth(1))
    expect(taps.count).toBe(2)
    await expect(page.getByTestId('log-kept')).toContainText(
      'Night details are kept 31 days. Settings and staff changes are kept 18 months.',
    )
    await expect(page.getByTestId('log-line')).toHaveCount(1)
    await expect(page.getByTestId('log-list')).toContainText('Sent order OLD1: Not on the bill')
    await expect(page.getByTestId('day-button')).not.toContainText('Tonight')
  })

  test('says what a stop ended and why a payment ended, and leads from one to the other by keyboard (#1290)', async () => {
    const { page } = owner
    await open(page, 'stopped', 'log')
    const lines = page.getByTestId('log-line')
    const stops = page.locator('[data-testid="log-line"][data-kind="payment_account.removed"]')
    await expect(stops).toHaveCount(2)
    // Newest first: the second removal ended nothing, so it has no count and nothing to unfold.
    await expect(stops.first().getByTestId('log-stop-ended')).toHaveCount(0)
    await expect(stops.first().getByTestId('log-steps-toggle')).toHaveCount(0)
    const stop = stops.nth(1)
    await expect(stop.getByTestId('log-stop-ended')).toHaveText(
      'Because of this, 3 payments were closed by Restro, not by anyone at the venue.not charged: 2 · not known if charged: 1',
    )
    await expect(stop).toContainText('Card payments in the app were paused because of this')

    // The payments it ended, and one of them opened: keys alone.
    // A key pressed before React has hydrated the button unfolds nothing.
    await expectHydrated(stop.getByTestId('log-steps-toggle'))
    await stop.getByRole('button', { name: 'Show the steps' }).press('Enter')
    await expect(stop.getByTestId('log-ended-line')).toHaveCount(3)
    await expect(stop.getByTestId('log-ended-list')).toContainText('Table 3')
    await stop.getByTestId('log-ended-line').first().getByRole('button').press('Enter')
    await expect(page.getByTestId('payment-sheet')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('payment-sheet')).toHaveCount(0)
    await stop.getByRole('button', { name: 'Hide the steps' }).press('Enter')
    await expect(stop.getByTestId('log-ended-list')).toHaveCount(0)

    // Why, on the same night: the stop's line has the keyboard, with its payments open.
    const paymentAt = (number: string) =>
      page
        .locator('[data-testid="log-line"][data-kind="payment.state"]')
        .filter({ hasText: `Table ${number}` })
    const why = paymentAt('1').getByTestId('log-why')
    await expect(why).toContainText("Why: Restro's access was removed")
    expect((await why.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
    // It reads as part of its row: no gap above it, and room under it where it wraps on a phone.
    for (const size of [TABLET, PHONE]) {
      await page.setViewportSize(size)
      const room = await why.evaluate((el) => {
        const words = document.createRange()
        words.selectNodeContents(el)
        const text = words.getBoundingClientRect()
        const row = el.closest('li') as HTMLElement
        const above = row.querySelector('button')?.children[1] as HTMLElement
        return {
          above: text.top - above.getBoundingClientRect().bottom,
          under: row.getBoundingClientRect().bottom - text.bottom,
        }
      })
      expect(room.above).toBeGreaterThanOrEqual(0)
      expect(room.above).toBeLessThanOrEqual(10)
      expect(room.under).toBeGreaterThanOrEqual(8)
    }
    await page.setViewportSize(TABLET)
    await why.press('Enter')
    await expect(stop).toBeFocused()
    await expect(stop).toHaveAttribute('data-led-to', 'true')
    await expect(stop.getByTestId('log-ended-line')).toHaveCount(3)
    // Under the pointer the row is grey as one, with its "Why".
    await paymentAt('1').getByRole('button').first().hover()
    const grey = () =>
      why.evaluate((el) => getComputedStyle(el.parentElement as HTMLElement).backgroundColor)
    await expect.poll(grey).not.toBe('rgba(0, 0, 0, 0)')
    // The keyboard's ring goes around it as one too, never through the words of its "Why".
    await why.focus()
    await page.keyboard.press('Shift+Tab')
    const ringed = paymentAt('1').getByRole('button').first()
    await expect(ringed).toBeFocused()
    const ring = (el: Element) => /0px 0px 0px 2px/.test(getComputedStyle(el).boxShadow)
    expect(await ringed.evaluate(ring)).toBe(false)
    expect(await why.locator('..').evaluate(ring)).toBe(true)
    // A tap leaves a mark on the line it leads to, which goes once the person moves on.
    await stop.getByRole('button', { name: 'Hide the steps' }).click()
    await expect(stop).not.toHaveAttribute('data-led-to')
    await why.click()
    await expect(stop).toHaveAttribute('data-led-to', 'true')
    expect(await stop.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none')
    await expect(stop.getByTestId('log-ended-line')).toHaveCount(3)
    // A Log that could not load takes the mark away too: it is not there when the lines are back.
    await page.context().setOffline(true)
    await expect(stop).toHaveCount(0, { timeout: 15_000 })
    await page.context().setOffline(false)
    await expect(stop).toBeVisible({ timeout: 15_000 })
    await expect(stop).not.toHaveAttribute('data-led-to')
    // Unfolded on a phone, nothing goes past the screen's edge.
    await page.setViewportSize(PHONE)
    await expect(stop.getByTestId('log-ended-list')).toBeVisible()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ).toBe(false)
    // The search has a line of its own there, so what it searches by can be read.
    const search = await page.getByTestId('tonight-log').getByRole('searchbox').boundingBox()
    expect(search?.width ?? 0).toBeGreaterThan(300)
    await page.setViewportSize(TABLET)

    // Why, on another night: that night opens on the stop, and so does its address by itself.
    const earlier = paymentAt('4').getByTestId('log-why')
    await expect(earlier).toContainText('Why: the account at Sim Pay was closed')
    await earlier.press('Enter')
    await expect(page).toHaveURL(/view=log&day=\d{4}-\d\d-\d\d&entry=\d+/)
    for (const reload of [false, true]) {
      if (reload) await page.reload()
      await expect(lines).toHaveCount(1)
      await expect(lines.first()).toBeFocused()
      await expect(lines.first().getByTestId('log-ended-line')).toHaveCount(1)
      await expect(lines.first().getByTestId('log-ended-list')).toContainText('Table 4')
    }
    // A night picked by hand asks for no line any more.
    await page.getByTestId('day-button').click()
    await page.locator('[data-testid^="day-2"]').first().click()
    await expect(page).not.toHaveURL(/entry=/)
  })

  test('says so when nothing was logged on a night', async () => {
    const { page } = owner
    await open(page, 'empty', 'log')
    await expect(page.getByTestId('nothing-here')).toContainText('Nothing logged on this night.')
  })
})

test.describe('the end of the night', () => {
  test('puts what to fix first, then the sent orders, then the totals', async () => {
    const { page } = owner
    await open(page, 'flow', 'actions')
    const taps = new Taps()
    await taps.tap(page.getByRole('tab', { name: 'End of night' }))
    await expect(page.getByTestId('night-day')).toContainText('Night of')
    await expect(page.getByTestId('night-state')).toHaveText(
      `So far tonight · the night ends at ${dayEndsAt}`,
    )
    const order = await page
      .locator('[data-testid="tonight-night"] section')
      .evaluateAll((els) => els.map((el) => el.id))
    // The order of the sections this test owns. The screen has more when the club has data for
    // them (a reservations section appears once a reservations spec has set the club's book, and the
    // specs of a shard share one database), so the others are left out of the comparison.
    const owned = ['night-fix', 'night-sent', 'night-payments-body', 'night-totals']
    expect(order.filter((id) => owned.includes(id))).toEqual(owned)
    expect(taps.count).toBe(1)
    await expect(page.getByTestId('night-fix-count')).toHaveText('1')
    await expect(page.getByTestId('night-fix-list').getByTestId('action-row')).toHaveCount(1)
    await expect(page.getByTestId('night-sent-summary')).toHaveText(
      '9 sent · 2 added · 4 not sent · 1 unconfirmed',
    )
    // The ones not added show first; "Show all 9" adds the rest in place.
    await expect(sentRows(page)).toHaveCount(5)
    await page.getByTestId('night-show-all').click()
    await expect(sentRows(page)).toHaveCount(9)
    const totals = page.getByTestId('night-totals-list')
    await expect(totals).toContainText('Table openings for phones')
    await expect(
      totals.locator('div', { hasText: 'Table openings for phones' }).first(),
    ).toContainText('6')
    await expect(totals.locator('div', { hasText: 'Amount added to bills' }).first()).toContainText(
      '€36.00',
    )
    // Nothing on the page is a filled button.
    expect(
      await page.getByTestId('tonight-night').locator('button[data-variant="default"]').count(),
    ).toBe(0)
  })

  test('fixes a problem from the page in 1 tap more, and then says there is nothing to fix', async () => {
    const { page } = owner
    await open(page, 'flow', 'night')
    const taps = new Taps()
    await taps.tap(
      page.getByTestId('night-fix-list').getByRole('button', { name: 'Not on the bill' }),
    )
    await expect(toast(page, 'Saved: not on the bill')).toBeVisible()
    await expect(page.getByTestId('night-fix-none')).toHaveText('Nothing to fix.')
    expect(taps.count).toBe(1)
    await expect(page.getByTestId('night-sent-summary')).toHaveText(
      '9 sent · 2 added · 5 not sent · 0 unconfirmed',
    )
  })

  test("gives the owner the CSV: UTF-8 with a BOM, the plan's columns, amounts as decimals, no ids", async () => {
    const { page } = owner
    await open(page, 'flow', 'night')
    const link = page.getByTestId('night-csv')
    await expect(link).toHaveText(/Download CSV/)
    const href = (await link.getAttribute('href')) as string
    const response = await page.request.get(href)
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toContain('text/csv')
    expect(response.headers()['content-disposition']).toMatch(
      /filename="restro-tonight-club-\d{4}-\d{2}-\d{2}\.csv"/,
    )
    const bytes = await response.body()
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const text = bytes.toString('utf8').slice(1)
    const lines = text.split('\r\n')
    expect(lines[0]).toBe(
      'section,time,table,reference,what,state,reason,answer,who,amount,tip,detail',
    )
    expect(text).toContain('K7F2')
    expect(text).toMatch(/Sent orders,\d\d:\d\d,Table 2,SO01,Sent order,Added,,,,18\.00,,2 items/)
    expect(text).toMatch(/Totals,,,,Amount added to bills,,,,,36\.00,,/)
    // Our ids only, no POS bill id, no guest data.
    expect(text).not.toMatch(/\b(so|tb|st|al|nd)_[0-9A-Za-z]+/)
    expect(text).not.toContain('1042')
    expect(text).not.toContain('no ice')
    // The tip column is for payment rows (part 2) and stays empty here.
    for (const line of lines.slice(1)) {
      if (line === '') continue
      expect(line.split(',').length).toBeGreaterThanOrEqual(12)
    }
  })

  test('shows staff the first sections and part 1 totals, without the CSV or any tip', async () => {
    const { page } = waiter
    await open(page, 'flow', 'night')
    await expect(page.getByTestId('tonight-night')).toBeVisible()
    await expect(page.getByTestId('night-fix-list')).toBeVisible()
    await expect(page.getByTestId('night-totals-list')).toBeVisible()
    await expect(page.getByTestId('night-csv')).toHaveCount(0)
    await expect(page.getByTestId('tonight-night')).not.toContainText(/tip/i)
    // The file itself is refused to staff.
    const href = `/api/venues/${venueUrl(page).split('/venues/')[1]}/night`
    expect((await page.request.get(href)).status()).toBe(403)
  })

  test('reads an earlier night from its written totals, with the answered problem and who gave it', async () => {
    const { page } = owner
    await open(page, 'flow', 'night')
    const taps = new Taps()
    await taps.tap(page.getByTestId('day-button'))
    await taps.tap(
      page
        .locator('[data-testid^="day-2"]:not([aria-disabled="true"]):not([data-disabled])')
        .nth(1),
    )
    expect(taps.count).toBe(2)
    await expect(page.getByTestId('night-state')).toHaveText(`Closed at ${dayEndsAt}`)
    await expect(page.getByTestId('night-sent-summary')).toHaveText(
      '1 sent · 0 added · 1 not sent · 0 unconfirmed',
    )
    const totals = page.getByTestId('night-totals-list')
    await expect(
      totals.locator('div', { hasText: 'Table openings for phones' }).first(),
    ).toContainText('12')
    await expect(totals.locator('div', { hasText: 'Amount added to bills' }).first()).toContainText(
      '€512.00',
    )
    await expect(page.getByTestId('night-fix-answered')).toContainText('OLD1')
    await expect(page.getByTestId('night-fix-answered')).toContainText('Not on the bill · Georgi')
  })

  test('says so when there was no service on a night', async () => {
    const { page } = owner
    await open(page, 'empty', 'night')
    await expect(page.getByTestId('nothing-here')).toContainText('No service on this night.')
    await expect(page.getByTestId('night-csv')).toHaveCount(0)
  })
})

test('all three screens hold at 390 px and at 1180 px, in both themes: no sideways scroll, 44 px targets', async () => {
  const { page, context } = owner
  for (const size of [PHONE, TABLET]) {
    await page.setViewportSize(size)
    for (const theme of ['light', 'dark']) {
      await context.addCookies([
        { name: 'restro_theme', value: theme, url: new URL(page.url()).origin },
      ])
      for (const view of ['sent', 'log', 'night']) {
        await open(page, 'flow', view)
        await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /^((?!dark).)*$/)
        await expect(page.getByTestId(`tonight-${view}`)).toBeVisible()
        const sideways = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        )
        expect(sideways, `${view} ${size.width} ${theme}`).toBe(false)
        const small = await page
          .locator(
            `[data-testid="tonight-${view}"] button, [data-testid="tonight-${view}"] a[href]`,
          )
          .evaluateAll((els) =>
            els
              .map((el) => {
                const box = el.getBoundingClientRect()
                return { text: (el.textContent ?? '').trim().slice(0, 30), h: box.height }
              })
              .filter((box) => box.h > 0 && box.h < 44),
          )
        expect(small, `${view} ${size.width} ${theme}`).toEqual([])
        await page.screenshot({
          path: `test-results/tonight/${view}-${size.width}-${theme}.png`,
          fullPage: false,
        })
      }
    }
  }
  await page.setViewportSize(TABLET)
  // On a phone the jump links lead to each section.
  await page.setViewportSize(PHONE)
  await open(page, 'flow', 'night')
  await expect(page.getByRole('navigation', { name: 'Jump to a section' })).toBeVisible()
  await page.setViewportSize(TABLET)
  await expect(page.getByRole('navigation', { name: 'Jump to a section' })).toBeHidden()
})

test('Tables and Tonight both say that card payments are stopped, and mark the table whose payment needs a look (#1290)', async () => {
  const { page } = owner
  // Table 1's payment was not charged and its items never came back to the bill; Table 5 had none.
  await open(page, 'cards-stopped')
  const flag = page.locator('[data-testid="pause-banner"][data-kind="paying"]')
  await expect(flag).toHaveCount(1)
  await expect(flag).toHaveAttribute('data-state', 'lost')
  const tile = (name: string) =>
    page.locator(`[data-testid="table-tile"][aria-label^="${name}"]:visible`)
  await expect(tile('Table 1').getByTestId('payment-look')).toHaveText('Card payment needs a look')
  await expect(tile('Table 5').getByTestId('payment-look')).toHaveCount(0)

  // Opened, it says what is true of the payment.
  await tile('Table 1').click()
  await expect(page.getByTestId('table-sheet').getByTestId('payment-look-line')).toContainText(
    'The card was not charged',
  )

  await page.goto(`${venueUrl(page)}/tables`)
  await expect(flag).toHaveCount(1)
  await expect(flag).toHaveAttribute('data-state', 'lost')
  await openTableFolds(page)
  // Tables 1 to 4 each have a payment that ended tonight and still waits; Tables 5 and 6 have none.
  const tables = page.locator('[data-table-id]')
  await expect(tables).toHaveCount(6)
  const marked = tables.filter({ has: page.getByTestId('payment-look') })
  await expect(marked).toHaveCount(4)
  await expect(marked.filter({ hasText: /Table [56]/ })).toHaveCount(0)
  await expect(marked.first().getByTestId('payment-look')).toHaveText('Card payment needs a look')

  // The next night starts without the stopped account.
  seed('night', 'empty')
  await page.reload()
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  await expect(flag).toHaveCount(0)
})
