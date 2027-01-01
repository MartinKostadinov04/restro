// Refunds and disputes on Tonight (#222; decision log 5.1–5.17), on a production build. Four
// captured card payments (`refunds` night of scripts/seed-tonight-e2e.ts) are made real in the
// simulated provider by a worker-side harness (apps/worker/src/e2e/refunds-harness.ts), which then
// plays the venue's Dashboard and the guest's bank with sim-pay's own functions: Table 1 and Table 2
// are partly refunded (€5.00, €3.00), Table 3's payment is disputed, Table 4's dispute is opened and
// lost. Each one reaches Tonight the way it does in service: the provider's notice is stored, the
// worker's notice job reads the payment back from the provider, and `payment.observe` records it.
//
// The owner reads the storno rows and the dispute row; a waiter's own phone reads none; on the
// shared tablet "Storno done" asks a manager's PIN (a staff PIN is told so), saves at once, and its
// 8-second toast offers an Undo that brings the row back; the dispute opens the payment's sheet
// with the "Dispute evidence" text; the end of the night lists the refund with no storno under "To
// fix" and sections 5 and 6; a refund that fails after its storno asks the manager to check with
// the accountant, and "Got it" clears that row (Undo brings it back; the Log and the end of the
// night keep who, #234). The admin is read in English.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { runScriptWith } from './global-setup'
import { signInAs } from './sign-in'
import {
  TONIGHT_OWNER_EMAIL,
  TONIGHT_PIN_PEPPER,
  TONIGHT_TABLET_EMAIL,
  TONIGHT_WAITER_EMAIL,
} from './support'

test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const TABLET = { width: 1180, height: 820 }

function seed(...args: string[]): string {
  return runScriptWith(
    { STAFF_PIN_PEPPER: TONIGHT_PIN_PEPPER },
    './scripts/seed-tonight-e2e.ts',
    ...args,
  )
}

async function signIn(page: Page, email: string) {
  await signInAs(page, email, { lands: /\/venues\/vn_[^/?]+|\/venues$/ })
  if (/\/venues\/vn_/.test(page.url())) return
  // The bar tablet's account holds no role at the venue, so it opens none of its screens until the
  // test makes its session the venue's shared device (D157); then `/venues` sends it to Tonight.
  if (email === TONIGHT_TABLET_EMAIL) return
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
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ viewport: TABLET })
  const page = await context.newPage()
  await signIn(page, email)
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  return { context, page }
}

/** The venue's own address, `/venues/<id>`, from whichever of its screens the page is on. */
const venueUrl = (page: Page) => /^.*?\/venues\/vn_[^/?#]+/.exec(page.url())?.[0] ?? ''

async function open(page: Page, view = 'actions') {
  const suffix = view === 'actions' ? '' : `?view=${view}`
  await page.goto(`${venueUrl(page)}/tonight${suffix}`)
  await page.waitForLoadState('networkidle')
  await expect(page.locator('[aria-label="Sections of Tonight"]:visible').first()).toBeVisible()
}

const rows = (page: Page) => page.getByTestId('action-row')
const rowOf = (page: Page, table: string) => rows(page).filter({ hasText: `Table ${table}` })
const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

/** Types a PIN on the sheet's pad with the keyboard; the sheet submits on the fourth digit. */
async function typePin(page: Page, pin: string) {
  await expect(page.getByTestId('pin-sheet')).toBeVisible()
  await page.keyboard.type(pin)
}

let harness: ChildProcessWithoutNullStreams
const events: Record<string, unknown>[] = []

/** Waits for the harness's JSON line with `event` (and `command`, when given). */
async function harnessSaid(event: string, command?: string, timeout = 120_000) {
  await expect
    .poll(
      () =>
        events.find(
          (line) =>
            line.event === 'refunds_harness_failed' ||
            (line.event === event && (command === undefined || line.command === command)),
        ) ?? null,
      { timeout },
    )
    .not.toBeNull()
  const failed = events.find((line) => line.event === 'refunds_harness_failed')
  if (failed) throw new Error(`the refunds harness failed: ${JSON.stringify(failed)}`)
}

/** One command to the harness: the venue's Dashboard or the guest's bank acts, the worker reads it back. */
async function outside(command: string) {
  harness.stdin.write(`${command}\n`)
  await harnessSaid('refunds_harness_done', command)
  // The worker's notice step must have recorded this very notice (a miss fails the command).
  const done = events.find(
    (line) => line.event === 'refunds_harness_done' && line.command === command,
  )
  expect(done?.result, `the harness did not record "${command}"`).toEqual({ outcome: 'recorded' })
}

let tablet: { context: BrowserContext; page: Page }
let waiter: { context: BrowserContext; page: Page }
let owner: { context: BrowserContext; page: Page }

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000)
  seed('seed')
  waiter = await person(browser, TONIGHT_WAITER_EMAIL)
  tablet = await person(browser, TONIGHT_TABLET_EMAIL)
  owner = await person(browser, TONIGHT_OWNER_EMAIL)
  // The bar tablet's session becomes a shared device, seeded directly: in the app a staff account
  // does it on Tonight with "Make this the bar tablet".
  seed('device', TONIGHT_TABLET_EMAIL)
  // A shared device opens on Tonight (D122 §7).
  await tablet.page.goto('/venues')
  await expect(tablet.page).toHaveURL(/\/venues\/vn_[^/?]+\/tonight/)
  seed('night', 'refunds')

  const workerDir = fileURLToPath(new URL('../../worker/', import.meta.url))
  harness = spawn(process.execPath, ['--import', 'tsx', 'src/e2e/refunds-harness.ts'], {
    cwd: workerDir,
    env: { ...process.env, LOG_LEVEL: 'warn' },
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
    if (exitCode !== 0) events.push({ event: 'refunds_harness_failed', exitCode, stderr })
  })
  await harnessSaid('refunds_harness_ready')
  // The venue refunds Tables 1 and 2 in its Dashboard, the guest's bank disputes Tables 3 and 4,
  // and the dispute of Table 4 is lost.
  await outside('refund 1 500')
  await outside('refund 2 300')
  await outside('dispute 3')
  await outside('dispute 4')
  await outside('close 4 lost')
})

test.afterAll(async () => {
  if (harness !== undefined && harness.exitCode === null) {
    const exited = new Promise((resolve) => harness.once('exit', resolve))
    harness.stdin.end()
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))])
    if (harness.exitCode === null) harness.kill()
  }
  await waiter?.context.close()
  await tablet?.context.close()
  await owner?.context.close()
})

test('the owner reads the storno of a refund and the card dispute, with what each needs', async () => {
  const { page } = owner
  await open(page)
  // Both refunds wait for their storno and Table 3's dispute is open; Table 4's was lost, so it has no row.
  await expect(rows(page)).toHaveCount(3)
  await expect(rowOf(page, '4')).toHaveCount(0)
  await expect(rowOf(page, '2')).toContainText(/Refund of €3\.00 for Table 2/)

  const storno = rowOf(page, '1')
  await expect(storno).toHaveAttribute('data-kind', 'storno')
  await expect(storno).toContainText('Make the storno in')
  await expect(storno).toContainText(/Refund of €5\.00 for Table 1, night of \d{1,2} \w+\./)
  await expect(storno).toContainText(/Receipt R-000123 of \d{4}-\d{2}-\d{2} \d{2}:\d{2}/)
  await expect(storno).toContainText('fiscal memory FM-77881')
  await expect(storno.getByRole('button')).toHaveText(['Storno done'])

  const dispute = rowOf(page, '3')
  await expect(dispute).toHaveAttribute('data-kind', 'dispute')
  await expect(dispute).toContainText('Card dispute')
  await expect(dispute).toContainText(/Payment of €38\.00 \(Table 3, \d{1,2} \w+\)\./)
  await expect(dispute).toContainText(/Answer in .+ by \d{1,2} \w+/)
  await expect(dispute.getByRole('button')).toHaveText(['See the evidence'])
  // Neither is an alarm: no table turns red for money that is already back with the guest.
  await expect(page.locator('[data-testid="table-tile"][data-state="payment"]')).toHaveCount(0)
})

test("a waiter's own phone reads neither", async () => {
  const { page } = waiter
  await open(page)
  await expect(rows(page)).toHaveCount(0)
})

test('the dispute opens the payment’s sheet with the refunds, the state and the evidence', async () => {
  const { page } = owner
  await open(page)
  await rowOf(page, '3').getByRole('button', { name: 'See the evidence' }).click()
  const sheet = page.getByTestId('payment-sheet')
  await expect(sheet).toBeVisible()
  await expect(sheet.getByTestId('payment-dispute')).toContainText('Disputed')
  await expect(sheet.getByTestId('payment-dispute')).toContainText(/Answer in .+ by \d{1,2} \w+/)
  const evidence = sheet.getByTestId('dispute-evidence')
  await expect(evidence).toContainText('Dispute evidence')
  await expect(evidence).toContainText("Restro doesn't answer disputes.")
  const text = evidence.getByTestId('dispute-evidence-text')
  // The fields of D122 §8, with no link and no card digits.
  for (const field of [
    "Guest's table: Table 3",
    'Gin tonic',
    'Authorisation code: A1B2C3',
    'Receipt number: R-000125',
    'Fiscal memory number: FM-77881',
    '3-D Secure: authenticated by the bank',
    'Dispute: open',
  ]) {
    await expect(text).toContainText(field)
  }
  await expect(text).not.toContainText(/https?:/)
  await expect(evidence.getByRole('button')).toHaveText([
    'Copy as text',
    'Copy in English',
    'Print',
  ])
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('payment-sheet')).toHaveCount(0)
})

test('on the tablet "Storno done" asks a manager’s PIN, saves at once, and Undo brings the row back', async () => {
  const { page } = tablet
  await open(page)
  // The tablet reads all three, and each has its button: the evidence is a manager's, so it asks a
  // manager's PIN (RR-58). It is staff-level: it reads the refund and the payment without the tip.
  await expect(rows(page)).toHaveCount(3)
  await expect(rowOf(page, '3').getByRole('button')).toHaveText(['See the evidence'])

  const done = new Taps()
  await done.tap(rowOf(page, '1').getByRole('button', { name: 'Storno done' }))
  const sheet = page.getByTestId('pin-sheet')
  await expect(sheet).toContainText('Enter the PIN of someone whose role includes this')
  await expect(sheet).toContainText('We record that the storno is done in')
  await expect(sheet).toContainText("Restro doesn't check it.")
  await typePin(page, '1234')
  await expect(sheet).toContainText(
    "The role behind this PIN doesn't include this. Enter the PIN of someone whose role does.",
  )
  await typePin(page, '4321')
  await expect(toast(page, 'Storno recorded')).toBeVisible()
  await expect(rowOf(page, '1')).toHaveCount(0)
  await expect(rows(page)).toHaveCount(2)
  expect(done.count).toBe(1)

  // The Undo (inside its own toast) takes the answer back as the same manager.
  const undo = new Taps()
  await undo.tap(toast(page, 'Storno recorded').getByRole('button', { name: 'Undo' }))
  await expect(rowOf(page, '1')).toHaveCount(1)
  await expect(rows(page)).toHaveCount(3)
  expect(undo.count).toBe(1)

  // Answered again, it stays answered after a reload.
  await rowOf(page, '1').getByRole('button', { name: 'Storno done' }).click()
  await typePin(page, '4321')
  await expect(toast(page, 'Storno recorded')).toBeVisible()
  await expect(rowOf(page, '1')).toHaveCount(0)
  await page.reload()
  await page.waitForLoadState('networkidle')
  await expect(rowOf(page, '1')).toHaveCount(0)
  await expect(rowOf(page, '3')).toHaveCount(1)
})

test('the Log words the storno and its Undo', async () => {
  const { page } = owner
  await open(page, 'log')
  const log = page.getByTestId('log-list')
  await expect(log).toContainText('Storno done')
  await expect(log).toContainText('Storno taken back')
})

test('the end of the night lists the refund with no storno and the dispute, with their sections', async () => {
  const { page } = owner
  await open(page, 'night')
  // "To fix": one line for the refund with no storno, no amount.
  const fix = page.getByTestId('night-fix-list')
  // Table 1's was answered on the tablet; Table 2's waits.
  await expect(fix.getByTestId('night-fix-storno')).toHaveCount(1)
  await expect(fix.getByTestId('night-fix-storno')).toContainText('Table 2')
  await expect(fix.getByTestId('night-fix-storno')).toContainText('storno not done')
  await expect(fix.getByTestId('night-fix-storno')).not.toContainText('€')

  // Section 5: both refunds of the night, the answered one with who and when.
  const refunds = page.getByTestId('night-refunds-list')
  await expect(refunds.getByTestId('night-refund')).toHaveCount(2)
  await expect(refunds).toContainText('storno not done')
  await expect(refunds).toContainText(/Storno done · /)
  await expect(refunds).toContainText('€5.00')
  await expect(refunds).toContainText('€3.00')

  // Section 6: the disputes opened on the night, each with its answer-by date, then how many are open.
  const disputes = page.getByTestId('night-disputes-list')
  await expect(disputes.getByTestId('night-dispute')).toHaveCount(2)
  await expect(disputes).toContainText(/Answer in .+ by \d{1,2} \w+/)
  await expect(page.getByTestId('night-disputes-open')).toContainText('Disputes still open: 1')

  // A refund opens its payment’s sheet.
  await refunds.getByTestId('night-refund').first().click()
  await expect(page.getByTestId('payment-sheet')).toBeVisible()
  await expect(page.getByTestId('payment-refunds')).toContainText(/Refunded|Partly refunded/)
  await page.keyboard.press('Escape')
})

test('a refund that fails at the provider after its storno asks the manager to check with the accountant', async () => {
  const { page } = owner
  await open(page)
  await rowOf(page, '2').getByRole('button', { name: 'Storno done' }).click()
  await expect(toast(page, 'Storno recorded')).toBeVisible()
  await expect(rowOf(page, '2')).toHaveCount(0)
  // The provider says the refund of Table 2 did not go through: the worker reads the total back.
  await outside('refund-fails 2 300')
  await page.reload()
  await page.waitForLoadState('networkidle')
  const failed = rows(page).filter({ hasText: "didn't go through" })
  await expect(failed).toHaveCount(1)
  await expect(failed).toHaveAttribute('data-kind', 'refund_failed')
  await expect(failed).toContainText(/A refund of €3\.00 didn't go through at .+\./)
  await expect(failed).toContainText('check with your accountant')
  await expect(failed.getByRole('button')).toHaveText(['Got it'])

  // "Got it" clears the row at once; the toast's Undo brings it back (#234).
  const got = new Taps()
  await got.tap(failed.getByRole('button', { name: 'Got it' }))
  await expect(toast(page, 'Noted')).toBeVisible()
  await expect(failed).toHaveCount(0)
  expect(got.count).toBe(1)
  const undo = new Taps()
  await undo.tap(toast(page, 'Noted').getByRole('button', { name: 'Undo' }))
  await expect(failed).toHaveCount(1)
  expect(undo.count).toBe(1)

  // Said again, it stays gone after a reload; the Log and the end of the night keep who.
  await failed.getByRole('button', { name: 'Got it' }).click()
  await expect(toast(page, 'Noted')).toBeVisible()
  await expect(failed).toHaveCount(0)
  await page.reload()
  await page.waitForLoadState('networkidle')
  await expect(rows(page).filter({ hasText: "didn't go through" })).toHaveCount(0)
  await open(page, 'log')
  await expect(page.getByTestId('log-list')).toContainText("Seen: refund that didn't go through")
  await open(page, 'night')
  await expect(page.getByTestId('night-refunds-list')).toContainText(
    /didn't go through at .+ · Seen: refund that didn't go through · /,
  )
})
