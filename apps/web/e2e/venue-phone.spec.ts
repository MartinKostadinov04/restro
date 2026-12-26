// A venue's page on a 390 px phone, on a production build (RR-79, RR-80, RR-85): large text never
// runs off the side; on Tonight the night's work comes first, so Publish is not offered to someone
// who can't publish and follows the work for someone who can; and a tablet signed in with an owner's
// account is not offered what would only answer "not allowed". The fixture is
// scripts/seed-tonight-e2e.ts. The admin is read in English.
import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  ADMIN_EMAIL,
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_WAITER_EMAIL,
} from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const PHONE = { width: 390, height: 844 }

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

async function signIn(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext({ viewport: PHONE })
  const page = await context.newPage()
  await signInAs(page, email, {
    lands: /\/venues\/vn_[^/?]+\/(studio|tonight|reservations)|\/venues$/,
  })
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  return page
}

/** The venue's own address, `/venues/<id>`, from a link to one of its screens (`Open`'s Studio). */
const venueOf = (href: string | null) => /^\/venues\/vn_[^/?#]+/.exec(href ?? '')?.[0] ?? ''

/** A bar still streaming in has a hidden copy for a moment: only what is on screen counts. */
function onScreen(page: Page, testId: string) {
  return page.getByTestId(testId).filter({ visible: true })
}

let waiter: Page
let owner: Page
/** The Tonight fixture's venue's own address, `/venues/<id>`. */
let venuePath: string

test.beforeAll(async ({ browser }) => {
  // Two scripts and two sign-ins take more than a hook's own 30 seconds on a busy machine.
  test.setTimeout(240_000)
  seed('seed')
  seed('night', 'empty')
  waiter = await signIn(browser, TONIGHT_WAITER_EMAIL)
  owner = await signIn(browser, TONIGHT_OWNER_EMAIL)
  await owner.goto('/venues')
  const href = await owner.getByRole('link', { name: 'Open' }).first().getAttribute('href')
  venuePath = venueOf(href)
})

test.afterAll(async () => {
  await waiter?.context().close()
  await owner?.context().close()
})

test('the header at 200% text stays inside a 390 px phone (RR-79)', async () => {
  await owner.goto(`${venuePath}/studio`)
  await expect(onScreen(owner, 'guest-link')).toBeVisible({ timeout: 30_000 })
  await owner.evaluate(() => {
    document.documentElement.style.fontSize = '200%'
  })
  // Once the page has settled at the new size there is no sideways scroll.
  await expect
    .poll(() =>
      owner.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBe(0)
  for (const testId of ['guest-link', 'publish-button']) {
    const box = await onScreen(owner, testId).boundingBox()
    expect(box, testId).not.toBeNull()
    expect((box?.x ?? 0) + (box?.width ?? 0), testId).toBeLessThanOrEqual(PHONE.width)
  }
  await owner.screenshot({ path: test.info().outputPath('rr-79-header-200-percent.png') })
})

test('on Tonight a waiter is not offered Publish at all (RR-80)', async () => {
  await waiter.goto(`${venuePath}/tonight`)
  await expect(onScreen(waiter, 'tonight')).toBeVisible({ timeout: 30_000 })
  await expect(waiter.getByTestId('publish-bar')).toHaveCount(0)
  await expect(waiter.getByTestId('publish-button')).toHaveCount(0)
  await expect(waiter.getByTestId('tonight-publish')).toHaveCount(0)
  await waiter.screenshot({ path: test.info().outputPath('rr-80-waiter-tonight.png') })
})

test('on Tonight an owner with nothing to press sees no greyed Publish (RR-80)', async () => {
  // The fixture's venue has no menu: everywhere else the bar says so with its buttons off.
  await owner.goto(`${venuePath}/tonight`)
  await expect(onScreen(owner, 'tonight')).toBeVisible({ timeout: 30_000 })
  await expect(owner.locator('[hidden][id*="S:"]')).toHaveCount(0)
  await expect(owner.getByTestId('publish-button')).toHaveCount(0)
  await expect(owner.getByTestId('guest-link')).toHaveCount(0)
  await expect(owner.getByTestId('tonight-publish')).toBeHidden()
  await owner.screenshot({
    path: test.info().outputPath('rr-80-owner-nothing-to-press.png'),
    fullPage: true,
  })
  // Elsewhere it still heads the page.
  await owner.goto(`${venuePath}/settings`)
  await expect(onScreen(owner, 'publish-button')).toBeVisible({ timeout: 30_000 })
  await expect(owner.getByTestId('tonight-publish')).toHaveCount(0)
})

test('on Tonight what an owner can press follows the night’s work (RR-80)', async ({ browser }) => {
  // The demo venue has a menu: published or not, there is a guest page or a Publish to press.
  const demo = await signIn(browser, ADMIN_EMAIL)
  await demo.goto('/venues')
  const open = demo.getByRole('link', { name: 'Open' }).first()
  await demo.goto(`${venueOf(await open.getAttribute('href'))}/tonight`)
  const work = onScreen(demo, 'tonight')
  await expect(work).toBeVisible({ timeout: 30_000 })
  const section = onScreen(demo, 'tonight-publish')
  await expect(section).toBeVisible({ timeout: 30_000 })
  await expect(section.getByRole('button').or(section.getByRole('link')).first()).toBeVisible()
  await expect(section.locator(':disabled')).toHaveCount(0)
  // The venue's own tab bar is gone (D161): Tonight's views are the page's only dropdown.
  await expect(demo.locator('[aria-label="Sections of Tonight"]:visible').first()).toContainText(
    'Actions and tables',
  )
  const workBox = await work.boundingBox()
  const sectionBox = await section.boundingBox()
  expect(sectionBox?.y ?? 0).toBeGreaterThanOrEqual((workBox?.y ?? 0) + (workBox?.height ?? 0))
  await demo.screenshot({
    path: test.info().outputPath('rr-80-owner-tonight.png'),
    fullPage: true,
  })
  await demo.context().close()
})

test('a tablet with an owner’s account is not offered what it would be refused (RR-85)', async ({
  browser,
}) => {
  const tablet = await signIn(browser, TONIGHT_OWNER_EMAIL)
  // The newest session of the account becomes a shared device, seeded directly: in the app only a
  // staff account does it, on Tonight ("Make this the bar tablet").
  seed('device', TONIGHT_OWNER_EMAIL)

  // The venues list is not a device's (#467): its own venue's first screen opens instead.
  await tablet.goto('/venues')
  await expect(tablet).toHaveURL(new RegExp(`${venuePath}/tonight$`), { timeout: 30_000 })
  await expect(tablet.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 })
  await expect(tablet.getByTestId('new-venue')).toHaveCount(0)
  // A shared device has no sidebar at all (D161, D122 §7): its name in the top bar opens the
  // language, the theme and Sign out, and nothing to navigate.
  await expect(tablet.locator('[data-sidebar="trigger"]')).toHaveCount(0)
  await expect(tablet.getByTestId('venue-nav-item')).toHaveCount(0)
  await expect(tablet.getByTestId('nav-settings-toggle')).toHaveCount(0)
  await tablet.getByTestId('device-menu').click()
  await expect(tablet.getByTestId('sign-out')).toBeVisible()
  await expect(tablet.getByTestId('venue-nav-new')).toHaveCount(0)
  await tablet.screenshot({ path: test.info().outputPath('rr-85-tablet-menu.png') })
  await tablet.keyboard.press('Escape')

  // The old links: the organisation's Settings and the venue's both land on Tonight, as its
  // Settings' own path does (#467: not left on a page with only Back).
  for (const address of ['?tab=settings', '/settings']) {
    await tablet.goto(`${venuePath}${address}`)
    await expect(tablet, address).toHaveURL(new RegExp(`${venuePath}/tonight$`))
  }
  await tablet.goto('/settings')
  await expect(tablet).toHaveURL(new RegExp(`${venuePath}/tonight$`), { timeout: 30_000 })
  // Tonight and the night's list are all it has (D141), a row of two even at 390 px: at the door
  // the tab a hostess needs is one tap, never behind a chooser.
  await expect(onScreen(tablet, 'tonight')).toBeVisible({ timeout: 30_000 })
  const deviceTabs = tablet.getByRole('tablist', { name: 'Switch tab' }).getByRole('tab')
  await expect(deviceTabs).toHaveText(['Tonight', 'Reservations'])
  await expect(tablet.getByRole('combobox', { name: 'Switch tab' })).toHaveCount(0)
  await expect(tablet.getByTestId('publish-button')).toHaveCount(0)
  await tablet.screenshot({ path: test.info().outputPath('rr-85-tablet-tonight.png') })

  // The owner's own phone is what it was.
  await owner.goto('/venues')
  await expect(onScreen(owner, 'new-venue')).toBeVisible({ timeout: 30_000 })
  await tablet.context().close()
})

test('Tonight and the Settings screens wrap at 200% text inside a 390 px phone (RR-79)', async () => {
  // A busy night, so the rows, their buttons and the phone's switch are all there to wrap.
  seed('night', 'busy')
  const screens = [
    ['Tonight', '/tonight', 'tonight'],
    ['the end of the night', '/tonight?view=night', 'tonight-night'],
    ['Settings › General', '/settings', 'settings-general'],
    // Asked for by name: the busy night opens no day, so the bare address opens Ordering (#1137).
    ['Settings › Hours', '/ordering/settings?section=hours', 'hours-panel'],
    ['Settings › Ordering', '/ordering/settings?section=ordering', 'ordering-panel'],
    ['Settings › Staff and roles', '/settings?section=staff', 'staff-panel'],
    ['Settings › Alerts', '/ordering/settings?section=alerts', 'alerts-panel'],
  ] as const
  for (const [name, screen, testId] of screens) {
    await owner.goto(`${venuePath}${screen}`)
    await expect(onScreen(owner, testId)).toBeVisible({ timeout: 30_000 })
    await owner.evaluate(() => {
      document.documentElement.style.fontSize = '200%'
    })
    await expect
      .poll(
        () =>
          owner.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        { message: `${name} at 200% text` },
      )
      .toBeLessThanOrEqual(0)
  }
})

test('a menu row on a 390 px phone puts its name and badge above its buttons (S1)', async ({
  browser,
}) => {
  // The Tonight fixture's venue has no menu; the demo venue has its live one, and its owner gets
  // the buttons the row stacks under its name.
  const demo = await signIn(browser, ADMIN_EMAIL)
  await demo.goto('/venues')
  const open = demo.getByRole('link', { name: 'Open' }).first()
  await demo.goto(`${venueOf(await open.getAttribute('href'))}/settings`)
  const rows = onScreen(demo, 'menu-row')
  await expect(rows.first()).toBeVisible({ timeout: 30_000 })
  await expect(rows.first().getByTestId('menu-rename')).toBeVisible()
  // The live menu's badge is there to be checked against the buttons.
  await expect(onScreen(demo, 'menu-live-badge').first()).toBeVisible()
  for (const row of await rows.all()) {
    const name = await row.locator('span').first().boundingBox()
    const actions = await row.getByTestId('menu-actions').boundingBox()
    expect(name).not.toBeNull()
    expect(actions).not.toBeNull()
    if (name === null || actions === null) continue
    // Stacked: the buttons start below the name and its badge, so nothing covers either.
    expect(actions.y).toBeGreaterThanOrEqual(name.y + name.height - 1)
    const badge = row.getByTestId('menu-live-badge')
    if ((await badge.count()) === 0) continue
    const box = await badge.boundingBox()
    if (box === null) continue
    for (const control of await row.getByTestId('menu-actions').locator('button, a').all()) {
      const other = await control.boundingBox()
      if (other === null) continue
      const overlaps =
        box.x < other.x + other.width &&
        other.x < box.x + box.width &&
        box.y < other.y + other.height &&
        other.y < box.y + box.height
      expect(overlaps, 'the Live badge and a button overlap').toBe(false)
    }
  }
  await demo.context().close()
})
