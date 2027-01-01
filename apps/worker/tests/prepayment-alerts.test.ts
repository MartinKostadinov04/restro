// A booking's prepayment that goes wrong is told, and one that never settles can be closed (#657,
// #661): through the payment jobs' real code on Postgres as the restro_app role, against the
// simulated payment provider (`@restro/sim-pay`). A refused capture raises the venue's
// `payment_capture_failed` alert once, as a table's does, and a retry that takes the money raises
// nothing; a prepayment stuck `cancelling`, or held past its capture, tells Restro's team once
// (`payment_stuck`), and so does one whose card form is over and cannot be read (#1294); and an owner closes one the provider never answered for, 7 days past its
// deadline, which unblocks disconnecting the provider and deleting the venue. Nothing real is
// reached: the provider is the simulator.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  type PaymentProvider,
  type ProviderPayment,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { archiveVenue } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  openCardPayment,
  PAYMENT_STUCK_MS,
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
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { recoverPayments } from '../src/jobs/payment-recovery'
import {
  checkPayment,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
} from '../src/jobs/payments'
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

/** Every night open 22:00 to 05:30, so the booked night is always one the page takes. */
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { mon: NIGHT, tue: NIGHT, wed: NIGHT, thu: NIGHT, fri: NIGHT, sat: NIGHT, sun: NIGHT }
/** The venue's prepayment: 20.00 in its currency. */
const AMOUNT_MINOR = 2000
const LINK_KEY = `prepayment-alerts-key-${'k'.repeat(32)}`

describe.skipIf(!hasDatabase)("a booking's prepayment that goes wrong (#657, #661)", () => {
  let db: TestDatabase
  let pool: DbPool
  // The provider's clock reads the real time: a hold's deadline is days ahead, as Postgres sees it.
  const payClock = new SimPayClock(new Date())
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let venueId: VenueId
  let night: string
  let accountRef: string
  let log: Awaited<ReturnType<typeof createLogger>>
  /** Every line the worker logged, as written. */
  const logged: string[] = []
  const sent: string[] = []
  const queue: JobQueue = {
    async send(name) {
      sent.push(name)
      return randomUUID()
    },
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])
  /** Moves stored times back past the append-only and touch triggers, as the clock's passing would. */
  const backdate = (sql: string, values: unknown[]) =>
    withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(sql, values)
      await client.query('commit')
    })

  const staff = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const attempt = async (command: ServiceCommand) =>
    (await applyService(pool, command, staff())).result
  async function apply(command: ServiceCommand) {
    const result = await attempt(command)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result
  }

  const env = () => ({ pool, log, now: () => new Date(), queue, jobId: `payment-${randomUUID()}` })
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
  const run = (paymentId: string) => preparePayment(env(), target(paymentId), deps())
  const recover = () => recoverPayments({ pool, log, now: () => new Date(), queue }, deps())

  const stored = async (id: string) =>
    (
      await query<{ state: string; reason: string | null; settled_at: Date | null }>(
        'select state, reason, settled_at from restro.payments where id = $1',
        [id],
      )
    )[0]
  /** The alerts raised about one payment, of one kind. */
  const alertsOf = (paymentId: string, kind: string) =>
    query<{ details: Record<string, unknown>; done_at: Date | null }>(
      'select details, done_at from restro.alerts where venue_id = $1 and subject_id = $2 and kind = $3',
      [venueId, paymentId, kind],
    )
  const steps = async (id: string) =>
    (
      await query<{ step: string }>(
        'select step from restro.payment_steps where payment_id = $1 order by seq',
        [id],
      )
    ).length

  /** The venue's prepayments not settled yet: what holds its deletion back (`openCardPayment`). */
  const openPrepayments = async () =>
    (
      await query<{ n: number }>(
        `select count(*)::int as n from restro.payments
          where venue_id = $1 and kind = 'prepayment' and settled_at is null`,
        [venueId],
      )
    )[0]?.n

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`

  /** A guest's request from the booking page, its card form open at the provider. */
  async function bookingAtTheForm() {
    const asked = await requestBooking(pool, {
      tenantId,
      venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: somePhone(),
      email: 'maria-657@example.test',
      note: null,
      seenPrepaymentMinor: AMOUNT_MINOR,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: new Date(),
      prepaymentsAllowed: true,
      guestLinkKey: LINK_KEY,
      queueJobs: async () => {},
    })
    if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
    const reservationId = asked.details.reservationId as string
    const paymentId = asked.details.prepaymentId as string
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'awaiting_guest' })
    const [row] = await query<{ ref: string }>(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [paymentId],
    )
    return { reservationId, paymentId, ref: providerRef(row?.ref ?? '') }
  }

  /** The same, its prepayment held on the guest's card, then confirmed. */
  async function confirmedBooking() {
    const { reservationId, paymentId, ref } = await bookingAtTheForm()
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    return { reservationId, paymentId }
  }

  /** A confirmed booking whose capture and release the provider both refuse: `cancelling`. */
  async function stuckCancelling() {
    const booking = await confirmedBooking()
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
    engine.fault('release', { kind: 'refuse', code: 'access_lost' })
    expect(await run(booking.paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
    return booking
  }

  afterEach(() => engine.clearFaults())

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-prepayment-alerts', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Prepaid club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Prepaid club', $2)`,
      [tenantId, `prepaid-${newId('tn').slice(3, 11)}`],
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
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void logged.push(line) },
    })
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Club Нощ',
      slug: testSlug('pp-alerts'),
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
      new Date(Date.now() + 3 * 24 * 3_600_000),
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
    await apply({ type: 'reservation_settings.set', turnMinutes: 120 } as ServiceCommand)
    await apply({ type: 'reservation_online.set', bookingPage: true } as ServiceCommand)
    await apply({
      type: 'reservation_online_prepayment.set',
      prepayment: true,
      prepaymentMinor: AMOUNT_MINOR,
      providerMinimumMinor: 50,
    } as ServiceCommand)
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  // Every case but the last leaves its prepayment settled: the last one deletes the venue.

  it("raises the venue's alert once when the capture is refused, naming the booking", async () => {
    const { reservationId, paymentId } = await confirmedBooking()
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
    const raised = await alertsOf(paymentId, 'payment_capture_failed')
    expect(raised).toHaveLength(1)
    expect(raised[0]?.details).toMatchObject({
      paymentId,
      reservationId,
      tableId: null,
      amountMinor: AMOUNT_MINOR,
    })
    // The Log says it was raised, on the booking.
    const [entry] = await query<{ reservation_id: string; reason: string }>(
      `select reservation_id, reason from restro.log_entries
        where payment_id = $1 and kind = 'alert.raised'`,
      [paymentId],
    )
    expect(entry).toMatchObject({ reservation_id: reservationId, reason: 'payment_capture_failed' })
  })

  it('raises it once when the release is refused first and lands on a later run', async () => {
    const { paymentId } = await stuckCancelling()
    expect(await alertsOf(paymentId, 'payment_capture_failed')).toHaveLength(0)
    engine.clearFaults()

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
    expect(await alertsOf(paymentId, 'payment_capture_failed')).toHaveLength(1)
  })

  it('raises nothing when a retry takes the money after all', async () => {
    const { paymentId } = await confirmedBooking()
    engine.fault('capture', { kind: 'refuse', code: 'key_reused' })

    await expect(run(paymentId)).rejects.toThrow(/unknown outcome/)
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await alertsOf(paymentId, 'payment_capture_failed')).toHaveLength(0)
    expect(await alertsOf(paymentId, 'payment_stuck')).toHaveLength(0)
  })

  it("tells Restro's team once when a prepayment stays cancelling past the bound", async () => {
    const { reservationId, paymentId } = await stuckCancelling()
    // Inside the bound: nothing yet.
    await recover()
    expect(await alertsOf(paymentId, 'payment_stuck')).toHaveLength(0)

    await backdate(
      `update restro.payments set updated_at = updated_at - interval '11 minutes' where id = $1`,
      [paymentId],
    )
    await recover()
    await recover()
    const raised = await alertsOf(paymentId, 'payment_stuck')
    expect(raised).toHaveLength(1)
    expect(raised[0]?.details).toMatchObject({
      paymentId,
      reservationId,
      tableId: null,
      state: 'cancelling',
    })

    // The release lands at last: settled, so the next case starts clean.
    engine.clearFaults()
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
  })

  it("tells Restro's team once when a held prepayment's capture is overdue", async () => {
    const { reservationId, paymentId } = await confirmedBooking()
    // Another venue's entry carrying the same payment id, due 11 minutes ago, is not this payment's
    // (#1050): the sub-select names the payment's own venue in full. Read as a bare name, it bound
    // to the entry's own venue and matched any.
    const other = await prepareVenue(pool, tenantId, {
      name: 'Друг клуб',
      slug: testSlug('pp-alerts-other'),
    })
    await query(
      `insert into restro.log_entries
         (tenant_id, venue_id, at, service_date, kind, payment_id, to_state, details, retention,
          source, actor, job_id)
       values ($1, $2, now() - interval '11 minutes', current_date, 'reservation.prepayment', $3,
               'due', '{}'::jsonb, 'night', 'worker', 'system', 'test-seed')`,
      [tenantId, other.id, paymentId],
    )
    await recover()
    expect(await alertsOf(paymentId, 'payment_stuck')).toHaveLength(0)

    // Confirm recorded it due 11 minutes ago, and the worker never took it.
    await backdate(
      `update restro.log_entries set at = at - interval '11 minutes'
        where payment_id = $1 and kind = 'reservation.prepayment' and to_state = 'due'`,
      [paymentId],
    )
    await recover()
    await recover()
    const raised = await alertsOf(paymentId, 'payment_stuck')
    expect(raised).toHaveLength(1)
    expect(raised[0]?.details).toMatchObject({ reservationId, tableId: null, state: 'held' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
  })

  describe('a card form that is over and cannot be read (#1294)', () => {
    /** The form's time ended this long ago, on the database's own clock. */
    const formOverFor = (paymentId: string, ms: number) =>
      query(
        `update restro.payments
            set session_ends_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
          where id = $1`,
        [paymentId, ms],
      )
    const check = (paymentId: string) => checkPayment(env(), target(paymentId), deps())
    const isStuck = async (paymentId: string) =>
      (
        await applyService(
          pool,
          { type: 'prepayment.stuck', paymentId, unreadForm: true } as ServiceCommand,
          {
            tenantId,
            venueId,
            origin: 'worker',
            actor: { kind: 'system' },
            jobId: `worker-${randomUUID()}`,
          },
        )
      ).result

    it("tells Restro's team once, not before the bound, and goes on trying", async () => {
      const { reservationId, paymentId, ref } = await bookingAtTheForm()
      engine.guest.pay(ref)
      engine.failReads()
      for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - 30_000]) {
        await formOverFor(paymentId, ms)
        await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
        expect(await alertsOf(paymentId, 'payment_stuck')).toEqual([])
      }

      await formOverFor(paymentId, PAYMENT_STUCK_MS)
      await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
      await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
      const raised = await alertsOf(paymentId, 'payment_stuck')
      expect(raised.map((alert) => alert.details)).toEqual([
        {
          paymentId,
          reservationId,
          tableId: null,
          state: 'awaiting_guest',
          lastCall: 'createHold',
          lastAnswer: 'done',
        },
      ])
      expect(await stored(paymentId)).toMatchObject({ state: 'awaiting_guest' })

      // Closed by a person, then cancelling past its own bound: the team was told already.
      await query('update restro.alerts set done_at = now() where subject_id = $1', [paymentId])
      await expect(check(paymentId)).rejects.toThrow(PaymentStepRetry)
      await backdate(
        `update restro.payments
            set state = 'cancelling', form_values = null, updated_at = now() - interval '11 minutes'
          where id = $1`,
        [paymentId],
      )
      await recover()
      expect(await alertsOf(paymentId, 'payment_stuck')).toHaveLength(1)

      // Settled, so the next case starts clean.
      engine.clearFaults()
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
    })

    // The provider answers, and Restro refuses the answer: the payment stays where it was all the same.
    it.each<[string, (read: ProviderPayment) => ProviderPayment]>([
      ['another payment', (read) => ({ ...read, ref: providerRef('another_payment') })],
      [
        'more taken than was asked',
        (read) => ({ ...read, status: 'captured', capturedMinor: (read.amountMinor ?? 0) + 1 }),
      ],
    ])(
      'tells the team of a reading Restro refuses to record, and queues no check at once: %s',
      async (_, changed) => {
        const { paymentId, ref } = await bookingAtTheForm()
        engine.guest.pay(ref)
        const other: PaymentProvider = {
          ...provider,
          readPayment: async (...args) => {
            const read = await provider.readPayment(...args)
            if (!read.complete) throw new Error('the double could not read the payment')
            return { ...read, value: changed(read.value) }
          },
        }
        const refused = { ...deps(), providers: new Map([[SIM_PAY_KIND, other]]) }
        const checkRefused = () => checkPayment(env(), target(paymentId), refused)
        sent.length = 0
        logged.length = 0
        for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - 30_000]) {
          await formOverFor(paymentId, ms)
          expect(await checkRefused()).toEqual({ kind: 'at', state: 'awaiting_guest' })
          expect(await alertsOf(paymentId, 'payment_stuck')).toEqual([])
        }
        await formOverFor(paymentId, PAYMENT_STUCK_MS)
        await checkRefused()
        await checkRefused()
        expect(await alertsOf(paymentId, 'payment_stuck')).toHaveLength(1)
        expect(await stored(paymentId)).toMatchObject({ state: 'awaiting_guest' })
        expect(sent).toEqual([])
        const refusals = logged.filter((line) => line.includes('a payment step was refused'))
        expect(refusals).toHaveLength(5)
        expect(refusals.every((line) => line.includes('"code":"payment_mismatch"'))).toBe(true)

        // A reading Restro takes moves it on. Then let go, so the later cases start with none open.
        expect(await check(paymentId)).toEqual({ kind: 'at', state: 'held' })
        await backdate(`update restro.payments set state = 'cancelling' where id = $1`, [paymentId])
        expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
      },
    )

    it('says nothing of a form that reads as not completed, however late', async () => {
      const { paymentId } = await bookingAtTheForm()
      await formOverFor(paymentId, PAYMENT_STUCK_MS + 60 * 60_000)
      expect(await check(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
      expect(await alertsOf(paymentId, 'payment_stuck')).toEqual([])
    })

    it('decides under the locks: early, or moved on, it raises nothing', async () => {
      const { paymentId } = await bookingAtTheForm()
      await formOverFor(paymentId, PAYMENT_STUCK_MS - 30_000)
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
      await formOverFor(paymentId, PAYMENT_STUCK_MS)
      expect(await check(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
      expect(await isStuck(paymentId)).toMatchObject({
        details: { changed: false, state: 'cancelling' },
      })
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
      expect(await isStuck(paymentId)).toMatchObject({ details: { changed: false } })
      expect(await alertsOf(paymentId, 'payment_stuck')).toEqual([])
    })
  })

  it('closes nothing when the booking points to another payment once both are locked', async () => {
    const a = await stuckCancelling()
    const b = await stuckCancelling()
    await backdate(
      `update restro.payments set capture_before = now() - interval '7 days 1 hour' where id = any($1)`,
      [[a.paymentId, b.paymentId]],
    )
    const close = (reservationId: string) =>
      ({ type: 'reservation.prepayment_close_unresolved', reservationId }) as ServiceCommand

    // A's payment is held by another hand: the close reads A's payment id, then waits on its lock.
    // Meanwhile the booking moves to B's payment, and only then does the close get its locks.
    const outcome = await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('select id from restro.payments where id = $1 for update', [a.paymentId])
      const closing = attempt(close(a.reservationId))
      for (let tries = 0; tries < 200; tries += 1) {
        const [waiting] = await query<{ n: number }>(
          `select count(*)::int as n from pg_locks where locktype = 'transactionid' and not granted`,
        )
        if ((waiting?.n ?? 0) > 0) break
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      await client.query('set local session_replication_role = replica')
      await client.query('update restro.reservations set prepay_payment_id = $2 where id = $1', [
        a.reservationId,
        b.paymentId,
      ])
      await client.query('commit')
      return closing
    })
    expect(outcome).toMatchObject({ status: 'refused', code: 'prepayment_busy' })
    // Neither payment was closed on the stale read.
    expect(await stored(a.paymentId)).toMatchObject({ state: 'cancelling', settled_at: null })
    expect(await stored(b.paymentId)).toMatchObject({ state: 'cancelling', settled_at: null })

    // Put back, both close as they should, so the last case starts with none open.
    await backdate('update restro.reservations set prepay_payment_id = $2 where id = $1', [
      a.reservationId,
      a.paymentId,
    ])
    await apply(close(a.reservationId))
    await apply(close(b.reservationId))
    expect(await openPrepayments()).toBe(0)
  })

  // Last: it deletes the venue every other case uses.
  it('lets an owner close one the provider never answered for, 7 days past its deadline', async () => {
    const { reservationId, paymentId } = await stuckCancelling()
    // The provider answers no reads either: Restro cannot learn how it ended.
    engine.failReads()
    expect(await openPrepayments()).toBe(1)
    expect(await attempt({ type: 'payment_account.disconnect' } as ServiceCommand)).toMatchObject({
      status: 'refused',
      code: 'payment_in_flight',
    })

    const close = { type: 'reservation.prepayment_close_unresolved', reservationId }
    // Before the 7 days: refused, and nothing changes.
    expect(await attempt(close as ServiceCommand)).toMatchObject({
      status: 'refused',
      code: 'prepayment_not_overdue',
      details: { closableAt: expect.any(String) },
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'cancelling', settled_at: null })

    await backdate(
      `update restro.payments set capture_before = now() - interval '7 days 1 hour' where id = $1`,
      [paymentId],
    )
    const calls = await steps(paymentId)
    await apply(close as ServiceCommand)
    expect(await stored(paymentId)).toMatchObject({
      state: 'unconfirmed',
      reason: 'closed_unresolved',
      settled_at: expect.any(Date),
    })
    // Closed in Restro only: no call reached the provider.
    expect(await steps(paymentId)).toBe(calls)
    // The Log names the owner who closed it.
    const [entry] = await query<{ actor: string; to_state: string }>(
      `select actor, to_state from restro.log_entries
        where payment_id = $1 and kind = 'reservation.prepayment' order by seq desc limit 1`,
      [paymentId],
    )
    expect(entry?.to_state).toBe('unresolved')
    expect(entry?.actor).toContain(ownerId)
    // Once closed, it is closed: a second close is refused.
    expect(await attempt(close as ServiceCommand)).toMatchObject({
      status: 'refused',
      code: 'prepayment_settled',
    })

    // It no longer holds the provider's disconnection or the venue's deletion back.
    expect(await openPrepayments()).toBe(0)
    expect(await apply({ type: 'payment_account.disconnect' } as ServiceCommand)).toMatchObject({
      details: { state: 'disconnected', changed: true },
    })
    await archiveVenue(pool, tenantId, venueId, { openCardPayment })
    const [venue] = await query<{ archived: boolean }>(
      'select archived_at is not null as archived from restro.venues where id = $1',
      [venueId],
    )
    expect(venue?.archived).toBe(true)
  })
})
