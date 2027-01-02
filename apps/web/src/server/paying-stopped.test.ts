// What a guest's own phone reads when card payments stop in the middle (#1290, D214 number 7),
// walked from the payment's rows through the guest routes and the page's own client to the words
// drawn, in both languages. The phone says "nothing was charged" only once Restro's own "capture
// stopped" record exists or the payment ended without a charge, and "being checked" until then.
// Needs a real Postgres; no provider and no POS is called.

import { randomBytes, randomUUID } from 'node:crypto'
import { hashTableCode, newId, serviceDate } from '@restro/core'
import { createArea, createTable } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService, forgetGuestCodes, hashPaymentHandle } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  checkingText,
  endText,
  type PaymentView,
  payScreen,
  pendingText,
  type ShareView,
  shareChargedText,
  shareEndText,
  shareScreen,
  stringsFor,
} from '@restro/shell'
import fc from 'fast-check'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTableServices,
  newPhoneValue,
  payHandleKey,
  shareHandleKey,
} from '@/guest/services-client'
import { type GuestApiDeps, handleGuestPayment, handleGuestState } from './guest-api'
import {
  appDatabaseUrl,
  changedDuring,
  hasDatabase,
  openOwnerPool,
  testSlug,
} from './test-database'

const SEED = ['restro', 'system', 'test-seed'] as const
const ACCOUNT = `simacct_${randomUUID().replaceAll('-', '')}`

const LOCALES = ['en_US', 'bg_BG'] as const
type Said = Record<(typeof LOCALES)[number], string>

const PAUSED: Said = {
  en_US: 'Card payments are paused right now. Nothing was charged. Ask your waiter.',
  bg_BG: 'Плащането с карта е спряно в момента. Картата ви не е таксувана. Попитайте сервитьора.',
}
const PENDING: Said = {
  en_US: 'If your bank shows the amount as pending, it drops off within a few days.',
  bg_BG: 'Ако банката ви показва сумата като чакаща, тя ще изчезне до няколко дни.',
}
const PAUSED_HELD: Said = {
  en_US: `${PAUSED.en_US} ${PENDING.en_US}`,
  bg_BG: `${PAUSED.bg_BG} ${PENDING.bg_BG}`,
}
const CHECKED: Said = {
  en_US: 'Your payment is being checked Do not pay again. Ask your waiter.',
  bg_BG: 'Плащането ви се проверява Не плащайте отново. Попитайте сервитьора.',
}

const VENUE_CHECKS: Said = {
  en_US:
    'The venue is checking the payment You don’t need to do anything. If you have a question, call a waiter.',
  bg_BG:
    'Заведението проверява плащането Не е нужно да правите нищо. Ако имате въпрос, повикайте сервитьор.',
}

/** Any of the guest's words that say their card was not charged. */
const SAYS_UNCHARGED = /nothing was charged|не е таксуван/i
/** Any of the guest's words that say their card was charged. */
const SAYS_CHARGED = /your card was charged|картата ви е таксувана/i

const words = (locale: (typeof LOCALES)[number]) => stringsFor(locale).services.paying

/** The words of one screen, for the kinds a stop can lead to; the kind itself for any other. */
function said(
  of: (locale: (typeof LOCALES)[number]) => readonly (string | null)[] | null,
  kind: string,
): Said {
  const [en_US, bg_BG] = LOCALES.map(
    (locale) =>
      of(locale)
        ?.filter((line) => line !== null)
        .join(' ') ?? kind,
  )
  return { en_US: en_US ?? kind, bg_BG: bg_BG ?? kind }
}

function paySaid(payment: PaymentView): Said {
  const screen = payScreen(payment)
  return said((locale) => {
    const w = words(locale)
    if (screen.kind === 'checking') {
      const text = checkingText(w, screen)
      return [text.title, text.body]
    }
    if (screen.kind === 'ended') return [endText(w, screen.end, null), pendingText(w, screen)]
    return null
  }, screen.kind)
}

function shareSaid(share: ShareView): Said {
  const screen = shareScreen(share)
  return said((locale) => {
    const w = words(locale)
    if (screen.kind === 'checking') {
      const text = checkingText(w, screen)
      return [text.title, text.body]
    }
    if (screen.kind === 'ended') return [shareEndText(w, screen.end), pendingText(w, screen)]
    if (screen.kind === 'charged') return [shareChargedText(w, screen, share, locale)]
    return null
  }, screen.kind)
}

type Captures = readonly ('attempting' | 'unknown' | 'refused' | 'done')[]

interface Seeded {
  readonly mode?: 'bill' | 'pay_first'
  readonly state: string
  readonly reason?: string | null
  readonly capturedMinor?: number
  /** Set for a group payment: what the cards share. */
  readonly sharedMinor?: number
  /** The payment's own card was held at some point (the Log's line says so). */
  readonly held?: boolean
  readonly captures?: Captures
  /** The "capture stopped" record, as `payment.stop_capture` writes it. */
  readonly record?: boolean
}

const FINAL = [
  'captured',
  'released',
  'unconfirmed',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
]

describe.skipIf(!hasDatabase)('a guest’s phone while card payments are stopped (#1290)', () => {
  let owner: pg.Pool
  let app: DbPool
  let tenantId = ''
  let venueId = ''
  let night = ''
  let tableId = ''
  let sitting = ''
  let sentOrder = ''
  const code = `code${randomUUID().replaceAll('-', '')}`

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { max: 4 })
    const slug = testSlug('paying-stopped')
    tenantId = newId('tn')
    await prepareTenant(app, { tenantId, name: slug })
    const venue = await prepareVenue(app, tenantId, { name: slug, slug })
    venueId = venue.id
    night = serviceDate(new Date(), venue.timezone, venue.serviceDayEndsAt)
    const area = await createArea(app, seedAuthority(tenantId), venueId, 'Hall')
    if (!area.ok) throw new Error('area refused')
    const made = await createTable(app, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: 'Table 1',
      number: '1',
    })
    if (!made.ok) throw new Error('table refused')
    tableId = made.table.id
    await owner.query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      await hashTableCode(code),
    ])
    await owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), $4, $5, $6)`,
      [tenantId, venueId, ACCOUNT, ...SEED],
    )
    sitting = newId('st')
    await owner.query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [sitting, tenantId, venueId, tableId, night, ...SEED],
    )
    sentOrder = newId('so')
    await owner.query(
      `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
          lines, total_minor, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'pay_first', 'ABC12', 'waiting', $7::jsonb, 3000,
               $8, $9, $10)`,
      [
        sentOrder,
        tenantId,
        venueId,
        tableId,
        sitting,
        night,
        JSON.stringify([{ name: 'Seeded line', n: 1 }]),
        ...SEED,
      ],
    )
  })

  afterAll(async () => {
    const client = await owner.connect()
    try {
      await client.query("set session_replication_role = 'replica'")
      const { rows } = await client.query<{ name: string }>(
        `select c.table_name as name from information_schema.columns c
           join information_schema.tables t using (table_schema, table_name)
          where c.table_schema = 'restro' and c.column_name = 'tenant_id'
            and t.table_type = 'BASE TABLE'`,
      )
      for (const { name } of rows) {
        await client.query(`delete from restro."${name}" where tenant_id = $1`, [tenantId])
      }
      await client.query('delete from restro.tenants where id = $1', [tenantId])
    } finally {
      await client.query("set session_replication_role = 'origin'")
      client.release()
    }
    await app.end()
    await owner.end()
  })

  beforeEach(async () => {
    await payingStops(false)
    await owner.query(
      "update restro.payments set state = 'released', settled_at = now(), captured_minor = null where venue_id = $1 and settled_at is null",
      [venueId],
    )
  })

  const worker = (command: Record<string, unknown>) =>
    applyService(app, command, {
      tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `test-${randomUUID()}`,
    })

  /** Paying pauses, or works again, as a plain outage's breaker does it. */
  async function payingStops(stopped: boolean) {
    await owner.query(
      `update restro.payment_accounts
          set paying_paused_at = case when $2 then now() end where venue_id = $1`,
      [venueId, stopped],
    )
  }

  /** Restro was removed from the account the payments were made at, and another is connected. */
  async function accountReplaced() {
    await owner.query(
      `update restro.payment_accounts set account_ref = $2, checks = $3::jsonb where venue_id = $1`,
      [
        venueId,
        `${ACCOUNT}_next`,
        JSON.stringify({
          earlierAccounts: [
            { providerKind: 'sim-pay', accountRef: ACCOUNT, removedAt: new Date().toISOString() },
          ],
        }),
      ],
    )
  }

  const accountBack = () =>
    owner.query(
      "update restro.payment_accounts set account_ref = $2, checks = '{}'::jsonb where venue_id = $1",
      [venueId, ACCOUNT],
    )

  /** The pause as the worker makes it: it records the stop of every live payment it may. */
  async function pause() {
    const paused = await worker({ type: 'paying.breaker', action: 'pause', breaker: {} })
    expect(paused.result).toMatchObject({ status: 'accepted' })
  }

  const step = (paymentId: string, name: string, outcome: string, holdId: string | null = null) =>
    owner.query(
      `insert into restro.payment_steps
         (tenant_id, venue_id, payment_id, hold_id, step, outcome, answer, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)`,
      [
        tenantId,
        venueId,
        paymentId,
        holdId,
        name,
        outcome,
        name === 'stopCapture' ? JSON.stringify({ reason: 'paying_paused' }) : null,
        ...SEED,
      ],
    )

  const heldLine = (paymentId: string, kind: string, details: Record<string, unknown> = {}) =>
    owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, payment_id, kind, to_state, details, retention,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'held', $6::jsonb, 'night', $7, $8, $9)`,
      [tenantId, venueId, night, paymentId, kind, JSON.stringify(details), ...SEED],
    )

  /** A payment as its rows stand, with the handle its phone keeps. */
  async function pay(seeded: Seeded) {
    const id = newId('py')
    const handle = randomBytes(16).toString('base64url')
    const shared = seeded.sharedMinor ?? null
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, reason,
          handle_hash, amount_minor, tip_minor, shared_minor, captured_minor, currency,
          provider_kind, provider_account_ref, provider_payment_ref, sent_order_id, settled_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, $12, $13, 'EUR', 'sim-pay', $14,
               $15, $16, case when $17 then now() end, $18, $19, $20)`,
      [
        id,
        tenantId,
        venueId,
        tableId,
        sitting,
        night,
        seeded.mode === 'pay_first' ? 'pay_first' : 'on_bill',
        seeded.state,
        seeded.reason ?? null,
        hashPaymentHandle(handle),
        shared ?? 3000,
        shared,
        seeded.capturedMinor ?? null,
        ACCOUNT,
        shared === null ? `simpay_${id}` : null,
        seeded.mode === 'pay_first' ? sentOrder : null,
        FINAL.includes(seeded.state),
        ...SEED,
      ],
    )
    if (seeded.held === true) await heldLine(id, 'payment.state')
    for (const outcome of seeded.captures ?? []) await step(id, 'capture', outcome)
    if (seeded.record === true) await step(id, 'stopCapture', 'done')
    return { id, handle }
  }

  /** One guest's card of a group payment, with the handle its phone keeps. */
  async function card(
    paymentId: string,
    state: string,
    captures: Captures = [],
    more: { readonly tipMinor?: number; readonly held?: boolean } = {},
  ) {
    const tipMinor = more.tipMinor ?? 0
    // What the card is asked for: the part and its tip.
    const amountMinor = 3000 + tipMinor
    const id = newId('ph')
    const handle = randomBytes(16).toString('base64url')
    const final = ['captured', 'released', 'capture_failed', 'not_charged'].includes(state)
    await owner.query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
          captured_minor, currency, provider_kind, provider_account_ref, provider_payment_ref,
          settled_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $14, $15, $7, 'EUR', 'sim-pay', $8, $9,
               case when $10 then now() end, $11, $12, $13)`,
      [
        id,
        tenantId,
        venueId,
        paymentId,
        state,
        hashPaymentHandle(handle),
        state === 'captured' ? amountMinor : null,
        ACCOUNT,
        `simpay_${id}`,
        final,
        ...SEED,
        amountMinor,
        tipMinor,
      ],
    )
    await step(paymentId, 'createHold', 'attempting', id)
    await step(paymentId, 'createHold', 'done', id)
    if (more.held ?? state !== 'awaiting_guest')
      await heldLine(paymentId, 'payment.hold', { holdId: id })
    for (const outcome of captures) await step(paymentId, 'capture', outcome, id)
    return { id, handle, amountMinor }
  }

  /** The provider's own list of one card's refunds, read back as the worker records its notice. */
  async function refundsRead(
    paymentId: string,
    of: { readonly id: string; readonly amountMinor: number },
    refunds: readonly {
      amountMinor: number
      failed?: boolean
      pending?: boolean
      restroRefundId?: string
    }[],
  ) {
    const read = await worker({
      type: 'payment.observe',
      paymentId,
      providerKind: 'sim-pay',
      providerPaymentRef: `simpay_${of.id}`,
      capturedMinor: of.amountMinor,
      refunds: refunds.map((refund, n) => ({
        ref: `simre_${n}_${of.id}`,
        failed: false,
        pending: false,
        ...refund,
      })),
      dispute: null,
      disputeDueAt: null,
    })
    expect(read.result).toMatchObject({ status: 'accepted' })
  }

  const deps = (): GuestApiDeps => ({
    pool: app,
    passKey: null,
    queueReading: async () => undefined,
    queuePayment: async () => undefined,
  })

  /** The page's own client over the real routes, holding `handle` as this phone's payment or part. */
  async function phone(key: string, handle: string) {
    const kept = new Map([[key, `${handle}|${Date.now() + 3_600_000}`]])
    // Many phones read one table here, faster than the table's own limit allows.
    forgetGuestCodes()
    const waits: number[] = []
    const answers: string[] = []
    const client = createTableServices({
      code,
      phone: newPhoneValue(randomBytes(16)),
      now: Date.now,
      fetch: async (url, init) => {
        const request = new Request(new URL(url, 'http://localhost'), init)
        const paid = new URL(request.url).pathname === '/api/guest/payment'
        const response = await (paid ? handleGuestPayment : handleGuestState)(request, deps())
        answers.push(`${response.status} ${await response.clone().text()}`)
        return response
      },
      // The first reads are due at once; every later one is only noted.
      setTimer: (run, ms, kind) => {
        if (kind !== 'guard') waits.push(ms)
        if (kind !== 'guard' && ms === 0) queueMicrotask(run)
        return () => undefined
      },
      durable: {
        get: (name) => kept.get(name) ?? null,
        set: (name, value) => void kept.set(name, value),
        remove: (name) => void kept.delete(name),
      },
    })
    client.start()
    return { client, waits, answers }
  }

  /** The phone's first read runs the real server code: over a second on a busy machine. */
  const FIRST_READ = { timeout: 15_000 }

  async function payment(handle: string): Promise<PaymentView> {
    const { client, answers } = await phone(payHandleKey(code), handle)
    return vi.waitFor(() => {
      const view = client.getState().payment
      if (view == null) throw new Error(`no payment on the phone: ${answers.join(' | ')}`)
      return view
    }, FIRST_READ)
  }

  async function share(handle: string): Promise<ShareView> {
    const { client, answers } = await phone(shareHandleKey(code), handle)
    return vi.waitFor(() => {
      const view = client.getState().share
      if (view == null) throw new Error(`no share on the phone: ${answers.join(' | ')}`)
      return view
    }, FIRST_READ)
  }

  it('fault 4a: with the stop recorded, a payment being let go reads the short message and stops waiting', async () => {
    const { handle } = await pay({ state: 'held', held: true })
    await pause()
    await owner.query(
      "update restro.payments set state = 'cancelling', reason = 'paying_paused' where venue_id = $1 and settled_at is null",
      [venueId],
    )
    const view = await payment(handle)
    expect(payScreen(view)).toMatchObject({ kind: 'ended', end: 'paying_paused' })
    expect(paySaid(view)).toEqual(PAUSED_HELD)
  })

  it('the same before any hold was made says nothing of a pending amount', async () => {
    const { handle } = await pay({ state: 'awaiting_guest' })
    await pause()
    const view = await payment(handle)
    expect(payScreen(view)).toMatchObject({ kind: 'ended', end: 'paying_paused' })
    expect(paySaid(view)).toEqual(PAUSED)
  })

  it('stopped before the record is written, the phone reads that the payment is being checked', async () => {
    const { handle } = await pay({ state: 'held', held: true })
    await payingStops(true)
    const view = await payment(handle)
    expect(payScreen(view)).toMatchObject({ kind: 'checking' })
    expect(paySaid(view)).toEqual(CHECKED)
  })

  it('at an account that was removed and replaced, the phone reads that the payment is being checked', async () => {
    const { handle } = await pay({ state: 'held', held: true })
    await accountReplaced()
    try {
      expect(paySaid(await payment(handle))).toEqual(CHECKED)
    } finally {
      await accountBack()
    }
  })

  it('fault 4b: a capture with no answer reads "being checked", and the stop is not recorded for it', async () => {
    const { id, handle } = await pay({
      state: 'checked',
      held: true,
      captures: ['attempting', 'unknown'],
    })
    await pause()
    const stop = await worker({
      type: 'payment.stop_capture',
      paymentId: id,
      reason: 'paying_paused',
    })
    expect(stop.result).toMatchObject({ status: 'refused', code: 'capture_unanswered' })
    const view = await payment(handle)
    expect(payScreen(view)).toMatchObject({ kind: 'checking' })
    expect(paySaid(view)).toEqual(CHECKED)
  })

  it('a bill the POS already closed never reads the short message', async () => {
    for (const seeded of [
      { state: 'closed', held: true },
      { state: 'checked', reason: 'receipt_printed', held: true },
    ]) {
      const { handle } = await pay(seeded)
      await pause()
      const view = await payment(handle)
      expect(payScreen(view)).toMatchObject({ kind: 'checking' })
      expect(paySaid(view)).toEqual(CHECKED)
      await payingStops(false)
      expect(payScreen(await payment(handle)).kind).toBe('waiting')
    }
  })

  it('while paying works, a payment being let go still waits', async () => {
    const { handle } = await pay({ state: 'cancelling', reason: 'check_failed', held: true })
    expect(payScreen(await payment(handle)).kind).toBe('waiting')
  })

  it('a payment answered before the stop reads what it always did', async () => {
    const { handle } = await pay({
      state: 'captured',
      capturedMinor: 3000,
      held: true,
      captures: ['attempting', 'done'],
    })
    await pause()
    expect(payScreen(await payment(handle)).kind).toBe('paid')
  })

  it('money taken before the till confirmed the bill reads the same with paying stopped', async () => {
    const { handle } = await pay({
      state: 'unconfirmed',
      capturedMinor: 3000,
      held: true,
      captures: ['attempting', 'done'],
    })
    const before = await payment(handle)
    await pause()
    expect(before.stopped).toBeUndefined()
    expect(await payment(handle)).toEqual(before)
  })

  it('a page loaded before this release still reads the payment, without the new fact', async () => {
    const { handle } = await pay({ state: 'held', held: true })
    await pause()
    const read = async (more: Record<string, string>) => {
      const request = new Request('http://localhost/api/guest/payment', {
        headers: { Authorization: `Table ${code}`, 'X-Restro-Payment': handle, ...more },
      })
      return (await (await handleGuestPayment(request, deps())).json()) as Record<string, unknown>
    }
    expect(await read({ 'X-Restro-Stops': '1' })).toMatchObject({ stopped: 'uncharged_held' })
    expect(await read({})).not.toHaveProperty('stopped')
  })

  it('stopped, the phone keeps reading the payment, slower than while it waits', async () => {
    const { handle } = await pay({ state: 'held', held: true })
    await pause()
    const read = async () => {
      const request = new Request('http://localhost/api/guest/payment', {
        headers: {
          Authorization: `Table ${code}`,
          'X-Restro-Payment': handle,
          'X-Restro-Stops': '1',
        },
      })
      return (await (await handleGuestPayment(request, deps())).json()) as { next: number | null }
    }
    expect((await read()).next).toBe(10_000)
    // A later truth still reaches it: the provider answers that the hold is let go.
    await owner.query(
      "update restro.payments set state = 'released', reason = 'paying_paused', settled_at = now() where venue_id = $1 and settled_at is null",
      [venueId],
    )
    expect(paySaid(await payment(handle))).toEqual(PAUSED_HELD)
  })

  describe('a bill shared by several cards (way B)', () => {
    it('after the record: the uncharged guest reads the short message, the charged one their amount', async () => {
      const { id } = await pay({ state: 'checked', sharedMinor: 9000 })
      const charged = await card(id, 'captured', ['attempting', 'done'])
      const uncharged = await card(id, 'held')
      await pause()

      const first = await share(uncharged.handle)
      expect(shareScreen(first)).toMatchObject({ kind: 'ended', end: 'paying_paused' })
      expect(shareSaid(first)).toEqual(PAUSED_HELD)

      const second = await share(charged.handle)
      expect(shareScreen(second)).toMatchObject({ kind: 'charged' })
      expect(shareSaid(second)).toEqual({
        en_US: expect.stringMatching(
          /^Your card was charged .*30\.00.*\. Show this to your waiter\. Do not pay this part again\.$/,
        ),
        bg_BG: expect.stringMatching(
          /^Картата ви е таксувана с .*30,00.*\. Покажете това на сервитьора\. Не плащайте тази част отново\.$/,
        ),
      })
    })

    describe('a charged card that is refunded', () => {
      /**
       * Two cards, one of them charged, as `payment.end_stopped` leaves the share when paying stops;
       * `mine` is the charged one.
       */
      async function chargedCard() {
        const { id } = await pay({
          state: 'unconfirmed',
          reason: 'close_refused',
          sharedMinor: 9000,
          capturedMinor: 3000,
          record: true,
        })
        const mine = await card(id, 'captured', ['attempting', 'done'])
        await card(id, 'releasing')
        await pause()
        expect(shareScreen(await share(mine.handle)).kind).toBe('charged')
        return { id, mine }
      }
      const followsTheTable = async (handle: string) => {
        const view = await share(handle)
        expect(shareScreen(view)).toEqual({ kind: 'checking' })
        expect(shareSaid(view)).toEqual(VENUE_CHECKS)
        // Nor does the page get the refund as a fact of its own (#1388): the words of the stop stay.
        expect(view.mine).not.toHaveProperty('refundedInFull')
      }
      const staysCharged = async (handle: string) => {
        const said = shareSaid(await share(handle))
        expect(said.en_US).toMatch(/^Your card was charged .*30\.00/)
        expect(said.bg_BG).toMatch(/^Картата ви е таксувана с .*30,00/)
      }
      /** A refund of a line that Restro asks for itself, as its row stands before it is sent. */
      async function askedByRestro(paymentId: string, holdId: string) {
        const refund = newId('rf')
        await owner.query(
          `insert into restro.payment_refunds
             (id, tenant_id, venue_id, payment_id, hold_id, amount_minor, service_date, origin,
              line_position, source, actor, job_id)
           values ($1, $2, $3, $4, $5, 3000, $6, 'line', 1, $7, $8, $9)`,
          [refund, tenantId, venueId, paymentId, holdId, night, ...SEED],
        )
        return refund
      }

      it('in full, in the provider’s dashboard: the phone follows the table', async () => {
        const { id, mine } = await chargedCard()
        await refundsRead(id, mine, [{ amountMinor: 3000 }])
        await followsTheTable(mine.handle)
      })

      it('in full by two refunds: the phone follows the table only from the second', async () => {
        const { id, mine } = await chargedCard()
        await refundsRead(id, mine, [{ amountMinor: 1000 }])
        await staysCharged(mine.handle)
        await refundsRead(id, mine, [{ amountMinor: 1000 }, { amountMinor: 2000 }])
        await followsTheTable(mine.handle)
      })

      it('by Restro: only asked for it still says charged, read back in full it does not', async () => {
        const { id, mine } = await chargedCard()
        const restroRefundId = await askedByRestro(id, mine.id)
        await staysCharged(mine.handle)
        await refundsRead(id, mine, [{ amountMinor: 3000, restroRefundId }])
        await followsTheTable(mine.handle)
      })

      it('a refund that failed gives nothing back: the card is charged again', async () => {
        const { id, mine } = await chargedCard()
        await refundsRead(id, mine, [{ amountMinor: 3000, failed: true }])
        await staysCharged(mine.handle)
        // One that went through, and that the provider says failed later.
        const second = { amountMinor: 3000 }
        await refundsRead(id, mine, [{ amountMinor: 3000, failed: true }, second])
        await followsTheTable(mine.handle)
        await refundsRead(id, mine, [
          { amountMinor: 3000, failed: true },
          { ...second, failed: true },
        ])
        await staysCharged(mine.handle)
      })

      it('once the bill has ended as paid, the stop says nothing more', async () => {
        const { id } = await pay({
          state: 'captured',
          sharedMinor: 9000,
          capturedMinor: 3000,
          record: true,
        })
        const mine = await card(id, 'captured', ['attempting', 'done'])
        expect(shareScreen(await share(mine.handle))).toEqual({ kind: 'paid' })
        await refundsRead(id, mine, [{ amountMinor: 3000 }])
        // The refund is said by itself (#1388); the stop changes nothing in it.
        const before = await share(mine.handle)
        await pause()
        expect(await share(mine.handle)).toEqual(before)
      })

      it('the rest of the table is never told that nothing was charged', async () => {
        const { id, mine } = await chargedCard()
        await refundsRead(id, mine, [{ amountMinor: 3000 }])
        const seen = { ...(await share(mine.handle)), mine: null }
        expect(shareSaid(seen)).toEqual(VENUE_CHECKS)
      })
    })

    it('a card charged while the phone is read never reads "nothing was charged"', async () => {
      for (let after = 0, changed = true; changed; after += 1) {
        const { id } = await pay({ state: 'checked', sharedMinor: 9000 })
        const mine = await card(id, 'held', ['attempting', 'unknown'])
        await card(id, 'held')
        await payingStops(true)
        const read = await changedDuring(
          after,
          async () => {
            // The capture is answered, and then the stop is recorded for the rest of the table.
            await owner.query(
              "update restro.payment_holds set state = 'captured', captured_minor = 3000, settled_at = now() where id = $1",
              [mine.id],
            )
            await step(id, 'capture', 'done', mine.id)
            await step(id, 'stopCapture', 'done')
          },
          () => share(mine.handle),
        )
        changed = read.changed
        const kind = shareScreen(read.answer).kind
        expect(['checking', 'charged'], `after ${after} queries: ${kind}`).toContain(kind)
        expect(read.answer.mine?.stopped).toBe(kind)
      }
    }, 60_000)

    it('a card with no answer keeps everybody whose money is uncertain at "being checked"', async () => {
      const { id } = await pay({ state: 'checked', sharedMinor: 9000 })
      const asked = await card(id, 'held', ['attempting', 'unknown'])
      const notAsked = await card(id, 'held')
      await pause()
      for (const { handle } of [asked, notAsked]) {
        const view = await share(handle)
        expect(shareScreen(view)).toMatchObject({ kind: 'checking' })
        expect(shareSaid(view)).toEqual(CHECKED)
      }
    })

    it('a card with no answer is being checked whatever the record says', async () => {
      const { id } = await pay({ state: 'checked', sharedMinor: 9000, record: true })
      const { handle } = await card(id, 'held', ['attempting', 'unknown'])
      expect(shareSaid(await share(handle))).toEqual(CHECKED)
    })

    it('the whole table counts as uncharged only while none of its cards was charged', async () => {
      const { id } = await pay({ state: 'checked', sharedMinor: 9000 })
      const refused = await card(id, 'not_charged')
      await card(id, 'held')
      await pause()
      // What the stop says of the table is what every phone without a live card of its own reads.
      const seen = { ...(await share(refused.handle)), mine: null }
      expect(seen.stopped).toBe('uncharged')
      expect(shareSaid(seen)).toEqual(PAUSED)

      await card(id, 'captured', ['attempting', 'done'])
      const charged = { ...(await share(refused.handle)), mine: null }
      expect(charged.stopped).toBe('checking')
      for (const locale of LOCALES) expect(shareSaid(charged)[locale]).not.toMatch(SAYS_UNCHARGED)
    })

    it('a guest whose card was never held reads nothing about a pending amount', async () => {
      const { id } = await pay({ state: 'awaiting_guest', sharedMinor: 9000 })
      const { handle } = await card(id, 'awaiting_guest')
      await card(id, 'held')
      await pause()
      const view = await share(handle)
      expect(shareScreen(view)).toMatchObject({ kind: 'ended', end: 'paying_paused' })
      expect(shareSaid(view)).toEqual(PAUSED)
    })

    it('while paying works, a card being let go still waits', async () => {
      const { id } = await pay({ state: 'awaiting_guest', sharedMinor: 9000 })
      const { handle } = await card(id, 'releasing')
      const kind = shareScreen(await share(handle)).kind
      await payingStops(true)
      expect(kind).not.toBe('ended')
      expect(shareScreen(await share(handle)).kind).toBe('checking')
    })
  })

  it('a payment that changes while the phone is read is read as it was or as it is', async () => {
    for (let after = 0, changed = true; changed; after += 1) {
      const { id, handle } = await pay({ state: 'held', held: true, captures: ['attempting'] })
      await payingStops(true)
      const read = await changedDuring(
        after,
        () =>
          owner.query(
            `with gone as (
               update restro.payments set state = 'cancelling', reason = 'paying_paused'
                where id = $3 returning id
             )
             insert into restro.payment_steps
               (tenant_id, venue_id, payment_id, step, outcome, source, actor, job_id)
             select $1, $2, gone.id, s.step, s.outcome, $4, $5, $6
               from gone, (values ('capture', 'refused'), ('stopCapture', 'done')) s (step, outcome)`,
            [tenantId, venueId, id, ...SEED],
          ),
        () => payment(handle),
      )
      changed = read.changed
      const { state, stopped } = read.answer
      expect(['held checking', 'cancelling uncharged_held'], `after ${after} queries`).toContain(
        `${state} ${stopped}`,
      )
    }
  }, 60_000)

  // The oracle is written from the rows alone; the words are read off the phone.
  it('a phone never says "nothing was charged" without the record or an ending without a charge', async () => {
    const OPEN = [
      'requested',
      'priced',
      'awaiting_guest',
      'held',
      'queued',
      'isolated',
      'entered',
      'checked',
      'closed',
      'cancelling',
    ] as const
    const arbitrary = fc.record({
      mode: fc.constantFrom('bill' as const, 'pay_first' as const),
      state: fc.constantFrom(
        ...OPEN,
        'not_charged',
        'released',
        'outcome_unknown',
        'unconfirmed',
        'captured',
        'stranded',
        'capture_failed',
      ),
      record: fc.boolean(),
      stopped: fc.boolean(),
      captures: fc.constantFrom<Captures>(
        [],
        ['attempting'],
        ['attempting', 'unknown'],
        ['attempting', 'refused'],
      ),
      closedBill: fc.boolean(),
      held: fc.boolean(),
    })
    type Case = typeof arbitrary extends fc.Arbitrary<infer T> ? T : never
    const example = (more: Partial<Case>): [Case] => [
      {
        mode: 'bill',
        state: 'cancelling',
        record: true,
        stopped: true,
        captures: [],
        closedBill: false,
        held: true,
        ...more,
      },
    ]
    await fc.assert(
      fc.asyncProperty(arbitrary, async (c) => {
        const { handle } = await pay({
          mode: c.mode,
          state: c.state,
          reason: c.closedBill ? 'receipt_printed' : null,
          ...(c.state === 'captured' ? { capturedMinor: 3000 } : {}),
          held: c.held,
          captures: c.captures,
          record: c.record,
        })
        await payingStops(c.stopped)
        const view = await payment(handle)
        const kind = payScreen(view).kind
        const open = (OPEN as readonly string[]).includes(c.state)
        const closed = c.closedBill || c.state === 'closed'
        const last = c.captures.at(-1)
        const unanswered = last === 'attempting' || last === 'unknown'
        const mayClaim = c.record && !unanswered && !closed
        // No card form was shown yet, so there is no payment of theirs to check.
        const noCardYet = (c.state === 'requested' || c.state === 'priced') && !unanswered

        // With the record written, nobody is left waiting.
        if (open && mayClaim) expect(kind).toBe('ended')
        // Stopped with no record, or asked for and unanswered: being checked.
        if (open && c.stopped && !mayClaim) expect(kind).toBe(noCardYet ? 'preparing' : 'checking')
        const text = paySaid(view)
        for (const locale of LOCALES) {
          const claims = SAYS_UNCHARGED.test(text[locale])
          if (claims) {
            expect(mayClaim || c.state === 'not_charged' || c.state === 'released').toBe(true)
          }
          if (open && mayClaim) expect(claims).toBe(true)
          if (open && c.stopped && !mayClaim && !noCardYet) {
            expect(text[locale]).toBe(CHECKED[locale])
          }
        }
      }),
      {
        numRuns: 120,
        examples: [
          example({}),
          example({ record: false, state: 'requested' }),
          example({ record: false, state: 'priced' }),
          example({ state: 'captured' }),
          example({ state: 'stranded' }),
          example({ state: 'capture_failed' }),
          example({ record: false, state: 'held' }),
          example({ record: false, captures: ['attempting', 'unknown'] }),
          example({ record: false, state: 'closed' }),
          example({ mode: 'pay_first', state: 'entered' }),
        ],
      },
    )
  }, 120_000)

  // The same for a shared bill: every guest reads their own card, a phone with none the table's.
  it('no phone at a shared bill is told anything untrue of a card', async () => {
    const OPEN = [
      'requested',
      'priced',
      'awaiting_guest',
      'held',
      'queued',
      'isolated',
      'entered',
      'checked',
      'closed',
      'cancelling',
    ] as const
    const CARDS = [
      'charged',
      'refunded',
      'partly_refunded',
      'uncharged',
      'unanswered',
      'at_the_form',
      'being_let_go',
    ] as const
    const arbitrary = fc.record({
      state: fc.constantFrom(
        ...OPEN,
        'captured',
        'released',
        'unconfirmed',
        'stranded',
        'capture_failed',
        'not_charged',
        'outcome_unknown',
      ),
      record: fc.boolean(),
      stopped: fc.boolean(),
      closedBill: fc.boolean(),
      /** Whether the phone that reads has a card of its own: the first of these. */
      hasCard: fc.boolean(),
      cards: fc.array(
        fc.record({ is: fc.constantFrom(...CARDS), tipMinor: fc.constantFrom(0, 250) }),
        { minLength: 1, maxLength: 3 },
      ),
    })
    type Case = typeof arbitrary extends fc.Arbitrary<infer T> ? T : never
    const example = (cards: Case['cards'], more: Partial<Case> = {}): [Case] => [
      {
        state: 'checked',
        record: true,
        stopped: true,
        closedBill: false,
        hasCard: true,
        cards: [...cards, { is: 'uncharged', tipMinor: 0 }],
        ...more,
      },
    ]
    const seed = async (paymentId: string, { is, tipMinor }: Case['cards'][number]) => {
      if (is === 'charged' || is === 'refunded' || is === 'partly_refunded') {
        const made = await card(paymentId, 'captured', ['attempting', 'done'], { tipMinor })
        if (is === 'refunded') {
          await refundsRead(paymentId, made, [{ amountMinor: made.amountMinor }])
        }
        if (is === 'partly_refunded') await refundsRead(paymentId, made, [{ amountMinor: 500 }])
        return made
      }
      if (is === 'unanswered') {
        return card(paymentId, 'held', ['attempting', 'unknown'], { tipMinor })
      }
      const state = { uncharged: 'held', at_the_form: 'awaiting_guest', being_let_go: 'releasing' }
      return card(paymentId, state[is], [], { tipMinor })
    }
    const amount = (minor: number): Said => ({
      en_US: (minor / 100).toFixed(2),
      bg_BG: (minor / 100).toFixed(2).replace('.', ','),
    })

    await fc.assert(
      fc.asyncProperty(arbitrary, async (c) => {
        const refund = c.cards.some((one) => one.is.endsWith('refunded'))
        // A refund is recorded only of a payment that took something for its bill, as
        // `payment.end_stopped` leaves a share with a charged card.
        const taking = c.state === 'captured' || refund
        const { id } = await pay({
          state: c.state,
          reason: c.closedBill ? 'receipt_printed' : null,
          sharedMinor: 12_000,
          record: c.record,
          ...(taking ? { capturedMinor: 12_000 } : {}),
        })
        const made = []
        for (const one of c.cards) made.push(await seed(id, one))
        await payingStops(c.stopped)
        const own = made[0]
        const is = c.cards[0]?.is
        if (own === undefined || is === undefined) throw new Error('no card')
        const read = await share(own.handle)
        const text = shareSaid(c.hasCard ? read : { ...read, mine: null })

        const open = (OPEN as readonly string[]).includes(c.state)
        const closed = c.closedBill || c.state === 'closed'
        const recorded = c.record && !closed
        const charged = ['charged', 'partly_refunded'].includes(is)
        const taken = charged || is === 'refunded'
        const anyTaken = c.cards.some((one) =>
          ['charged', 'partly_refunded', 'refunded'].includes(one.is),
        )
        const anyUnanswered = c.cards.some((one) => one.is === 'unanswered')
        const endedUncharged = ['not_charged', 'released', 'cancelling'].includes(c.state)
        for (const locale of LOCALES) {
          const said = text[locale]
          if (SAYS_UNCHARGED.test(said)) {
            if (c.hasCard) {
              expect(taken || is === 'unanswered').toBe(false)
              expect(recorded || endedUncharged).toBe(true)
            } else {
              expect((recorded && !anyTaken && !anyUnanswered) || endedUncharged).toBe(true)
            }
          }
          if (SAYS_CHARGED.test(said)) {
            expect(c.hasCard && charged && recorded).toBe(true)
            expect(said).toContain(amount(own.amountMinor)[locale])
          }
          // Without the record, a payment that took something reads as it did before (#1290).
          if (!open || !(recorded || (c.stopped && !taking))) continue
          if (c.hasCard) {
            if (charged && recorded) expect(said).toMatch(SAYS_CHARGED)
            if (is === 'refunded') expect(said).toBe(VENUE_CHECKS[locale])
            if (is === 'unanswered') expect(said).toBe(CHECKED[locale])
            if (!taken && is !== 'unanswered') {
              const pending = is === 'at_the_form' ? PAUSED : PAUSED_HELD
              expect(said).toBe((recorded ? pending : CHECKED)[locale])
            }
          } else if (recorded) {
            const table = anyTaken || anyUnanswered ? VENUE_CHECKS : PAUSED
            expect(said).toBe(table[locale])
          } else if (c.state !== 'requested' && c.state !== 'priced') {
            expect(said).toBe(VENUE_CHECKS[locale])
          }
        }
      }),
      {
        numRuns: 150,
        examples: [
          example([{ is: 'charged', tipMinor: 250 }]),
          example([{ is: 'refunded', tipMinor: 250 }]),
          example([{ is: 'refunded', tipMinor: 0 }], { hasCard: false }),
          example([{ is: 'partly_refunded', tipMinor: 0 }]),
          example([{ is: 'unanswered', tipMinor: 0 }]),
          example([{ is: 'uncharged', tipMinor: 0 }], { hasCard: false }),
          example([{ is: 'uncharged', tipMinor: 250 }], { state: 'priced', record: false }),
        ],
      },
    )
  }, 240_000)
})
