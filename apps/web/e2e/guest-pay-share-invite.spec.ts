// "Show the others" reaches a phone that never saw the table (#987 item 1; #544, D160 §3, D122), on a
// production build, against the simulated POS and the simulated card provider. The other half is
// the pay harness on the worker's side (apps/worker/src/e2e/pay-harness.ts, `PAY_HARNESS_MODE=
// share` with `PAY_HARNESS_PAGE=1`): Demo Bar on a POS that takes several card payments on one
// close, table 1 open with a waiter's order read onto the bill, and a published guest page.
//
// A phone at the table starts a share of the whole bill. The first guest's page shows the share and,
// under "Show the others", its link. A second browser, a fresh context with no storage that has never
// opened the table, opens that link and lands on the same table's share: the link carries the table
// code in its fragment, never in the query or the path.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import {
  type APIRequestContext,
  type Browser,
  devices,
  expect,
  type Page,
  test,
} from '@playwright/test'

import { faceRoot, styleDesign } from './guest-faces'

const PHONE = devices['Pixel 7']
test.use({ ...PHONE })

/** Cloudflare's dummy token, which its test secret passes (playwright.config.ts). */
const HUMAN_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX'
const SETTLED = { timeout: 90_000, intervals: [500, 1_000] }

/** Cloudflare's script, stubbed: every widget answers at once with Cloudflare's dummy token. */
const TURNSTILE_STUB = `window.turnstile = {
  render(_container, options) { window.__turnstileOptions = options; return 'w1' },
  execute() { window.__turnstileOptions.callback('XXXX.DUMMY.TOKEN.XXXX') },
  remove() {},
}`

let harness: ChildProcessWithoutNullStreams
let code = ''
let path = ''
const events: Record<string, unknown>[] = []

/** Waits for the harness's JSON line with `event`. */
async function harnessSaid(event: string, timeout = 120_000) {
  await expect
    .poll(
      () =>
        events.find((line) => line.event === 'pay_harness_failed' || line.event === event) ?? null,
      { timeout },
    )
    .not.toBeNull()
  const failed = events.find((line) => line.event === 'pay_harness_failed')
  if (failed) throw new Error(`the pay harness failed: ${JSON.stringify(failed)}`)
  return events.find((line) => line.event === event) as Record<string, unknown>
}

test.beforeAll(async () => {
  test.setTimeout(180_000)
  const workerDir = fileURLToPath(new URL('../../worker/', import.meta.url))
  harness = spawn(process.execPath, ['--import', 'tsx', 'src/e2e/pay-harness.ts'], {
    cwd: workerDir,
    env: {
      ...process.env,
      LOG_LEVEL: 'warn',
      PAY_HARNESS_MODE: 'share',
      PAY_HARNESS_PAGE: '1',
      PAY_HARNESS_DESIGN: JSON.stringify(styleDesign('basic')),
    },
  })
  let buffer = ''
  harness.stdout.setEncoding('utf8')
  harness.stdout.on('data', (chunk: string) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim().startsWith('{')) events.push(JSON.parse(line) as Record<string, unknown>)
    }
  })
  let stderr = ''
  harness.stderr.setEncoding('utf8')
  harness.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_000)
  })
  harness.on('exit', (exitCode) => {
    if (exitCode !== 0) events.push({ event: 'pay_harness_failed', exitCode, stderr })
  })
  const ready = await harnessSaid('pay_harness_ready')
  code = String(ready.code)
  path = String(ready.path)
})

test.afterAll(async () => {
  if (harness === undefined || harness.exitCode !== null) return
  const exited = new Promise((resolve) => harness.once('exit', resolve))
  harness.stdin.end()
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))])
  if (harness.exitCode === null) harness.kill()
})

type Line = { id: string; quantity: string; amountMinor: number }

/** Starts a share of the whole bill from a phone at the table, as "Split the amount" does. */
async function startShare(request: APIRequestContext): Promise<string> {
  const headers = {
    Authorization: `Table ${code}`,
    'X-Restro-Phone': randomBytes(16).toString('base64url'),
  }
  const billLines = async () => {
    const response = await request.get('/api/guest/state?view=bill', { headers })
    expect(response.status()).toBe(200)
    const state = (await response.json()) as {
      bill: { parts: { lines: Line[] }[] } | null
      ordering: { sharing: boolean } | null
    }
    expect(state.ordering?.sharing).toBe(true)
    return state.bill?.parts.flatMap((part) => part.lines) ?? []
  }
  await expect.poll(async () => (await billLines()).length, SETTLED).toBeGreaterThanOrEqual(2)
  const lines = await billLines()
  const response = await request.post('/api/guest/actions', {
    headers,
    data: {
      command: {
        kind: 'share.start',
        actionId: randomUUID(),
        pick: {
          kind: 'lines',
          lines: lines.map((line) => ({ lineId: line.id, quantity: line.quantity })),
        },
        seen: lines.map((line) => ({
          lineId: line.id,
          quantity: line.quantity,
          amountMinor: line.amountMinor,
        })),
      },
      ageMs: 50,
      view: 'bill',
      check: { humanToken: HUMAN_TOKEN },
    },
  })
  expect(response.status()).toBe(200)
  const answer = (await response.json()) as { result: { status: string; subjectId: string } }
  expect(answer.result.status).toBe('accepted')
  return answer.result.subjectId
}

/** The amounts a line names, in order, whichever language writes them ("0,00 €" or "€0.00"). */
function amountsOf(text: string | null): string[] {
  return (text ?? '').match(/\d+[.,]\d{2}/g)?.map((amount) => amount.replace(',', '.')) ?? []
}

/** A page of a fresh browser context: no storage, no table it ever saw. */
async function freshPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ ...PHONE })
  const page = await context.newPage()
  await page.route('https://challenges.cloudflare.com/turnstile/**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: TURNSTILE_STUB }),
  )
  return page
}

test('the invite link opens the same table’s share in a browser that never saw the table', async ({
  browser,
  request,
}) => {
  test.setTimeout(240_000)
  await startShare(request)

  // The first guest, at the table: the bill's pay sheet is the share's screen, with its link.
  const first = await freshPage(browser)
  await first.goto(`${path}?lang=en#t=${code}`)
  await expect(faceRoot(first)).toBeVisible({ timeout: 20_000 })
  // The header's pay entry opens the pay sheet, which a share of the table takes over.
  await first.locator('button[data-slot="menu.pay"]').click({ timeout: 30_000 })
  const shared = first.locator('[data-share-screen="open"]')
  await expect(shared).toBeVisible(SETTLED)
  await first.locator('[data-slot="share.invite"] summary').click()
  const link = (await first.locator('[data-slot="share.invite.link"]').textContent()) ?? ''
  // The code is in the fragment, never in the query or the path (D122).
  const invite = new URL(link)
  expect(invite.hash).toBe(`#t=${code}&pay`)
  expect(invite.search).toBe('')
  expect(invite.pathname).not.toContain(code)
  const progress = await first.locator('[data-slot="share.progress"]').textContent()
  expect(amountsOf(progress).length).toBeGreaterThan(0)

  // Another guest's phone, which never opened the table, opens the link and nothing else.
  const second = await freshPage(browser)
  // Nothing stored for any site yet: the page is still about:blank, so its storage is read from the
  // context, not from the page.
  const stored = await second.context().storageState()
  expect(stored.cookies).toEqual([])
  expect(stored.origins).toEqual([])
  await second.goto(link)
  await expect(faceRoot(second)).toBeVisible({ timeout: 20_000 })
  // The same table's share, with no part of its own: the pay sheet opened on it by itself.
  await expect(second.locator('[data-share-screen="open"]')).toBeVisible(SETTLED)
  // The same amounts as the first phone's: the link carries no language, so this phone may read them
  // in the venue's own ("0,00 €" for "€0.00"); the figures are compared, not the words.
  await expect
    .poll(
      async () => amountsOf(await second.locator('[data-slot="share.progress"]').textContent()),
      SETTLED,
    )
    .toEqual(amountsOf(progress))
  // The address now names the sheet only; the table stays this tab's.
  expect(new URL(second.url()).hash).toBe('#pay')

  await first.context().close()
  await second.context().close()
})
