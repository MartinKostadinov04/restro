// A booking's money still wanted (#583; spec #322, half B) through the real code on Postgres as the
// restro_app role, against the simulated payment provider (`@restro/sim-pay`): the 48-hour warning
// before a hold's own deadline, raised once however often the recovery pass runs; a hold that runs
// out, its guest emailed once; the payment link sent (to the address on record, or one typed where
// the record has none); and the prepayment paid in cash, recorded with the Log naming who. Nothing
// real is reached: the provider is the simulator.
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

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-pending-tests', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Pending club' })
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
      [`mb-${ownerId}`, tenantId, ownerId, 'owner'],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    const venue = await provisionVenue(pool, tenantId, {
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
    const { reservationId } = await held()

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
})
