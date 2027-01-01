import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { devices, expect, type Page, test } from '@playwright/test'
import { songAmountText, stringsFor } from '@restro/shell'

import { runScript } from './global-setup'

// The guest's song flow (#524; D162, D163, D165, D170, D182), on a production build, on a 390 px
// phone: Songs Guest Club (scripts/seed-songs-guest-e2e.ts, scripts/e2e/songs-guest.ts). A guest at
// the venue's song address searches, picks, gives a name, finishes the card step
// against the simulated provider (whose bank accepts the card as the hold is made, see the worker's
// settings in playwright.config.ts), and is shown their place.
//
// What it holds, beside the walk:
//   - the provider's mark, its link and its terms' link stand with the results (D182 point 6);
//   - the hold wording is on the screen where the guest decides and on the waiting screen, and in
//     the release message once they take the request back;
//   - nothing on any screen of the walk is a time estimate (rows 1.11, 1.14);
//   - the request carries no table: the song tables have no column for one, and the payment the
//     request opened names no table and no sitting (D170, row 1.8);
//   - a refresh keeps their request (D121's session, D165), with no account;
//   - a venue that has set no price takes the same walk free (D196, #982): no amount on the step,
//     no card, no hold and no payment row;
//   - a closed door shows no search;
//   - a free ask refused because the song went paid-live in the meantime leaves the guest the paid
//     form and not the free choice (#1011), where the seed's `free-door` and `pay-live` modes stand.
//
// The walk starts where a guest does: the venue's menu, whose "Ask for a song" entry is the face's own
// (venue links, row 1.24), with a table code in the address and without one. The venue-level address
// itself is also a way in (a code on the club's screens), asserted by a closed door's page below.
test.use({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const PORT = Number(process.env.E2E_PORT ?? 3100)
const SIM = `127.0.0.1:${PORT + 3}`

let path = ''
let menuPath = ''
let tableCode = ''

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
    readonly id: string
    readonly attached_title: string | null
    readonly title: string
    readonly status: string
    readonly kind: string
    readonly greeting_text: string | null
    readonly attached_to_id: string | null
    readonly guest_name: string | null
    readonly amount_minor: number
    readonly is_free: boolean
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

/**
 * The page's text without the hold wording, whose "minutes" are the venue's release rule, and without
 * the face's own inline stylesheet and scripts (a detached copy's `innerText` reads them as text; no
 * guest does).
 */
async function textOutsideTheHoldWording(page: Page): Promise<string> {
  return page.evaluate(() => {
    const copy = document.body.cloneNode(true) as HTMLElement
    for (const node of copy.querySelectorAll(
      '[data-testid="hold-rule"], [data-testid="hold-released"], style, script',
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

/**
 * How long an assertion that waits for a server round-trip is given here. `expect`'s own default is
 * 5 s — a third of this config's `actionTimeout`, which is why a `fill` on a control that is not
 * there yet survives a loaded runner and an `expect` on the same control does not (#1071). The
 * figure is the one this file already used for the card form and the waiting stage, so there is one
 * number in it rather than a new one per line.
 */
const ROUND_TRIP = 60_000

const LOADING_EN = stringsFor('en_US').guest.loading
const LOADING_BG = stringsFor('bg_BG').guest.loading
const LOAD_FAILED_EN = stringsFor('en_US').songs.loadFailed
const LOAD_FAILED_BG = stringsFor('bg_BG').songs.loadFailed

/**
 * The song page, loaded: waited for before anything a navigation's own fetch has to deliver.
 *
 * Two reads stand between the address and the page. The host answers the first with a skeleton
 * (`apps/web/src/faces/notices.tsx`, `data-testid="menu-skeleton"`), which is what the navigation
 * actually lands on; the face answers its own with a `role="status"` note
 * (`packages/faces/editorial-market/src/songs.tsx`). The searchbox, the door's words and the
 * request card are all inside the branch below both.
 *
 * **The failed branch is asserted and not assumed.** The same component answers a fetch that failed
 * with a `role="alert"` and a retry button — and with no searchbox either. So a page that genuinely
 * did not load used to fail the next assertion with "element(s) not found", which reads exactly like
 * a slow one and was retried away. Waiting for the note to go first is what makes that line
 * meaningful: by then the fetch has settled one way or the other, and a broken load says so in its
 * own words instead of hiding behind a missing element.
 *
 * The note and the failure line are found by the words the shell holds for them, read here from the
 * strings rather than copied into this file, for two reasons. The framework mounts a hidden
 * `role="alert"` of its own on every page — the App Router's route announcer — so a count of every
 * alert on this page cannot reach zero once it has hydrated, and an assertion that it does passes
 * only in the moment before hydration: that was this helper's first mistake. And a sentence quoted
 * into a test rots in silence, where a value read from the string moves with it. Either language
 * may be on the screen, so each is asked for by name.
 *
 * The skeleton is the one of the three that is certainly on the screen when the navigation lands,
 * so it is the wait that cannot pass on nothing.
 */
async function songPageLoaded(page: Page): Promise<void> {
  await expect(page.getByTestId('menu-skeleton')).toHaveCount(0, { timeout: ROUND_TRIP })
  const note = page.getByRole('status')
  await expect(note.filter({ hasText: LOADING_EN })).toHaveCount(0, { timeout: ROUND_TRIP })
  await expect(note.filter({ hasText: LOADING_BG })).toHaveCount(0, { timeout: ROUND_TRIP })
  const failed = page.getByRole('alert')
  await expect(failed.filter({ hasText: LOAD_FAILED_EN })).toHaveCount(0)
  await expect(failed.filter({ hasText: LOAD_FAILED_BG })).toHaveCount(0)
}

let harness: ChildProcessWithoutNullStreams | undefined

// The e2e worker runs with the POS sync off, which leaves it no payment jobs: this spec runs its own
// worker with only those, through the simulated provider (apps/worker/src/e2e/songs-harness.ts).
async function startHarness(): Promise<void> {
  const workerDir = fileURLToPath(new URL('../../worker/', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/e2e/songs-harness.ts'], {
    cwd: workerDir,
    env: { ...process.env, LOG_LEVEL: 'warn' },
  })
  harness = child
  let said = ''
  let stderr = ''
  let exited: number | null = null
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    said += chunk
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })
  child.on('exit', (code) => {
    exited = code ?? 1
  })
  await expect
    .poll(() => said.includes('songs_harness_ready') || exited !== null, { timeout: 120_000 })
    .toBe(true)
  if (!said.includes('songs_harness_ready')) {
    throw new Error(`the songs harness did not start (exit ${String(exited)}): ${stderr}`)
  }
}

test.afterAll(async () => {
  if (harness === undefined || harness.exitCode !== null) return
  harness.stdin.end()
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  if (harness.exitCode === null) harness.kill()
})

test.beforeAll(async () => {
  test.setTimeout(180_000)
  const seeded = lastLine<{ path: string; menuPath: string; tableCode: string }>(
    runScript('./scripts/seed-songs-guest-e2e.ts', 'seed', SIM),
    'seed_songs_guest_e2e_done',
  )
  path = seeded.path
  menuPath = seeded.menuPath
  tableCode = seeded.tableCode
  runScript('./scripts/e2e/songs-guest.ts', 'night')
  // The menu's entry is drawn from the organisation's published index (rule 4): written again now
  // that the venue takes requests.
  runScript('./scripts/seed-songs-guest-e2e.ts', 'index')
  if (harness === undefined || harness.exitCode !== null) await startHarness()
})

test('the menu carries the entry with a table code and without one, and never writes the table into it', async ({
  page,
}) => {
  for (const query of ['?lang=en', `?lang=en&t=${tableCode}`]) {
    await page.goto(`${menuPath}${query}`)
    const entry = page.getByRole('link', { name: 'Ask for a song' })
    await expect(entry).toBeVisible()
    await expect(entry).toHaveAttribute('href', path)
    expect(await entry.getAttribute('href')).not.toContain(tableCode)
    const box = await entry.boundingBox()
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44)
  }
})

test('a guest searches, picks, gives their name, finishes the card, sees their place, keeps it over a refresh and takes it back', async ({
  page,
}) => {
  // From the menu, with the table's code in the address: one tap on the entry opens the song page.
  await page.goto(`${menuPath}?lang=en&t=${tableCode}`)
  await page.getByRole('link', { name: 'Ask for a song' }).click()
  await expect(page).toHaveURL(new RegExp(`${path}$`))
  // The address lands the instant the navigation does, so everything the page's own fetch brings is
  // still in flight here.
  await songPageLoaded(page)
  const search = page.getByRole('searchbox')
  await expect(search).toBeVisible({ timeout: ROUND_TRIP })

  // Three letters: the results, one tap to choose, and the provider's mark beside them.
  await search.fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  // The search itself is a round-trip, so this one waits like one.
  await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
  const source = page.getByTestId('song-source')
  const markBlock = page.getByTestId('song-mark-block')
  await expect(markBlock).toHaveCount(1)
  await expect(markBlock).toBeVisible()
  await expect(source).toBeVisible()
  await expect(markBlock.getByTestId('song-source-mark')).toHaveAttribute('href', /^https:\/\//)
  // Two files, one for each colour scheme; the page's own scheme shows exactly one of them.
  const marks = markBlock.getByTestId('song-source-mark').locator('img')
  await expect(marks).toHaveCount(2)
  await expect(marks.filter({ visible: true })).toHaveCount(1)
  await expect(source.getByTestId('song-source-terms')).toHaveAttribute('href', /terms/)
  await expectNoTimeEstimate(page)

  await results.getByRole('button', { name: /Midnight Drive/ }).click()

  // The decision: one price before the guest commits, the hold wording in the flow, and a name.
  // **One price, and it is the song's** (D203): a greeting is its own order at its own price, so
  // nothing on this step can add to the figure on the button.
  await expect(page.getByTestId('hold-rule')).toBeVisible()
  await expect(page.getByTestId('hold-rule')).toContainText('90')
  await page.getByLabel(/your name|вашето име/i).fill('Ana')
  const button = page.getByRole('button', { name: /request for|заяви за/i })
  await expect(button).toContainText(/5[.,]00/)
  await expectNoTimeEstimate(page)
  await button.click()

  // The card step: the simulated provider's form is a single button. The tap above is an ask the
  // server takes and a payment row it opens, so the card stage arrives on the same boundary as the
  // form on the next line, and waits as long for it.
  const request = page.getByTestId('song-request')
  await expect(request).toHaveAttribute('data-stage', 'card', { timeout: ROUND_TRIP })
  const pay = page.locator('[data-slot="pay.form.submit"]')
  await expect(pay).toBeVisible({ timeout: ROUND_TRIP })
  // The button is the page's own main button, not a line of plain text under the form (#1238).
  expect((await pay.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
  await expect(pay).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await pay.click()

  // Waiting: their place, a fact; the hold wording again; no time estimate; a way to take it back.
  // They wait because the DJ's set is full — the fixture puts another guest's song in it, and the
  // set here holds one (D164). With room in it their own song would go straight to the DJ, with no
  // place to show and nothing to take back: the set fills itself, and no greeting of theirs holds a
  // song out of it any more (D203).
  await expect(request).toHaveAttribute('data-stage', 'waiting', { timeout: ROUND_TRIP })
  await expect(page.getByTestId('song-place')).toHaveText(/number 1|място 1/i)
  await expect(request.getByTestId('hold-rule')).toBeVisible()
  await expect(request.getByRole('button', { name: /withdraw|оттегли/i })).toBeVisible()
  await expectNoTimeEstimate(page)

  // No sideways scroll on the narrowest phone.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)

  // What was written: the guest's request, their name, and the song's own price. The row carries no
  // words of a greeting: that column is a greeting order's own subject now (D203).
  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    title: 'Midnight Drive',
    status: 'waiting',
    kind: 'song',
    greeting_text: null,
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
    amount_minor: 500,
  })

  // A refresh keeps their request (D121's session, D165), with no account: the same browser
  // context, as a guest's own phone is one.
  await page.reload()
  const again = page.getByTestId('song-request')
  // The reload runs the page's fetch again, and the card is inside what it brings.
  await expect(again).toHaveAttribute('data-stage', 'waiting', { timeout: ROUND_TRIP })
  await expect(page.getByTestId('song-place')).toHaveText(/number 1|място 1/i)

  // Taking it back releases the money in plain words.
  await again.getByRole('button', { name: /withdraw|оттегли/i }).click()
  // The withdrawal is the server's, and the screen reads the answer back (D72), so this waits for
  // a round-trip too.
  await expect(again).toHaveAttribute('data-stage', 'ended', { timeout: ROUND_TRIP })
  // The release message carries the rule; it is a release and never a refund.
  await expect(again.getByTestId('hold-released')).toBeVisible()
  await expect(again).not.toContainText(/refund|връщ|върна/i)
  await expect(again).toContainText(/nothing was taken|нищо не е взето/i)
  await expectNoTimeEstimate(page)
})

// D196 (#982): the venue that has set no price takes every request free, and until #982 a guest
// there searched, picked a song and the screen ended — the confirm step rendered as nothing. This
// is that walk, end to end, on the real page: the one place the dormant door is proved open.
test('a guest in a venue with no price searches, picks, sends free, and sees their own request', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  const search = page.getByRole('searchbox')
  await expect(search).toBeVisible({ timeout: ROUND_TRIP })
  // The old notice is gone: this venue is open for business, not waiting for a price.
  await expect(page.getByText(/hasn’t set a price|не е задало цена/i)).toHaveCount(0)

  await search.fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()

  // The confirm step, with no money on it: the free line, no hold wording, no address field.
  const decide = page.getByRole('region', { name: 'Your request' })
  await expect(decide).toBeVisible()
  await expect(decide).toContainText('Requests are free here.')
  await expect(page.getByTestId('hold-rule')).toHaveCount(0)
  await expect(page.getByLabel(/your email/i)).toHaveCount(0)
  await expect(decide).not.toContainText(/€|EUR|\d+[.,]\d\d/)
  await expectNoTimeEstimate(page)

  // One tap sends it, and what comes back is the host's own read of their request (D72), never a
  // card step: nothing was priced, so nothing is held.
  await page.getByRole('button', { name: 'Send request', exact: true }).click()
  const request = page.getByTestId('song-request')
  await expect(request).toBeVisible({ timeout: 60_000 })
  await expect(request).not.toHaveAttribute('data-stage', 'card')
  await expect(page.locator('[data-slot="pay.form.submit"]')).toHaveCount(0)
  await expect(request).toContainText('Midnight Drive')
  await expect(request).not.toContainText(/€|EUR|\d+[.,]\d\d/)

  // What was written: one free request at no amount, and no payment row at all.
  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    title: 'Midnight Drive',
    is_free: true,
    amount_minor: 0,
  })
  expect(written.payments).toHaveLength(0)
})

// #994 (D196), now under D203: the free greeting on the real page, in a venue with no price. The
// venue's switches are what the guest's screen follows: whether it takes greetings at all, and
// whether it gives them away. `free-greetings` turns them on; `free` leaves them off.
//
// **A song's step offers no greeting any more** (D203): a greeting is its own order, so the only
// place one is sent from is its own panel — which is what the test after this one walks.
test('a free venue keeps the greeting off a song’s step, and the song free', async ({ page }) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free-greetings')
  await page.goto(`${path}?lang=en`)
  await page.getByRole('searchbox').fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()

  // The confirm step: the song, free, with no greeting field and no money anywhere on it — no
  // amount, no hold wording, no address field.
  const decide = page.getByRole('region', { name: 'Your request' })
  await expect(decide).toBeVisible()
  await expect(decide.getByLabel(/greeting|поздрав/i)).toHaveCount(0)
  await expect(page.getByTestId('hold-rule')).toHaveCount(0)
  await expect(page.getByLabel(/your email/i)).toHaveCount(0)
  await expect(decide).not.toContainText(/€|EUR|\d+[.,]\d\d/)
  await expectNoTimeEstimate(page)

  await page.getByRole('button', { name: 'Send request', exact: true }).click()
  const request = page.getByTestId('song-request')
  await expect(request).toBeVisible({ timeout: 60_000 })
  await expect(request).not.toHaveAttribute('data-stage', 'card')
  await expect(page.locator('[data-slot="pay.form.submit"]')).toHaveCount(0)
  await expect(request).toContainText('Midnight Drive')
  // The song's own row says nothing of a greeting, because it carries none.
  await expect(request.getByTestId('greeting-line')).toHaveCount(0)
  await expect(request).not.toContainText(/€|EUR|\d+[.,]\d\d/)

  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    title: 'Midnight Drive',
    kind: 'song',
    is_free: true,
    amount_minor: 0,
    greeting_text: null,
  })
  expect(written.payments).toHaveLength(0)
})

test('a free venue takes a greeting order, free, and it waits with the DJ', async ({ page }) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free-greetings')
  await page.goto(`${path}?lang=en`)
  const panel = page.getByRole('region', { name: 'Send a greeting' })
  await expect(panel).toBeVisible()
  await panel.getByLabel('Your greeting', { exact: true }).fill('Happy birthday, Mira')
  await expect(panel).not.toContainText(/€|EUR|\d+[.,]\d\d/)
  await expect(page.getByTestId('hold-rule')).toHaveCount(0)
  await expect(page.getByLabel(/your email/i)).toHaveCount(0)

  await panel.getByRole('button', { name: 'Send greeting', exact: true }).click()
  const request = page.getByTestId('song-request')
  await expect(request).toBeVisible({ timeout: 60_000 })
  await expect(request).not.toHaveAttribute('data-stage', 'card')
  await expect(page.locator('[data-slot="pay.form.submit"]')).toHaveCount(0)
  await expect(request.getByTestId('greeting-line')).toHaveText('Your greeting is with the DJ.')

  // Its own order: its own row, of its own kind, with its own words and no song named (D203).
  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    kind: 'greeting',
    is_free: true,
    amount_minor: 0,
    greeting_text: 'Happy birthday, Mira',
    attached_to_id: null,
  })
  expect(written.payments).toHaveLength(0)
})

// The switches off. The `free` venue takes requests free and gives no greeting away, so the face
// offers no greeting panel at all; the command refuses one the screen never sends
// (`no-price-free.test.ts`).
test('a free venue that has not given greetings away offers no greeting at all', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free')
  await page.goto(`${path}?lang=en`)
  await expect(page.getByRole('region', { name: 'Send a greeting' })).toHaveCount(0)
  await page.getByRole('searchbox').fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()
  const decide = page.getByRole('region', { name: 'Your request' })
  await expect(decide).toContainText('Requests are free here.')
  await expect(decide.getByLabel(/greeting|поздрав/i)).toHaveCount(0)
})

test('a closed door shows no search, and says so', async ({ page }) => {
  runScript('./scripts/e2e/songs-guest.ts', 'closed')
  await page.goto(`${path}?lang=en`)
  // Before the fetch resolves there is no heading and no searchbox either, so the absence asserted
  // below would pass on a page that had not loaded at all.
  await songPageLoaded(page)
  await expect(
    page.getByRole('heading', { name: /requests are closed|заявките са спрени/i }),
  ).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  await expectNoTimeEstimate(page)
})

// ─── A greeting is its own order (#1087; D203) ─────────────────────────────────────────────────────
// The guest's flow for it, on the real page: the words, then optionally one of their own songs that
// has not played yet, from a dropdown that is not there when they have none. What the DJ's "won't
// read" and a song that played in between leave on a row is written by the fixture's own modes
// (`refuse-greetings`, `play-songs`), in the columns the service writes. Nothing here depends on
// the time of day: the only clock in these walks is the database's, which the fixture never fakes.

const GREETING_PANEL = 'Send a greeting'
const SONG_LABEL = stringsFor('en_US').songs.greetingOnly.songLabel
const SONG_NONE = stringsFor('en_US').songs.greetingOnly.songNone
const songOption = (title: string, artist: string) =>
  stringsFor('en_US').songs.greetingOnly.songOption(title, artist)

/** Asks for `title` free in the free venue, which the DJ takes at once (the set holds three). */
async function askFree(page: Page, query: string, title: RegExp): Promise<void> {
  await page.getByRole('searchbox').fill(query)
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await results.getByRole('button', { name: title }).click()
  await page.getByRole('button', { name: 'Send request', exact: true }).click()
  await expect(page.getByTestId('song-request')).toBeVisible({ timeout: ROUND_TRIP })
}

test('a guest with no song of their own orders a greeting with no dropdown, and pays for it as its own order', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'night')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  const panel = page.getByRole('region', { name: GREETING_PANEL })
  await expect(panel).toBeVisible({ timeout: ROUND_TRIP })
  // No song of theirs can take a greeting, so there is no dropdown and no lonely "No song".
  await expect(panel.getByLabel(SONG_LABEL)).toHaveCount(0)
  await expect(panel.getByText(SONG_NONE)).toHaveCount(0)

  await panel.getByLabel('Your greeting', { exact: true }).fill('Happy birthday, Mira')
  // The money rule is told where they decide, in the greeting's own words.
  await expect(panel.getByTestId('hold-rule')).toContainText('reads out your greeting')
  await panel.getByRole('button', { name: /Send greeting for/ }).click()

  const row = page.getByTestId('song-request').filter({ hasText: 'Your greeting' })
  await expect(row).toHaveAttribute('data-stage', 'card', { timeout: ROUND_TRIP })
  const pay = page.locator('[data-slot="pay.form.submit"]')
  await expect(pay).toBeVisible({ timeout: ROUND_TRIP })
  await pay.click()
  await expect(row).toHaveAttribute('data-stage', /waiting|with_dj/, { timeout: ROUND_TRIP })
  await expect(row.getByTestId('greeting-line')).toHaveText('Your greeting is with the DJ.')
  await expect(row.getByTestId('greeting-song')).toHaveCount(0)

  const written = read()
  expect(written.requests).toHaveLength(1)
  expect(written.requests[0]).toMatchObject({
    kind: 'greeting',
    greeting_text: 'Happy birthday, Mira',
    attached_to_id: null,
    amount_minor: 300,
  })
  expect(written.payments).toHaveLength(1)
  expect(written.payments[0]).toMatchObject({ state: 'held', amount_minor: 300 })
})

test('a guest with a song of their own picks it from the dropdown for their greeting', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free-greetings')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await expect(page.getByRole('region', { name: GREETING_PANEL })).toBeVisible({
    timeout: ROUND_TRIP,
  })
  await askFree(page, 'Mid', /Midnight Drive/)

  const panel = page.getByRole('region', { name: GREETING_PANEL })
  const select = panel.getByLabel(SONG_LABEL)
  await expect(select).toBeVisible({ timeout: ROUND_TRIP })
  await expect(select.locator('option')).toHaveText([
    SONG_NONE,
    songOption('Midnight Drive', 'The Nightjars'),
  ])
  // What is promised under it promises nothing about order.
  await expect(panel).toContainText('can’t promise to read your greeting with it')
  await select.selectOption({ label: songOption('Midnight Drive', 'The Nightjars') })
  await panel.getByLabel('Your greeting', { exact: true }).fill('For the whole room')
  await panel.getByRole('button', { name: 'Send greeting', exact: true }).click()

  const row = page.getByTestId('song-request').filter({ hasText: 'Your greeting' })
  await expect(row).toBeVisible({ timeout: ROUND_TRIP })
  await expect(row.getByTestId('greeting-song')).toHaveText('Song you picked: Midnight Drive')

  const written = read()
  expect(written.requests).toHaveLength(2)
  const [song, greeting] = written.requests
  expect(song).toMatchObject({ kind: 'song', title: 'Midnight Drive' })
  expect(greeting).toMatchObject({
    kind: 'greeting',
    greeting_text: 'For the whole room',
    attached_to_id: song?.id,
    attached_title: 'Midnight Drive',
  })
})

test('a refused greeting offers another order, empty, and never a re-send', async ({ page }) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free-greetings')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  const panel = page.getByRole('region', { name: GREETING_PANEL })
  await expect(panel).toBeVisible({ timeout: ROUND_TRIP })
  await panel.getByLabel('Your greeting', { exact: true }).fill('First try')
  await panel.getByRole('button', { name: 'Send greeting', exact: true }).click()
  const rows = page.getByTestId('song-request')
  await expect(rows).toHaveCount(1, { timeout: ROUND_TRIP })

  // The DJ taps "won't read": the row ends, and the next step is another order.
  runScript('./scripts/e2e/songs-guest.ts', 'refuse-greetings')
  await page.reload()
  await songPageLoaded(page)
  const first = page.getByTestId('song-request').first()
  await expect(first).toHaveAttribute('data-stage', 'ended', { timeout: ROUND_TRIP })
  await expect(first).toContainText('Not read out')
  await expect(first).not.toContainText(/again|re-?send|try once more/i)
  const another = first.getByRole('button', { name: 'Send another greeting' })
  await expect(another).toBeVisible()
  await another.click()
  // A new, empty order: the field is in focus and holds nothing of the first.
  const field = page
    .getByRole('region', { name: GREETING_PANEL })
    .getByLabel('Your greeting', { exact: true })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue('')
  await field.fill('Second try')
  await page
    .getByRole('region', { name: GREETING_PANEL })
    .getByRole('button', { name: 'Send greeting', exact: true })
    .click()
  await expect(page.getByTestId('song-request')).toHaveCount(2, { timeout: ROUND_TRIP })

  const written = read()
  expect(written.requests.map((one) => [one.greeting_text, one.status])).toEqual([
    ['First try', 'not_played'],
    ['Second try', expect.stringMatching(/waiting|with_dj/)],
  ])
})

test('an order whose chosen song has gone is refused by name and keeps the guest’s words', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'free-greetings')
  // The page's own read of their requests, kept: it is what the screen shows between the song
  // playing and the next read, which is the moment this refusal is for.
  let latest = ''
  let frozen: string | null = null
  page.on('response', async (response) => {
    const url = new URL(response.url())
    if (url.pathname === '/api/songs' && response.request().method() === 'GET') {
      latest = await response.text().catch(() => latest)
    }
  })
  await page.route(
    (url) => url.pathname === '/api/songs',
    (route) =>
      frozen === null
        ? route.fallback()
        : route.fulfill({ status: 200, contentType: 'application/json', body: frozen }),
  )
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await expect(page.getByRole('region', { name: GREETING_PANEL })).toBeVisible({
    timeout: ROUND_TRIP,
  })
  await askFree(page, 'Mid', /Midnight Drive/)
  const panel = page.getByRole('region', { name: GREETING_PANEL })
  await expect(panel.getByLabel(SONG_LABEL)).toBeVisible({ timeout: ROUND_TRIP })
  await expect.poll(() => latest.includes('Midnight Drive'), { timeout: ROUND_TRIP }).toBe(true)
  await panel
    .getByLabel(SONG_LABEL)
    .selectOption({ label: songOption('Midnight Drive', 'The Nightjars') })
  await panel.getByLabel('Your greeting', { exact: true }).fill('Keep these words')

  // It plays before the order goes in, and the screen has not read that yet.
  frozen = latest
  runScript('./scripts/e2e/songs-guest.ts', 'play-songs')
  await panel.getByRole('button', { name: 'Send greeting', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: 'already over' })).toContainText(
    'choose another song, or send the greeting with no song',
    { timeout: ROUND_TRIP },
  )
  await expect(panel.getByLabel('Your greeting', { exact: true })).toHaveValue('Keep these words')
  expect(read().requests.filter((one) => one.kind === 'greeting')).toHaveLength(0)

  // They order it on its own, and nothing is lost.
  frozen = null
  await panel.getByLabel(SONG_LABEL).selectOption({ label: SONG_NONE })
  await panel.getByRole('button', { name: 'Send greeting', exact: true }).click()
  await expect
    .poll(() => read().requests.filter((one) => one.kind === 'greeting'), { timeout: ROUND_TRIP })
    .toHaveLength(1)
  expect(read().requests.find((one) => one.kind === 'greeting')).toMatchObject({
    greeting_text: 'Keep these words',
    attached_to_id: null,
  })
})

test('the offer on a song the DJ already has opens the greeting with that song chosen', async ({
  page,
}) => {
  runScript('./scripts/e2e/songs-guest.ts', 'night')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await page.getByRole('searchbox').fill('Summer')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await results.getByRole('button', { name: /Summer Fire/ }).click()
  await page.getByRole('button', { name: /request for/i }).click()

  // The DJ has it, nothing was taken, and a greeting is offered with the song already chosen.
  await expect(page.getByTestId('with-dj')).toBeVisible({ timeout: ROUND_TRIP })
  const select = page.getByLabel(SONG_LABEL)
  await expect(select).toBeVisible({ timeout: ROUND_TRIP })
  await expect(select.locator('option:checked')).toHaveText(
    songOption('Summer Fire', 'The Nightjars'),
  )
  await page.getByLabel('Your greeting', { exact: true }).fill('For Boyan')
  await page.getByTestId('with-dj-send').click()

  const row = page.getByTestId('song-request').filter({ hasText: 'Your greeting' })
  await expect(row).toHaveAttribute('data-stage', 'card', { timeout: ROUND_TRIP })
  const pay = page.locator('[data-slot="pay.form.submit"]')
  await expect(pay).toBeVisible({ timeout: ROUND_TRIP })
  await pay.click()
  await expect(row).toHaveAttribute('data-stage', /waiting|with_dj/, { timeout: ROUND_TRIP })

  const greeting = read().requests.find((one) => one.kind === 'greeting')
  expect(greeting).toMatchObject({
    greeting_text: 'For Boyan',
    amount_minor: 300,
    attached_title: 'Summer Fire',
  })
})

// Issue 1209: a lost answer, then the other choice. The request is made and only its answer is lost,
// so the second send is a new one and is refused, and the guest sees the first request and takes it
// back. The browser holds the session cookie already: the read of the song state issued it before
// anything was sent (issue 1422).
test('a free ask whose answer was lost, sent again as a paid one, is refused and can be taken back', async ({
  page,
}) => {
  const words = stringsFor('en_US').songs
  runScript('./scripts/e2e/songs-guest.ts', 'free-door')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await page.getByRole('searchbox').fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()
  const decide = page.getByRole('region', { name: words.decide.title })
  const choice = decide.getByRole('group', { name: words.decide.kindLegend })
  await choice.getByLabel(words.decide.kindFree, { exact: true }).check()

  await page.route(
    '**/api/songs/ask',
    async (route) => {
      await route.fetch()
      await route.abort()
    },
    { times: 1 },
  )
  await decide.getByRole('button', { name: words.decide.sendFree, exact: true }).click()
  await expect(
    decide.getByRole('alert').filter({ hasText: words.refusal.unavailable }),
  ).toBeVisible({ timeout: ROUND_TRIP })

  await choice.getByRole('radio').first().check()
  await decide
    .getByRole('button', { name: words.decide.send(songAmountText(500, 'EUR', 'en_US')) })
    .click()
  await expect(
    decide.getByRole('alert').filter({ hasText: words.refusal.already_supporting }),
  ).toBeVisible({ timeout: ROUND_TRIP })

  const request = page.getByTestId('song-request')
  await expect(request).toContainText('Midnight Drive', { timeout: ROUND_TRIP })
  await request.getByRole('button', { name: words.mine.withdraw, exact: true }).click()
  await expect(request).toHaveAttribute('data-stage', 'ended', { timeout: ROUND_TRIP })
  expect(read().payments).toHaveLength(0)
})

// #1011 (D162, #992): the guest chose Free on a song, and before they sent it that song went live
// as a paid request. The venue refuses the free ask (`free_not_allowed`), and the screen must then
// read the state again, so the form shows what is true now: the choice gone and the paid form in its
// place. Without the re-read the refusal says "ask for it at the price" over a form that still has
// Free selected, so the guest can only send it and be refused again.
//
// **This guest has no request of their own**, on purpose. While a guest has one going, the host
// re-reads the state every few seconds (`use-songs.ts`, `STATE_POLL_MS`), and that timer would remove
// the choice with no help from the refusal. The queue's own poll reads the queue file and not the
// state. So the only re-read between the choice and the answer is the refusal's own, which is the
// line this test pins.
//
// It is last in the file: it leaves a planted request behind, and the next state a test writes
// clears it.
test('a free ask refused because the song went paid-live shows the paid form in place of the choice', async ({
  page,
}) => {
  const words = stringsFor('en_US').songs
  const price = songAmountText(500, 'EUR', 'en_US')
  runScript('./scripts/e2e/songs-guest.ts', 'free-door')
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await page.getByRole('searchbox').fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()

  // Nobody has asked for the song yet, so the guest is offered the choice, and takes Free.
  const decide = page.getByRole('region', { name: 'Your request' })
  const choice = decide.getByRole('group', { name: words.decide.kindLegend })
  await expect(choice).toBeVisible({ timeout: ROUND_TRIP })
  await choice.getByLabel(words.decide.kindFree, { exact: true }).check()
  await expect(
    decide.getByRole('button', { name: words.decide.sendFree, exact: true }),
  ).toBeVisible()

  // Another guest's paid request for the same song goes live now, after this screen was read.
  runScript('./scripts/e2e/songs-guest.ts', 'pay-live', 'Midnight Drive')
  const answered = page.waitForResponse(
    (response) =>
      response.url().includes('/api/songs/ask') && response.request().method() === 'POST',
    { timeout: ROUND_TRIP },
  )
  await decide.getByRole('button', { name: words.decide.sendFree, exact: true }).click()

  // The venue's own answer first, so a failure below says whether the ask was refused at all.
  expect(await (await answered).json()).toMatchObject({ ok: false, refusal: 'free_not_allowed' })

  // First half: the refusal's own line.
  await expect(
    decide.getByRole('alert').filter({ hasText: words.refusal.free_not_allowed }),
  ).toBeVisible({
    timeout: ROUND_TRIP,
  })
  // Second half: the choice is gone, and the paid form stands where it was.
  await expect(choice).toHaveCount(0, { timeout: ROUND_TRIP })
  await expect(decide.getByText(words.decide.price(price), { exact: true })).toBeVisible()
  await expect(
    decide.getByRole('button', { name: words.decide.send(price), exact: true }),
  ).toBeVisible()

  // The refused ask wrote nothing of this story's own.
  expect(read().requests).toHaveLength(0)
})

// A song's price that changed after the phone read it (D222 point 6, #1480). The page reads the
// night again every few seconds, which would show the new price before the tap: its reads are
// answered with the last one it had until the send has gone.
test('a song whose price changed since the page was read is confirmed first, and taken at the price confirmed', async ({
  page,
}) => {
  const words = stringsFor('en_US').songs
  const price = (minor: number) => songAmountText(minor, 'EUR', 'en_US')
  runScript('./scripts/e2e/songs-guest.ts', 'night')
  let held: { status: number; body: string } | null = null
  let holding = false
  await page.route(
    (url) => url.pathname === '/api/songs',
    async (route) => {
      if (holding && held !== null) {
        await route.fulfill({ ...held, contentType: 'application/json' })
        return
      }
      const response = await route.fetch()
      const body = await response.text()
      if (response.ok()) held = { status: response.status(), body }
      await route.fulfill({ response, body })
    },
  )
  await page.goto(`${path}?lang=en`)
  await songPageLoaded(page)
  await page.getByRole('searchbox').fill('Mid')
  const results = page.getByRole('list', { name: /songs found|намерени песни/i })
  await expect(results.getByRole('listitem')).toHaveCount(2, { timeout: ROUND_TRIP })
  await results.getByRole('button', { name: /Midnight Drive/ }).click()
  const decide = page.getByRole('region', { name: 'Your request' })
  await decide.getByLabel(/your name/i).fill('Ana')
  const send = (minor: number) =>
    decide.getByRole('button', { name: words.decide.send(price(minor)), exact: true })
  const question = decide.locator('[data-price-check]')
  const asked = (was: number, now: number) => words.priceChanged.line(price(was), price(now))
  await expect(send(500)).toBeVisible()

  // Up: both prices, the same button at the new one, and nothing written.
  holding = true
  runScript('./scripts/e2e/songs-guest.ts', 'price', '700')
  await send(500).click()
  await expect(question).toContainText(words.priceChanged.title, { timeout: ROUND_TRIP })
  await expect(question).toContainText(asked(500, 700))
  await expect(question).toBeInViewport()
  await expect(send(700)).toBeVisible()
  expect(read().requests).toHaveLength(0)
  expect(read().payments).toHaveLength(0)

  // Back: the song and the name are still there, at the price the page now reads.
  holding = false
  await question.getByRole('button', { name: words.priceChanged.back, exact: true }).click()
  await expect(question).toHaveCount(0)
  await expect(send(700)).toBeVisible({ timeout: ROUND_TRIP })
  await expect(decide.getByLabel(/your name/i)).toHaveValue('Ana')

  // Down, and confirmed: one request and one payment, both at the last price.
  holding = true
  runScript('./scripts/e2e/songs-guest.ts', 'price', '600')
  await send(700).click()
  await expect(question).toContainText(asked(700, 600), { timeout: ROUND_TRIP })
  await send(600).click()
  await expect
    .poll(() => read().payments.map((payment) => payment.amount_minor), { timeout: ROUND_TRIP })
    .toEqual([600])
  expect(read().requests.map((request) => request.amount_minor)).toEqual([600])
  await expect(question).toHaveCount(0, { timeout: ROUND_TRIP })
})
