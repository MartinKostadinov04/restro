import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'

// The DJ's screen (#526) on a production build, the night of the Songs Club worked on a tablet and
// on a phone. It counts the taps of the ticket's Screen plan and fails when one grows, so a later
// change that adds a tap breaks the build:
//
//   mark a song played: 1                     refuse a song with a reason: 2 (the menu, the pick)
//   read a greeting out: 1                    mark played a request further down: 2 ("…", the item)
//   close the door: 1                         won't read a greeting: 2 (the menu, the pick)
//
// A tap is one trusted click on the page: a script on the page counts them, so a story is what the
// person pressed and not what a test chose to press. Each story starts the night again, and is
// read back from the database, so a screen that only looked as if it had written fails.
//
// Also here: a DJ account opens this screen and no other (no Tonight, so no bill), the door's button
// is not shown to a role without the ordering pause (never a disabled one), a waiter is sent to
// Tonight, a DJ whose venue has the module off is told so (#1265), a hundred and twenty requests fit
// a phone, the Bulgarian screen does not scroll sideways, and the switched-off banner reads in whole
// words on a phone and a small tablet (#1311). The admin is read in English unless a test says
// otherwise.
test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const OWNER = 'songs-owner@demo-club.test'
const DJ = 'songs-dj@demo-club.test'
const DJ_NO_DOOR = 'songs-dj-no-door@demo-club.test'
const WAITER = 'songs-waiter@demo-club.test'

const TABLET = { width: 1180, height: 820 }
const PHONE = { width: 390, height: 844 }

/** What each story of the Screen plan may cost: the count a change must not grow. */
const TAPS = {
  played: 1,
  notPlayed: 2,
  greetingRead: 1,
  greetingNotRead: 2,
  playedFurtherDown: 2,
  closeDoor: 1,
} as const

let venueId = ''

function night(scene: 'night' | 'many' | 'empty' | 'off' = 'night') {
  runScript('./scripts/e2e/songs-night.ts', scene)
}

interface Row {
  readonly title: string | null
  readonly status: string
  readonly reason: string | null
  readonly kind: string
  readonly greeting_text: string | null
  readonly attached_to_id: string | null
  readonly settled: boolean
}

/** The night's requests as the database holds them. */
function rowsOfNight(): Row[] {
  const printed =
    runScript('./scripts/e2e/songs-night.ts', 'read').trim().split('\n').at(-1) ?? '[]'
  return JSON.parse(printed) as Row[]
}
const rowOf = (title: string): Row => {
  const found = rowsOfNight().find((row) => row.title === title)
  if (found === undefined) throw new Error(`no request of ${title}`)
  return found
}
/** A greeting order's own row, found by its own words: it has no title of a song's (D203). */
const greetingOf = (words: string): Row => {
  const found = rowsOfNight().find((row) => row.greeting_text === words)
  if (found === undefined) throw new Error(`no greeting of ${words}`)
  return found
}

async function open(
  browser: Browser,
  email: string,
  viewport: { width: number; height: number } = TABLET,
  locale = 'en',
) {
  const context = await browser.newContext({ viewport })
  // Counts the person's own clicks (trusted events): a tap is what was pressed.
  await context.addInitScript(() => {
    const counter = { taps: 0 }
    Object.defineProperty(window, '__taps', { get: () => counter.taps, configurable: true })
    Object.defineProperty(window, '__resetTaps', {
      value: () => {
        counter.taps = 0
      },
      configurable: true,
    })
    addEventListener(
      'click',
      (event) => {
        if (event.isTrusted) counter.taps += 1
      },
      true,
    )
  })
  const page = await context.newPage()
  await signInAs(page, email, {
    lands: /\/venues(\/vn_[^/?]+\/(studio|tonight|songs(\/off)?))?(\?.*)?$/,
  })
  await context.addCookies([
    { name: 'NEXT_LOCALE', value: locale, url: new URL(page.url()).origin },
  ])
  return { context, page }
}

const songsPath = () => `/venues/${venueId}/songs`
const card = (page: Page, title: string) => page.getByTestId('set-card').filter({ hasText: title })
const greetingCard = (page: Page, words: string) =>
  page.getByTestId('greeting-card').filter({ hasText: words })
const toast = (page: Page, text: string) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

async function openScreen(page: Page) {
  await page.goto(songsPath())
  await expect(page.getByTestId('dj-screen')).toBeVisible()
  await page.evaluate(() => (window as unknown as { __resetTaps: () => void }).__resetTaps())
}

const taps = (page: Page) => page.evaluate(() => (window as unknown as { __taps: number }).__taps)

async function noSidewaysScroll(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
}

test.beforeAll(() => {
  const printed = runScript('./scripts/seed-songs-e2e.ts', 'seed').trim().split('\n').at(-1) ?? '{}'
  venueId = (JSON.parse(printed) as { venueId: string }).venueId
  expect(venueId).toMatch(/^vn_/)
})

test.describe('the owner works the night', () => {
  test('reads the night: the set, the greetings, the queue, and the door with its arithmetic', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    await expect(page.getByTestId('venue-screen-title')).toHaveText('Song requests')
    // The numbers sit on the control the DJ is about to tap, not in a tile of their own.
    await expect(page.getByTestId('door-meta')).toHaveText('9 waiting · 2 played tonight')
    await expect(page.getByTestId('door-toggle')).toHaveText('Close requests')
    // The provider's mark, once for the screen (D182 point 6), linked out, in no row.
    await expect(page.getByTestId('song-source-mark')).toHaveCount(1)
    await expect(page.getByTestId('song-source-mark')).toHaveAttribute('href', /^https:\/\//)
    await expect(page.locator('li img, [data-testid$="-card"] img')).toHaveCount(0)
    await expect(page.getByTestId('closed-banner')).toHaveCount(0)
    // The set has no order: its cards read in a neutral one, and none of them is placed.
    await expect(page.getByTestId('set-card')).toHaveCount(3)
    await expect(card(page, 'Set A')).toContainText('3 guests')
    await expect(card(page, 'Set A')).toContainText('From Ana')
    // The greeting orders are a tray of their own (D203): each with its own words, none in the set,
    // and no song's card carrying any.
    await expect(page.getByTestId('greeting-card')).toHaveCount(3)
    await expect(greetingCard(page, 'Hello to the table by the window')).toHaveCount(1)
    await expect(card(page, 'Set B').getByTestId('greeting-text')).toHaveCount(0)
    // The song a greeting asks to be read with is a note on the greeting's own card.
    await expect(
      greetingCard(page, 'For Maria, with love').getByTestId('greeting-with'),
    ).toContainText('Gift song')
    // The queue is read by place, and numbered.
    await expect(page.getByTestId('queue-row')).toHaveCount(6)
    await expect(page.getByTestId('queue-row').first()).toContainText('1')
    await expect(page.getByTestId('queue-row').first()).toContainText('Gift song')
    await noSidewaysScroll(page)
    await context.close()
  })

  test('marks a song played in one tap, and the Undo puts it back', async ({ browser }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    await card(page, 'Set A').getByTestId('card-played').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.played)
    await expect(toast(page, 'Marked played: Set A')).toBeVisible()
    await expect(card(page, 'Set A')).toHaveCount(0)
    expect(rowOf('Set A')).toMatchObject({ status: 'played', settled: true })
    // The Undo is on the toast: the card is back, nothing was captured, and nothing is played.
    await toast(page, 'Marked played: Set A').getByRole('button', { name: 'Undo' }).click()
    await expect(toast(page, 'Mark undone')).toBeVisible()
    expect(rowOf('Set A')).toMatchObject({ settled: false })
    await expect(page.getByTestId('door-meta')).toHaveText('9 waiting · 2 played tonight')
    await context.close()
  })

  test('refuses a song with a reason in two taps: the menu, then the pick', async ({ browser }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    await card(page, 'Set C').getByTestId('card-not-played').click()
    await page.getByTestId('reason-played_recently').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.notPlayed)
    await expect(toast(page, 'Marked as not played: Set C')).toBeVisible()
    await expect(card(page, 'Set C')).toHaveCount(0)
    expect(rowOf('Set C')).toMatchObject({
      status: 'not_played',
      reason: 'played_recently',
      settled: true,
    })
    await context.close()
  })

  // A greeting's own two marks (D203): the same taps as a song's, on the greeting's own card and
  // against the greeting's own id. The song it names is never marked with it.
  test('won’t read a greeting in two taps: the menu, then the reason', async ({ browser }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    const words = 'For Maria, with love'
    await greetingCard(page, words).getByTestId('card-not-played').click()
    await page.getByTestId('reason-not_my_set').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.greetingNotRead)
    await expect(greetingCard(page, words)).toHaveCount(0)
    expect(greetingOf(words)).toMatchObject({
      kind: 'greeting',
      status: 'not_played',
      reason: 'not_my_set',
      settled: true,
    })
    // The song it named is not marked and not refused with it: it waits in the queue where it was.
    expect(rowOf('Gift song')).toMatchObject({ status: 'waiting', settled: false })
    await expect(page.getByTestId('queue-row').filter({ hasText: 'Gift song' })).toHaveCount(1)
    await context.close()
  })

  test('reads a greeting out in one tap, and leaves the song it names alone', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    const words = 'For Maria, with love'
    await greetingCard(page, words).getByTestId('card-played').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.greetingRead)
    await expect(greetingCard(page, words)).toHaveCount(0)
    // Its own said-mark settles the greeting and nothing else (D203).
    expect(greetingOf(words)).toMatchObject({
      kind: 'greeting',
      status: 'played',
      settled: true,
    })
    expect(rowOf('Gift song')).toMatchObject({ status: 'waiting', settled: false })
    await expect(page.getByTestId('greeting-card')).toHaveCount(2)
    await context.close()
  })

  test('marks played a request further down the queue in two taps: "…", then the item', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    const row = page.getByTestId('queue-row').filter({ hasText: 'Queue 003' })
    await row.getByTestId('queue-menu').click()
    await page.getByTestId('queue-mark-played').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.playedFurtherDown)
    await expect(toast(page, 'Marked played: Queue 003')).toBeVisible()
    await expect(page.getByTestId('queue-row')).toHaveCount(5)
    expect(rowOf('Queue 003')).toMatchObject({ status: 'played', settled: true })
    await context.close()
  })

  test('closes the door in one tap, one banner says so, and the toast’s Undo opens it again', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    await page.getByTestId('door-toggle').click()
    expect(await taps(page)).toBeLessThanOrEqual(TAPS.closeDoor)
    await expect(toast(page, 'Requests are closed')).toBeVisible()
    await expect(page.getByTestId('closed-banner')).toBeVisible()
    await expect(page.getByTestId('door-toggle')).toHaveText('Open requests')
    // The numbers stay on the control, so closing was informed and opening is too.
    await expect(page.getByTestId('door-meta')).toHaveText('9 waiting · 2 played tonight')
    await toast(page, 'Requests are closed').getByRole('button', { name: 'Undo' }).click()
    await expect(page.getByTestId('closed-banner')).toHaveCount(0)
    await expect(page.getByTestId('door-toggle')).toHaveText('Close requests')
    await context.close()
  })

  test('is reached from Tonight, and by a phone’s bottom bar after Tonight', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER)
    await page.goto(`/venues/${venueId}/tonight`)
    // No bar on a desktop: the link is the way in (#717).
    await expect(page.getByTestId('tonight-songs-link')).toBeVisible()
    await page.getByTestId('tonight-songs-link').click()
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/songs$`))
    await context.close()

    const phone = await open(browser, OWNER, PHONE)
    await phone.page.goto(`/venues/${venueId}/tonight`)
    const bar = phone.page.getByTestId('venue-bottom-bar')
    await expect(bar).toBeVisible()
    // The bar offers the requests, so the link would repeat it (#717).
    await expect(phone.page.getByTestId('tonight-songs-link')).toBeHidden()
    const names = (await bar.locator('a').allInnerTexts()).map((text) => text.trim())
    expect(names.indexOf('DJ')).toBe(names.indexOf('Tonight') + 1)
    await bar.getByRole('link', { name: 'DJ', exact: true }).click()
    await expect(phone.page.getByTestId('dj-screen')).toBeVisible()
    await noSidewaysScroll(phone.page)
    await phone.context.close()
  })
})

test.describe('who opens it, and what they are shown', () => {
  test('a DJ account opens this screen and no other, so it never reads a bill', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, DJ)
    // Signed in, it lands on the booth.
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/songs$`))
    await expect(page.getByTestId('dj-screen')).toBeVisible()
    await expect(page.getByTestId('door-toggle')).toBeVisible()
    for (const other of ['tonight', 'studio', 'tables', 'settings']) {
      await page.goto(`/venues/${venueId}/${other}`)
      await expect(page, other).toHaveURL(new RegExp(`/venues/${venueId}/songs$`))
    }
    await context.close()
  })

  test('a role without the ordering pause reads the door and is shown no button for it', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, DJ_NO_DOOR)
    await openScreen(page)
    await expect(page.getByTestId('door-meta')).toHaveText('9 waiting · 2 played tonight')
    // No control, not a disabled one.
    await expect(page.getByTestId('door-toggle')).toHaveCount(0)
    await expect(page.getByTestId('set-card')).toHaveCount(3)
    await context.close()
  })

  test('a waiter, whose role holds no song right, is sent to Tonight', async ({ browser }) => {
    night()
    const { context, page } = await open(browser, WAITER)
    await page.goto(songsPath())
    await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/tonight$`))
    await expect(page.getByTestId('dj-screen')).toHaveCount(0)
    await expect(page.getByTestId('tonight-songs-link')).toHaveCount(0)
    await context.close()
  })

  test('a DJ is told song requests are off, and reads the queue once they are on (#1265)', async ({
    browser,
  }) => {
    night()
    const owner = await open(browser, OWNER)
    await owner.page.goto(`/venues/${venueId}/settings?section=general`)
    const songRequests = owner.page
      .getByTestId('modules-card')
      .locator('[data-module="song_requests"]')
      .getByRole('switch')
    await expect(songRequests).toBeChecked()
    await songRequests.click()
    await expect(toast(owner.page, 'Song requests is off.')).toBeVisible()

    // Signed in, the DJ lands on the page that says so, whichever screen they ask for.
    const dj = await open(browser, DJ, PHONE)
    const offPage = new RegExp(`/venues/${venueId}/songs/off$`)
    for (const address of ['', '/songs', '/tonight']) {
      await dj.page.goto(`/venues/${venueId}${address}`)
      await expect(dj.page, address).toHaveURL(offPage)
    }
    const says = dj.page.getByTestId('songs-off')
    await expect(says.getByRole('heading', { level: 1 })).toHaveText(
      'Song requests are off at this venue',
    )
    await expect(says).toContainText(
      "Ask the organisation's owner. If the venue has access to song requests, the owner can switch them on.",
    )
    const checkAgain = says.getByRole('link', { name: 'Check again' })
    await expect(checkAgain).toBeInViewport()
    await noSidewaysScroll(dj.page)
    // Still off: the button leads back to the same page.
    const loaded = dj.page.waitForEvent('load')
    await checkAgain.click()
    await loaded
    await expect(dj.page).toHaveURL(offPage)
    await expect(says).toBeVisible()

    await songRequests.click()
    await expect(toast(owner.page, 'Song requests is on.')).toBeVisible()
    await checkAgain.click()
    await expect(dj.page).toHaveURL(new RegExp(`/venues/${venueId}/songs$`))
    await expect(dj.page.getByTestId('dj-screen')).toBeVisible()
    await dj.context.close()
    await owner.context.close()
  })
})

test.describe('the states of the screen', () => {
  test('with no request yet it says what this is, and the closed door has its one banner', async ({
    browser,
  }) => {
    night('empty')
    const { context, page } = await open(browser, OWNER)
    await openScreen(page)
    await expect(page.getByTestId('dj-empty')).toContainText('No requests yet')
    await expect(page.getByTestId('song-source-mark')).toHaveCount(0)
    await expect(page.getByTestId('closed-banner')).toHaveCount(1)
    await expect(page.getByTestId('door-toggle')).toHaveText('Open requests')
    await expect(page.getByTestId('door-meta')).toHaveText('0 waiting · 0 played tonight')
    await context.close()
  })

  test('switched off, the banner’s sentence reads in whole words, its link below or beside it (#1311)', async ({
    browser,
  }) => {
    night('off')
    for (const locale of ['bg', 'en']) {
      const { context, page } = await open(browser, OWNER, PHONE, locale)
      for (const width of [PHONE.width, 768]) {
        await page.setViewportSize({ width, height: PHONE.height })
        await openScreen(page)
        const banner = page.getByTestId('closed-banner')
        await expect(banner.getByRole('link')).toBeVisible()
        const sentence = await banner.locator('p').evaluate((p) => {
          const text = p.firstChild as Text
          // A word drawn on two lines has a box on each.
          const broken = [...text.data.matchAll(/\S+/g)].filter(({ 0: word, index }) => {
            const range = document.createRange()
            range.setStart(text, index)
            range.setEnd(text, index + word.length)
            return new Set([...range.getClientRects()].map((box) => box.top)).size > 1
          })
          return { broken: broken.map(([word]) => word), width: p.clientWidth }
        })
        const at = `${locale} at ${width} px`
        expect.soft(sentence.broken, at).toEqual([])
        expect.soft(sentence.width, at).toBeGreaterThanOrEqual(190)
        expect.soft((await banner.boundingBox())?.height, at).toBeLessThan(300)
        await noSidewaysScroll(page)
      }
      await context.close()
    }
  })

  test('a hundred and twenty waiting fit a phone: a hundred rows, and the line that says so', async ({
    browser,
  }) => {
    night('many')
    const { context, page } = await open(browser, OWNER, PHONE)
    await openScreen(page)
    await expect(page.getByTestId('queue-row')).toHaveCount(100)
    await expect(page.getByTestId('queue-more')).toBeVisible()
    await noSidewaysScroll(page)
    await context.close()
  })

  test('the Bulgarian screen does not scroll sideways at 390 px, reasons and greetings included', async ({
    browser,
  }) => {
    night()
    const { context, page } = await open(browser, OWNER, PHONE, 'bg')
    await openScreen(page)
    await noSidewaysScroll(page)
    await card(page, 'Set A').getByTestId('card-not-played').click()
    await expect(page.getByTestId('reason-not_my_set')).toBeVisible()
    await noSidewaysScroll(page)
    await page.keyboard.press('Escape')
    await context.close()
  })
})

// #885, #790: the module's group in the desktop sidebar, and its Settings label, which is the
// longest of the four ("Настройки на заявките за песни", thirty characters). #790 settled that the
// visible label is the full name, so it wraps to a second line rather than being cut: this reads
// the drawn box in both languages and fails on a clip or sideways scroll.
//
// The sidebar button's own rule gives its last span `overflow: hidden` with `text-overflow:
// ellipsis`, and `venue-nav.tsx` leaves both and overrides `white-space` instead. So the ellipsis
// is never reached: with `white-space: normal` the words wrap before anything overflows, and the
// button grows (`h-auto min-h-8`). That is what this reads — `nowrap` false and nothing cut —
// rather than the ellipsis property, which is set on every sidebar label and says nothing on its own.
test.describe('the sidebar’s Song requests group (#885)', () => {
  /** The drawn label: its words, whether anything is cut off, and how many lines it takes. */
  const labelBox = (page: Page, key: string) =>
    page.locator(`[data-nav="${key}"] > span`).evaluate((span) => {
      const style = getComputedStyle(span)
      const lineHeight = Number.parseFloat(style.lineHeight)
      const button = span.parentElement as HTMLElement
      return {
        text: (span.textContent ?? '').trim(),
        cutSideways: span.scrollWidth > span.clientWidth + 1,
        cutDown: span.scrollHeight > span.clientHeight + 1,
        // The button holding it grows with the label instead of cutting it off.
        buttonCutDown: button.scrollHeight > button.clientHeight + 1,
        nowrap: style.whiteSpace === 'nowrap' || style.whiteSpace === 'pre',
        lines: Math.round(span.getBoundingClientRect().height / lineHeight),
      }
    })

  for (const [locale, group, dj, settings] of [
    ['en', 'Song requests', 'DJ', 'Song request settings'],
    ['bg', 'Заявки за песни', 'Диджей', 'Настройки на заявките за песни'],
  ] as const) {
    test(`in ${locale}: the group, the DJ’s screen and its Settings, the label whole`, async ({
      browser,
    }) => {
      night()
      const { context, page } = await open(browser, OWNER, TABLET, locale)
      await page.goto(songsPath())
      await expect(page.getByTestId('dj-screen')).toBeVisible()
      // The group is drawn because the venue has the module on (D155), with both entries.
      await expect(
        page.locator('[data-sidebar="group-label"]').filter({ hasText: group }),
      ).toHaveCount(1)
      await expect(page.locator('[data-nav="songs"]')).toHaveAttribute('aria-current', 'page')
      await expect(page.locator('[data-nav="settings-songs"]')).toHaveAttribute(
        'href',
        `/venues/${venueId}/songs/settings`,
      )
      const whole = { cutSideways: false, cutDown: false, buttonCutDown: false, nowrap: false }
      const queue = await labelBox(page, 'songs')
      expect({ ...queue, lines: undefined }).toEqual({ ...whole, text: dj, lines: undefined })
      expect(queue.lines).toBe(1)
      // The long one: every word of it there and nothing cut off. How many lines it takes is the
      // font's business (one or two, #790); being whole is this test's.
      const label = await labelBox(page, 'settings-songs')
      expect({ ...label, lines: undefined }).toEqual({ ...whole, text: settings, lines: undefined })
      expect(label.lines).toBeGreaterThanOrEqual(1)
      expect(label.lines).toBeLessThanOrEqual(2)
      await noSidewaysScroll(page)
      // And it opens the module's Settings, on its one section.
      await page.locator('[data-nav="settings-songs"]').click()
      await expect(page).toHaveURL(new RegExp(`/venues/${venueId}/songs/settings$`))
      await expect(page.getByRole('heading', { name: settings, level: 1 })).toBeVisible()
      await expect(page.locator('[data-nav="settings-songs"]')).toHaveAttribute(
        'aria-current',
        'page',
      )
      await context.close()
    })
  }
})
