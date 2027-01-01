// A price that changed before the order goes in (D222, #1478), on a phone, on a production build,
// against the simulated POS (never a real one): a guest on Demo Bar's table 1 has a Negroni in the
// order when the POS's price goes up. The venue has not published since, so the page still shows the
// old price. Send asks first:
//
//   - confirmed, the order goes in and ends Added;
//   - removed, the item leaves the order and the POS never hears of it.
//
// And where only the POS has the new price (#1482), on a simulated POS that says what an item costs
// now: Send is accepted, the worker asks the POS, nothing goes in, and the same popup asks.
//
// All run on the renderer in both Styles (guest-faces.ts). Table 1 is open with a waiter's bill
// (on the pilot's profile only a waiter opens a POS bill). The fixture is
// scripts/seed-price-changed-e2e.ts, with an organisation of its own, so its Sends do not count
// against guest-send.spec.ts's pace. Cloudflare's Turnstile script is stubbed in the page; the server
// checks its token with Cloudflare's published test secret (playwright.config.ts).
import { type BrowserContext, devices, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { faceRoot, ORDER_STYLES, type OrderStyle, showOrder } from './guest-faces'

test.use({ ...devices['Pixel 7'] })

const SIM = `127.0.0.1:${Number(process.env.E2E_PORT ?? 3100) + 3}`
/** The simulator's table 1 and the Negroni (Demo Bar's first item). */
const POS_TABLE = '30001'
const NEGRONI = '2001'

const SETTLED = { timeout: 60_000 }

/** Loads a night of the simulator on which table 1 is open with a waiter's bill. */
async function openTable(name = 'busy-friday'): Promise<void> {
  const response = await fetch(`http://${SIM}/control/api/scenario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  expect(response.ok).toBe(true)
}

/** How many of table 1's POS rows are the Negroni: the waiter's bill has none. */
async function negronisOnTable(): Promise<number> {
  const response = await fetch(`http://${SIM}/control/api/state`)
  const state = (await response.json()) as {
    tables: { id: string; bills: { rows: { article: string }[] }[] }[]
  }
  const table = state.tables.find((one) => one.id === POS_TABLE)
  const rows = (table?.bills ?? []).flatMap((bill) => bill.rows)
  expect(rows.length).toBeGreaterThan(0)
  return rows.filter((row) => row.article === NEGRONI).length
}

/** Runs a step of the fixture's script and returns the line it printed. */
function fixture<T>(event: string, ...args: string[]): T {
  const output = runScript('./scripts/seed-price-changed-e2e.ts', ...args)
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => candidate.includes(event))
  if (!line) throw new Error(`the fixture printed no ${event}:\n${output}`)
  return JSON.parse(line) as T
}

const seed = (style: OrderStyle, ...scenario: string[]) =>
  fixture<{ path: string; code: string }>('seed_price_e2e_done', 'seed', SIM, style, ...scenario)
/** The POS's own new price, which Restro has not read. */
async function setPosPrice(priceMinor: number): Promise<void> {
  const response = await fetch(`http://${SIM}/control/api/waiter/price`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ article: NEGRONI, priceMinor }),
  })
  expect(response.ok).toBe(true)
}
/** The POS's new price, read by Restro and not published. */
const raisePrice = () =>
  fixture<{ oldMinor: number; newMinor: number }>('raise_price_e2e_done', 'raise')

/** An amount's digits as the page writes them, whatever the currency mark around them. */
const digits = (minor: number) =>
  `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`

/** Cloudflare's script, stubbed: every widget answers at once with Cloudflare's dummy token. */
const TURNSTILE_STUB = `window.turnstile = {
  render(_container, options) { window.__turnstileOptions = options; return 'w1' },
  execute() { window.__turnstileOptions.callback('XXXX.DUMMY.TOKEN.XXXX') },
  remove() {},
}`

const line = (page: Page) => page.locator('[data-order-line]')
const popup = (page: Page) => page.locator('[data-price-check]')
const sentOrder = (page: Page) => page.locator('[data-sent-order]')

/** A phone on table 1 with the table's order on screen. */
async function phoneAtTable(page: Page, menu: { path: string; code: string }): Promise<void> {
  await page.route('https://challenges.cloudflare.com/turnstile/**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: TURNSTILE_STUB }),
  )
  await page.goto(`${menu.path}?lang=en#t=${menu.code}`)
  await expect(faceRoot(page)).toBeVisible()
}

/** The guest's phone, with a Negroni in the table's order, as the POS's price goes up. */
async function askedAboutThePrice(
  page: Page,
  style: OrderStyle,
): Promise<{ path: string; code: string }> {
  await openTable()
  const menu = seed(style)
  await phoneAtTable(page, menu)
  await page.locator('[data-slot="item.add"]').first().click()
  await showOrder(page)
  await expect(line(page)).toHaveCount(1, { timeout: 20_000 })
  await expect(line(page).first()).not.toHaveAttribute('data-pending', '', { timeout: 20_000 })

  const { oldMinor, newMinor } = raisePrice()
  await expect(line(page).first()).toContainText(digits(oldMinor))

  await page.locator('[data-send]').click()
  await expect(popup(page)).toBeVisible({ timeout: 20_000 })
  await expect(popup(page)).toContainText('A price has changed')
  await expect(popup(page).locator('[data-price-changed]')).toHaveCount(1)
  await expect(popup(page)).toContainText(digits(oldMinor))
  await expect(popup(page)).toContainText(digits(newMinor))
  // Asked, not sent: the item is still in the order, at the new price.
  await expect(sentOrder(page)).toHaveCount(0)
  await expect(line(page).first()).toContainText(digits(newMinor))
  expect(await negronisOnTable()).toBe(0)
  return menu
}

for (const style of ORDER_STYLES) {
  test.describe(`in ${style}`, () => {
    test('a changed price the guest confirms: the order goes in once', async ({
      page,
      browser,
    }) => {
      test.setTimeout(120_000)
      const menu = await askedAboutThePrice(page, style)

      // Another phone at the table sees the same order and is not asked.
      const other: BrowserContext = await browser.newContext({ ...devices['Pixel 7'] })
      try {
        const friend = await other.newPage()
        await phoneAtTable(friend, menu)
        await showOrder(friend)
        await expect(line(friend)).toHaveCount(1, { timeout: 20_000 })
        await expect(popup(friend)).toHaveCount(0)

        await popup(page).getByRole('button', { name: 'Send at the new price' }).click()
        await expect(sentOrder(page)).toHaveCount(1, { timeout: 20_000 })
        await expect(popup(page)).toHaveCount(0)
        await expect(line(page)).toHaveCount(0)
        await expect(sentOrder(page)).toHaveAttribute('data-sent-state', 'added', SETTLED)
        expect(await negronisOnTable()).toBe(1)
        await expect(popup(friend)).toHaveCount(0)
      } finally {
        await other.close()
      }
    })

    test('a changed price the guest turns down: the item leaves the order, nothing is sent', async ({
      page,
    }) => {
      test.setTimeout(120_000)
      await askedAboutThePrice(page, style)

      await popup(page)
        .getByRole('button', { name: /^Remove: / })
        .click()
      await expect(popup(page)).toHaveCount(0)
      await expect(line(page)).toHaveCount(0, { timeout: 20_000 })
      await expect(sentOrder(page)).toHaveCount(0)
      expect(await negronisOnTable()).toBe(0)
    })

    test('a price only the POS has changed: nothing goes in until the guest confirms it', async ({
      page,
    }) => {
      test.setTimeout(120_000)
      await openTable('current-prices')
      await phoneAtTable(page, seed(style, 'current-prices'))
      await page.locator('[data-slot="item.add"]').first().click()
      await showOrder(page)
      await expect(line(page)).toHaveCount(1, { timeout: 20_000 })
      await expect(line(page).first()).not.toHaveAttribute('data-pending', '', { timeout: 20_000 })
      await setPosPrice(1234)

      await page.locator('[data-send]').click()
      await expect(popup(page)).toBeVisible(SETTLED)
      await expect(popup(page).locator('[data-price-changed]')).toHaveCount(1)
      await expect(popup(page)).toContainText(digits(1234))
      await expect(line(page)).toHaveCount(1)
      expect(await negronisOnTable()).toBe(0)

      // Confirmed once, it is not asked about again: the order goes in, once.
      await popup(page).getByRole('button', { name: 'Send at the new price' }).click()
      await expect(page.locator('[data-sent-state="added"]')).toHaveCount(1, SETTLED)
      await expect(popup(page)).toHaveCount(0)
      expect(await negronisOnTable()).toBe(1)
    })
  })
}
