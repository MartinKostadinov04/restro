import { expect, type Frame, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  ADMIN_EMAIL,
  INTEGRATION_OWNER_EMAIL,
  openSettingsList,
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_VENUE_NAME,
} from './support'

// D123: the manager's phone is a supported admin device, and a tappable control has a hit area of
// at least 44 x 44 px (Restro's own floor, docs/guides/operational-screens.md, Accessibility). This
// walks the Studio's Structure screen, the item sheet and the Publish dialog over it, the Design page
// with the guest template in its preview, Settings -> Integrations, Staff and Ordering, a venue's Menu
// languages (at 320 px, the narrowest phone), the QR links guide, and Venue › Reservations (the night's list, a reservation's sheet, Guests, and the spot
// pickers Change tables and Give a spot on the list a phone opens them on: S17 of the 11-18 screen
// sent order) on a 390 px phone, and Tonight on a phone and the bar tablet, and checks
// every control on them, so the floor cannot slip back unseen. A control may look smaller than 44 px
// if its hit area is extended around it (the `tap-area` utility in globals.css), so the check is
// not on the element's box: it asks the browser what is under the pointer at the edges of a
// 44 x 44 px square centred on the control. On a laptop (no touch) the item sheet and the Publish
// dialog are held to WCAG 2.5.8's 24 x 24 px the same way.
test.describe.configure({ mode: 'serial' })
test.setTimeout(120_000)

const FLOOR = 44
/** WCAG 2.5.8 (target size, minimum): a mouse target on a wide screen. */
const DESKTOP_FLOOR = 24
/** How far inside the square's corners the probe sits, so a control's rounded corner still counts. */
const CORNER_INSET = 8

interface Miss {
  readonly control: string
  readonly box: string
  readonly missed: readonly string[]
  /** What the first missed probe landed on instead. */
  readonly hitBy: string
}

/**
 * Every tappable control now on the page whose `floorPx` x `floorPx` square (44 px by default,
 * 24 px for a mouse on a laptop) is not all its own. Controls
 * drawn but out of reach (hidden, disabled-by-attribute inside inert parts) are skipped. A link
 * inside a sentence is skipped too (WCAG 2.5.8 exempts inline links).
 */
async function floorMisses(
  page: Page | Frame,
  scope?: string,
  floorPx: number = FLOOR,
): Promise<{ checked: number; misses: Miss[] }> {
  return (page as Frame).evaluate(
    ({ floor, inset, scopeSelector }) => {
      const root: ParentNode = scopeSelector
        ? (document.querySelector(scopeSelector) ?? document)
        : document
      const selector = [
        'button',
        'a[href]',
        'input:not([type=hidden])',
        'select',
        'textarea',
        'summary',
        '[role=tab]',
        '[role=checkbox]',
        '[role=switch]',
        '[role=combobox]',
        '[role=menuitem]',
        '[role=menuitemcheckbox]',
        '[role=menuitemradio]',
        '[role=option]',
        '[role=radio]',
        '[role=button]',
      ].join(',')

      const describe = (el: Element) => {
        const label =
          el.getAttribute('aria-label') ??
          el.getAttribute('data-testid') ??
          (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
        const role = el.getAttribute('role') ?? el.tagName.toLowerCase()
        return `${role} "${label}"`
      }
      const isInline = (el: Element) => {
        if (el.tagName !== 'A' && el.tagName !== 'BUTTON') return false
        const parent = el.parentElement
        if (!parent) return false
        const own = (el.textContent ?? '').trim()
        const all = (parent.textContent ?? '').trim()
        return all.length > own.length + 3 && getComputedStyle(parent).display !== 'flex'
      }

      const misses: { control: string; box: string; missed: string[]; hitBy: string }[] = []
      let checked = 0
      const seen = new Set<Element>()
      for (const el of Array.from(root.querySelectorAll(selector))) {
        if (seen.has(el)) continue
        seen.add(el)
        if (el.closest('[aria-hidden=true], [inert], [hidden]')) continue
        // A disabled control takes no taps (the pointer goes through it).
        if (el.matches(':disabled, [aria-disabled=true]')) continue
        const style = getComputedStyle(el)
        if (style.visibility === 'hidden' || style.display === 'none') continue
        // A visually hidden field behind a styled control (a checkbox's native twin).
        if (el instanceof HTMLInputElement && el.getAttribute('aria-hidden') === 'true') continue
        // The sr-only skip link and Next's dev overlay are not part of the screens.
        if (el.closest('nextjs-portal, [data-nextjs-toast]')) continue
        if (isInline(el)) continue
        // `instant`: the page may set smooth scrolling, and the probe needs the final position.
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        let rect = el.getBoundingClientRect()
        // A sideways strip of the guest template snaps each card to its start, so `nearest` can come
        // to rest with the control past the edge, where no guest ever taps it. It is measured where
        // the guest swipes it to. A control that runs off a page with nothing to scroll stays cut,
        // and still fails below.
        if (rect.left < 0 || rect.right > document.documentElement.clientWidth) {
          el.scrollIntoView({ block: 'center', inline: 'start', behavior: 'instant' })
          rect = el.getBoundingClientRect()
        }
        if (rect.width === 0 || rect.height === 0) continue
        // A visually hidden twin (a file input behind its button) takes no taps.
        if (rect.width <= 1 && rect.height <= 1) continue

        // The square: the control's centre, at least FLOOR on each side (a larger control keeps
        // its own box).
        const w = Math.max(rect.width, floor)
        const h = Math.max(rect.height, floor)
        const cx = rect.left + rect.width / 2
        const cy = rect.top + rect.height / 2
        const probes: [string, number, number][] = [
          ['top', cx, cy - h / 2 + 1],
          ['bottom', cx, cy + h / 2 - 1],
          ['left', cx - w / 2 + 1, cy],
          ['right', cx + w / 2 - 1, cy],
          ['top-left', cx - w / 2 + inset, cy - h / 2 + inset],
          ['top-right', cx + w / 2 - inset, cy - h / 2 + inset],
          ['bottom-left', cx - w / 2 + inset, cy + h / 2 - inset],
          ['bottom-right', cx + w / 2 - inset, cy + h / 2 - inset],
        ]
        checked += 1
        const missed: string[] = []
        let hitBy = ''
        for (const [where, x, y] of probes) {
          const hit = document.elementFromPoint(x, y)
          const label =
            el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el.labels : null
          const ok =
            hit !== null &&
            (el.contains(hit) ||
              // The label of a field is the field (a tap on it focuses or toggles it).
              (label !== null && Array.from(label).some((l) => l.contains(hit))))
          if (!ok) {
            missed.push(where)
            if (hitBy === '') hitBy = hit ? describe(hit) : 'nothing (outside the page)'
          }
        }
        rect = el.getBoundingClientRect()
        if (missed.length > 0) {
          misses.push({
            control: describe(el),
            box: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
            missed,
            hitBy,
          })
        }
      }
      return { checked, misses }
    },
    // The inset scales with the square, capped at CORNER_INSET: 8 px in a 44 px square (unchanged),
    // 4 px in a 24 px one. An 8 px inset there would leave only the middle 8 px of the square to
    // probe, and a 24 px control with rounded corners passes or fails on its centre alone; at 4 px
    // the probes still sit inside a rounded corner but test most of the square's edge.
    { floor: floorPx, inset: Math.min(CORNER_INSET, floorPx / 6), scopeSelector: scope ?? null },
  )
}

/**
 * Waits until every finite animation the page draws has finished (#190).
 *
 * Only the ones that are drawn. A template's items are `content-visibility: auto` and its photos fade
 * in (`.rm img`, 0.5 s): when the Design preview's frame changes size and an item leaves the frame's
 * view mid-fade, Chromium skips that item's rendering, the fade is never updated again, and its
 * `finished` never settles until the item is on screen again. A wait on it hung for ever (staging run
 * 48703784538). What is skipped is not painted and cannot be hit, so there is nothing to measure
 * there: the wait leaves out an animation whose target `checkVisibility` finds skipped. An item can
 * leave the view while the wait is under way, so the set is looked at again on every frame, not chosen
 * once: the wait ends on the first frame at which no drawn animation is still to finish. Two frames
 * first, so the skipped state is the one of the present layout (an item that has just left the view is
 * marked skipped on the next frame). No deadline: a drawn animation that never ends still fails the test.
 */
async function animationsDrawn(page: Page | Frame): Promise<void> {
  await (page as Frame).evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    // Still to finish and drawn: a finished animation stays listed while it fills, so it is left out.
    const pending = () =>
      document.getAnimations().filter((animation) => {
        if (animation.playState === 'finished' || animation.playState === 'idle') return false
        if (animation.effect?.getTiming().iterations === Number.POSITIVE_INFINITY) return false
        const target = (animation.effect as KeyframeEffect | null)?.target
        return (
          !(target instanceof Element) || target.checkVisibility({ contentVisibilityAuto: true })
        )
      })
    await frame()
    await frame()
    for (let now = pending(); now.length > 0; now = pending()) {
      // Whichever comes first: they all finish, or a frame passes and the set is looked at again.
      await Promise.race([
        Promise.all(now.map((animation) => animation.finished.catch(() => undefined))),
        frame(),
      ])
    }
  })
}

/** `atLeast`: how many controls the screen has, so a page that failed to draw cannot pass. */
async function expectFloor(
  page: Page | Frame,
  where: string,
  atLeast: number,
  scope?: string,
  floorPx: number = FLOOR,
) {
  // A menu opens with a zoom, and a box measured half-way is smaller than it will be.
  await animationsDrawn(page)
  const { checked, misses } = await floorMisses(page, scope, floorPx)
  expect(checked, `${where}: controls found`).toBeGreaterThanOrEqual(atLeast)
  expect(misses, `${where}: controls under ${floorPx} x ${floorPx} px`).toEqual([])
}

async function signIn(
  page: Page,
  email: string,
  lands = /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations))?$/,
) {
  // A person with one venue may land on it straight away.
  await signInAs(page, email, { lands })
}

const phone = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
} as const

/**
 * What makes the page scroll sideways, or null when nothing does: the innermost element that, taken
 * out of the page, lets the rest fit. Asked this way because the thing that sticks out can be a line
 * of text or a hit area drawn around a control, which no element's own box shows.
 */
async function sidewaysBy(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const root = document.documentElement
    const over = () => root.scrollWidth - root.clientWidth
    const px = over()
    if (px <= 0) return null
    const causes = (element: HTMLElement) => {
      const display = element.style.display
      element.style.display = 'none'
      const fits = over() <= 0
      element.style.display = display
      return fits
    }
    let found: HTMLElement = document.body
    for (;;) {
      const inner = [...found.children].find(
        (child): child is HTMLElement => child instanceof HTMLElement && causes(child),
      )
      if (!inner) break
      found = inner
    }
    return `${px} px: ${found.outerHTML.slice(0, 300)}`
  })
}

/** Signs in as the demo owner and opens the venue's composer. */
async function openComposer(page: Page) {
  await signIn(page, ADMIN_EMAIL)
  await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page.getByTestId('composer')).toBeVisible()
  await expect(page.getByTestId('section-picker')).toContainText('Коктейли')
}

/** Opens the first item's sheet, measures its controls (Details tab) and closes it. */
async function checkItemSheet(page: Page, floorPx: number = FLOOR) {
  await page.getByTestId('item-open').first().click()
  await expect(page.getByTestId('item-sheet-details')).toBeVisible()
  await expectFloor(page, 'item sheet', 5, '[data-testid="item-sheet"]', floorPx)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('item-sheet')).toHaveCount(0)
}

/**
 * Opens the Publish dialog and measures it, without publishing. With nothing to publish the button is
 * off, so one item is hidden first and shown again after, even when the measure fails: the draft
 * ends as it began, and the later tests of this serial file see the menu they expect.
 */
async function checkPublishDialog(page: Page, floorPx: number = FLOOR) {
  const button = page.getByTestId('publish-button')
  await expect(button).toBeVisible()
  let toggled: string | null = null
  if (await button.isDisabled()) {
    const row = page
      .getByTestId('item-row')
      .filter({ has: page.locator('[data-testid="item-visible"]:not([disabled])') })
      .first()
    toggled = await row.getAttribute('data-item-id')
    await row.getByTestId('item-visible').click()
    await expect(button).toBeEnabled()
  }
  const dialog = page.getByTestId('publish-confirm-dialog')
  try {
    const several = (await button.getAttribute('aria-haspopup')) === 'menu'
    await button.click()
    // Several menus: the button opens a list of them first (a disabled row carries data-disabled).
    if (several) {
      await page.locator('[data-testid="publish-menu-row"]:not([data-disabled])').first().click()
    }
    await expect(dialog).toBeVisible()
    await expectFloor(page, 'Publish dialog', 2, '[data-testid="publish-confirm-dialog"]', floorPx)
  } finally {
    // Close whatever is open (the dialog, or the menu list) before the row can be reached.
    if ((await dialog.count()) > 0 || (await page.getByRole('menu').count()) > 0) {
      await page.keyboard.press('Escape')
    }
    await expect(dialog).toHaveCount(0)
    if (toggled !== null) {
      // Show the item again, and wait until the switch says it is shown before the next test runs.
      const visible = page
        .locator(`[data-testid="item-row"][data-item-id="${toggled}"]`)
        .getByTestId('item-visible')
      await visible.click()
      await expect(visible).toBeChecked()
    }
  }
}

/** The Studio's Structure, what opens over it, and the Design page, on the screen's own controls. */
async function walkComposer(page: Page) {
  // The menu filters card is on Structure, under the menu.
  await expect(page.getByTestId('menu-filters-card')).toBeVisible()
  await expectFloor(page, 'Structure, top to bottom', 20)
  // The pickers and menus that open over the screen.
  await page.getByTestId('section-picker').click()
  await expectFloor(page, 'section picker open', 3)
  await page.keyboard.press('Escape')
  await page.getByTestId('item-menu').first().click()
  await expectFloor(page, 'item menu open', 3)
  await page.keyboard.press('Escape')
  // The row checkboxes and the selection bar they bring up.
  await page.getByTestId('item-row').first().getByRole('checkbox').click()
  // The bar covers the foot of the list while it is up (it is fixed), so only its own controls
  // are measured here; the rows were measured above.
  await expectFloor(page, 'one item selected', 2, '[data-testid="selection-bar"]')
  await page.getByTestId('clear-selection').click()
  // The item sheet and the Publish dialog, over Structure.
  await checkItemSheet(page)
  await checkPublishDialog(page)
  // The Design page, and the guest template in its preview. The template is measured once it is
  // mounted, in its own document at the frame's width (RR-87): the real screen, not the moment before.
  const venueId = /\/venues\/(vn_[0-9A-Za-z]+)/.exec(page.url())?.[1]
  await page.goto(`/venues/${venueId}/design`)
  await expect(page.getByTestId('design-panel')).toBeVisible()
  const element = page.getByTestId('design-preview-frame')
  const frame = await (await element.elementHandle())?.contentFrame()
  if (!frame) throw new Error('the preview has no frame')
  await expect(frame.locator('[data-face]').first()).toBeVisible()
  // Simple is four parts since D159 (Style, Colours and logo, Fonts, Layout), with the level switch,
  // the colour scheme and Back: eight at least.
  await expectFloor(page, 'the Design page', 8)
  await expectFloor(frame, 'the template in the preview', 3)
  // Advanced: the list of parts, then a part's option pictures (each tile is a radio).
  await page
    .getByRole('group', { name: /^(Level of detail|Ниво на детайлност)$/ })
    .getByRole('button')
    .nth(1)
    .click()
  await expect(page.getByTestId('design-part-list')).toBeVisible()
  await expectFloor(page, 'the list of parts', 14, '[data-testid="design-part-list"]')
  await page.getByTestId('design-part-items').click()
  await expect(page.getByTestId('design-advanced-panel')).toBeVisible()
  await expectFloor(page, 'the Items part', 10, '[data-testid="design-advanced-panel"]')
}

test('the Studio’s Structure and Design screens: every control has a 44 px hit area on a phone', async ({
  browser,
}) => {
  const context = await browser.newContext(phone)
  const page = await context.newPage()
  try {
    await openComposer(page)
    await walkComposer(page)
  } finally {
    await context.close().catch(() => undefined)
  }
})

// A bar tablet (768 to 1024 px wide, a touch screen) gets the same floor: it is keyed to a coarse
// pointer as well as to width (the `phone` variant in globals.css). 820 px keeps the section picker
// instead of the tree, which is drawn from 1024 px.
test('the same screens on a tablet-wide touch screen', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 820, height: 1180 },
    hasTouch: true,
  })
  const page = await context.newPage()
  try {
    expect(
      await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
      'the context reports a coarse pointer',
    ).toBe(true)
    await openComposer(page)
    await walkComposer(page)
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('Settings › Staff, Settings › Ordering and the QR links guide: a 44 px hit area on a phone (S18)', async ({
  browser,
}) => {
  const context = await browser.newContext(phone)
  const page = await context.newPage()
  try {
    await signIn(page, ADMIN_EMAIL)
    await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
    await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]+/)
    const venueId = /\/venues\/(vn_[0-9A-Za-z]+)/.exec(page.url())?.[1]
    // The screens' own controls; the header and its trail are measured with the navigation.
    await page.goto(`/venues/${venueId}/settings?section=staff`)
    await expect(page.getByTestId('staff-panel')).toBeVisible()
    await expectFloor(page, 'Settings › Staff', 3, '[data-testid="staff-panel"]')
    await page.goto(`/venues/${venueId}/ordering/settings?section=ordering`)
    await expect(page.getByTestId('ordering-panel')).toBeVisible()
    // The "For guests" card (#462) is part of the panel measured here.
    await expect(page.getByTestId('guest-features-card')).toBeVisible()
    await expectFloor(page, 'Settings › Ordering', 3, '[data-testid="ordering-panel"]')
    await page.goto(`/guides/qr-links?venue=${venueId}`)
    await expect(page.getByTestId('guide-back')).toBeVisible()
    await expectFloor(page, 'the QR links guide', 1, '[data-testid="guide-page"]')
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('Settings › Menu languages: a row holds at 320 px, each control with a 44 px hit area (D218)', async ({
  browser,
}) => {
  const context = await browser.newContext({ ...phone, viewport: { width: 320, height: 700 } })
  const page = await context.newPage()
  try {
    await signIn(page, ADMIN_EMAIL)
    await page.getByTestId('venue-card').first().getByRole('link', { name: 'Отвори' }).click()
    await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]+/)
    const venueId = /\/venues\/(vn_[0-9A-Za-z]+)/.exec(page.url())?.[1]
    await page.goto(`/venues/${venueId}/settings`)
    const card = page.getByTestId('languages-card')
    const add = card.getByRole('button', { name: 'Добави език' })
    await expect(add).toBeVisible()
    const italian = card.locator('[data-language="it_IT"]')
    if ((await italian.count()) > 0) {
      // A try that stopped half-way left it here: a second try starts where the first one did.
      await italian.getByRole('button', { name: 'Още за Италиански' }).click()
      await page.getByRole('menuitem', { name: 'Премахни' }).click()
      await expect(italian).toHaveCount(0)
      // Without the message about it, which would lie over the menu measured next.
      await page.reload()
      await expect(add).toBeVisible()
    }
    await expect(italian).toHaveCount(0)

    // Two taps add a language, off until somebody lets guests see it.
    await add.click()
    await expect(page.getByRole('menuitem', { name: 'Италиански' })).toBeVisible()
    await expectFloor(page, 'Menu languages, the languages to add', 5, '[role="menu"]')
    await page.getByRole('menuitem', { name: 'Италиански' }).click()
    await expect(italian).toContainText('Италиански · Добавен от вас')
    const guestsSee = italian.getByRole('switch', { name: 'Гостите виждат Италиански' })
    await expect(guestsSee).not.toBeChecked()

    // One more shows it, and it is still so when the page is read again.
    await guestsSee.click()
    await expect(page.getByText(/^Италиански е включен\./)).toBeVisible()
    await page.reload()
    await expect(guestsSee).toBeChecked()

    // The longest row a phone gets: nothing leaves the screen, nothing is under a thumb's size.
    expect(await sidewaysBy(page), 'sideways scroll at 320 px').toBeNull()
    await expectFloor(page, 'Menu languages', 4, '[data-testid="languages-card"]')

    // Removing takes the row and its "…" away: the keyboard goes to a control that is still there.
    await italian.getByRole('button', { name: 'Още за Италиански' }).click()
    await expect(page.getByRole('menuitem', { name: 'Премахни' })).toBeVisible()
    await expectFloor(page, 'Menu languages, the menu of a row', 1, '[role="menu"]')
    await page.getByRole('menuitem', { name: 'Премахни' }).click()
    await expect(italian).toHaveCount(0)
    await expect(add).toBeFocused()
    await expect(page.getByText(/^Италиански е премахнат\./)).toBeVisible()
  } finally {
    await context.close().catch(() => undefined)
  }
})

// A laptop with a mouse: no `tap-area`, so the drawn size is the target. WCAG 2.5.8 asks 24 px
// (the dialog's close button was 15 px, S21).
test('the item sheet and the Publish dialog: every control is at least 24 px on a laptop', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  try {
    expect(
      await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
      'the context reports a fine pointer',
    ).toBe(false)
    await openComposer(page)
    await checkItemSheet(page, DESKTOP_FLOOR)
    await checkPublishDialog(page, DESKTOP_FLOOR)
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('Settings -> Integrations: every control has a 44 px hit area on a phone', async ({
  browser,
}) => {
  const context = await browser.newContext(phone)
  const page = await context.newPage()
  try {
    await signIn(page, INTEGRATION_OWNER_EMAIL)
    await page.goto('/settings/integrations')
    await expect(page.getByTestId('integration-panel')).toBeVisible()

    // The shipped list: choose the system, give it a connection (the form), then the connection.
    const picker = page.getByTestId('systems-picker')
    const box = picker.getByRole('checkbox', { name: /barsy/ })
    if ((await box.getAttribute('aria-checked')) !== 'true') {
      await box.click()
      await page.getByRole('button', { name: 'Запази системите' }).click()
      // The save answers with a toast (#1045), which on a phone lies across the top of the screen,
      // the header's controls included, for its 8 seconds (one Toaster, top-right, app/layout.tsx;
      // the phone's bottom bar keeps the bottom). It has no control of its own and leaves by
      // itself: the screen is measured once it has gone, and a toast that stayed would fail here.
      const saved = page
        .locator('[data-sonner-toast]')
        .filter({ hasText: 'Системите са запазени.' })
      await expect(saved).toBeVisible()
      await expect(saved).toHaveCount(0, { timeout: 15_000 })
    }
    await expectFloor(page, 'integrations, system chosen', 5)
    if ((await page.getByTestId('instance').count()) === 0) {
      const form = page.getByTestId('add-instance-form')
      await form.getByLabel('Име').fill('barsy – 44 px')
      await form.getByLabel('Адрес на barsy').fill('https://touch-targets.barsy.test')
      await form.getByLabel('API потребител').fill('touch-api-user')
      await form.getByLabel('Парола').fill('touch-password-not-a-secret')
      await form.getByRole('button', { name: 'Запази и провери' }).click()
      await expect(page.getByTestId('instance').first()).toBeVisible()
    }
    await expectFloor(page, 'integrations, a connection', 10)
  } finally {
    await context.close()
  }
})

/** Tonight's fixture (scripts/seed-tonight-e2e.ts): the club, then a night. */
function seedTonight(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

/**
 * Tonight's four screens and what opens over them, each measured inside its own box: the venue's
 * header around them is another screen's. A busy night, so every kind of row and tile is drawn.
 */
async function walkTonight(page: Page, where: string) {
  seedTonight('seed')
  seedTonight('night', 'busy')
  await signIn(page, TONIGHT_OWNER_EMAIL, /\/venues(\/vn_[^/?]+\/(studio|tonight|reservations))?$/)
  const venue = /\/venues\/vn_[0-9A-Za-z]+/.exec(page.url())?.[0]
  if (venue === undefined) {
    await page.getByTestId('venue-card').first().getByRole('link').first().click()
    await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
  }
  const base = /\/venues\/vn_[0-9A-Za-z]+/.exec(page.url())?.[0] ?? ''
  await page.goto(`${base}/tonight`)
  const tonight = page.getByTestId('tonight')
  await expect(tonight).toBeVisible()
  await expectFloor(page, `${where}: Tonight`, 5, '[data-testid="tonight"]')
  // The sections: the tab bar from 1024 px (it sits outside each section's box), the switch below.
  const tabBar = page.getByTestId('tonight-section-tabs')
  if (await tabBar.isVisible()) {
    await expectFloor(page, `${where}: the section tabs`, 4, '[data-testid="tonight-section-tabs"]')
  } else {
    const box = await page.locator('[data-testid="tonight-section-switch"]:visible').boundingBox()
    expect(box, `${where}: the section switch is drawn`).not.toBeNull()
    expect(box?.height ?? 0, `${where}: the section switch's height`).toBeGreaterThanOrEqual(44)
    expect(box?.width ?? 0, `${where}: the section switch's width`).toBeGreaterThanOrEqual(44)
  }
  // On a phone one part shows at a time; Tables is the other one.
  const tables = tonight.getByRole('button', { name: 'Маси', exact: true })
  if (await tables.isVisible()) {
    await tables.click()
    await expectFloor(page, `${where}: Tonight, the tables`, 6, '[data-testid="tonight"]')
  }
  // The tables menu, and a table's sheet (a drawer on a phone).
  await page.getByRole('button', { name: 'Още действия' }).click()
  await expectFloor(page, `${where}: the tables menu`, 1, '[role="menu"]')
  await page.keyboard.press('Escape')
  await page.getByTestId('table-tile').first().click()
  await expect(page.getByTestId('table-sheet')).toBeVisible()
  await expectFloor(page, `${where}: a table's sheet`, 2, '[data-testid="table-sheet"]')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('table-sheet')).toHaveCount(0)
  for (const view of ['sent', 'log', 'night']) {
    await page.goto(`${base}/tonight?view=${view}`)
    await expect(page.getByTestId(`tonight-${view}`)).toBeVisible()
    await expectFloor(page, `${where}: Tonight, ${view}`, 2, `[data-testid="tonight-${view}"]`)
  }
}

// The phone's bottom bar (#464): each place and More hold the floor; the menu More opens too; the
// Studio's selection bar sits above the bar (K9); and what takes focus is not left under the bar
// (WCAG 2.4.11, focus not obscured). On a laptop there is no bar.
test('the bottom bar: a 44 px hit area, the selection bar above it, focus clear of it (#464)', async ({
  browser,
}) => {
  const context = await browser.newContext(phone)
  const page = await context.newPage()
  try {
    await openComposer(page)
    const bar = page.getByTestId('venue-bottom-bar')
    await expect(bar).toBeVisible()
    // Studio, More, and at least one place for a service screen of a module that is on.
    await expectFloor(page, 'the bottom bar', 2, '[data-testid="venue-bottom-bar"]')
    // More opens the side menu as a sheet (D217): every row of it holds the floor, "Settings"
    // open too. Their height is measured directly, as a column of links is no sentence.
    await page.getByTestId('venue-bar-more').click()
    const sheet = page.locator('[data-mobile="true"]')
    await openSettingsList(sheet)
    const rows = sheet.locator(
      '[data-sidebar="menu-button"]:visible, [data-sidebar="menu-sub-button"]:visible',
    )
    await expect(rows.first()).toBeVisible()
    // The sheet slides in: a row measured half-way is not where it will be.
    await animationsDrawn(page)
    for (const row of await rows.all()) {
      const box = await row.boundingBox()
      expect(box?.height ?? 0, 'a row of the menu').toBeGreaterThanOrEqual(FLOOR)
    }
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await expect(page.getByTestId('venue-bar-more')).toBeFocused()

    // The selection bar lifts above the bar, never over it.
    await page.getByTestId('item-row').first().getByRole('checkbox').click()
    const selection = await page.getByTestId('selection-bar').boundingBox()
    const barBox = await bar.boundingBox()
    if (selection === null || barBox === null) throw new Error('a bar is not drawn')
    expect(
      selection.y + selection.height,
      'selection bar ends above the bottom bar',
    ).toBeLessThanOrEqual(barBox.y)
    await page.getByTestId('clear-selection').click()

    // Nothing is left under the bar: the page ends with a spacer as tall as the bar, and what takes
    // focus is scrolled clear of it (`scroll-padding-bottom`, WCAG 2.4.11).
    const { spacer, padding } = await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight)
      const gap = document.querySelector('[data-venue-bottom-bar]')?.previousElementSibling
      return {
        spacer: gap?.getBoundingClientRect().height ?? 0,
        padding: Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom),
      }
    })
    expect(spacer, 'the spacer under the page').toBeGreaterThanOrEqual(barBox.height - 1)
    expect(padding, 'scroll padding keeps focus clear of the bar').toBeGreaterThanOrEqual(
      barBox.height - 1,
    )
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('the bottom bar is not drawn on a laptop (#464)', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  try {
    await openComposer(page)
    await expect(page.getByTestId('venue-bottom-bar')).toBeHidden()
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('Tonight: every control has a 44 px hit area on a phone', async ({ browser }) => {
  const context = await browser.newContext(phone)
  const page = await context.newPage()
  try {
    await walkTonight(page, '390 px')
  } finally {
    await context.close().catch(() => undefined)
  }
})

test('Tonight: every control has a 44 px hit area on the bar tablet', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
  })
  const page = await context.newPage()
  try {
    await walkTonight(page, '1180 px')
  } finally {
    await context.close().catch(() => undefined)
  }
})

// The screen review's 44 px rows for Reservations: the night's list (its row actions and "…"), a
// reservation's sheet, and Guests with a row's "…" open. Scoped to the tab itself: the venue's
// header and navigation are checked with their own screens. The night is written before the test,
// in its own hook: seeding it inside the test spent most of the test's two minutes.
test.describe('Venue › Reservations', () => {
  test.beforeAll(() => {
    test.setTimeout(240_000)
    const fixture = (...args: string[]) =>
      runScriptWith(
        { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
        './scripts/seed-tonight-e2e.ts',
        ...args,
      )
    fixture('seed')
    fixture('night', 'empty')
    fixture('book', 'book')
  })

  test('every control has a 44 px hit area on a phone', async ({ browser }) => {
    const context = await browser.newContext(phone)
    const page = await context.newPage()
    try {
      await signIn(page, TONIGHT_OWNER_EMAIL)
      if (!/\/venues\/vn_/.test(page.url())) {
        // On a phone the sidebar that names the venue is folded away: the list's card is the way
        // in, and its one link is «Отвори».
        await page
          .getByTestId('venue-card')
          .filter({ hasText: TONIGHT_VENUE_NAME })
          .getByRole('link', { name: 'Отвори' })
          .click()
        await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
      }
      const venueId = new URL(page.url()).pathname.split('/')[2] ?? ''

      await page.goto(`/venues/${venueId}/reservations`)
      const night = page.getByTestId('reservations-night')
      await expect(night.getByTestId('rv-row').first()).toBeVisible()
      await expectFloor(page, 'reservations, the night', 6, '[data-testid="reservations-night"]')

      // The fixture's night has rows with a "…" (Иванова's, still coming): it is there to check.
      const more = night.getByTestId('rv-row-more').first()
      await expect(more).toBeVisible()
      await more.click()
      await expectFloor(page, 'reservations, a row’s "…" open', 1, '[role="menu"]')
      await page.keyboard.press('Escape')
      await expect(page.getByRole('menu')).toHaveCount(0)

      // The row's own button opens the sheet; its centre may be one of the row's actions on a phone.
      await night.getByTestId('rv-row-open').first().click()
      const sheet = page.getByTestId('rv-sheet')
      await expect(sheet).toBeVisible()
      await expect(sheet).toHaveAttribute('aria-busy', 'false')
      await expectFloor(page, 'reservations, a reservation', 2, '[data-testid="rv-sheet"]')
      await page.keyboard.press('Escape')

      await page.goto(`/venues/${venueId}/reservations?view=guests`)
      const guests = page.getByTestId('reservations-guests')
      await expect(guests).toBeVisible()
      await expectFloor(page, 'reservations, guests', 2, '[data-testid="reservations-guests"]')
      // The fixture's bookings carry guest records, so Guests has rows with a "…".
      const guestMore = guests.getByTestId('rv-g-row-more').first()
      await expect(guestMore).toBeVisible()
      await guestMore.click()
      await expectFloor(page, 'reservations, a guest’s "…" open', 1, '[role="menu"]')
    } finally {
      await context.close()
    }
  })

  // The spot pickers a phone opens on their list (S17 of the 11-18 screen review): Change tables and
  // Give a spot, each row a 44 px target. On the night the hook wrote: Иванова booked on Маса 7.
  test('Change tables and Give a spot on the list have 44 px hit areas on a phone', async ({
    browser,
  }) => {
    const context = await browser.newContext(phone)
    const page = await context.newPage()
    try {
      await signIn(page, TONIGHT_OWNER_EMAIL)
      if (!/\/venues\/vn_/.test(page.url())) {
        await page
          .getByTestId('venue-card')
          .filter({ hasText: TONIGHT_VENUE_NAME })
          .getByRole('link', { name: 'Отвори' })
          .click()
        await expect(page).toHaveURL(/\/venues\/vn_[^/?]+/)
      }
      const venueId = new URL(page.url()).pathname.split('/')[2] ?? ''
      await page.goto(`/venues/${venueId}/reservations`)
      await expect(page.getByTestId('reservations-night')).toBeVisible()

      // Change tables opens on the named list on a phone; every row's checkbox is a 44 px target.
      await page
        .getByTestId('rv-row')
        .filter({ hasText: 'Иванова' })
        .first()
        .getByTestId('rv-row-open')
        .click()
      await page.getByTestId('rv-sheet').getByTestId('rv-sheet-change-tables').click()
      const changing = page.getByTestId('rv-ct-sheet')
      await expect(changing.getByTestId('rv-pick-list')).toBeVisible()
      await expectFloor(page, 'Change tables, the list', 8, '[data-testid="rv-ct-sheet"]')
      await changing.getByTestId('rv-ct-close').click()
      await expect(changing).toHaveCount(0)

      // Give a spot, from a party written onto the waiting list: each row is a 44 px button.
      await page.goto(`/venues/${venueId}/reservations`)
      await page.getByTestId('rv-wl-add').click()
      await page.getByTestId('rv-wl-name').fill('Чакаща 44')
      await page.getByTestId('rv-wl-phone').fill('+359 888 777 244')
      await page.getByTestId('rv-wl-guests').fill('2')
      await page.getByTestId('rv-wl-save').click()
      await expect(page.getByTestId('rv-waiting-note')).toBeVisible()
      await page
        .getByTestId('rv-row')
        .filter({ hasText: 'Чакаща 44' })
        .first()
        .getByTestId('rv-row-give')
        .click()
      await expect(page.getByTestId('rv-give').getByTestId('rv-pick-list')).toBeVisible()
      await expectFloor(page, 'Give a spot, the list', 8, '[data-testid="rv-give"]')
    } finally {
      await context.close()
    }
  })
})

// The Publish bar is on every venue screen, and its buttons share the floor with the rest (S11 of
// the 11-18 screen review, #488): "Open the guest page" was 37 px tall on a laptop because the bar
// drew its own wrapping class over the shared one. The boxes are measured as drawn, so a disabled
// button counts too, and the hit-area probe covers the rest of the bar.
test('the Publish bar: every button is at least 44 px tall on a laptop too (#488)', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } })
  const page = await context.newPage()
  try {
    expect(
      await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches),
      'the context reports a fine pointer',
    ).toBe(false)
    await openComposer(page)
    const bar = page.getByTestId('publish-bar')
    await expect(bar).toBeVisible()
    for (const id of ['guest-link', 'publish-button']) {
      const box = await bar.getByTestId(id).boundingBox()
      expect(box, `${id} is drawn`).not.toBeNull()
      expect(box?.height ?? 0, `${id} height`).toBeGreaterThanOrEqual(FLOOR)
    }
    await expectFloor(page, 'the Publish bar', 1, '[data-testid="publish-bar"]')
  } finally {
    await context.close().catch(() => undefined)
  }
})
