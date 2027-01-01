// A card dispute on a booking's prepayment (#656), through the worker's real code on Postgres as
// the restro_app role, against the simulated payment provider (`@restro/sim-pay`): the guest's bank
// disputes a prepayment Confirm took, and the provider's notice, read back by the notices job, is
// matched to the prepayment and recorded on it (never marked handled unrecorded): when it opened,
// the provider's answer-by date, the Log entry naming the reservation, and the venue group's alert,
// raised once whatever the notice's repeats, worded for a booking. It shows on the reservation's
// Money line and in Tonight's "Needs you" with its date, and leaves both when the bank closes it;
// the money record stays as staff left it. The nightly backup read (#503) records a dispute and a
// refund no notice told of on the booking's night, so a dispute no longer holds the whole reading.
// Nothing real is reached: the provider is the simulator.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  type ProviderRef,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  nightlyReadDay,
  readReservationDetail,
  readTonight,
  requestBooking,
  type ServiceCommand,
  type ServiceContext,
} from '@restro/core/service'
import { recordProviderNotice } from '@restro/core/service/notices'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
  simPayNotice,
} from '@restro/sim-pay'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { runNightlyRefundRead } from '../src/jobs/payment-refund-nightly'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import { handleProviderNotices, newNoticeRunState } from '../src/jobs/provider-notices'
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
const LINK_KEY = `prepayment-dispute-key-${'k'.repeat(32)}`
const PARTY = 'Мария Петрова'

describe.skipIf(!hasDatabase)('a card dispute on a booking’s prepayment (#656)', () => {
  let db: TestDatabase
  let pool: DbPool
  const engine = new SimPayEngine({ clock: new SimPayClock() })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let venueId: VenueId
  let night: string
  let timezone: string
  let dayEndsAt: string
  let account: ProviderRef
  let log: Awaited<ReturnType<typeof createLogger>>
  const queue: JobQueue = { send: async () => randomUUID() }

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

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`

  /** A guest's request from the booking page, held on his card, confirmed, and taken. */
  async function takenBooking() {
    const asked = await requestBooking(pool, {
      tenantId,
      venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: PARTY,
      phone: somePhone(),
      email: 'maria-656@example.test',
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
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    const [row] = await query<{ ref: string }>(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [paymentId],
    )
    const ref = providerRef(row?.ref ?? '')
    engine.guest.pay(ref)
    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    return { reservationId, paymentId, ref }
  }

  /** The provider's notice about `event`, read back by the notices job: what became of it. */
  async function noticeOf(event: Parameters<typeof simPayNotice>[0], id?: string) {
    const notice = simPayNotice(event)
    await recordProviderNotice(pool, {
      providerKind: SIM_PAY_KIND,
      live: false,
      notice: id === undefined ? notice : { ...notice, id },
      jobId: `rq-${randomUUID()}`,
    })
    return handleProviderNotices(
      { pool, log, now: () => new Date(), jobId: `notices-${randomUUID()}`, queue },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
      newNoticeRunState(),
    )
  }

  const stored = async (paymentId: string) =>
    (
      await query<{
        dispute: string | null
        opened: Date | null
        due: Date | null
        closed: Date | null
        retain_until: Date | null
        refunded_minor: string
      }>(
        `select dispute, dispute_opened_at as opened, dispute_due_at as due,
                dispute_closed_at as closed, retain_until, refunded_minor
           from restro.payments where id = $1`,
        [paymentId],
      )
    )[0]
  const disputeAlerts = (paymentId: string) =>
    query<{ table_id: string | null; reservation: string | null; done: boolean }>(
      `select details ->> 'tableId' as table_id, details ->> 'reservationId' as reservation,
              done_at is not null as done
         from restro.alerts
        where venue_id = $1 and kind = 'payment_disputed' and subject_id = $2
        order by raised_at`,
      [venueId, paymentId],
    )
  const disputeLines = (paymentId: string) =>
    query<{ to_state: string; reservation_id: string | null; table_id: string | null }>(
      `select to_state, reservation_id, table_id from restro.log_entries
        where payment_id = $1 and kind = 'payment.dispute' order by seq`,
      [paymentId],
    )
  const record = async (reservationId: string) =>
    (
      await query<{ prepay_method: string | null; prepay_return: string }>(
        'select prepay_method, prepay_return from restro.reservations where id = $1',
        [reservationId],
      )
    )[0]
  const detailMoney = async (reservationId: string) => {
    const read = await readReservationDetail(pool, {
      tenantId,
      venueId,
      actor: staff().actor,
      reservationId,
    })
    if (!read.ok || read.detail === null) throw new Error('detail not read')
    return read.detail.money
  }
  const tonightDispute = async (paymentId: string) => {
    const read = await readTonight(pool, { tenantId, venueId, actor: staff().actor })
    if (!read.ok) throw new Error(read.code)
    return read.tonight.refunds?.disputes.find((one) => one.paymentId === paymentId)
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-dispute-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Dispute club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Dispute club', $2)`,
      [tenantId, `dispute-${newId('tn').slice(3, 11)}`],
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
      slug: testSlug('dispute'),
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
    timezone = venueRow?.timezone ?? 'UTC'
    dayEndsAt = venueRow?.ends_at ?? '07:00:00'
    night = serviceDate(new Date(Date.now() + 3 * 24 * 3_600_000), timezone, dayEndsAt)

    const created = engine.addAccount()
    engine.finishConnecting(created)
    account = created
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', '{"cardPayments":true}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [tenantId, venueId, SIM_PAY_KIND, account.provider],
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

  it('records the notice on the prepayment, shows it with its date, and alerts once', async () => {
    const { reservationId, paymentId, ref } = await takenBooking()
    const opened = engine.bank.opensDispute(account, ref)
    // Matched to the prepayment and recorded: never refused and marked handled unrecorded.
    expect(await noticeOf(opened)).toMatchObject({ recorded: 1, refused: 0, waiting: 0 })

    const payment = await stored(paymentId)
    expect(payment).toMatchObject({ dispute: 'open', closed: null, refunded_minor: '0' })
    expect(payment?.opened).toBeInstanceOf(Date)
    expect(payment?.due).toBeInstanceOf(Date)
    // The venue's group is told once, about the booking, never a table.
    expect(await disputeAlerts(paymentId)).toEqual([
      { table_id: null, reservation: reservationId, done: false },
    ])
    expect(await disputeLines(paymentId)).toEqual([
      { to_state: 'open', reservation_id: reservationId, table_id: null },
    ])

    // The reservation's Money line reads it, with the provider's answer-by date.
    expect(await detailMoney(reservationId)).toMatchObject({
      amountMinor: AMOUNT_MINOR,
      method: 'online',
      returned: 'none',
      dispute: { state: 'open', dueAt: payment?.due, providerKind: SIM_PAY_KIND },
    })
    // Tonight's "Needs you" lists it, naming the booking.
    expect(await tonightDispute(paymentId)).toMatchObject({
      tableId: null,
      booking: { reservationId, partyLabel: PARTY },
      amountMinor: AMOUNT_MINOR,
      serviceDate: night,
      dueAt: payment?.due,
    })

    // The same notice again, or a reading of it, changes nothing and alerts no second time.
    expect(await noticeOf(opened, `${opened.id}-again`)).toMatchObject({
      unchanged: 1,
      recorded: 0,
    })
    expect(await disputeAlerts(paymentId)).toHaveLength(1)
    expect(await disputeLines(paymentId)).toHaveLength(1)

    // The bank closes it, won: the alert closes, the row leaves Needs you, the sheet says won.
    expect(
      await noticeOf(engine.bank.closesDispute(account, providerRef(opened.object), 'won')),
    ).toMatchObject({ recorded: 1 })
    const closed = await stored(paymentId)
    expect(closed).toMatchObject({ dispute: 'won' })
    expect(closed?.closed).toBeInstanceOf(Date)
    // Kept six months after the dispute closed (M6).
    expect(closed?.retain_until?.getTime() ?? 0).toBeGreaterThan(Date.now() + 150 * 86_400_000)
    expect(await disputeAlerts(paymentId)).toEqual([
      { table_id: null, reservation: reservationId, done: true },
    ])
    expect((await disputeLines(paymentId)).map((line) => line.to_state)).toEqual(['open', 'won'])
    expect(await tonightDispute(paymentId)).toBeUndefined()
    expect((await detailMoney(reservationId))?.dispute).toMatchObject({ state: 'won' })
    // The money record is as it was: the dispute is the provider's, the answer staff's.
    expect(await record(reservationId)).toEqual({ prepay_method: 'online', prepay_return: 'none' })
  })

  it('records a lost dispute and leaves the money record as staff left it', async () => {
    const { reservationId, paymentId, ref } = await takenBooking()
    await apply({
      type: 'reservation.record_money',
      reservationId,
      returned: 'kept',
    } as ServiceCommand)
    const opened = engine.bank.opensDispute(account, ref)
    await noticeOf(opened)
    await noticeOf(engine.bank.closesDispute(account, providerRef(opened.object), 'lost'))
    expect(await stored(paymentId)).toMatchObject({ dispute: 'lost' })
    expect((await detailMoney(reservationId))?.dispute).toMatchObject({ state: 'lost' })
    expect(await disputeAlerts(paymentId)).toEqual([
      { table_id: null, reservation: reservationId, done: true },
    ])
    expect(await record(reservationId)).toEqual({ prepay_method: 'online', prepay_return: 'kept' })
  })

  it('records in the nightly read a dispute and a refund no notice told of (#503)', async () => {
    const { reservationId, paymentId, ref } = await takenBooking()
    // The guest's bank opens a dispute and the venue refunds part in its dashboard; both notices
    // are lost.
    engine.bank.opensDispute(account, ref)
    engine.venue.refundsInDashboard(account, ref, 500)
    const [row] = await query<{ service_date: string }>(
      `select service_date::text as service_date from restro.payments where id = $1`,
      [paymentId],
    )
    const day = row?.service_date ?? ''
    // The first hourly moment after now at which the booking's night is due to be read.
    let due: Date | null = null
    for (let at = Date.now(); at < Date.now() + 8 * 86_400_000; at += 30 * 60_000) {
      if (nightlyReadDay(new Date(at), timezone, dayEndsAt) === day) {
        due = new Date(at)
        break
      }
    }
    if (due === null) throw new Error('the booking’s night is never due')
    const dueAt = due
    const result = await runNightlyRefundRead(
      { pool, log, jobId: `nightly-${randomUUID()}`, now: () => dueAt },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
    )
    // Nothing refused: a dispute no longer holds a prepayment's whole reading.
    expect(result.unread).toBe(0)
    expect(await stored(paymentId)).toMatchObject({ dispute: 'open', refunded_minor: '500' })
    expect(await disputeAlerts(paymentId)).toEqual([
      { table_id: null, reservation: reservationId, done: false },
    ])
    expect(await detailMoney(reservationId)).toMatchObject({
      refundedMinor: 500,
      dispute: { state: 'open' },
    })
    // Read again, nothing changes and nothing alerts a second time.
    await runNightlyRefundRead(
      { pool, log, jobId: `nightly-${randomUUID()}`, now: () => dueAt },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
    )
    expect(await disputeAlerts(paymentId)).toHaveLength(1)
  })
})
