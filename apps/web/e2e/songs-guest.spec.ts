import { devices, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'

// The guest's song flow (#524; D162, D163, D165, D170, D182), on a production build, on a 390 px
// phone: Songs Guest Club (scripts/seed-songs-guest-e2e.ts, scripts/e2e/songs-guest.ts). A guest at
// the venue's song address searches, picks, gives a name and a greeting, finishes the card step
// against the simulated provider (whose bank accepts the card as the hold is made, see the worker's
// settings in playwright.config.ts), and is shown his place.
//
// What it holds, beside the walk:
//   - the provider's mark, its link and its terms' link stand with the results (D182 point 6);
//   - the hold wording is on the screen where he decides and on the waiting screen, and in the
//     release message once he takes the request back;
//   - nothing on any screen of the walk is a time estimate (rows 1.11, 1.14);
//   - the request carries no table: the song tables have no column for one, and the payment the
//     request opened names no table and no sitting (D170, row 1.8);
//   - a refresh keeps his request (D121's session, D165), with no account;
//   - a closed door shows no search.
//
// Not walked here, and said so: the menu's own link to this page. The menu's navigation has no slot
// for a venue-level link that is not a menu (the ticket's stop-and-ask, raised with the Menu design
// lead), so the walk starts at the venue-level address, which the ticket also makes (row 1.24).
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const PORT = Number(process.env.E2E_PORT ?? 3100)
const SIM = `127.0.0.1:${PORT + 3}`

let path = ''

function lastLine<T>(output: string, event: string): T {
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => candidate.includes(event))
  if (!line) throw new Error(`the seed printed no ${event}:\n${output}`)
  return JSON.parse(line) as T
}

interface Read {
  readonly requests: readonly {
    readonly title: string
    readonly status: string
    readonly greeting_text: string | null
    readonly greeting_state: string | null
    readonly guest_name: string | null
    readonly amount_minor: number
  }[]
  readonly payments: readonly {
    readonly state: string
    readonly table_id: string | null
    readonly sitting_id: string | null
    readonly amount_minor: number
  }[]
  readonly columns: readonly string[]
}

const read = (): Read => {
  const printed =
    runScript('./scripts/e2e/songs-guest.ts', 'read').trim().split('\n').at(-1) ?? '{}'
  return JSON.parse(printed) as Read
}

/** Anything that reads as a number of minutes, seconds or hours (a time promise). */
const DURATION = /\d+\s*(min|мин|sec|сек|hour|час)/i
const PROMISE = /\b(about|around|approx|roughly|eta|soon|shortly)\b|около|приблизително|скоро|~|≈/i

/** The page's text without the hold wording, whose "minutes" are the venue's release rule. */
async function textOutsideTheHoldWording(page: Page): Promise<string> {
  return page.evaluate(() => {
    const copy = document.body.cloneNode(true) as HTMLElement
    for (const node of copy.querySelectorAll(
      '[data-testid="hold-rule"], [data-testid="hold-released"]',
    )) {
      node.remove()
    }
    return copy.innerText
  })
}

async function expectNoTimeEstimate(page: Page): Promise<void> {
  const text = await textOutsideTheHoldWording(page)
  expect(text).not.toMatch(DURATION)
  expect(text).not.toMatch(PROMISE)
}

test.beforeAll(() => {
  path = lastLine<{ path: string }>(
    runScript('./scripts/seed-songs-guest-e2e.ts', 'seed', SIM),
    'seed_songs_guest_e2e_done',
  ).path
  runScript('./scripts/e2e/songs-guest.ts', 'night')
})

test('a guest searches, picks, names himself, adds a greeting, finishes the card and sees his place', async ({
  page,
}) => {
  await page.goto(`${path}?lang=en`)
  const search = page.getByRole('searchbox')
  await expect(search).toBeVisible()

  // Three letters: the results, one tap to choose, and the provider's mark beside them.
  await search.fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await expect(results.getByRole('listitem')).toHaveCount(2)
  const source = page.getByTestId('song-source')
  await expect(source).toBeVisible()
  await expect(source.getByTestId('song-source-mark')).toHaveAttribute('href', /^https:\/\//)
  await expect(source.getByTestId('song-source-mark').locator('img')).toBeVisible()
  await expect(source.getByTestId('song-source-terms')).toHaveAttribute('href', /terms/)
  await expectNoTimeEstimate(page)

  await results.getByRole('button', { name: /Midnight Drive/ }).click()

  // The decision: one price before he commits, the hold wording in the flow, a name and a greeting.
  await expect(page.getByTestId('hold-rule')).toBeVisible()
  await expect(page.getByTestId('hold-rule')).toContainText('90')
  await page.getByLabel(/your name|вашето име/i).fill('Ana')
  const button = page.getByRole('button', { name: /request for|заяви за/i })
  await expect(button).toContainText(/5[.,]00/)
  await page.getByLabel(/greeting|поздрав/i).fill('Happy birthday, Mira')
  await expect(button).toContainText(/8[.,]00/)
  await expectNoTimeEstimate(page)
  await button.click()

  // The card step: the simulated provider's form is a single button.
  const request = page.getByTestId('song-request')
  await expect(request).toHaveAttribute('data-stage', 'card')
  const pay = page.locator('[data-slot="pay.form.submit"]')
  await expect(pay).toBeVisible({ timeout: 60_000 })
  await pay.click()

  // Waiting: his place, a fact; the hold wording again; no time estimate; a way to take it back.
  await expect(request).toHaveAttribute('data-stage', 'waiting', { timeout: 60_000 })
  await expect(page.getByTestId('song-place')).toHaveText(/number 1|място 1/i)
  await expect(request.getByTestId('hold-rule')).toBeVisible()
  await expect(request.getByRole('button', { name: /withdraw|оттегли/i })).toBeVisible()
  await expectNoTimeEstimate(page)

  // No sideways scroll on the narrowest phone.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)

  // What was written: his request, his name and greeting, his one price plus the greeting's.
  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    title: 'Midnight Drive',
    status: 'waiting',
    greeting_text: 'Happy birthday, Mira',
    guest_name: 'Ana',
    amount_minor: 500,
  })
  // The request carries no table, although the venue has one: no column for it, and the payment it
  // opened names no table and no sitting (D170, row 1.8).
  expect(written.columns.filter((name) => /table|sitting/i.test(name))).toEqual([])
  expect(written.payments).toHaveLength(1)
  expect(written.payments[0]).toMatchObject({
    table_id: null,
    sitting_id: null,
    state: 'held',
    amount_minor: 800,
  })
})

test('a refresh keeps his request, and taking it back releases the money in plain words', async ({
  page,
}) => {
  await page.goto(`${path}?lang=en`)
  const request = page.getByTestId('song-request')
  await expect(request).toHaveAttribute('data-stage', 'waiting')
  await expect(page.getByTestId('song-place')).toHaveText(/number 1|място 1/i)

  await request.getByRole('button', { name: /withdraw|оттегли/i }).click()
  await expect(request).toHaveAttribute('data-stage', 'ended')
  // The release message carries the rule; it is a release and never a refund.
  const released = request.getByTestId('hold-released')
  await expect(released).toBeVisible()
  await expect(request).not.toContainText(/refund|връщ|върна/i)
  await expect(request).toContainText(/nothing was charged|нищо не е удържано/i)
  await expectNoTimeEstimate(page)
})

test('a closed door shows no search, and says so', async ({ page }) => {
  runScript('./scripts/e2e/songs-guest.ts', 'closed')
  await page.goto(`${path}?lang=en`)
  await expect(
    page.getByRole('heading', { name: /requests are closed|заявките са спрени/i }),
  ).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  await expectNoTimeEstimate(page)
})
