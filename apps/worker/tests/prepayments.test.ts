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
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import { archiveVenue, provisionTenant, provisionVenue } from '@restro/core/apply'
import {
  applyService,
  cancelGuestBooking,
  guestLinkToken,
  hasOpenPrepayment,
  readBookingPrepayment,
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

import { RELEASE_READ_BACK_SECONDS, recoverPayments } from '../src/jobs/payment-recovery'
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

  afterEach(() => engine.clearFaults())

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

  // Last: without the refusal it deletes the venue every other case uses.
  it('refuses to delete a venue while a prepayment is held', async () => {
    await heldBooking()
    await expect(
      archiveVenue(pool, tenantId, venueId, { openPrepayments: hasOpenPrepayment }),
    ).rejects.toMatchObject({
      code: 'prepayments_open',
    })
  })
})
