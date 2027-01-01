// The money record of a booking paid online (#584; spec #322 stories 21–23 and 25; D136), through
// the payment jobs' real code on Postgres as the restro_app role, against the simulated payment
// provider (`@restro/sim-pay`): a prepayment taken at Confirm marks the record by itself (online,
// its amount), and the record then refuses an amount or method typed over it; a refund the venue
// makes in its provider's dashboard, read back from the provider's notice, marks it given back,
// raises the storno to-do (a booking's, with no table) and emails the guest nothing; and a guest
// calling off from his own link leaves the money as it stands for staff to answer. A prepayment
// Confirm made due counts as money before its capture lands (Cancel and Delete ask, the answer
// stands), a late capture on a booking the guest called off shows on Tonight, a part refund names
// what is still held, and "Record money…" is refused while the prepayment is pending, being checked
// or lapsed.
// Nothing real is reached: the provider is the simulator.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  JOB_NAMES,
  newId,
  type PaymentJob,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  cancelGuestBooking,
  guestLinkToken,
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
/** The guest-link key (`GUEST_LINK_KEY`) the guest's own Cancel is opened with. */
const LINK_KEY = `prepayment-money-key-${'k'.repeat(32)}`

describe.skipIf(!hasDatabase)('the money record of a booking paid online (#584)', () => {
  let db: TestDatabase
  let pool: DbPool
  const engine = new SimPayEngine({ clock: new SimPayClock() })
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
  const run = async (command: ServiceCommand) => (await applyService(pool, command, staff())).result
  async function apply(command: ServiceCommand) {
    const result = await run(command)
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

  const money = async (id: string) =>
    (
      await query<{
        status: string
        prepay_state: string
        prepay_minor: string | null
        prepay_currency: string | null
        prepay_method: string | null
        prepay_return: string
      }>(
        `select status, prepay_state, prepay_minor, prepay_currency, prepay_method, prepay_return
           from restro.reservations where id = $1`,
        [id],
      )
    )[0]
  const moneyLines = async (id: string) =>
    await query<{ to_state: string; reason: string | null; payment_id: string | null }>(
      `select to_state, reason, payment_id from restro.log_entries
        where reservation_id = $1 and kind = 'reservation.money' order by seq`,
      [id],
    )

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`

  /** A guest's request from the booking page, held on his card, confirmed, and taken. */
  async function takenBooking() {
    const held = await heldBooking()
    await apply({
      type: 'reservation.confirm',
      reservationId: held.reservationId,
    } as ServiceCommand)
    expect(await preparePayment(env(), target(held.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    return held
  }

  /** A guest's request from the booking page, its prepayment asked and nothing held yet. */
  async function askedBooking() {
    const asked = await requestBooking(pool, {
      tenantId,
      venueId,
      actionId: randomUUID(),
      serviceDate: night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: somePhone(),
      email: 'maria-584@example.test',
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
    return {
      reservationId: asked.details.reservationId as string,
      paymentId: asked.details.prepaymentId as string,
    }
  }

  /** A guest's request from the booking page, held on his card, its answer still to come. */
  async function heldBooking() {
    const { reservationId, paymentId } = await askedBooking()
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
    // Held is not money the club has: the record is still empty.
    expect(await money(reservationId)).toMatchObject({ prepay_method: null, prepay_return: 'none' })
    return { reservationId, paymentId, ref }
  }

  const tonightMoney = async (reservationId: string) => {
    const read = await readTonight(pool, { tenantId, venueId, actor: staff().actor })
    if (!read.ok) throw new Error(read.code)
    return read.tonight.moneyToAnswer?.find((one) => one.reservationId === reservationId)
  }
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
  /** The provider's notice about `event`, read back by the notices job. */
  async function noticeOf(event: Parameters<typeof simPayNotice>[0]) {
    await recordProviderNotice(pool, {
      providerKind: SIM_PAY_KIND,
      live: false,
      notice: simPayNotice(event),
      jobId: `rq-${randomUUID()}`,
    })
    await handleProviderNotices(
      { pool, log, now: () => new Date(), jobId: `notices-${randomUUID()}`, queue },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
      newNoticeRunState(),
    )
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-money-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Money club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Money club', $2)`,
      [tenantId, `money-${newId('tn').slice(3, 11)}`],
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
      slug: testSlug('money'),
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

  it('marks the record by itself when the prepayment is taken, and keeps its amount the provider’s', async () => {
    const { reservationId } = await takenBooking()
    expect(await money(reservationId)).toMatchObject({
      status: 'reserved',
      prepay_state: 'taken',
      prepay_minor: String(AMOUNT_MINOR),
      prepay_method: 'online',
      prepay_return: 'none',
    })
    // An amount or a method typed over money that came online is refused, and writes nothing.
    expect(
      await run({
        type: 'reservation.record_money',
        reservationId,
        amountMinor: 1500,
        method: 'cash',
      } as ServiceCommand),
    ).toMatchObject({ status: 'refused', code: 'money_online' })
    expect(await money(reservationId)).toMatchObject({ prepay_minor: String(AMOUNT_MINOR) })
    // What became of it is staff's to say.
    await apply({
      type: 'reservation.record_money',
      reservationId,
      returned: 'kept',
    } as ServiceCommand)
    expect(await money(reservationId)).toMatchObject({
      prepay_method: 'online',
      prepay_return: 'kept',
    })
    expect((await moneyLines(reservationId)).map((line) => line.to_state)).toEqual(['kept'])
  })

  it('asks at Cancel about money taken online, and writes the answer in the same command', async () => {
    const { reservationId } = await takenBooking()
    expect(
      await run({ type: 'reservation.cancel', reservationId } as ServiceCommand),
    ).toMatchObject({
      status: 'refused',
      code: 'money_unanswered',
      details: { amountMinor: AMOUNT_MINOR },
    })
    expect(await money(reservationId)).toMatchObject({ status: 'reserved', prepay_return: 'none' })
    await apply({
      type: 'reservation.cancel',
      reservationId,
      money: 'to_give_back',
    } as ServiceCommand)
    expect(await money(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_method: 'online',
      prepay_return: 'to_give_back',
    })
  })

  it('marks it given back from a dashboard refund’s notice, raises the storno to-do, and emails nothing', async () => {
    const { reservationId, paymentId, ref } = await takenBooking()
    sent.length = 0
    const event = engine.venue.refundsInDashboard(providerRef(accountRef), ref, AMOUNT_MINOR)
    await recordProviderNotice(pool, {
      providerKind: SIM_PAY_KIND,
      live: false,
      notice: simPayNotice(event),
      jobId: `rq-${randomUUID()}`,
    })
    await handleProviderNotices(
      { pool, log, now: () => new Date(), jobId: `notices-${randomUUID()}`, queue },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
      newNoticeRunState(),
    )

    expect(await money(reservationId)).toMatchObject({
      prepay_method: 'online',
      prepay_return: 'given_back',
    })
    const [payment] = await query<{ refunded_minor: string; table_id: string | null }>(
      'select refunded_minor, table_id from restro.payments where id = $1',
      [paymentId],
    )
    expect(payment).toEqual({ refunded_minor: String(AMOUNT_MINOR), table_id: null })
    expect(await moneyLines(reservationId)).toEqual([
      { to_state: 'given_back', reason: 'provider_refund', payment_id: null },
    ])
    // The storno to-do: a refund row the receipt is corrected against, no storno made yet, and the
    // alert in Needs you naming the booking (never a table).
    const refunds = await query<{ amount_minor: string; storno: boolean }>(
      `select amount_minor, storno_at is not null as storno from restro.payment_refunds
        where payment_id = $1 and failed_at is null`,
      [paymentId],
    )
    expect(refunds).toEqual([{ amount_minor: String(AMOUNT_MINOR), storno: false }])
    const alerts = await query<{ table_id: string | null; reservation: string | null }>(
      `select details ->> 'tableId' as table_id, details ->> 'reservationId' as reservation
         from restro.alerts
        where venue_id = $1 and kind = 'payment_refunded' and details ->> 'paymentId' = $2`,
      [venueId, paymentId],
    )
    expect(alerts).toEqual([{ table_id: null, reservation: reservationId }])
    // The provider tells the guest; Restro emails nothing.
    expect(sent.filter((job) => job.name === JOB_NAMES.guestEmail)).toEqual([])

    // The notice read again changes nothing.
    await recordProviderNotice(pool, {
      providerKind: SIM_PAY_KIND,
      live: false,
      notice: { ...simPayNotice(event), id: `${event.id}-again` },
      jobId: `rq-${randomUUID()}`,
    })
    await handleProviderNotices(
      { pool, log, now: () => new Date(), jobId: `notices-${randomUUID()}`, queue },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
      newNoticeRunState(),
    )
    expect(await moneyLines(reservationId)).toHaveLength(1)
  })

  it('leaves the money as it stands when the guest calls off from his own link', async () => {
    const { reservationId } = await takenBooking()
    const cancelled = await cancelGuestBooking(pool, {
      tenantId,
      venueId,
      token: guestLinkToken(LINK_KEY, reservationId),
      guestLinkKey: LINK_KEY,
      actionId: randomUUID(),
      humanToken: 'token',
      humanCheck: async () => 'passed',
    })
    expect(cancelled).toMatchObject({ status: 'accepted' })
    expect(await money(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_method: 'online',
      prepay_return: 'none',
    })
    expect(await moneyLines(reservationId)).toEqual([])
    // Staff answer it afterwards with "Record money…".
    await apply({
      type: 'reservation.record_money',
      reservationId,
      returned: 'to_give_back',
    } as ServiceCommand)
    expect(await money(reservationId)).toMatchObject({ prepay_return: 'to_give_back' })
  })

  it('asks at Cancel once Confirm made the capture due, and the capture landing after keeps the answer', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    // The capture has not landed: no method on the record, and yet the money is being taken.
    expect(await money(reservationId)).toMatchObject({ prepay_method: null })
    expect(await detailMoney(reservationId)).toMatchObject({
      amountMinor: AMOUNT_MINOR,
      method: 'online',
      taking: true,
    })
    expect(
      await run({ type: 'reservation.cancel', reservationId } as ServiceCommand),
    ).toMatchObject({
      status: 'refused',
      code: 'money_unanswered',
      details: { amountMinor: AMOUNT_MINOR },
    })
    await apply({
      type: 'reservation.cancel',
      reservationId,
      money: 'to_give_back',
    } as ServiceCommand)
    expect(await money(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_method: null,
      prepay_return: 'to_give_back',
    })

    sent.length = 0
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(await money(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_state: 'taken',
      prepay_minor: String(AMOUNT_MINOR),
      prepay_method: 'online',
      prepay_return: 'to_give_back',
    })
    // Answered: nothing for Tonight to ask. The guest still hears the money was taken.
    expect(await tonightMoney(reservationId)).toBeUndefined()
    expect(
      sent.some(
        (job) =>
          job.name === JOB_NAMES.guestEmail &&
          (job.data as { kind?: string }).kind === 'prepayment_taken',
      ),
    ).toBe(true)
  })

  it('asks at Delete too while the capture is due', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    expect(
      await run({ type: 'reservation.delete', reservationId } as ServiceCommand),
    ).toMatchObject({ status: 'refused', code: 'money_unanswered' })
    await apply({ type: 'reservation.delete', reservationId, money: 'kept' } as ServiceCommand)
    await preparePayment(env(), target(paymentId), deps())
    expect(await money(reservationId)).toMatchObject({
      prepay_method: 'online',
      prepay_return: 'kept',
    })
  })

  it('shows a capture that lands after the guest called off on Tonight, until staff answer it', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
    const cancelled = await cancelGuestBooking(pool, {
      tenantId,
      venueId,
      token: guestLinkToken(LINK_KEY, reservationId),
      guestLinkKey: LINK_KEY,
      actionId: randomUUID(),
      humanToken: 'token',
      humanCheck: async () => 'passed',
    })
    expect(cancelled).toMatchObject({ status: 'accepted' })
    expect(await preparePayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(await tonightMoney(reservationId)).toMatchObject({
      amountMinor: AMOUNT_MINOR,
      method: 'online',
      deleted: false,
    })
    await apply({
      type: 'reservation.record_money',
      reservationId,
      returned: 'to_give_back',
    } as ServiceCommand)
    expect(await tonightMoney(reservationId)).toBeUndefined()
  })

  it('asks the same whichever lands first, a staff cancel or the capture at the same moment', async () => {
    for (let sentOrder = 0; sentOrder < 3; sentOrder += 1) {
      const { reservationId, paymentId } = await heldBooking()
      await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
      // Without an answer the cancel is refused, the capture landed or not.
      const [, bare] = await Promise.all([
        preparePayment(env(), target(paymentId), deps()),
        run({ type: 'reservation.cancel', reservationId } as ServiceCommand),
      ])
      expect(bare).toMatchObject({ status: 'refused', code: 'money_unanswered' })
      expect(await money(reservationId)).toMatchObject({
        status: 'reserved',
        prepay_return: 'none',
      })
    }
    for (let sentOrder = 0; sentOrder < 3; sentOrder += 1) {
      const { reservationId, paymentId } = await heldBooking()
      await apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
      // With one, the answer stands, and the capture still marks the record online.
      const [, answered] = await Promise.all([
        preparePayment(env(), target(paymentId), deps()),
        run({ type: 'reservation.cancel', reservationId, money: 'kept' } as ServiceCommand),
      ])
      expect(answered).toMatchObject({ status: 'accepted' })
      await preparePayment(env(), target(paymentId), deps())
      expect(await money(reservationId)).toMatchObject({
        status: 'cancelled',
        prepay_method: 'online',
        prepay_minor: String(AMOUNT_MINOR),
        prepay_return: 'kept',
      })
    }
  })

  it('shows a part refund on the record, asks about what is still held, and marks it given back once whole', async () => {
    const { reservationId, ref } = await takenBooking()
    await noticeOf(engine.venue.refundsInDashboard(providerRef(accountRef), ref, 800))
    expect(await money(reservationId)).toMatchObject({
      prepay_method: 'online',
      prepay_return: 'none',
    })
    expect(await detailMoney(reservationId)).toMatchObject({
      amountMinor: AMOUNT_MINOR,
      refundedMinor: 800,
      returned: 'none',
    })
    expect((await moneyLines(reservationId)).map((line) => line.to_state)).toEqual(['refunded'])
    // The cancel names what is still with the club.
    expect(
      await run({ type: 'reservation.cancel', reservationId } as ServiceCommand),
    ).toMatchObject({ status: 'refused', code: 'money_unanswered', details: { amountMinor: 1200 } })

    // A refund that did not go through takes the total back down: never "part given back".
    await noticeOf(engine.venue.refundFails(providerRef(accountRef), ref, 800))
    expect((await moneyLines(reservationId)).map((line) => line.to_state)).toEqual([
      'refunded',
      'refund_undone',
    ])
    expect(await detailMoney(reservationId)).toMatchObject({ refundedMinor: 0 })

    await noticeOf(engine.venue.refundsInDashboard(providerRef(accountRef), ref, AMOUNT_MINOR))
    expect(await money(reservationId)).toMatchObject({ prepay_return: 'given_back' })
    expect((await moneyLines(reservationId)).at(-1)).toMatchObject({ to_state: 'given_back' })
    // Given back whole by the provider: no hand says otherwise.
    expect(
      await run({
        type: 'reservation.record_money',
        reservationId,
        returned: 'kept',
      } as ServiceCommand),
    ).toMatchObject({ status: 'refused', code: 'money_refunded' })
    expect(await money(reservationId)).toMatchObject({ prepay_return: 'given_back' })
  })

  it('logs given back only when the record changed', async () => {
    const { reservationId, ref } = await takenBooking()
    // Staff already said it was given back; the provider's refund then changes nothing on it.
    await apply({
      type: 'reservation.record_money',
      reservationId,
      returned: 'given_back',
    } as ServiceCommand)
    await noticeOf(engine.venue.refundsInDashboard(providerRef(accountRef), ref, AMOUNT_MINOR))
    expect((await moneyLines(reservationId)).map((line) => line.to_state)).toEqual([
      'given_back',
      'refunded_all',
    ])
  })

  it('refuses "Record money…" while the prepayment is pending, being checked or lapsed', async () => {
    const typed = (reservationId: string) =>
      run({
        type: 'reservation.record_money',
        reservationId,
        amountMinor: AMOUNT_MINOR,
        method: 'cash',
      } as ServiceCommand)
    // Asked, no card held yet.
    const asked = await askedBooking()
    expect(await typed(asked.reservationId)).toMatchObject({
      status: 'refused',
      code: 'prepayment_pending',
    })
    // Held, its deadline ahead (the simulator's clock runs in its own past): the provider settles
    // the amount.
    const held = await heldBooking()
    await query(
      `update restro.payments set capture_before = now() + interval '5 days' where id = $1`,
      [held.paymentId],
    )
    expect(await typed(held.reservationId)).toMatchObject({
      status: 'refused',
      code: 'prepayment_open',
    })
    // The hold's deadline passed before the check ran: being checked, its amount not known (D214).
    await query(
      `update restro.payments set capture_before = now() - interval '1 minute' where id = $1`,
      [held.paymentId],
    )
    expect(await typed(held.reservationId)).toMatchObject({
      status: 'refused',
      code: 'prepayment_open',
    })
    // Let go at its deadline: still lapsed.
    const gone = await heldBooking()
    await query(`update restro.payments set reason = 'expired' where id = $1`, [gone.paymentId])
    await query(`update restro.reservations set prepay_state = 'released' where id = $1`, [
      gone.reservationId,
    ])
    expect(await typed(gone.reservationId)).toMatchObject({
      status: 'refused',
      code: 'prepayment_pending',
    })
    for (const id of [asked.reservationId, held.reservationId, gone.reservationId]) {
      expect(await money(id)).toMatchObject({ prepay_method: null })
    }
    // Let go for another reason (a Decline, say): money is recorded by hand again.
    await query(`update restro.payments set reason = 'declined' where id = $1`, [gone.paymentId])
    await apply({
      type: 'reservation.record_money',
      reservationId: gone.reservationId,
      amountMinor: AMOUNT_MINOR,
      method: 'cash',
    } as ServiceCommand)
    expect(await money(gone.reservationId)).toMatchObject({ prepay_method: 'cash' })
  })
})
