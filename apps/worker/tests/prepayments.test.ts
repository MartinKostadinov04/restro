// A booking's prepayment (#582; spec #322, Implementation Decisions 4; D136) through the payment
// jobs' real code on Postgres as the restro_app role, against the simulated payment provider
// (`@restro/sim-pay`): the guest's request asks it, the worker makes the hold and the guest's card
// holds it; Confirm takes it (held → taken) and Decline lets it go (held → released), each provider
// call recorded before and after. A prepayment never carries a table or a sitting. The money paths
// that go wrong are here too: a lost answer, a refused capture or release, money the provider shows
// taken, a cancellation that races the capture, and a cancel that fails while the card form is still
// open, a declined card's included (#1215). Nothing real is reached: the provider is the
// simulator.
import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  type PaymentProvider,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { prepareDeletedVenue, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import {
  applyService,
  cancelGuestBooking,
  chargedAfterNotCharged,
  guestLinkToken,
  openCardPayment,
  readBookingPrepayment,
  requestBooking,
  type ServiceCommand,
  type ServiceContext,
} from '@restro/core/service'
import { createPool, type DbPool, withTenant } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { PaymentBreakers } from '../src/jobs/payment-breaker'
import { RELEASE_READ_BACK_SECONDS, recoverPayments } from '../src/jobs/payment-recovery'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { accessWatch } from './access-watch'
import { captureStops } from './capture-stopped'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { namingCalls, notEndedOf, requestIdsOf } from './payment-trace'
import { removedAccess } from './removed-access'
import { STOPPED_BY, stopCauses } from './stop-cause'
import { watchedProvider } from './watched-provider'

allowSlowSetup()

/** Every night open 22:00 to 05:30, so the booked night is always one the page takes. */
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { mon: NIGHT, tue: NIGHT, wed: NIGHT, thu: NIGHT, fri: NIGHT, sat: NIGHT, sun: NIGHT }
/** The venue's prepayment: 20.00 in its currency. */
const AMOUNT_MINOR = 2000
/** The guest-link key (`GUEST_LINK_KEY`) the guest's own Cancel is opened with. */
const LINK_KEY = `prepayment-test-key-${'k'.repeat(32)}`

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
  const sent: { name: string; data: object; options?: object }[] = []
  const queue: JobQueue = {
    async send(name, data, options) {
      sent.push({ name, data, ...(options === undefined ? {} : { options }) })
      return randomUUID()
    },
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])
  const causesOf = stopCauses(query)
  const notEnded = notEndedOf(query)
  const requestIds = requestIdsOf(query)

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
  const watch = accessWatch(
    (sql, values) => query(sql, values),
    () => venueId,
  )
  const deps = (): PaymentJobDeps => ({
    ...watch.deps(),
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

  const somePhone = () => `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`
  /** The guest's request as the booking page sends it. */
  const ask = (request: { actionId?: string; phone?: string; serviceDate?: string } = {}) =>
    requestBooking(pool, {
      tenantId,
      venueId,
      actionId: request.actionId ?? randomUUID(),
      serviceDate: request.serviceDate ?? night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: request.phone ?? somePhone(),
      email: 'maria-582@example.test',
      note: null,
      seenPrepaymentMinor: AMOUNT_MINOR,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: new Date(),
      prepaymentsAllowed: true,
      guestLinkKey: LINK_KEY,
      queueJobs: async () => {},
    })

  const run = (paymentId: string) => preparePayment(env(), target(paymentId), deps())
  const confirm = (reservationId: string) =>
    apply({ type: 'reservation.confirm', reservationId } as ServiceCommand)
  const decline = (reservationId: string) =>
    apply({ type: 'reservation.decline', reservationId } as ServiceCommand)
  const atProvider = (paymentId: string) =>
    engine.paymentsOf(providerRef(accountRef), paymentId as never)[0]
  /** A capture made past the worker's records: the venue's dashboard, or a call we lost. */
  const captureAtProvider = (
    paymentRef: ReturnType<typeof providerRef>,
    idempotencyKey: string,
    amountMinor = AMOUNT_MINOR,
  ) =>
    provider.capture({
      accountRef: providerRef(accountRef),
      paymentRef,
      amountMinor,
      idempotencyKey,
    })

  /** A guest's request from the booking page, its prepayment held on his card. */
  async function heldBooking(serviceDay?: string) {
    const asked = await ask({ serviceDate: serviceDay })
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

  afterEach(async () => {
    engine.clearFaults()
    await watch.fresh()
  })

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-prepayment-tests', max: 4 })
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
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    const venue = await prepareVenue(pool, tenantId, {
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

  it.each(['not_charged', 'outcome_unknown'])(
    'never asks for, lets go or reads a prepayment that ended %s, whatever the booking’s answer (D213)',
    async (ending) => {
      for (const answered of [null, 'reservation.confirm', 'reservation.decline'] as const) {
        const { reservationId, paymentId, ref } = await heldBooking()
        await query(
          `update restro.payments set state = $2, settled_at = now(), capture_before = now() - interval '1 minute'
            where id = $1`,
          [paymentId, ending],
        )
        const before = await steps(paymentId)
        if (answered !== null) {
          await apply({ type: answered, reservationId } as ServiceCommand)
        }
        const at = { kind: 'at', state: ending }
        expect(await preparePayment(env(), target(paymentId), deps())).toEqual(at)
        expect(await checkPayment(env(), target(paymentId), deps())).toEqual(at)
        expect(await steps(paymentId)).toEqual(before)
        expect(await stored(paymentId)).toMatchObject({ state: ending, captured_minor: null })
        expect(engine.paymentsOf(providerRef(accountRef), paymentId as never)).toEqual([
          expect.objectContaining({ ref, status: 'held' }),
        ])
      }
    },
  )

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

  it('records money the provider shows taken when the release finds it so', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()
    await captureAtProvider(ref, `dashboard:${paymentId}`)
    await decline(reservationId)

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await stored(paymentId)).toMatchObject({
      state: 'captured',
      captured_minor: String(AMOUNT_MINOR),
    })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'taken' })
  })

  it('records money the provider shows taken on a held prepayment at its check', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()
    await captureAtProvider(ref, `dashboard:${paymentId}`, 1500)

    expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
      kind: 'at',
      state: 'captured',
    })
    expect(await stored(paymentId)).toMatchObject({ state: 'captured', captured_minor: '1500' })
    expect(await reservation(reservationId)).toMatchObject({
      status: 'requested',
      prepay_state: 'taken',
      prepay_minor: '1500',
    })
  })

  it('keeps the amount once Confirm asked for the capture, through a lost answer', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await confirm(reservationId)
    // The capture lands, its answer is lost and the read back fails: nothing is concluded.
    engine.fault('capture', { kind: 'land_then_timeout' })
    engine.failReads()
    await expect(run(paymentId)).rejects.toThrow(/unknown outcome/)
    engine.clearFaults()

    const { result } = await applyService(
      pool,
      {
        type: 'reservation.prepayment_amount',
        reservationId,
        amountMinor: 1500,
        providerMinimumMinor: 50,
      } as ServiceCommand,
      staff(),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'prepayment_answered' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await stored(paymentId)).toMatchObject({ captured_minor: String(AMOUNT_MINOR) })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'taken' })
  })

  it('reads back a capture refused for its key: the earlier call had taken the money', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()
    await confirm(reservationId)
    // An earlier call under the worker's key, with another amount, whose answer was lost.
    await captureAtProvider(ref, `${paymentId}:capture`, 1500)

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await stored(paymentId)).toMatchObject({ state: 'captured', captured_minor: '1500' })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'taken' })
  })

  it('asks again under a new key when the key is refused and the card still holds', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await confirm(reservationId)
    engine.fault('capture', { kind: 'refuse', code: 'key_reused' })

    await expect(run(paymentId)).rejects.toThrow(/unknown outcome/)
    expect(await stored(paymentId)).toMatchObject({ state: 'held' })
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
  })

  it('records a capture that landed before the worker could write it down', async () => {
    const { reservationId, paymentId, ref } = await heldBooking()
    await confirm(reservationId)
    await captureAtProvider(ref, `${paymentId}:capture`)

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await stored(paymentId)).toMatchObject({ captured_minor: String(AMOUNT_MINOR) })
    expect(atProvider(paymentId)).toMatchObject({
      status: 'captured',
      capturedMinor: AMOUNT_MINOR,
    })
  })

  it('takes the money once when a capture got no answer and never landed', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await confirm(reservationId)
    engine.fault('capture', { kind: 'timeout_before' })

    await expect(run(paymentId)).rejects.toThrow(/unknown outcome/)
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(atProvider(paymentId)).toMatchObject({ capturedMinor: AMOUNT_MINOR })
  })

  it.each(['capture_refused', 'access_lost'] as const)(
    'lets the hold go when the capture is refused (%s): capture_failed',
    async (code) => {
      const { reservationId, paymentId } = await heldBooking()
      await confirm(reservationId)
      engine.fault('capture', { kind: 'refuse', code })

      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
      expect(await stored(paymentId)).toMatchObject({ reason: code, captured_minor: null })
      expect(atProvider(paymentId)).toMatchObject({ status: 'released', heldMinor: 0 })
    },
  )

  it('asks a refused release again until it lands, then settles capture_failed', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await confirm(reservationId)
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
    engine.fault('release', { kind: 'refuse', code: 'access_lost' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
    expect(atProvider(paymentId)).toMatchObject({ status: 'held' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'capture_failed' })
    expect(atProvider(paymentId)).toMatchObject({ status: 'released', heldMinor: 0 })
  })

  it('tells Restro’s team once when a release has waited 30 minutes for access (#1290)', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await decline(reservationId)
    const waited = async (minutes: number) => {
      await query(
        `update restro.payment_steps set at = at - make_interval(mins => $2) where payment_id = $1`,
        [paymentId, minutes],
      )
      engine.fault('release', { kind: 'refuse', code: 'access_lost' })
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
      return query<{ kind: string; details: Record<string, unknown> }>(
        `select kind, details from restro.alerts where subject_id = $1 and audience = 'restro'`,
        [paymentId],
      )
    }
    expect(await waited(0)).toEqual([])
    expect(await waited(29)).toEqual([])
    const told = [
      {
        kind: 'payment_access_waiting',
        details: expect.objectContaining({
          paymentId,
          providerKind: SIM_PAY_KIND,
          step: 'release',
        }),
      },
    ]
    expect(await waited(2)).toEqual(told)
    expect(await waited(2)).toEqual(told)

    engine.clearFaults()
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
  })

  it.each([
    ['landed', 'land_then_timeout'],
    ['never landed', 'timeout_before'],
  ] as const)('releases once when the release got no answer and %s', async (_, kind) => {
    const { reservationId, paymentId } = await heldBooking()
    await decline(reservationId)
    engine.fault('release', { kind })

    if (kind === 'timeout_before') await expect(run(paymentId)).rejects.toThrow(/unknown outcome/)
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
    expect(atProvider(paymentId)).toMatchObject({ status: 'released', capturedMinor: 0 })
  })

  // A declined payment is still open for another card at the provider, as one no card was tried on
  // is: only the provider's own `released` proves the cancel landed (#1215).
  describe('a cancel that fails while the card form is still open (#1215)', () => {
    const CARDS = ['declined', 'untouched'] as const
    type Card = (typeof CARDS)[number]
    const releases = async (paymentId: string) =>
      (await steps(paymentId)).filter((step) => step.startsWith('release'))
    /** A request whose card form's time is over, the payment still open at the provider. */
    async function formOver(card: Card) {
      const asked = await ask()
      if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
      const reservationId = asked.details.reservationId as string
      const paymentId = asked.details.prepaymentId as string
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'awaiting_guest' })
      const ref = providerRef((await stored(paymentId))?.provider_payment_ref ?? '')
      if (card === 'declined') engine.guest.decline(ref)
      const status = card === 'declined' ? 'failed' : 'awaiting_guest'
      expect(atProvider(paymentId)).toMatchObject({ status })
      await query(
        `update restro.payments set session_ends_at = now() - interval '1 second' where id = $1`,
        [paymentId],
      )
      expect(await checkPayment(env(), target(paymentId), deps())).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      return { reservationId, paymentId, ref, status }
    }
    /** The cancel is still owed: nothing says the payment was let go. */
    async function stillCancelling({ paymentId, status }: Open) {
      expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
      expect(atProvider(paymentId)).toMatchObject({ status })
    }
    type Open = Awaited<ReturnType<typeof formOver>>
    async function letGo({ reservationId, paymentId }: Open) {
      expect(atProvider(paymentId)).toMatchObject({
        status: 'released',
        heldMinor: 0,
        capturedMinor: 0,
      })
      expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
      // A card never read as held leaves the booking's prepayment asked (D136 2.27).
      expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'asked' })
      expect((await steps(paymentId)).some((step) => step.startsWith('capture'))).toBe(false)
    }

    it.each(CARDS)(
      'refused, the card %s: not released, asked again by the recovery',
      async (card) => {
        const open = await formOver(card)
        const { paymentId } = open
        engine.fault('release', { kind: 'refuse' })
        expect(await run(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
        await stillCancelling(open)

        sent.length = 0
        await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
        expect(sent).toContainEqual(
          expect.objectContaining({
            name: 'payment-prepare',
            options: expect.objectContaining({
              singletonKey: paymentId,
              startAfter: RELEASE_READ_BACK_SECONDS,
            }),
          }),
        )
        expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
        await letGo(open)
        expect(await releases(paymentId)).toEqual([
          'release:attempting',
          'release:refused',
          'release:unknown',
          'release:attempting',
          'release:done',
        ])
      },
    )

    it.each(
      CARDS.flatMap((card) => [[card, 'timeout_before'] as const, [card, 'server_error'] as const]),
    )('unanswered and never landed, the card %s (%s): asked again', async (card, kind) => {
      const open = await formOver(card)
      engine.fault('release', { kind })
      await expect(run(open.paymentId)).rejects.toThrow(/unknown outcome/)
      await stillCancelling(open)
      expect(await run(open.paymentId)).toEqual({ kind: 'at', state: 'released' })
      await letGo(open)
    })

    it.each(CARDS)('unanswered but landed, the card %s: released at once', async (card) => {
      const open = await formOver(card)
      engine.fault('release', { kind: 'land_then_timeout' })
      expect(await run(open.paymentId)).toEqual({ kind: 'at', state: 'released' })
      await letGo(open)
      expect(await releases(open.paymentId)).toEqual(['release:attempting', 'release:unknown'])
    })

    it.each(
      CARDS.flatMap((card) => [[card, 'refuse'] as const, [card, 'timeout_before'] as const]),
    )(
      'the card %s, the cancel failed (%s), then another card held: that hold is let go',
      async (card, kind) => {
        const open = await formOver(card)
        engine.fault('release', { kind })
        if (kind === 'refuse') await run(open.paymentId)
        else await expect(run(open.paymentId)).rejects.toThrow(/unknown outcome/)
        engine.guest.pay(open.ref)
        expect(atProvider(open.paymentId)).toMatchObject({ status: 'held' })
        expect(await run(open.paymentId)).toEqual({ kind: 'at', state: 'released' })
        await letGo(open)
      },
    )

    it('cancels a payment found by our id that reads failed, before it is written released', async () => {
      const asked = await ask()
      if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
      const paymentId = asked.details.prepaymentId as string
      // The hold's call landed with its answer lost, and the search for it fails part-way.
      engine.fault('createHold', { kind: 'land_then_timeout' })
      engine.failReads()
      await expect(run(paymentId)).rejects.toThrow()
      expect(await stored(paymentId)).toMatchObject({
        state: 'cancelling',
        provider_payment_ref: null,
      })
      engine.clearFaults()
      const made = atProvider(paymentId)
      if (made === undefined) throw new Error('the hold did not land')
      engine.guest.decline(made.ref)

      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
      expect(atProvider(paymentId)).toMatchObject({ status: 'released', capturedMinor: 0 })
      expect(await releases(paymentId)).toEqual(['release:attempting', 'release:done'])
    })
  })

  it('keeps the money when the guest cancels after Confirm, the capture not run yet', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await confirm(reservationId)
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

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await reservation(reservationId)).toMatchObject({
      status: 'cancelled',
      prepay_state: 'taken',
    })
  })

  it('releases when the booking is cancelled before Confirm', async () => {
    const { reservationId, paymentId } = await heldBooking()
    await apply({ type: 'reservation.cancel', reservationId } as ServiceCommand)

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'released' })
    expect(atProvider(paymentId)).toMatchObject({ status: 'released', capturedMinor: 0 })
  })

  it("takes the money when the night's end sweeps the booking before the capture ran", async () => {
    // A night of its own: the sweep moves every party of the night.
    const later = new Date(`${night}T12:00:00Z`)
    later.setUTCDate(later.getUTCDate() + 1)
    const otherNight = later.toISOString().slice(0, 10)
    const { reservationId, paymentId } = await heldBooking(otherNight)
    await confirm(reservationId)
    later.setUTCDate(later.getUTCDate() + 2)
    const { result } = await applyService(
      pool,
      { type: 'reservation_night.sweep', serviceDate: otherNight } as ServiceCommand,
      {
        tenantId,
        venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `sweep-${randomUUID()}`,
        now: later,
      },
    )
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await reservation(reservationId)).toMatchObject({ status: 'no_show' })

    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await reservation(reservationId)).toMatchObject({ prepay_state: 'taken' })
  })

  it('gives the card form back only to the page that asked: the same action id', async () => {
    const phone = somePhone()
    const actionId = randomUUID()
    const first = await ask({ phone, actionId })
    if (first.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(first)}`)

    // Somebody else with the guest's number, night and pick.
    const stranger = await ask({ phone })
    expect(stranger).toMatchObject({ status: 'refused', code: 'already_requested' })
    expect(JSON.stringify(stranger)).not.toContain('prepaymentHandle')

    const again = await ask({ phone, actionId })
    expect(again).toMatchObject({ status: 'accepted', prepaymentHandle: expect.any(String) })
    // The handle that comes back opens the payment: a phone that lost the first answer still pays.
    if (again.status !== 'accepted' || again.prepaymentHandle === undefined) throw new Error('none')
    const read = await readBookingPrepayment(pool, {
      tenantId,
      venueId,
      handle: again.prepaymentHandle,
    })
    // And says what this payment asks for, whatever the page's file said (#1283).
    expect(read?.terms).toMatchObject({ amount_minor: AMOUNT_MINOR, currency: 'EUR' })
  })

  it('tells the page the amount taken, where the club took less than it held', async () => {
    const asked = await ask()
    if (asked.status !== 'accepted' || asked.prepaymentHandle === undefined) throw new Error('none')
    const handle = asked.prepaymentHandle
    const reservationId = asked.details.reservationId as string
    const paymentId = asked.details.prepaymentId as string
    const read = () => readBookingPrepayment(pool, { tenantId, venueId, handle })
    await run(paymentId)
    engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
    await checkPayment(env(), target(paymentId), deps())

    await apply({
      type: 'reservation.prepayment_amount',
      reservationId,
      amountMinor: 1500,
      providerMinimumMinor: 50,
    } as ServiceCommand)
    // The card still holds what was asked.
    expect(await read()).toMatchObject({ state: 'held', terms: { amount_minor: AMOUNT_MINOR } })

    await confirm(reservationId)
    expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
    expect(await stored(paymentId)).toMatchObject({ captured_minor: '1500' })
    expect(await read()).toMatchObject({ state: 'taken', terms: { amount_minor: 1500 } })
  })

  // --- The venue's account changed under a hold (#1287) ------------------------------------------

  it('keeps the provider’s own id of the capture and of the release (#1290)', async () => {
    const naming = namingCalls(provider)
    const paid = { ...deps(), providers: new Map([[SIM_PAY_KIND, naming.provider]]) }
    const taken = await heldBooking()
    await confirm(taken.reservationId)
    await preparePayment(env(), target(taken.paymentId), paid)
    expect(await requestIds(taken.paymentId)).toEqual(['capture:done:req_Call1'])
    const declined = await heldBooking()
    await decline(declined.reservationId)
    await preparePayment(env(), target(declined.paymentId), paid)
    expect(await requestIds(declined.paymentId)).toEqual(['release:done:req_Call2'])
  })

  describe('the venue removed Restro at the provider (D213, #1290)', () => {
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId }),
    })
    afterEach(async () => {
      engine.clearFaults()
      await access.noticeOfRemoval(accountRef)
      accountRef = await access.reconnect()
    })
    const settled = async (paymentId: string) =>
      (
        await query<{ settled: boolean; form: boolean }>(
          `select settled_at is not null as settled, form_values is not null as form
             from restro.payments where id = $1`,
          [paymentId],
        )
      )[0]

    it('a held prepayment nobody asked for ends not charged, its booking still the club’s to answer', async () => {
      const { reservationId, paymentId } = await heldBooking()
      await access.remove(accountRef)
      await run(paymentId)
      expect(await stored(paymentId)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
      })
      expect(await settled(paymentId)).toEqual({ settled: true, form: false })
      expect(await causesOf(paymentId)).toEqual([`reservation.prepayment > ${STOPPED_BY.removal}`])
      expect(await reservation(reservationId)).toMatchObject({
        status: 'requested',
        prepay_state: 'released',
      })
    })

    it('a capture with no answer ends outcome unknown once the removal is recorded, not before (D214)', async () => {
      const { reservationId, paymentId } = await heldBooking()
      await confirm(reservationId)
      engine.fault('capture', { kind: 'timeout_before' })
      engine.failReads()
      await expect(run(paymentId)).rejects.toThrow()
      engine.clearFaults()
      const before = [await stored(paymentId), await reservation(reservationId)]
      // Refused by the provider with no notice of a removal: an answer may still come.
      engine.revokeAccess(providerRef(accountRef))
      await run(paymentId).catch(() => undefined)
      expect(
        (await access.asWorker({ type: 'prepayment.account_gone', paymentId })).result,
      ).toMatchObject({
        status: 'accepted',
        details: { state: 'held', changed: false, notEnded: 'capture_unanswered' },
      })
      expect(await notEnded(paymentId)).toEqual(['capture_unanswered'])
      expect([await stored(paymentId), await reservation(reservationId)]).toEqual(before)
      expect(await settled(paymentId)).toMatchObject({ settled: false })

      await access.noticeOfRemoval(accountRef)
      await run(paymentId)
      expect(await stored(paymentId)).toMatchObject({
        state: 'outcome_unknown',
        reason: 'access_removed',
        captured_minor: null,
      })
      expect(await settled(paymentId)).toEqual({ settled: true, form: false })
      // The booking never reads let go, and Restro's team is told once however often the job runs.
      expect(await reservation(reservationId)).toEqual(before[1])
      await run(paymentId).catch(() => undefined)
      expect(
        await query(
          `select audience, details->>'reservationId' as booking from restro.alerts
            where subject_id = $1 and kind = 'payment_outcome_unknown'`,
          [paymentId],
        ),
      ).toEqual([{ audience: 'restro', booking: reservationId }])
    })

    it('refused access without the removal notice leaves it open', async () => {
      const { paymentId } = await heldBooking()
      engine.revokeAccess(providerRef(accountRef))
      await run(paymentId).catch(() => undefined)
      expect(
        (await access.asWorker({ type: 'prepayment.account_gone', paymentId })).result,
      ).toMatchObject({ details: { changed: false, notEnded: 'account_not_removed' } })
      expect(await settled(paymentId)).toMatchObject({ settled: false })
    })

    it('no recorded account: stays open, and the job itself keeps why, once', async () => {
      const { reservationId, paymentId } = await heldBooking()
      await query('update restro.payments set provider_account_ref = null where id = $1', [
        paymentId,
      ])
      await access.noticeOfRemoval(accountRef)
      const before = [await stored(paymentId), await reservation(reservationId)]
      await run(paymentId).catch(() => undefined)
      await run(paymentId).catch(() => undefined)
      expect(await notEnded(paymentId)).toEqual(['account_unrecorded'])
      expect([await stored(paymentId), await reservation(reservationId)]).toEqual(before)
      expect(await settled(paymentId)).toMatchObject({ settled: false })
    })
  })

  describe('a hold at an account that is not the venue’s any more (#1287)', () => {
    type Account = ReturnType<typeof connected>
    type Booked = { reservationId: string; paymentId: string }
    const connected = () => {
      const account = engine.addAccount()
      engine.finishConnecting(account)
      return account
    }
    /** Runs `during` with the venue's account row changed, and puts it back. */
    async function withAccount(
      change: { account_ref?: string; paying_paused_at?: Date },
      during: () => Promise<void>,
    ) {
      const put = (ref: string, pausedAt: Date | null) =>
        query(
          'update restro.payment_accounts set account_ref = $2, paying_paused_at = $3 where venue_id = $1',
          [venueId, ref, pausedAt],
        )
      await put(change.account_ref ?? accountRef, change.paying_paused_at ?? null)
      try {
        await during()
      } finally {
        await put(accountRef, null)
      }
    }
    /** Runs `during` at a venue whose account was `first` when `begin` ran and is `second` now. */
    async function movedOn<Hold>(
      begin: () => Promise<Hold>,
      during: (hold: Hold, first: Account, second: Account) => Promise<void>,
    ) {
      const first = connected()
      const second = connected()
      let hold: Hold | undefined
      await withAccount({ account_ref: first.provider }, async () => {
        hold = await begin()
      })
      await withAccount({ account_ref: second.provider }, () => during(hold as Hold, first, second))
    }
    /** The provider, with every call and the account it named. */
    function watching(breakers?: PaymentBreakers) {
      const calls: { call: string; account: string }[] = []
      const noted: PaymentProvider = {
        ...provider,
        createHold: (request) => {
          calls.push({ call: 'createHold', account: request.accountRef.provider })
          return provider.createHold(request)
        },
        capture: (request) => {
          calls.push({ call: 'capture', account: request.accountRef.provider })
          return provider.capture(request)
        },
        release: (request) => {
          calls.push({ call: 'release', account: request.accountRef.provider })
          return provider.release(request)
        },
        findByPaymentId: (account, ...rest) => {
          calls.push({ call: 'findByPaymentId', account: account.provider })
          return provider.findByPaymentId(account, ...rest)
        },
        readPayment: (account, ref) => {
          calls.push({ call: 'readPayment', account: account.provider })
          return provider.readPayment(account, ref)
        },
      }
      const watched: PaymentJobDeps = {
        ...deps(),
        providers: new Map([[SIM_PAY_KIND, noted]]),
        ...(breakers === undefined ? {} : { breakers }),
      }
      return { calls, deps: watched }
    }
    /** What stands at the provider for this payment on this account, whoever may still read it. */
    const standingAt = (account: Account, paymentId: string) =>
      engine.paymentsOf(account, paymentId as never).map((payment) => payment.status)
    /** One run of the job, whatever it answers: the tests look at what it left behind. */
    const tries = (paymentId: string, withDeps: PaymentJobDeps) =>
      preparePayment(env(), target(paymentId), withDeps).catch(() => undefined)
    const recover = () => recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
    const alertsOf = (paymentId: string) =>
      query<{ kind: string; audience: string; details: object }>(
        'select kind, audience, details from restro.alerts where subject_id = $1',
        [paymentId],
      )
    /** Moves the payment's last change, and the time it fell due, 11 minutes back, past the touch trigger. */
    const untouched = (paymentId: string) =>
      withOwnerClient(db.ownerUrl, async (client) => {
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(
          `update restro.payments set updated_at = updated_at - interval '11 minutes' where id = $1`,
          [paymentId],
        )
        await client.query(
          `update restro.log_entries set at = at - interval '11 minutes'
            where payment_id = $1 and kind = 'reservation.prepayment' and to_state = 'due'`,
          [paymentId],
        )
        await client.query('commit')
      })

    async function requested(): Promise<Booked> {
      const asked = await ask()
      if (asked.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(asked)}`)
      return {
        reservationId: asked.details.reservationId as string,
        paymentId: asked.details.prepaymentId as string,
      }
    }
    /** A hold that stands and is to be let go. */
    async function toLetGo(): Promise<Booked> {
      const booked = await heldBooking()
      await decline(booked.reservationId)
      return booked
    }
    /** A hold that was made with no answer, and could not be looked for: nobody knows its ref. */
    async function unanswered(): Promise<Booked> {
      const booked = await requested()
      engine.fault('createHold', { kind: 'land_then_timeout' })
      engine.failReads()
      await expect(run(booked.paymentId)).rejects.toThrow()
      engine.clearFaults()
      expect(await stored(booked.paymentId)).toMatchObject({
        state: 'cancelling',
        provider_payment_ref: null,
      })
      return booked
    }
    /** The same, by a run that ended before it could cancel: the payment is still `priced`. */
    async function unansweredAndPriced(): Promise<Booked> {
      const booked = await requested()
      engine.fault('createHold', { kind: 'land_then_timeout' })
      const ends = {
        ...env(),
        onStep: async ({ outcome }: { outcome: string }) => {
          if (outcome === 'unknown') throw new Error('the worker ended here')
        },
      }
      await expect(preparePayment(ends, target(booked.paymentId), deps())).rejects.toThrow()
      engine.clearFaults()
      expect(await stored(booked.paymentId)).toMatchObject({
        state: 'priced',
        provider_payment_ref: null,
      })
      return booked
    }

    it.each([
      ['a hold that stands', toLetGo, 'held'],
      ['a hold whose call had no answer', unanswered, 'awaiting_guest'],
      ['an unanswered hold the worker had not cancelled', unansweredAndPriced, 'awaiting_guest'],
    ])(
      'never writes %s released when Restro’s access to its account is gone, and tells the team',
      async (_what, begin, status) => {
        await movedOn(begin, async ({ reservationId, paymentId }, first, second) => {
          engine.revokeAccess(first)
          const { calls, deps: watched } = watching()
          for (let pass = 0; pass < 3; pass += 1) await tries(paymentId, watched)

          expect(await stored(paymentId)).toMatchObject({
            state: 'cancelling',
            captured_minor: null,
          })
          expect(standingAt(first, paymentId)).toEqual([status])
          // The venue's new account is asked nothing, and no second hold is made there.
          expect(calls.length).toBeGreaterThan(0)
          expect(calls.filter((call) => call.account !== first.provider)).toEqual([])
          expect(standingAt(second, paymentId)).toEqual([])

          await recover()
          expect(await alertsOf(paymentId)).toEqual([])
          await untouched(paymentId)
          await recover()
          await recover()
          expect(await alertsOf(paymentId)).toEqual([
            expect.objectContaining({
              kind: 'payment_stuck',
              audience: 'restro',
              details: expect.objectContaining({ paymentId, reservationId, state: 'cancelling' }),
            }),
          ])
        })
      },
    )

    it.each([
      ['a hold that stands', toLetGo],
      ['a hold whose call had no answer', unanswered],
      ['an unanswered hold the worker had not cancelled', unansweredAndPriced],
    ])('lets %s go at its own account while that still answers', async (_what, begin) => {
      await movedOn(begin, async ({ paymentId }, first, second) => {
        const { calls, deps: watched } = watching()
        await tries(paymentId, watched)
        await tries(paymentId, watched)
        expect(await stored(paymentId)).toMatchObject({ state: 'released', captured_minor: null })
        expect(standingAt(first, paymentId)).toEqual(['released'])
        expect(standingAt(second, paymentId)).toEqual([])
        expect(new Set(calls.map((call) => call.account))).toEqual(new Set([first.provider]))
        expect(await alertsOf(paymentId)).toEqual([])
      })
    })

    const toTake = async (): Promise<Booked> => {
      const booked = await heldBooking()
      await confirm(booked.reservationId)
      return booked
    }

    it('takes nothing when the access to the hold’s account is gone, and tells the team', async () => {
      await movedOn(toTake, async ({ reservationId, paymentId }, first) => {
        engine.revokeAccess(first)
        const { calls, deps: watched } = watching()
        for (let pass = 0; pass < 3; pass += 1) await tries(paymentId, watched)
        const now = await stored(paymentId)
        expect(now?.captured_minor).toBeNull()
        expect(['captured', 'released']).not.toContain(now?.state)
        expect(standingAt(first, paymentId)).toEqual(['held'])
        expect(calls.map((call) => call.call)).toContain('capture')
        expect(calls.filter((call) => call.account !== first.provider)).toEqual([])

        await untouched(paymentId)
        await recover()
        expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
          expect.objectContaining({ paymentId, reservationId, state: now?.state }),
        ])
      })
    })

    it('takes the money at the hold’s own account while that still answers', async () => {
      await movedOn(toTake, async ({ paymentId }, first) => {
        const { calls, deps: watched } = watching()
        await tries(paymentId, watched)
        expect(await stored(paymentId)).toMatchObject({
          state: 'captured',
          captured_minor: String(AMOUNT_MINOR),
        })
        expect(standingAt(first, paymentId)).toEqual(['captured'])
        expect(calls.filter((call) => call.account !== first.provider)).toEqual([])
      })
    })

    it.each([true, false])(
      'checks a card form at its own account only (access kept: %s)',
      async (kept) => {
        const atTheForm = async () => {
          const booked = await requested()
          await run(booked.paymentId)
          return booked
        }
        await movedOn(atTheForm, async ({ paymentId }, first) => {
          engine.guest.pay(providerRef((await stored(paymentId))?.provider_payment_ref ?? ''))
          if (!kept) engine.revokeAccess(first)
          const { calls, deps: watched } = watching()
          await checkPayment(env(), target(paymentId), watched).catch(() => undefined)
          expect(calls).toEqual([{ call: 'readPayment', account: first.provider }])
          expect(await stored(paymentId)).toMatchObject({
            state: kept ? 'held' : 'awaiting_guest',
            captured_minor: null,
          })
        })
      },
    )

    // The hold's call may have landed, so it is looked for whatever the venue says by then.
    it.each(['paused paying', 'closed prepayments'])(
      'looks for an unanswered hold at a venue that has since %s, before it settles',
      async (what) => {
        const { paymentId } = await unansweredAndPriced()
        const { calls, deps: watched } = watching()
        const closed = { ...watched, prepaymentsAllowed: what !== 'closed prepayments' }
        await withAccount(
          what === 'paused paying' ? { paying_paused_at: new Date() } : {},
          async () => {
            engine.failReads()
            await tries(paymentId, closed)
            expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
            engine.clearFaults()
            await tries(paymentId, closed)
          },
        )
        expect(calls.map((call) => call.call)).toContain('findByPaymentId')
        expect(await stored(paymentId)).toMatchObject({ state: 'released' })
        expect(atProvider(paymentId)).toMatchObject({ status: 'released', capturedMinor: 0 })
      },
    )

    // From before the account was kept: nobody can say at which account the hold was asked.
    it.each([
      ['a hold that stands', toLetGo, 'held'],
      ['a hold whose call had no answer', unanswered, 'awaiting_guest'],
    ])(
      'with no account kept, takes “not found” as no proof for %s',
      async (_what, begin, status) => {
        await movedOn(begin, async ({ reservationId, paymentId }, first, second) => {
          await query('update restro.payments set provider_account_ref = null where id = $1', [
            paymentId,
          ])
          const { calls, deps: watched } = watching()
          for (let pass = 0; pass < 2; pass += 1) await tries(paymentId, watched)
          expect(await stored(paymentId)).toMatchObject({ state: 'cancelling' })
          expect(standingAt(first, paymentId)).toEqual([status])
          expect(new Set(calls.map((call) => call.account))).toEqual(new Set([second.provider]))
          await untouched(paymentId)
          await recover()
          expect((await alertsOf(paymentId)).map((alert) => alert.details)).toEqual([
            expect.objectContaining({ paymentId, reservationId, state: 'cancelling' }),
          ])
        })
      },
    )

    it('with no account kept, takes “not found” as no answer for money that is due', async () => {
      await movedOn(toTake, async ({ reservationId, paymentId }, first, second) => {
        await query('update restro.payments set provider_account_ref = null where id = $1', [
          paymentId,
        ])
        const { calls, deps: watched } = watching()
        for (let pass = 0; pass < 3; pass += 1) await tries(paymentId, watched)
        expect(await stored(paymentId)).toMatchObject({ state: 'held', captured_minor: null })
        expect(standingAt(first, paymentId)).toEqual(['held'])
        expect(calls.map((call) => call.call)).toContain('capture')
        expect(new Set(calls.map((call) => call.account))).toEqual(new Set([second.provider]))

        await untouched(paymentId)
        for (let pass = 0; pass < 2; pass += 1) await recover()
        expect(await alertsOf(paymentId)).toEqual([
          expect.objectContaining({
            kind: 'payment_stuck',
            details: expect.objectContaining({ paymentId, reservationId, state: 'held' }),
          }),
        ])
      })
    })

    it('with no account kept and no hold ever asked for, settles without a call', async () => {
      const { paymentId } = await requested()
      const { calls, deps: watched } = watching()
      await tries(paymentId, { ...watched, prepaymentsAllowed: false })
      expect(await stored(paymentId)).toMatchObject({
        state: 'released',
        reason: 'prepayments_closed',
      })
      expect(calls).toEqual([])
    })

    it.each(['times out', 'refuses'])(
      'feeds the venue’s breaker nothing when the hold’s earlier account %s',
      async (how) => {
        const fed: string[] = []
        class NotingBreakers extends PaymentBreakers {
          override async record(...args: Parameters<PaymentBreakers['record']>) {
            fed.push(args[2].kind)
            return null
          }
        }
        await movedOn(toLetGo, async ({ paymentId }, first) => {
          if (how === 'refuses') engine.revokeAccess(first)
          else engine.fault('release', { kind: 'timeout_before' })
          const { calls, deps: watched } = watching(new NotingBreakers())
          await tries(paymentId, watched)
          expect(calls).toContainEqual({ call: 'release', account: first.provider })
          expect(fed).toEqual([])
        })
      },
    )
  })

  describe('a prepayment to take while paying is stopped (D214, #1290)', () => {
    const { stop, attempt, records, pausePaying, liftPaying, beforeItsWrite } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    const captures = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))
    const account = (state: string, pausedAt: Date | null) =>
      query(
        'update restro.payment_accounts set state = $2, paying_paused_at = $3 where venue_id = $1',
        [venueId, state, pausedAt],
      )
    afterEach(async () => {
      await account('connected', null)
      await query("update restro.payment_accounts set breaker = '{}'::jsonb where venue_id = $1", [
        venueId,
      ])
    })

    it('is never stopped for good: the club may still take what it confirmed', async () => {
      const { paymentId } = await heldBooking()
      expect(await stop(paymentId)).toMatchObject({ status: 'refused', code: 'payment_mismatch' })
      expect(await records(paymentId)).toBe(0)
    })

    it('the pause itself never records it, and its attempt is refused while it stands', async () => {
      const { reservationId, paymentId } = await heldBooking()
      await confirm(reservationId)
      await pausePaying()
      expect(await records(paymentId)).toBe(0)
      expect(await attempt(paymentId)).toMatchObject({ status: 'refused', code: 'paying_stopped' })
      expect(await captures(paymentId)).toEqual([])
      await liftPaying()
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
      expect(await captures(paymentId)).toEqual(['capture:attempting', 'capture:done'])
    })

    it('a pause between the look at the account and the attempt: it waits, and is taken once after', async () => {
      const { reservationId, paymentId } = await heldBooking()
      await confirm(reservationId)
      const { provider: watched, captured } = watchedProvider(provider, {})
      const queued: unknown[] = []
      const waiting = {
        ...env(),
        queue: {
          ...queue,
          send: async (...job: unknown[]) => {
            queued.push(job)
            return null
          },
        },
      }
      const watching = { ...deps(), providers: new Map([[SIM_PAY_KIND, watched]]) }
      expect(
        await beforeItsWrite(
          paymentId,
          () => preparePayment(waiting, target(paymentId), watching),
          pausePaying,
        ),
      ).toEqual({ kind: 'at', state: 'held' })
      expect(captured).toEqual([])
      expect(await captures(paymentId)).toEqual([])
      expect(await records(paymentId)).toBe(0)
      expect(queued).toEqual([])
      expect(await query('select 1 from restro.alerts where subject_id = $1', [paymentId])).toEqual(
        [],
      )
      await liftPaying()
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
      expect(await captures(paymentId)).toEqual(['capture:attempting', 'capture:done'])
    })

    it.each([
      ['a pause', 'connected', new Date()],
      ['access refused', 'lost_access', null],
    ] as const)(
      'with %s: no capture is tried, and it is taken once when paying is back',
      async (_name, state, pausedAt) => {
        const { reservationId, paymentId } = await heldBooking()
        await confirm(reservationId)
        const { provider: watched, captured } = watchedProvider(provider, {})
        const queued: unknown[] = []
        const pass = () =>
          preparePayment(
            {
              ...env(),
              queue: {
                ...queue,
                send: async (...job: unknown[]) => {
                  queued.push(job)
                  return null
                },
              },
            },
            target(paymentId),
            { ...deps(), providers: new Map([[SIM_PAY_KIND, watched]]) },
          )
        await account(state, pausedAt)
        for (let run = 0; run < 3; run += 1) {
          expect(await pass()).toEqual({ kind: 'at', state: 'held' })
        }
        expect(await captures(paymentId)).toEqual([])
        expect(captured).toEqual([])
        expect(queued).toEqual([])

        await account('connected', null)
        expect(await pass()).toEqual({ kind: 'at', state: 'captured' })
        expect(await captures(paymentId)).toEqual(['capture:attempting', 'capture:done'])
        expect(captured).toHaveLength(1)
        expect(await stored(paymentId)).toMatchObject({
          state: 'captured',
          captured_minor: String(AMOUNT_MINOR),
        })
      },
    )
  })

  describe('an earlier prepayment of the booking is charged after all (#1290)', () => {
    const { attempt, asWorker, beforeItsWrite } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId }),
      ownerUrl: () => db.ownerUrl,
    })

    /** A prepayment of the booking that ended "not charged", before the guest was asked again. */
    async function earlierOne(reservationId: string) {
      const id = newId('py')
      await query(
        `insert into restro.payments
           (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
            currency, amount_minor, provider_kind, settled_at, source, actor, job_id)
         select $1, $2, $3, $4, service_date, 'prepayment', 'not_charged', $5, currency, $6, $7,
                now(), 'restro', 'system', 'test-seed'
           from restro.payments where reservation_id = $4 limit 1`,
        [
          id,
          tenantId,
          venueId,
          reservationId,
          randomUUID().replaceAll('-', '').padEnd(64, '0'),
          AMOUNT_MINOR,
          SIM_PAY_KIND,
        ],
      )
      return id
    }
    /** The provider answers now that this ended payment was charged. */
    const chargedAfterAll = async (paymentId: string) => {
      const result = await asWorker({
        type: 'payment.step',
        paymentId,
        step: 'capture',
        outcome: 'done',
        answer: null,
        idempotencyKey: `${paymentId}:capture`,
      } as Parameters<typeof asWorker>[0])
      expect(result).toMatchObject({ status: 'accepted' })
    }
    const heldAgain = async () => {
      const booked = await heldBooking()
      return { ...booked, earlier: await earlierOne(booked.reservationId) }
    }
    const captures = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))
    const alertsOf = (paymentId: string) =>
      query<{ kind: string; done: boolean }>(
        `select kind, done_at is not null as done from restro.alerts where subject_id = $1`,
        [paymentId],
      )
    const whyLetGo = async (paymentId: string) =>
      (
        await query<{ reason: string | null }>(
          `select reason from restro.log_entries
            where payment_id = $1 and kind = 'reservation.prepayment' and to_state = 'released'`,
          [paymentId],
        )
      ).map(({ reason }) => reason)
    /** The booking's whole row, but for its prepayment and who changed the row last, and when. */
    const bookingRow = async (id: string) => {
      const [row] = await query('select * from restro.reservations where id = $1', [id])
      return Object.fromEntries(
        Object.entries(row ?? {}).filter(
          ([name]) =>
            !name.startsWith('prepay_') &&
            !['updated_at', 'source', 'actor', 'job_id'].includes(name),
        ),
      )
    }
    const releasedEmails = () =>
      sent.filter(({ data }) => (data as { kind?: string }).kind === 'prepayment_released')
    const letGo = { kind: 'at', state: 'released' }

    it.each(['requested', 'confirmed'])(
      'lets the card hold go of a %s booking, and leaves the booking as it is',
      async (status) => {
        const { reservationId, paymentId, earlier } = await heldAgain()
        if (status === 'confirmed') await confirm(reservationId)
        const before = await bookingRow(reservationId)
        const emails = releasedEmails().length
        await chargedAfterAll(earlier)

        expect(await run(paymentId)).toEqual(letGo)
        expect(await captures(paymentId)).toEqual([])
        expect(atProvider(paymentId)).toMatchObject({ status: 'released', heldMinor: 0 })
        expect(await stored(paymentId)).toMatchObject({ reason: 'charged_before' })
        expect(await whyLetGo(paymentId)).toEqual(['charged_before'])
        expect(await bookingRow(reservationId)).toEqual(before)
        expect(await reservation(reservationId)).toMatchObject({
          status: status === 'confirmed' ? 'reserved' : 'requested',
        })
        expect(releasedEmails()).toHaveLength(emails)
        expect(await alertsOf(earlier)).toEqual([{ kind: 'payment_check_failed', done: false }])
        expect(await alertsOf(paymentId)).toEqual([])
      },
    )

    it('asks a refused release again until it lands, and never takes the money meanwhile', async () => {
      const { reservationId, paymentId, earlier } = await heldAgain()
      await confirm(reservationId)
      await chargedAfterAll(earlier)
      engine.fault('release', { kind: 'refuse', code: 'access_lost' })
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'cancelling' })
      expect(atProvider(paymentId)).toMatchObject({ status: 'held' })
      expect(await attempt(paymentId)).toMatchObject({ status: 'refused' })

      engine.clearFaults()
      expect(await run(paymentId)).toEqual(letGo)
      expect(await captures(paymentId)).toEqual([])
    })

    it('a charge told of between the look and the capture: nothing is taken, and the retry lets go', async () => {
      const { reservationId, paymentId, earlier } = await heldAgain()
      await confirm(reservationId)
      const { provider: watched, captured } = watchedProvider(provider, {})
      const watching = { ...deps(), providers: new Map([[SIM_PAY_KIND, watched]]) }
      await expect(
        beforeItsWrite(
          paymentId,
          () => preparePayment(env(), target(paymentId), watching),
          () => chargedAfterAll(earlier),
        ),
      ).rejects.toThrow(/not to be taken/)
      expect(captured).toEqual([])
      expect(await captures(paymentId)).toEqual([])
      expect(await run(paymentId)).toEqual(letGo)
    })

    it.each(['under way', 'made'])(
      'lets nothing go once the capture is %s, and tells staff it was paid twice',
      async (how) => {
        const { reservationId, paymentId, earlier } = await heldAgain()
        await confirm(reservationId)
        const { provider: watched } = watchedProvider(provider, {
          before: () => (how === 'under way' ? chargedAfterAll(earlier) : undefined),
        })
        expect(
          await preparePayment(env(), target(paymentId), {
            ...deps(),
            providers: new Map([[SIM_PAY_KIND, watched]]),
          }),
        ).toEqual({ kind: 'at', state: 'captured' })
        if (how === 'made') await chargedAfterAll(earlier)
        expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
        expect(atProvider(paymentId)).toMatchObject({ status: 'captured' })
        expect(await reservation(reservationId)).toMatchObject({
          status: 'reserved',
          prepay_state: 'taken',
        })
        expect(await alertsOf(earlier)).toEqual([{ kind: 'payment_check_failed', done: false }])
        const late = await withTenant(pool, tenantId, (tx) =>
          chargedAfterNotCharged(tx, venueId, [earlier]),
        )
        expect(late.get(earlier)).toMatchObject({ late: 'booking_twice' })
      },
    )

    it('reads a capture with no answer back before anything else: the money landed', async () => {
      const { reservationId, paymentId, earlier } = await heldAgain()
      await confirm(reservationId)
      engine.fault('capture', { kind: 'land_then_timeout' })
      await run(paymentId).catch(() => undefined)
      await chargedAfterAll(earlier)
      expect(await run(paymentId)).toEqual({ kind: 'at', state: 'captured' })
      expect(atProvider(paymentId)).toMatchObject({ status: 'captured' })
    })

    it('closes a card form still open, and asks the provider for no hold that was not made', async () => {
      const open = await ask()
      if (open.status !== 'accepted') throw new Error('refused')
      const atTheForm = open.details.prepaymentId as string
      expect(await run(atTheForm)).toEqual({ kind: 'at', state: 'awaiting_guest' })
      await chargedAfterAll(await earlierOne(open.details.reservationId as string))
      expect(await run(atTheForm)).toEqual(letGo)
      expect(await stored(atTheForm)).toMatchObject({ reason: 'charged_before' })

      const asked = await ask()
      if (asked.status !== 'accepted') throw new Error('refused')
      const priced = asked.details.prepaymentId as string
      await chargedAfterAll(await earlierOne(asked.details.reservationId as string))
      expect(await run(priced)).toEqual(letGo)
      expect(await stored(priced)).toMatchObject({ reason: 'charged_before' })
      expect(atProvider(priced)).toBeUndefined()
    })

    it('the recovery pass lets the hold go where the charge’s own step was lost', async () => {
      const { paymentId, earlier } = await heldAgain()
      await chargedAfterAll(earlier)
      await withOwnerClient(db.ownerUrl, async (client) => {
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(
          `update restro.payments set updated_at = updated_at - interval '11 minutes',
                  capture_before = now() + interval '1 day'
            where id = $1`,
          [paymentId],
        )
        await client.query(
          `update restro.payment_steps set at = at - interval '11 minutes' where payment_id = $1`,
          [paymentId],
        )
        await client.query('commit')
      })
      const from = sent.length
      await recoverPayments({ pool, log, now: () => new Date(), queue }, deps())
      const jobs = sent
        .slice(from)
        .filter(({ data }) => (data as { paymentId?: string }).paymentId === paymentId)
      expect(jobs.map(({ name }) => name)).toEqual(['payment-prepare'])
      expect(await run(paymentId)).toEqual(letGo)
    })
  })

  // Last: without the refusal it deletes the venue every other case uses.
  it('refuses to delete a venue while a prepayment is held', async () => {
    await heldBooking()
    await expect(
      prepareDeletedVenue(pool, tenantId, venueId, { openCardPayment }),
    ).rejects.toMatchObject({
      code: 'card_payment_open',
      open: { what: 'prepayment' },
    })
  })
})
