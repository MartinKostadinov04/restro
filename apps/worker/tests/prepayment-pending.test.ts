// A booking's money still wanted (#583; spec #322, half B) through the real code on Postgres as the
// restro_app role, against the simulated payment provider (`@restro/sim-pay`): the 48-hour warning
// before a hold's own deadline, raised once however often the recovery pass runs; a hold that runs
// out, its guest emailed once, and nothing recorded while its deadline has passed unchecked; the
// payment link sent (to the address on record, or one typed where the record has none); the
// prepayment paid in cash, recorded with the Log naming who; and the races of a guest's pay step
// with a second one or with cash, each made to wait on the booking's lock. Nothing real is reached:
// the provider is the simulator.
import { randomBytes, randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  guestEmailJobOf,
  guestLinkToken,
  guestLinkTokenHash,
  readTonight,
  requestBooking,
  type ServiceCommand,
  type ServiceContext,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { recoverPayments } from '../src/jobs/payment-recovery'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const DAY_MS = 24 * 3_600_000
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { mon: NIGHT, tue: NIGHT, wed: NIGHT, thu: NIGHT, fri: NIGHT, sat: NIGHT, sun: NIGHT }
const AMOUNT_MINOR = 2000
const LINK_KEY = `pending-test-key-${'k'.repeat(32)}`

describe.skipIf(!hasDatabase)("a booking's money still wanted (#583)", () => {
  let db: TestDatabase
  let pool: DbPool
  // The provider's clock six days back: its seven-day hold ends a day from now, inside the 48 hours.
  const payClock = new SimPayClock(new Date(Date.now() - 6 * DAY_MS))
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let venueId: VenueId
  let night: string
  let accountRef: string
  let log: Awaited<ReturnType<typeof createLogger>>
  const sent: { name: string; data: object }[] = []
  const queue: JobQueue = {
    async send(name, data) {
      sent.push({ name, data })
      return randomUUID()
    },
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const staff = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const env = () => ({
    pool,
    log,
    now: () => new Date(),
    queue,
    jobId: `payment-${randomUUID()}`,
  })
  const deps = (): PaymentJobDeps => ({
    sim: { env: 'test', allowHosts: [] },
    providers: new Map([[SIM_PAY_KIND, provider]]),
    prepaymentsAllowed: true,
  })
  const target = (paymentId: string): PaymentJob => ({
    tenantId,
    venueId,
    paymentId: paymentId as PaymentJob['paymentId'],
  })

  const reservation = async (id: string) =>
    (
      await query<{
        status: string
        prepay_state: string
        prepay_minor: string | null
        prepay_method: string | null
        guest_token_hash: string | null
        guest_id: string | null
      }>(
        `select status, prepay_state, prepay_minor, prepay_method, guest_token_hash, guest_id
           from restro.reservations where id = $1`,
        [id],
      )
    )[0]
  const entries = (reservationId: string, toState: string) =>
    query<{ actor: string; source: string; details: Record<string, unknown> }>(
      `select actor, source, details from restro.log_entries
        where reservation_id = $1 and kind = 'reservation.prepayment' and to_state = $2`,
      [reservationId, toState],
    )
  const emailsOf = (kind: string) =>
    sent.filter(
      (job) => job.name === 'guest-email' && (job.data as { kind?: string }).kind === kind,
    )

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`
  /** The guest's request as the booking page sends it: its prepayment asked, no card yet. */
  async function asked() {
    const answer = await requestBooking(pool, {
      tenantId,
      venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: somePhone(),
      email: 'maria-583@example.test',
      note: null,
      seenPrepaymentMinor: AMOUNT_MINOR,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: new Date(),
      prepaymentsAllowed: true,
      guestLinkKey: LINK_KEY,
      queueJobs: async () => {},
    })
    if (answer.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(answer)}`)
    return {
      reservationId: answer.details.reservationId as string,
      paymentId: answer.details.prepaymentId as string,
    }
  }
  /** The same request, its prepayment held on the guest's card. */
  async function held() {
    const booking = await asked()
    expect(await preparePayment(env(), target(booking.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const [row] = await query<{ ref: string }>(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [booking.paymentId],
    )
    engine.guest.pay(providerRef(row?.ref ?? ''))
    expect(await checkPayment(env(), target(booking.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    return booking
  }
  const sendLink = (reservationId: string, email: string | null) =>
    applyService(
      pool,
      {
        type: 'reservation.send_payment_link',
        reservationId,
        tokenHash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
        email,
      } as ServiceCommand,
      staff(),
    )
  const paidInCash = (reservationId: string) =>
    applyService(
      pool,
      {
        type: 'reservation.paid_in_cash',
        reservationId,
        amountMinor: AMOUNT_MINOR,
      } as ServiceCommand,
      staff(),
    )
  /** The pay step of the guest's own link, as the booking's page sends it. */
  const guestPay = (reservationId: string) =>
    applyService(
      pool,
      {
        type: 'reservation.guest_pay',
        actionId: randomUUID(),
        tokenHash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
        handleHash: randomBytes(32).toString('hex'),
      } as ServiceCommand,
      {
        tenantId,
        venueId,
        origin: 'guest',
        actor: { kind: 'guest' },
        jobId: `guest-booking-${randomUUID()}`,
        via: 'guest_page',
      },
    )
  /** A booking staff took by phone, its payment link sent: asked for, with no prepayment yet. */
  async function linkSent() {
    const { result } = await applyService(
      pool,
      {
        type: 'reservation.create',
        serviceDate: night,
        startsAt: new Date(`${night}T22:00:00Z`).toISOString(),
        kind: 'booking',
        status: 'reserved',
        partySize: 3,
        guestName: 'Иван Колев',
        phone: somePhone(),
        spotIds: [],
      } as ServiceCommand,
      staff(),
    )
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    const reservationId = result.details.reservationId as string
    const guestId = (await reservation(reservationId))?.guest_id
    const saved = await applyService(
      pool,
      { type: 'guest.save', guestId, email: 'ivan-583@example.test' } as ServiceCommand,
      staff(),
    )
    expect(saved.result).toMatchObject({ status: 'accepted' })
    expect((await sendLink(reservationId, null)).result).toMatchObject({ status: 'accepted' })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'asked' })
    return reservationId
  }
  const prepaymentsOf = (reservationId: string) =>
    query<{ id: string; state: string; reason: string | null }>(
      `select id, state, reason from restro.payments
        where reservation_id = $1 and kind = 'prepayment' order by created_at`,
      [reservationId],
    )
  /** Waits until `n` commands wait on a row lock (each command's lock timeout is 2 s). */
  async function lockWaiters(n: number) {
    for (let tries = 0; tries < 150; tries += 1) {
      const [row] = await query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
      )
      if ((row?.n ?? 0) >= n) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`${n} commands never waited on the booking's lock`)
  }
  /**
   * Starts each move while the booking's row is locked, the next one only once the one before waits
   * on that lock (so they take it in this order), then lets them all go: every move read the
   * booking's prepayment before any of them could change it.
   */
  async function raced(reservationId: string, moves: readonly (() => Promise<unknown>)[]) {
    return withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('select id from restro.reservations where id = $1 for update', [
        reservationId,
      ])
      const running: Promise<unknown>[] = []
      try {
        for (const move of moves) {
          running.push(move())
          await lockWaiters(running.length)
        }
      } finally {
        await client.query('commit')
      }
      return Promise.all(running)
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-pending-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Pending club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Pending club', $2)`,
      [tenantId, `pending-${newId('tn').slice(3, 11)}`],
    )
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      ownerId,
      'Test owner',
      `${ownerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${ownerId}`, tenantId, ownerId, 'member'],
    )
    await roleRowsBy(query, tenantId).holdEverywhere(ownerId, 'owner')
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Club Нощ',
      slug: testSlug('pending'),
    })
    venueId = venue.id as VenueId
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    const [venueRow] = await query<{ timezone: string; ends_at: string }>(
      'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
      [venueId],
    )
    night = serviceDate(
      new Date(Date.now() + 3 * DAY_MS),
      venueRow?.timezone ?? 'UTC',
      venueRow?.ends_at ?? '07:00:00',
    )

    const account = engine.addAccount()
    engine.finishConnecting(account)
    accountRef = account.provider
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', '{"cardPayments":true}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [tenantId, venueId, SIM_PAY_KIND, accountRef],
    )
    for (const command of [
      { type: 'reservation_settings.set', turnMinutes: 120 },
      { type: 'reservation_online.set', bookingPage: true },
      {
        type: 'reservation_online_prepayment.set',
        prepayment: true,
        prepaymentMinor: AMOUNT_MINOR,
        providerMinimumMinor: 50,
      },
    ]) {
      const { result } = await applyService(pool, command as ServiceCommand, staff())
      expect(result).toMatchObject({ status: 'accepted' })
    }
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  // First: the recovery pass runs over every payment of the database.
  it('raises the 48-hour warning once, however often the recovery pass runs', async () => {
    const { reservationId, paymentId } = await held()
    // Another venue's `warned` entry carrying the same payment id holds nothing back (#1050): the
    // sub-select names the payment's own venue in full. Read as a bare name, it bound to the
    // entry's own venue and matched any, and this warning would never have been raised.
    const other = await prepareVenue(pool, tenantId, {
      name: 'Друг клуб',
      slug: testSlug('pp-pending-other'),
    })
    await query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, to_state, details, retention,
          source, actor, job_id)
       values ($1, $2, current_date, 'reservation.prepayment', $3, 'warned', '{}'::jsonb, 'night',
               'worker', 'system', 'test-seed')`,
      [tenantId, other.id, paymentId],
    )

    const first = await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
    expect(first.warned).toBe(1)
    const second = await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
    expect(second.warned).toBe(0)

    const warned = await entries(reservationId, 'warned')
    expect(warned).toHaveLength(1)
    expect(warned[0]).toMatchObject({ source: 'worker' })
    expect(warned[0]?.details).toMatchObject({ amountMinor: AMOUNT_MINOR })

    // Tonight's "Needs you" lists it while nobody has answered.
    const read = await readTonight(pool, {
      tenantId,
      venueId,
      actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    expect(read.tonight.prepaymentWarnings?.map((one) => one.reservationId)).toContain(
      reservationId,
    )
  })

  it('sends the link to the address on record, and owes the guest its email', async () => {
    const { reservationId } = await asked()
    const { result } = await sendLink(reservationId, null)
    expect(result).toMatchObject({
      status: 'accepted',
      details: { guestEmail: 'prepayment_link', emailed: true, amountMinor: AMOUNT_MINOR },
    })
    expect(guestEmailJobOf(result, { tenantId, venueId })).toMatchObject({
      kind: 'prepayment_link',
      reservationId,
    })
    expect(await reservation(reservationId)).toMatchObject({
      prepay_state: 'asked',
      guest_token_hash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
    })
    expect(await entries(reservationId, 'link_sent')).toHaveLength(1)

    // An address typed while the record has one never replaces it: the link goes to the record's.
    const again = await sendLink(reservationId, 'someone-else@example.test')
    expect(again.result).toMatchObject({ status: 'accepted', details: { emailed: true } })
    const [guest] = await query<{ email: string | null }>(
      'select g.email from restro.guests g join restro.reservations r on r.guest_id = g.id where r.id = $1',
      [reservationId],
    )
    expect(guest?.email).toBe('maria-583@example.test')
  })

  it("lets one of a guest's two pay steps make the prepayment, never an orphan beside it", async () => {
    const reservationId = await linkSent()
    const [first, second] = (await raced(reservationId, [
      () => guestPay(reservationId),
      () => guestPay(reservationId),
    ])) as Awaited<ReturnType<typeof guestPay>>[]
    expect(first?.result).toMatchObject({ status: 'accepted', details: { replaced: false } })
    expect(second?.result).toMatchObject({ status: 'refused', code: 'prepayment_busy' })

    const made = await prepaymentsOf(reservationId)
    expect(made).toHaveLength(1)
    const [row] = await query<{ prepay_payment_id: string | null }>(
      'select prepay_payment_id from restro.reservations where id = $1',
      [reservationId],
    )
    expect(row?.prepay_payment_id).toBe(made[0]?.id)

    // The next tap reads the card form already open and takes it over.
    expect((await guestPay(reservationId)).result).toMatchObject({
      status: 'accepted',
      details: { prepaymentId: made[0]?.id, replaced: true },
    })
  })

  it('never records cash beside a pay step that won the lock first', async () => {
    const reservationId = await linkSent()
    const [paid, cash] = (await raced(reservationId, [
      () => guestPay(reservationId),
      () => paidInCash(reservationId),
    ])) as Awaited<ReturnType<typeof guestPay>>[]
    expect(paid?.result).toMatchObject({ status: 'accepted' })
    expect(cash?.result).toMatchObject({ status: 'refused', code: 'prepayment_busy' })
    expect(await reservation(reservationId)).toMatchObject({ prepay_method: null })
    expect(await entries(reservationId, 'cash')).toHaveLength(0)

    // Tapped again, cash is recorded and the card form the guest opened is let go.
    expect((await paidInCash(reservationId)).result).toMatchObject({ status: 'accepted' })
    expect(await reservation(reservationId)).toMatchObject({ prepay_method: 'cash' })
    const [made] = await prepaymentsOf(reservationId)
    expect(made).toMatchObject({ reason: 'paid_cash' })
    expect(['cancelling', 'released']).toContain(made?.state)
  })

  it('asks for an email where the record holds none, and keeps the one typed', async () => {
    const { reservationId } = await asked()
    const booked = await reservation(reservationId)
    await query('update restro.guests set email = null where id = $1', [booked?.guest_id])

    const without = await sendLink(reservationId, null)
    expect(without.result).toMatchObject({ status: 'refused', code: 'email_missing' })
    expect(await entries(reservationId, 'link_sent')).toHaveLength(0)

    const typed = await sendLink(reservationId, 'maria-typed@example.test')
    expect(typed.result).toMatchObject({
      status: 'accepted',
      details: { guestEmail: 'prepayment_link' },
    })
    const [guest] = await query<{ email: string | null }>(
      'select email from restro.guests where id = $1',
      [booked?.guest_id],
    )
    expect(guest?.email).toBe('maria-typed@example.test')
  })

  it('records the prepayment paid in cash, the Log naming who, and lets the card form go', async () => {
    const { reservationId, paymentId } = await asked()
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })

    const changed = await applyService(
      pool,
      { type: 'reservation.paid_in_cash', reservationId, amountMinor: 1500 } as ServiceCommand,
      staff(),
    )
    expect(changed.result).toMatchObject({
      status: 'refused',
      code: 'prepayment_amount_changed',
      details: { amountMinor: AMOUNT_MINOR },
    })

    const { result } = await applyService(
      pool,
      {
        type: 'reservation.paid_in_cash',
        reservationId,
        amountMinor: AMOUNT_MINOR,
      } as ServiceCommand,
      staff(),
    )
    expect(result).toMatchObject({ status: 'accepted', details: { amountMinor: AMOUNT_MINOR } })
    expect(await reservation(reservationId)).toMatchObject({
      prepay_method: 'cash',
      prepay_state: 'none',
      prepay_minor: String(AMOUNT_MINOR),
    })
    const cash = await entries(reservationId, 'cash')
    expect(cash).toHaveLength(1)
    expect(cash[0]?.actor).toContain(ownerId)
    expect(cash[0]?.details).toMatchObject({ amountMinor: AMOUNT_MINOR, currency: 'EUR' })

    // The guest is never charged twice: the open card form is let go.
    const [payment] = await query<{ state: string; reason: string | null }>(
      'select state, reason from restro.payments where id = $1',
      [paymentId],
    )
    expect(payment).toMatchObject({ reason: 'paid_cash' })
    expect(['cancelling', 'released']).toContain(payment?.state)

    // Recorded once: a second tap is refused, and writes nothing.
    const again = await applyService(
      pool,
      {
        type: 'reservation.paid_in_cash',
        reservationId,
        amountMinor: AMOUNT_MINOR,
      } as ServiceCommand,
      staff(),
    )
    expect(again.result).toMatchObject({ status: 'refused' })
    expect(await entries(reservationId, 'cash')).toHaveLength(1)
  })

  // Last: the provider's clock moves past every hold made so far.
  it('emails the guest once when the hold runs out, and offers the link again', async () => {
    const { reservationId, paymentId } = await held()
    // Its deadline passed, and the check has not found it gone yet: the card may still be charged,
    // so the booking reads as being checked, and cash and a new link both wait (D214).
    await query(
      `update restro.payments set capture_before = now() - interval '1 minute' where id = $1`,
      [paymentId],
    )
    expect((await paidInCash(reservationId)).result).toMatchObject({
      status: 'refused',
      code: 'prepayment_checking',
    })
    expect((await sendLink(reservationId, null)).result).toMatchObject({
      status: 'refused',
      code: 'prepayment_checking',
    })
    expect(await reservation(reservationId)).toMatchObject({
      prepay_state: 'held',
      prepay_method: null,
    })

    // Past its seven days at the provider, which drops it uncaptured.
    payClock.advance(8 * DAY_MS)
    const before = emailsOf('prepayment_released').length

    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(emailsOf('prepayment_released').length - before).toBe(1)
    const [payment] = await query<{ reason: string | null }>(
      'select reason from restro.payments where id = $1',
      [paymentId],
    )
    expect(payment?.reason).toBe('expired')
    expect(await reservation(reservationId)).toMatchObject({
      status: 'requested',
      prepay_state: 'released',
    })

    // A lapsed hold is money still wanted: the link goes out again.
    const { result } = await sendLink(reservationId, null)
    expect(result).toMatchObject({ status: 'accepted', details: { guestEmail: 'prepayment_link' } })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'asked' })
  })

  // After the last: it moves the provider's clock again.
  it('records cash on a closed booking whose hold lapsed, once the hold is let go (#669)', async () => {
    const recordCash = (reservationId: string) =>
      applyService(
        pool,
        {
          type: 'reservation.record_money',
          reservationId,
          amountMinor: AMOUNT_MINOR,
          method: 'cash',
          returned: 'kept',
        } as ServiceCommand,
        staff(),
      )
    const { reservationId, paymentId } = await held()
    await query(
      `update restro.payments set capture_before = now() - interval '1 minute' where id = $1`,
      [paymentId],
    )
    // Still to come, and the payment not ended: nothing is recorded while it is checked (D214).
    expect((await recordCash(reservationId)).result).toMatchObject({
      status: 'refused',
      code: 'prepayment_open',
    })
    const cancelled = await applyService(
      pool,
      { type: 'reservation.cancel', reservationId } as ServiceCommand,
      staff(),
    )
    expect(cancelled.result).toMatchObject({ status: 'accepted' })
    // Closed, but the card may still be charged until the worker lets the hold go: it waits.
    expect((await recordCash(reservationId)).result).toMatchObject({
      status: 'refused',
      code: 'prepayment_open',
    })
    expect(await reservation(reservationId)).toMatchObject({ prepay_method: null })

    payClock.advance(8 * DAY_MS)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await reservation(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_state: 'released',
    })

    const { result } = await recordCash(reservationId)
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    // The pending prepayment is over: the money is on the record, nothing waits for the card.
    expect(await reservation(reservationId)).toMatchObject({
      prepay_state: 'none',
      prepay_method: 'cash',
      prepay_minor: String(AMOUNT_MINOR),
    })
    // The worker has nothing left to do with it: the hold was let go, and stays so.
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
  })
})
