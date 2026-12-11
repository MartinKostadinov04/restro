// A refused card on the guest page (#597), on a production build, against the simulated POS and the
// simulated card provider. The other half is the pay harness on the worker's side
// (apps/worker/src/e2e/pay-harness.ts) with the simulated provider on in its process
// (`WORKER_PAYMENTS_SIM=on`): its card side is then the process's shared simulated provider, which
// the simulated provider's control on the harness's health port sets from here
// (apps/worker/src/payments/sim-pay-control.ts, `POST /internal/sim-pay/control` with the harness's
// own service token). The control makes the next hold refused with a named code, or the bank decline
// the next card the guest presents.
//
// The screen, on the renderer in both Styles (guest-faces.ts), table 1 with a waiter's sent order:
//
//   - the provider refuses the payment's hold: the page ends on "We couldn't prepare this payment.
//     Nothing was charged. Ask your waiter.", Back to the bill leads to a bill with nothing being
//     paid and Pay offered again, and nothing reached the POS's payment tables;
//   - the bank declines the guest's card: the card form stays open with Pay later, never "Paid",
//     the payment still waits for the guest and nothing reached the POS; another card at the same
//     form ends on "Paid" with the payment number, the bill closed once on the POS;
//   - (one Style: the words are the shell's) the card is held and the provider refuses the capture:
//     "The venue is checking the payment", never "Paid".
//
// The shared bill, through the guest API as the page drives it (`PAY_HARNESS_MODE=share`): one part
// held, then the provider refuses a second part's hold (that part is let go, the first stays held
// and the amount comes back to the rest), then the bank declines the card for "The rest" (that part
// stays at its card form, the first still held); another card holds it, and the share is closed
// once and captured. Throughout, the parts left are ones a guest can pay or a waiter can see.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { type APIRequestContext, devices, expect, type Page, test } from '@playwright/test'

import { faceRoot, ORDER_STYLES, type OrderStyle, showPaying, styleDesign } from './guest-faces'

test.use({ ...devices['Pixel 7'] })

/** Cloudflare's dummy token, which its test secret passes (playwright.config.ts). */
const HUMAN_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX'
const SETTLED = { timeout: 90_000, intervals: [500, 1_000] }
/** How long the worker is given to read the provider after the guest comes back from the form. */
const READ_BACK_MS = 8_000
/** A phone's gap between two pay-like starts (`payGap`, core's `guest-limits.ts`). */
const PAY_GAP_MS = 15_500
/**
 * The harness's own service token, the bearer of its internal endpoints (the control among them):
 * for this spec's harness only, never a real one.
 */
const CONTROL_TOKEN = 'e2e-only-sim-pay-control-token-not-used-anywhere-else-0123'

/** Cloudflare's script, stubbed: every widget answers at once with Cloudflare's dummy token. */
const TURNSTILE_STUB = `window.turnstile = {
  render(_container, options) { window.__turnstileOptions = options; return 'w1' },
  execute() { window.__turnstileOptions.callback('XXXX.DUMMY.TOKEN.XXXX') },
  remove() {},
}`

type Bill = {
  state: string
  rows: { article: string; note: string | null }[]
  /** What was paid on the bill, in minor units: 0 when no close with a payment was sent. */
  paidMinor: number
}

/** A running pay harness with the simulated provider on in its process, and what it said. */
class Harness {
  readonly events: Record<string, unknown>[] = []
  private readonly process: ChildProcessWithoutNullStreams
  private controlPort = 0

  constructor(env: Record<string, string>) {
    const workerDir = fileURLToPath(new URL('../../worker/', import.meta.url))
    this.process = spawn(process.execPath, ['--import', 'tsx', 'src/e2e/pay-harness.ts'], {
      cwd: workerDir,
      env: {
        ...process.env,
        LOG_LEVEL: 'warn',
        PAYMENTS_ENV: 'test',
        STRIPE_SECRET_KEY: '',
        WORKER_PAYMENTS_SIM: 'on',
        REVEAL_SERVICE_TOKEN: CONTROL_TOKEN,
        ...env,
      },
    })
    let buffer = ''
    this.process.stdout.setEncoding('utf8')
    this.process.stdout.on('data', (chunk: string) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim().startsWith('{'))
          this.events.push(JSON.parse(line) as Record<string, unknown>)
      }
    })
    let stderr = ''
    this.process.stderr.setEncoding('utf8')
    this.process.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000)
    })
    this.process.on('exit', (exitCode) => {
      if (exitCode !== 0) this.events.push({ event: 'pay_harness_failed', exitCode, stderr })
    })
  }

  /** Waits for the harness's JSON line with `event` (and `paymentId`, when given) after `after`. */
  async said(event: string, paymentId?: string, after = 0, timeout = 120_000) {
    const find = () =>
      this.events
        .slice(after)
        .find(
          (line) =>
            line.event === 'pay_harness_failed' ||
            (line.event === event && (paymentId === undefined || line.paymentId === paymentId)),
        ) ?? null
    await expect.poll(find, { timeout }).not.toBeNull()
    const failed = this.events.find((line) => line.event === 'pay_harness_failed')
    if (failed) throw new Error(`the pay harness failed: ${JSON.stringify(failed)}`)
    return find() as Record<string, unknown>
  }

  async ready() {
    const ready = await this.said('pay_harness_ready')
    this.controlPort = Number(ready.control)
    expect(this.controlPort).toBeGreaterThan(0)
    return ready
  }

  /** Sets the simulated provider from outside the harness's process, as a walk would. */
  async control(body: Record<string, unknown>): Promise<void> {
    // `localhost`: the internal endpoints answer a private host name only.
    const response = await fetch(`http://localhost:${this.controlPort}/internal/sim-pay/control`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(response.status).toBe(200)
  }

  /** The guest finishes the card form; what the card did at the provider (`held`, `failed`). */
  async pay(paymentId: string): Promise<string> {
    const after = this.events.length
    this.process.stdin.write(`pay ${paymentId}\n`)
    return String((await this.said('pay_harness_paid', paymentId, after)).status)
  }

  /** Every guest of a share finishes their card form: how many were held, how many declined. */
  async holds(paymentId: string): Promise<{ paid: number; declined: number }> {
    const after = this.events.length
    this.process.stdin.write(`holds ${paymentId}\n`)
    const said = await this.said('pay_harness_holds_paid', paymentId, after)
    return { paid: Number(said.paid), declined: Number(said.declined) }
  }

  /** The bills on the POS's payment tables, as the harness reads them from the simulator. */
  async paymentTableBills(): Promise<Bill[]> {
    const after = this.events.length
    this.process.stdin.write('bills\n')
    return (await this.said('pay_harness_bills', undefined, after)).bills as Bill[]
  }

  async stop(): Promise<void> {
    if (this.process.exitCode !== null) return
    const exited = new Promise((resolve) => this.process.once('exit', resolve))
    this.process.stdin.end()
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 30_000))])
    if (this.process.exitCode === null) this.process.kill()
  }
}

/** A page run of the harness: table 1's guest page, drawn in `style`. */
function pageRun(style: OrderStyle) {
  const run = { harness: null as Harness | null, path: '', code: '' }

  test.beforeAll(async () => {
    test.setTimeout(180_000)
    run.harness = new Harness({
      PAY_HARNESS_PAGE: '1',
      PAY_HARNESS_DESIGN: JSON.stringify(styleDesign(style)),
    })
    const ready = await run.harness.ready()
    run.path = String(ready.path)
    run.code = String(ready.code)
  })

  test.afterAll(async () => {
    await run.harness?.stop()
  })

  return {
    get harness(): Harness {
      if (run.harness === null) throw new Error('the pay harness did not start')
      return run.harness
    },

    /** Opens the page on table 1 and brings up its bill and paying. */
    async openPaying(page: Page): Promise<void> {
      await page.route('https://challenges.cloudflare.com/turnstile/**', (route) =>
        route.fulfill({ contentType: 'text/javascript', body: TURNSTILE_STUB }),
      )
      await page.goto(`${run.path}?lang=en#t=${run.code}`)
      await expect(faceRoot(page)).toBeVisible({ timeout: 20_000 })
      await showPaying(page)
    },

    /** Pays the whole bill: taps until the card form opens (a phone's gap between payments). */
    async startWhole(page: Page): Promise<void> {
      await expect(async () => {
        const whole = page.locator('[data-slot="pay.whole"]')
        if (await whole.isVisible()) await whole.click({ timeout: 5_000 })
        const start = page.locator('[data-slot="pay.start"]')
        if (await start.isVisible()) await start.click({ timeout: 5_000 })
        await expect(page.locator('[data-pay-screen="card"]')).toBeVisible({ timeout: 10_000 })
      }).toPass({ timeout: 90_000, intervals: [5_000] })
      await expect(page.locator('[data-slot="pay.form.submit"]')).toBeVisible(SETTLED)
    },

    /** The phone's payment, by the handle the page keeps; its id and state. */
    async paymentOf(page: Page, request: APIRequestContext) {
      const handle = await page.evaluate(() => {
        for (let i = 0; i < localStorage.length; i += 1) {
          const value = localStorage.getItem(localStorage.key(i) ?? '') ?? ''
          const found = /^([A-Za-z0-9_-]{22})\|/.exec(value)
          if (found) return found[1] ?? null
        }
        return null
      })
      expect(handle).not.toBeNull()
      const read = await request.get('/api/guest/payment', {
        headers: {
          Authorization: `Table ${run.code}`,
          'X-Restro-Phone': randomBytes(16).toString('base64url'),
          'X-Restro-Payment': String(handle),
        },
      })
      expect(read.status()).toBe(200)
      return (await read.json()) as { id: string; state: string }
    },
  }
}

for (const style of ORDER_STYLES) {
  test.describe(`a refused card on the screen, in ${style}`, () => {
    test.describe.configure({ mode: 'serial' })
    const run = pageRun(style)

    test('the provider refuses the hold: "Nothing was charged", and Back to the bill offers Pay again', async ({
      page,
    }) => {
      test.setTimeout(180_000)
      const { harness } = run
      await run.openPaying(page)
      await harness.control({ do: 'refuse', step: 'hold', code: 'not_supported' })
      await page.locator('[data-slot="pay.whole"]').click()
      await page.locator('[data-slot="pay.start"]').click()

      // What the guest is told: calmly, that nothing was charged, and who can help.
      const ended = page.locator('[data-pay-screen="ended"]')
      await expect(ended).toBeVisible(SETTLED)
      await expect(ended).toContainText(
        /We couldn.t prepare this payment\. Nothing was charged\. Ask your waiter\./,
      )
      await expect(page.locator('[data-pay-screen="paid"]')).toHaveCount(0)
      expect(await harness.paymentTableBills()).toEqual([])

      // Back to the bill: every line is owed again, none being paid, and Pay is offered.
      await page.locator('[data-slot="pay.back"]').click()
      await expect(page.locator('[data-slot="pay.choose"]')).toBeVisible(SETTLED)
      await expect(page.locator('[data-being-paid]')).toHaveCount(0, SETTLED)
      await page.locator('[data-slot="pay.whole"]').click()
      await expect(page.locator('[data-slot="pay.start"]')).toBeEnabled()
    })

    test('the bank declines the card: the form stays open with Pay later; another card ends on Paid', async ({
      page,
      request,
    }) => {
      test.setTimeout(240_000)
      const { harness } = run
      await run.openPaying(page)
      await harness.control({ do: 'decline_card' })
      await run.startWhole(page)
      const submit = page.locator('[data-slot="pay.form.submit"]')
      const { id: paymentId } = await run.paymentOf(page, request)

      // The bank declines the card the guest entered, and the guest comes back to the page.
      expect(await harness.pay(paymentId)).toBe('failed')
      await submit.click()
      // The worker reads the provider: the payment still waits for the guest, at the same form.
      await page.waitForTimeout(READ_BACK_MS)
      expect((await run.paymentOf(page, request)).state).toBe('awaiting_guest')
      await expect(page.locator('[data-pay-screen="card"]')).toBeVisible()
      await expect(page.locator('[data-slot="pay.later"]')).toBeVisible()
      await expect(page.locator('[data-pay-screen="paid"]')).toHaveCount(0)
      // Nothing reached the POS: the bill is the table's, as it was.
      expect(await harness.paymentTableBills()).toEqual([])

      // Another card at the same form: held, then closed on the POS and captured.
      await expect(submit).toBeEnabled()
      expect(await harness.pay(paymentId)).toBe('held')
      await submit.click()
      await expect(page.locator('[data-pay-screen="paid"]')).toBeVisible({ timeout: 120_000 })
      await expect(page.locator('[data-slot="pay.number"]')).toHaveText(/^[A-Z0-9]{5}$/)
      const bills = await harness.paymentTableBills()
      expect(bills).toHaveLength(1)
      expect(bills[0]?.state).toBe('closed')
    })
  })
}

test.describe('a capture the provider refuses, on the screen', () => {
  // The wording is the shell's, the same in every Style: one Style is enough here.
  const run = pageRun('basic')

  test('the card is held, the capture refused before the close: "Nothing was charged", and Back offers Pay again', async ({
    page,
    request,
  }) => {
    test.setTimeout(240_000)
    const { harness } = run
    await run.openPaying(page)
    await harness.control({ do: 'refuse', step: 'capture', code: 'capture_refused' })
    await run.startWhole(page)
    const { id: paymentId } = await run.paymentOf(page, request)
    expect(await harness.pay(paymentId)).toBe('held')
    await page.locator('[data-slot="pay.form.submit"]').click()

    // D202: the money is taken before the POS closes the bill. The provider refused it, so no
    // close was sent, the lines went back and the hold was let go. The guest is told nothing was
    // charged (not that the bill changed), never "Paid".
    const ended = page.locator('[data-pay-screen="ended"]')
    await expect(ended).toBeVisible({ timeout: 120_000 })
    await expect(ended).toContainText(
      /The payment wasn.t completed. Nothing was charged. Any amount your bank reserved will be released./,
    )
    await expect(page.locator('[data-pay-screen="paid"]')).toHaveCount(0)
    expect((await run.paymentOf(page, request)).state).toBe('released')
    // The lines were isolated, then moved back: the payment table's bill is left with no rows, and
    // the simulator closes a bill emptied that way (`emptiedBill: 'closes'`, as the POS does). No
    // close with a payment was sent: nothing is paid on it, so no receipt.
    const bills = await harness.paymentTableBills()
    expect(bills).toHaveLength(1)
    expect(bills[0]?.rows).toEqual([])
    expect(bills[0]?.paidMinor).toBe(0)

    // Back to the bill: every line is owed again, none being paid, and Pay is offered.
    await page.locator('[data-slot="pay.back"]').click()
    await expect(page.locator('[data-slot="pay.choose"]')).toBeVisible(SETTLED)
    await expect(page.locator('[data-being-paid]')).toHaveCount(0, SETTLED)
    await page.locator('[data-slot="pay.whole"]').click()
    await expect(page.locator('[data-slot="pay.start"]')).toBeEnabled()
  })
})

type Share = {
  id: string
  state: string
  sharedMinor: number
  heldMinor: number
  claimedMinor: number
  leftMinor: number
  minimumMinor: number
  holds: number
  mine: { state: string; amountMinor: number; form: { provider: string } | null } | null
} | null

test.describe('a refused part of a shared bill', () => {
  let harness: Harness
  let code = ''

  test.beforeAll(async () => {
    test.setTimeout(180_000)
    harness = new Harness({ PAY_HARNESS_MODE: 'share' })
    code = String((await harness.ready()).code)
  })

  test.afterAll(async () => {
    await harness?.stop()
  })

  /** One phone at the table: its own phone value, and the handle of its own part, once it has one. */
  function phone(request: APIRequestContext) {
    const value = randomBytes(16).toString('base64url')
    let handle: string | null = null
    let lastStart = 0
    const headers = (extra: Record<string, string> = {}) => ({
      Authorization: `Table ${code}`,
      'X-Restro-Phone': value,
      ...extra,
    })
    const held = (): Record<string, string> =>
      handle === null ? {} : { 'X-Restro-Payment': handle }
    const api = {
      async lines() {
        const response = await request.get('/api/guest/state?view=bill', { headers: headers() })
        expect(response.status()).toBe(200)
        const state = (await response.json()) as {
          bill: { parts: { lines: { id: string; quantity: string; amountMinor: number }[] }[] }
        }
        return state.bill?.parts.flatMap((part) => part.lines) ?? []
      },
      async share(): Promise<Share> {
        const response = await request.get('/api/guest/share', { headers: headers(held()) })
        expect(response.status()).toBe(200)
        return (await response.json()) as Share
      },
      async act(command: Record<string, unknown>, human = false) {
        if (human) {
          // A phone starts one payment in 15 seconds.
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, lastStart + PAY_GAP_MS - Date.now())),
          )
          lastStart = Date.now()
        }
        const response = await request.post('/api/guest/actions', {
          headers: headers(held()),
          data: {
            command: { actionId: randomUUID(), ...command },
            ageMs: 50,
            view: 'bill',
            ...(human ? { check: { humanToken: HUMAN_TOKEN } } : {}),
          },
        })
        expect(response.status()).toBe(200)
        const answer = (await response.json()) as {
          result: { status: string; code: string | null; subjectId: string | null }
          handle: string | null
        }
        if (answer.handle !== null) handle = answer.handle
        return answer
      },
      /** Asks for a part of the share: an amount, or "The rest". */
      hold(paymentId: string, minor: number | 'rest') {
        return api.act(
          {
            kind: 'share.hold',
            paymentId,
            part: minor === 'rest' ? { kind: 'rest' } : { kind: 'amount', minor },
            tipMinor: null,
            tipPercent: null,
          },
          true,
        )
      },
      /** Comes back from the card form. */
      returned() {
        return api.act({ kind: 'share.returned' })
      },
    }
    return api
  }

  test('one part refused, another declined at the form: the held part stays, and the rest is paid again', async ({
    request,
  }) => {
    test.setTimeout(300_000)
    const first = phone(request)
    const second = phone(request)
    const third = phone(request)
    const table = phone(request)

    await expect.poll(async () => (await first.lines()).length, SETTLED).toBeGreaterThanOrEqual(2)
    const lines = await first.lines()
    const total = lines.reduce((sum, line) => sum + line.amountMinor, 0)
    const started = await first.act(
      {
        kind: 'share.start',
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
      true,
    )
    expect(started.result).toMatchObject({ status: 'accepted', code: null })
    const paymentId = started.result.subjectId as string
    await expect.poll(async () => (await table.share())?.state, SETTLED).toBe('awaiting_guest')
    const minimum = (await table.share())?.minimumMinor ?? 0
    const partMinor = Math.max(minimum, Math.floor(total / 3))
    expect(total - partMinor).toBeGreaterThanOrEqual(minimum)

    // The first phone's part is held.
    expect((await first.hold(paymentId, partMinor)).result.status).toBe('accepted')
    await expect
      .poll(async () => (await first.share())?.mine?.state, SETTLED)
      .toBe('awaiting_guest')
    expect(await harness.holds(paymentId)).toEqual({ paid: 1, declined: 0 })
    expect((await first.returned()).result.status).toBe('accepted')
    await expect.poll(async () => (await first.share())?.mine?.state, SETTLED).toBe('held')

    // The provider refuses the second phone's hold: that part is let go, nothing charged, the
    // first part still held and its amount back in what is left.
    await harness.control({ do: 'refuse', step: 'hold', code: 'not_supported' })
    expect((await second.hold(paymentId, partMinor)).result.status).toBe('accepted')
    await expect.poll(async () => (await second.share())?.mine?.state, SETTLED).toBe('released')
    expect(await table.share()).toMatchObject({
      state: 'awaiting_guest',
      heldMinor: partMinor,
      leftMinor: total - partMinor,
      holds: 1,
    })
    expect((await first.share())?.mine?.state).toBe('held')

    // The bank declines the third phone's card for "The rest": that part stays at its card form.
    await harness.control({ do: 'decline_card' })
    expect((await third.hold(paymentId, 'rest')).result.status).toBe('accepted')
    await expect
      .poll(async () => (await third.share())?.mine?.state, SETTLED)
      .toBe('awaiting_guest')
    expect(await harness.holds(paymentId)).toEqual({ paid: 0, declined: 1 })
    expect((await third.returned()).result.status).toBe('accepted')
    await new Promise((resolve) => setTimeout(resolve, READ_BACK_MS))
    const declined = await third.share()
    expect(declined?.mine?.state).toBe('awaiting_guest')
    expect(declined?.mine?.form?.provider).toBeTruthy()
    expect(declined).toMatchObject({ state: 'awaiting_guest', heldMinor: partMinor, holds: 2 })
    expect((await first.share())?.mine?.state).toBe('held')
    expect(await harness.paymentTableBills()).toEqual([])

    // Another card at the same form: the rest is held, the share closed once and captured.
    expect(await harness.holds(paymentId)).toEqual({ paid: 1, declined: 0 })
    expect((await third.returned()).result.status).toBe('accepted')
    await expect.poll(async () => (await table.share())?.state, SETTLED).toBe('captured')
    expect((await table.share())?.heldMinor).toBe(total)
    expect((await first.share())?.mine?.state).toBe('captured')
    expect((await third.share())?.mine?.state).toBe('captured')
    expect((await second.share())?.mine?.state).toBe('released')
    const bills = await harness.paymentTableBills()
    expect(bills).toHaveLength(1)
    expect(bills[0]?.state).toBe('closed')
  })
})
