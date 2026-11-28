// A booking's prepayment (#582; spec #322, Implementation Decisions 4; D136) through the payment
// jobs' real code on Postgres as the restro_app role, against the simulated payment provider
// (`@restro/sim-pay`): the guest's request asks it, the worker makes the hold and the guest's card
// holds it; Confirm takes it (held → taken) and Decline lets it go (held → released), each provider
// call recorded before and after. A prepayment never carries a table or a sitting. Nothing real is
// reached: the provider is the simulator.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import {
  applyService,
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

import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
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

describe.skipIf(!hasDatabase)("a booking's prepayment at the provider (#582)", () => {
  let db: TestDatabase
  let pool: DbPool
  const payClock = new SimPayClock()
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
  async function apply(command: ServiceCommand) {
    const { result } = await applyService(pool, command, staff())
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result
  }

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

  const stored = async (id: string) =>
    (
      await query<{
        kind: string
        state: string
        reason: string | null
        table_id: string | null
        sitting_id: string | null
        reservation_id: string | null
        amount_minor: string | null
        captured_minor: string | null
        provider_payment_ref: string | null
      }>(
        `select kind, state, reason, table_id, sitting_id, reservation_id, amount_minor,
                captured_minor, provider_payment_ref
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const reservation = async (id: string) =>
    (
      await query<{ status: string; prepay_state: string; prepay_minor: string | null }>(
        'select status, prepay_state, prepay_minor from restro.reservations where id = $1',
        [id],
      )
    )[0]
  const steps = async (id: string) =>
    (
      await query<{ step: string; outcome: string }>(
        'select step, outcome from restro.payment_steps where payment_id = $1 order by seq',
        [id],
      )
    ).map((row) => `${row.step}:${row.outcome}`)

  /** A guest's request from the booking page, its prepayment held on his card. */
  async function heldBooking() {
    const asked = await requestBooking(pool, {
      tenantId,
      venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
      email: 'maria-582@example.test',
      note: null,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: new Date(),
      prepaymentsAllowed: true,
      queueJobs: async () => {},
    })
    if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
    expect(asked.prepaymentHandle).toEqual(expect.any(String))
    const reservationId = asked.details.reservationId as string
    const paymentId = asked.details.prepaymentId as string
    expect(await reservation(reservationId)).toMatchObject({
      status: 'requested',
      prepay_state: 'asked',
    })

    // The worker makes the hold; the guest's card form completes it; the check reads it held.
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const ref = providerRef((await stored(paymentId))?.provider_payment_ref ?? '')
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'held' })
    // A request nobody answered keeps the hold: the prepare job leaves it held (D136 2.27).
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    return { reservationId, paymentId, ref }
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-prepayment-tests', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Prepaid club' })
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
      [`mb-${ownerId}`, tenantId, ownerId, 'owner'],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    const venue = await provisionVenue(pool, tenantId, {
      name: 'Club Нощ',
      slug: testSlug('prepay'),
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

  it('takes the held prepayment at Confirm: held → taken, and never on a table', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()
    expect(await stored(paymentId)).toMatchObject({
      kind: 'prepayment',
      reservation_id: reservationId,
      table_id: null,
      sitting_id: null,
      amount_minor: String(AMOUNT_MINOR),
    })

    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(await stored(paymentId)).toMatchObject({
      state: 'captured',
      captured_minor: String(AMOUNT_MINOR),
      table_id: null,
      sitting_id: null,
    })
    expect(await reservation(reservationId)).toMatchObject({
      status: 'reserved',
      prepay_state: 'taken',
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'captured' }),
    ])
    expect(await steps(paymentId)).toEqual([
      'createHold:attempting',
      'createHold:done',
      'capture:attempting',
      'capture:done',
    ])
    // Taken once: another run calls the provider no more.
    await preparePayment(env(), target(paymentId), deps())
    expect((await steps(paymentId)).filter((step) => step.startsWith('capture'))).toHaveLength(2)
  })

  it('lets the held prepayment go at Decline: held → released, nothing taken', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()

    await apply({ type: 'reservation.decline', reservationId } as ServiceCommand)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'released',
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
    expect(await reservation(reservationId)).toMatchObject({
      status: 'declined',
      prepay_state: 'released',
    })
    expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
      expect.objectContaining({ ref, status: 'released' }),
    ])
    expect((await steps(paymentId)).filter((step) => step.startsWith('release'))).toEqual([
      'release:attempting',
      'release:done',
    ])
  })

  it('keeps a prepayment off every table and sitting, in the database itself (migration 0064)', async () => {
    const { paymentId } = await heldBooking()
    const [table] = await query<{ id: string }>(
      'select id from restro.tables where venue_id = $1 limit 1',
      [venueId],
    )
    if (table !== undefined) {
      await expect(
        query('update restro.payments set table_id = $2 where id = $1', [paymentId, table.id]),
      ).rejects.toThrow(/payments_table_or_reservation/)
    }
    await expect(
      query('update restro.payments set reservation_id = null where id = $1', [paymentId]),
    ).rejects.toThrow(/payments_table_or_reservation/)
  })
})
