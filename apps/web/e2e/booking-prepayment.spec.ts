// A booking's prepayment on the booking page (#582; spec #322, Implementation Decisions 4; D136), on
// a production build, on a phone: Booking Club's Demo Bar (scripts/seed-booking-e2e.ts).
//
//   - always: the page sends ONE Content-Security-Policy, the guest policy (the card form's script
//     and frame hosts, Turnstile) and the page's frame-ancestors together (#613): two headers would
//     each be enforced, and the stricter one would block the card form or the club's own site;
//   - always: a page opened before the club set its prepayment still shows the pay step (#1283);
//   - always: a prepayment the club changed after the page read its file is confirmed first, with
//     both amounts and nothing booked before it (D222, #1480);
//   - in the provider's test mode only: the form shows the amount and the club's own prepayment
//     and refund wording; Send opens the card form, inside a frame from an origin the policy allows;
//     a test card holds the amount ("Your card holds …"), and the club's Confirm takes it.
//
// The test-mode half runs only where the sandbox is set up, and is skipped everywhere else (CI
// included), because it needs Martin's test keys and a connected test account (D125: never a live
// one), and the platform's prepayment gate open on the test servers:
//
//   STRIPE_SANDBOX_E2E=1
//   STRIPE_SECRET_KEY            the platform's restricted test key (the harness's worker pays through it)
//   NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY   its publishable key, set before `next build` (inlined)
//   STRIPE_E2E_ACCOUNT           a connected test account (acct_…) that takes card payments
//   PREPAYMENTS_ALLOWED=true     the gate (`prepaymentsAllowed`), passed on to the test servers
//
// The other half is the prepay harness (apps/worker/src/e2e/prepay-harness.ts): a worker with the
// payment jobs through the real provider, which also sends the club's Confirm. Cloudflare's
// Turnstile script is stubbed in the page. No key is read or printed here.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { expect, type Page, test } from '@playwright/test'
import { stringsFor } from '@restro/shell'

import { expectNoSidewaysScroll, fillGuest, openBooking, PHONE_390 } from './booking-guest'
import { runScript } from './global-setup'

test.use(PHONE_390)
test.describe.configure({ mode: 'serial' })

const PORT = Number(process.env.E2E_PORT ?? 3100)
const SIM = `127.0.0.1:${PORT + 3}`

const SANDBOX =
  process.env.STRIPE_SANDBOX_E2E === '1' &&
  !!process.env.STRIPE_SECRET_KEY &&
  !!process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY &&
  !!process.env.STRIPE_E2E_ACCOUNT &&
  process.env.PREPAYMENTS_ALLOWED === 'true'

interface Seeded {
  readonly path: string
  readonly open: string
  readonly closed: string
}

function lastLine<T>(output: string, event: string): T {
  const line = output
    .split('\n')
    .reverse()
    .find((candidate) => candidate.includes(event))
  if (!line) throw new Error(`the seed printed no ${event}:\n${output}`)
  return JSON.parse(line) as T
}

const seed = (): Seeded =>
  lastLine<Seeded>(
    runScript('./scripts/seed-booking-e2e.ts', 'seed', SIM, 'on'),
    'seed_booking_e2e_done',
  )

/** The directives of one policy, by name. */
function directives(policy: string): Map<string, string[]> {
  return new Map(
    policy
      .split(';')
      .map((part) => part.trim().split(/\s+/))
      .filter((words) => words[0] !== undefined && words[0] !== '')
      .map(([name, ...values]) => [name as string, values]),
  )
}

/** True when `origin` is one a source list allows (an exact origin, or a `https://*.` wildcard). */
function allows(sources: readonly string[], origin: string): boolean {
  return sources.some((source) => {
    if (source === origin) return true
    const wild = /^https:\/\/\*\.(.+)$/.exec(source)
    return wild !== null && origin.startsWith('https://') && origin.endsWith(`.${wild[1]}`)
  })
}

/** The booking page's Content-Security-Policy headers, as the server sends them. */
async function policiesOf(page: Page, path: string): Promise<string[]> {
  const response = await page.request.get(`${path}?lang=en`)
  expect(response.status()).toBe(200)
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'content-security-policy')
    .map((header) => header.value)
}

test('the booking page sends one policy: the card form’s and Turnstile’s hosts with frame-ancestors (#613)', async ({
  page,
}) => {
  const { path } = seed()
  const policies = await policiesOf(page, path)
  expect(policies, 'one Content-Security-Policy header').toHaveLength(1)
  const policy = directives(policies[0] as string)
  expect(policy.get('frame-ancestors')?.length ?? 0).toBeGreaterThan(0)
  expect(policy.get('frame-src')).toContain('https://challenges.cloudflare.com')
  expect(policy.get('script-src')).toContain('https://challenges.cloudflare.com')
  // The card form's own hosts ride in the same header: at least one https frame origin beyond
  // Turnstile's, and the script beside it.
  const frames = (policy.get('frame-src') ?? []).filter(
    (source) => source !== 'https://challenges.cloudflare.com',
  )
  expect(frames.length).toBeGreaterThan(0)
  expect(frames.every((source) => source.startsWith('https://'))).toBe(true)
})

test('a page opened before the club set its prepayment shows the pay step with no refresh (#1283)', async ({
  page,
}) => {
  // The published file names no prepayment; the server, asked later, wants one. Both of its answers
  // are played here, so no provider is needed.
  const { path, open } = seed()
  await page.route('**/api/booking', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ json: { ok: true, prepayment: { handle: 'h'.repeat(22) } } })
      : route.fallback(),
  )
  await page.route('**/api/booking/payment?*', (route) =>
    route.fulfill({
      json: {
        state: 'preparing',
        terms: {
          amount_minor: 5000,
          currency: 'EUR',
          wording: { en: 'The club holds a prepayment.' },
          refund_wording: { en: 'It comes back if you cancel the day before.' },
        },
        form: null,
      },
    }),
  )
  await openBooking(page, path)
  await expect(page.locator('[data-part="booking.prepayment"]')).toHaveCount(0)
  await page.getByLabel('Night').selectOption(open)
  await fillGuest(page, 'Mira Ivanova')
  await page.getByRole('button', { name: 'Send the request' }).click()

  const paying = page.getByRole('status')
  await expect(paying).toContainText('50.00', { timeout: 20_000 })
  await expect(paying).toContainText('The club holds a prepayment.')
  await expect(paying).toContainText('It comes back if you cancel the day before.')
  await expect(paying).toContainText('Getting the card form ready…')
  await expect(page.getByRole('button', { name: 'Send the request' })).toHaveCount(0)
})

test('a prepayment that changed since the page was read is confirmed first (#1480)', async ({
  page,
}) => {
  test.skip(SANDBOX, 'the test-mode half connects the provider’s own account to this venue')
  const words = stringsFor('en_US').booking
  const { path, open } = seed()
  runScript('./scripts/seed-booking-e2e.ts', 'prepay', 'sim-pay', 'simpay_booking_e2e')
  const requests = () =>
    lastLine<{ rows: unknown[] }>(
      runScript('./scripts/seed-booking-e2e.ts', 'requested', open),
      'seed_booking_e2e_requested',
    ).rows.length
  const before = requests()

  try {
    await openBooking(page, path)
    await expect(page.locator('[data-part="booking.prepayment"]')).toContainText('20.00')
    await page.getByLabel('Night').selectOption(open)
    await fillGuest(page, 'Mira Ivanova')
    runScript('./scripts/seed-booking-e2e.ts', 'prepayment', '3000')

    // Up: both amounts, and nothing in the club's book.
    const send = page.getByRole('button', { name: words.send, exact: true })
    const question = page.locator('[data-price-check]')
    await send.click()
    await expect(question).toContainText(words.prepaymentChanged.title, { timeout: 20_000 })
    await expect(question).toContainText(/20\.00 → .*30\.00/)
    await expect(question).toBeInViewport()
    await expectNoSidewaysScroll(page)
    expect(requests()).toBe(before)

    // Back: the form, as the guest left it.
    await question.getByRole('button', { name: words.prepaymentChanged.back }).click()
    await expect(question).toHaveCount(0)
    await expect(page.getByLabel('Name')).toHaveValue('Mira Ivanova')
    await expect(page.locator('[data-part="booking.prepayment"]')).toContainText('30.00')

    // Down, once more, and confirmed: one booking, at the last amount.
    runScript('./scripts/seed-booking-e2e.ts', 'prepayment', '2500')
    await send.click()
    await expect(question).toContainText(/30\.00 → .*25\.00/, { timeout: 20_000 })
    expect(requests()).toBe(before)
    await question.getByRole('button', { name: words.send, exact: true }).click()
    await expect(page.getByRole('status')).toContainText('25.00', { timeout: 20_000 })
    expect(requests()).toBe(before + 1)
  } finally {
    // The other booking specs share this venue: no prepayment is left on.
    seed()
  }
})

test.describe('in the provider’s test mode', () => {
  test.skip(
    !SANDBOX,
    'the provider sandbox is not set up (STRIPE_SANDBOX_E2E, the test keys, PREPAYMENTS_ALLOWED)',
  )

  let harness: ChildProcessWithoutNullStreams
  let seeded: Seeded
  let club: { tenant_id: string; venue_id: string; wording: string; refund_wording: string }
  const events: Record<string, unknown>[] = []

  /** Sends the harness one command and waits for the next line of `event` it prints. */
  async function ask(command: string, event: string): Promise<Record<string, unknown>> {
    const before = events.filter((line) => line.event === event).length
    harness.stdin.write(`${command}\n`)
    await expect
      .poll(() => events.filter((line) => line.event === event).length, { timeout: 30_000 })
      .toBeGreaterThan(before)
    return events.filter((line) => line.event === event).at(-1) as Record<string, unknown>
  }

  test.beforeAll(async () => {
    test.setTimeout(180_000)
    seeded = seed()
    club = lastLine(
      runScript(
        './scripts/seed-booking-e2e.ts',
        'prepay',
        'stripe',
        process.env.STRIPE_E2E_ACCOUNT ?? '',
      ),
      'seed_booking_e2e_prepay',
    )
    const workerDir = fileURLToPath(new URL('../../worker/', import.meta.url))
    harness = spawn(process.execPath, ['--import', 'tsx', 'src/e2e/prepay-harness.ts'], {
      cwd: workerDir,
      env: { ...process.env, LOG_LEVEL: 'warn', PAYMENTS_ENV: 'test' },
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
    harness.on('exit', (exitCode) => {
      if (exitCode !== 0) events.push({ event: 'prepay_harness_failed', exitCode })
    })
    await expect
      .poll(
        () =>
          events.find(
            (line) =>
              line.event === 'prepay_harness_ready' || line.event === 'prepay_harness_failed',
          ),
        { timeout: 120_000 },
      )
      .toBeTruthy()
    if (!events.some((line) => line.event === 'prepay_harness_ready')) {
      throw new Error('the prepay harness did not start (see its stderr)')
    }
  })

  test.afterAll(async () => {
    // The next booking spec's `seed` turns the prepayment off again; this one leaves it now.
    seed()
    if (harness === undefined || harness.exitCode !== null) return
    harness.stdin.end()
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    if (harness.exitCode === null) harness.kill()
  })

  test('the card is held at booking inside an allowed frame, and Confirm takes it', async ({
    page,
  }) => {
    test.setTimeout(300_000)
    await openBooking(page, seeded.path)

    // The wording before Send: the amount, and the club's own two texts.
    const terms = page.locator('[data-part="booking.prepayment"]')
    await expect(terms).toContainText('Prepayment')
    await expect(terms).toContainText(/The club asks for a prepayment of €20\.00\./)
    await expect(terms).toContainText(club.wording)
    await expect(terms).toContainText(club.refund_wording)

    const name = `Prepay ${Date.now()}`
    await page.getByLabel('Night').selectOption(seeded.open)
    await fillGuest(page, name)
    await page.getByRole('button', { name: 'Send the request' }).click()

    // The card form: the provider's, in the slot the face placed, framed from an allowed origin.
    const frame = page.locator('[data-slot="pay.form"] iframe').first()
    await expect(frame).toBeVisible({ timeout: 60_000 })
    const src = await frame.getAttribute('src')
    const [policy] = await policiesOf(page, seeded.path)
    expect(src, 'the card form has an address').not.toBeNull()
    expect(allows(directives(policy ?? '').get('frame-src') ?? [], new URL(src ?? '').origin)).toBe(
      true,
    )

    const card = page.frameLocator('[data-slot="pay.form"] iframe').first()
    await card.getByPlaceholder(/1234 1234 1234 1234/).fill('4242 4242 4242 4242')
    await card.getByPlaceholder(/MM \/ YY/).fill('12 / 34')
    await card.getByPlaceholder(/CVC/).fill('123')
    const postal = card.getByPlaceholder(/ZIP|Postal/i)
    if (await postal.count()) await postal.first().fill('12345')
    const pay = page.locator('[data-slot="pay.form.submit"]')
    // The button is the page's own main button, not a line of plain text under the form (#1238).
    expect((await pay.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44)
    await expect(pay).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await pay.click()

    // Held, in the page's words, and in the club's book.
    await expect(page.getByRole('status')).toContainText(
      'Your card holds €20.00. It is taken only when the club confirms.',
      { timeout: 120_000 },
    )
    const booked = lastLine<{ id: string }>(
      runScript('./scripts/seed-booking-e2e.ts', 'booked', seeded.open, name),
      'seed_booking_e2e_booked',
    )
    await expect
      .poll(async () => (await ask(`state ${booked.id}`, 'prepay_harness_state')).prepayState, {
        timeout: 60_000,
      })
      .toBe('held')

    // The club's Confirm takes it.
    expect(
      await ask(
        `confirm ${club.tenant_id} ${club.venue_id} ${booked.id}`,
        'prepay_harness_confirmed',
      ),
    ).toMatchObject({ status: 'accepted' })
    await expect
      .poll(async () => await ask(`state ${booked.id}`, 'prepay_harness_state'), {
        timeout: 120_000,
        intervals: [2_000],
      })
      .toMatchObject({ prepayState: 'taken', paymentState: 'captured' })
    // A request's page stops asking once the card is held; reloaded, the tab asks again.
    await page.reload()
    await expect(page.getByRole('status')).toContainText('The prepayment of €20.00 is taken.', {
      timeout: 60_000,
    })
  })
})
