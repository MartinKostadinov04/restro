// The payment provider refuses Restro's access to a venue's account (#1290, D214) through the real
// jobs on Postgres as the restro_app role, against the simulated provider: what is proven with the
// three reads, which venues stop card payments, who is told, and what starts them again. Bookings
// carry the money, as they need no POS; the same refusal on a table's bill is in `payments.test.ts`
// and on a song in `song-holds.test.ts`. Nothing real is reached: the provider is the simulator.
import { randomBytes, randomUUID } from 'node:crypto'

import {
  DEFAULT_ORDERING_SETTINGS,
  newId,
  type PaymentJob,
  providerRef,
  serviceDate,
} from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import {
  applyService,
  closedBreaker,
  guestLinkToken,
  guestLinkTokenHash,
  readTonight,
  requestBooking,
  type ServiceCommand,
  type ServiceContext,
  stepBreaker,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { createSimPayProvider, SIM_PAY_KIND, SimPayEngine } from '@restro/sim-pay'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { PaymentBreakers, PROVIDER_UNREACHABLE_CAUSE } from '../src/jobs/payment-breaker'
import { recoverPayments } from '../src/jobs/payment-recovery'
import { checkPayment, type PaymentJobDeps, preparePayment } from '../src/jobs/payments'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { AccessProofs } from '../src/payments/access-proof'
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
const LINK_KEY = `access-test-key-${'k'.repeat(32)}`
/** The simulator's name of Restro's own account; the ids of its answers. */
const PLATFORM = 'simplatform_restro'
const REQUEST_ID = expect.stringMatching(/^req_sim/)

interface Club {
  readonly tenantId: string
  readonly venueId: string
  readonly name: string
  readonly night: string
  readonly accountRef: string
}

describe.skipIf(!hasDatabase)("the provider refuses Restro's access (#1290)", () => {
  let db: TestDatabase
  let pool: DbPool
  let log: Awaited<ReturnType<typeof createLogger>>
  let engine: SimPayEngine
  let provider: ReturnType<typeof createSimPayProvider>
  let breakers: PaymentBreakers
  let clock: Date
  const userId = `svc-${newId('us').slice(3)}`
  const tenants = [newId('tn'), newId('tn')] as const
  const queue: JobQueue = { send: async () => randomUUID() }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const env = () => ({
    pool,
    log,
    now: () => clock,
    queue,
    jobId: `payment-${randomUUID()}`,
  })
  const deps = (): PaymentJobDeps => ({
    sim: { env: 'test', allowHosts: [] },
    providers: new Map([[SIM_PAY_KIND, provider]]),
    prepaymentsAllowed: true,
    breakers,
  })
  const target = (club: Club, paymentId: string): PaymentJob => ({
    tenantId: club.tenantId as PaymentJob['tenantId'],
    venueId: club.venueId as PaymentJob['venueId'],
    paymentId: paymentId as PaymentJob['paymentId'],
  })
  const staff = (club: Pick<Club, 'tenantId' | 'venueId'>): ServiceContext => ({
    tenantId: club.tenantId,
    venueId: club.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const asWorker = (club: Club, command: ServiceCommand) =>
    applyService(pool, command, {
      tenantId: club.tenantId,
      venueId: club.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `account-${randomUUID()}`,
    })

  /** A venue whose bookings ask for a prepayment, connected to an account of its own. */
  async function club(tenantId: string = tenants[0]): Promise<Club> {
    const name = `Club ${newId('vn').slice(3, 9)}`
    const venue = await provisionVenue(pool, tenantId, { name, slug: testSlug('access') })
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venue.id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    const [row] = await query<{ timezone: string; ends_at: string }>(
      'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
      [venue.id],
    )
    const account = engine.addAccount()
    engine.finishConnecting(account)
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', $5::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [
        tenantId,
        venue.id,
        SIM_PAY_KIND,
        account.provider,
        JSON.stringify({ cardPayments: true, platformRef: PLATFORM }),
      ],
    )
    for (const command of [
      { type: 'reservation_settings.set', turnMinutes: 120 },
      { type: 'reservation_online.set', bookingPage: true },
      {
        type: 'reservation_online_prepayment.set',
        prepayment: true,
        prepaymentMinor: 2000,
        providerMinimumMinor: 50,
      },
    ]) {
      const { result } = await applyService(
        pool,
        command as ServiceCommand,
        staff({ tenantId, venueId: venue.id }),
      )
      expect(result).toMatchObject({ status: 'accepted' })
    }
    return {
      tenantId,
      venueId: venue.id,
      name,
      night: serviceDate(
        new Date(Date.now() + 3 * DAY_MS),
        row?.timezone ?? 'UTC',
        row?.ends_at ?? '07:00:00',
      ),
      accountRef: account.provider,
    }
  }

  /** A guest's booking request, its prepayment asked for and no card yet. */
  async function asked(at: Club) {
    const answer = await requestBooking(pool, {
      tenantId: at.tenantId,
      venueId: at.venueId,
      actionId: randomUUID(),
      serviceDate: at.night,
      partySize: 4,
      guestName: 'Мария Петрова',
      phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
      email: 'maria-1290@example.test',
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
  /** The same, held on the guest's card. */
  async function held(at: Club) {
    const booking = await asked(at)
    await preparePayment(env(), target(at, booking.paymentId), deps())
    const [row] = await query<{ ref: string }>(
      'select provider_payment_ref as ref from restro.payments where id = $1',
      [booking.paymentId],
    )
    engine.guest.pay(providerRef(row?.ref ?? ''))
    expect(await checkPayment(env(), target(at, booking.paymentId), deps())).toEqual({
      kind: 'at',
      state: 'held',
    })
    return booking
  }
  /** A booking's card hold refused by the provider, whatever for: the step that starts the proof. */
  async function refusedHold(at: Club) {
    const booking = await asked(at)
    await preparePayment(env(), target(at, booking.paymentId), deps())
    return booking
  }

  const account = async (at: Club) => {
    const [row] = await query<{
      state: string
      paused: boolean
      cause: string | null
      lost: string | null
    }>(
      `select state, paying_paused_at is not null as paused, breaker->'open'->>'cause' as cause,
              checks->>'lostReason' as lost
         from restro.payment_accounts where venue_id = $1`,
      [at.venueId],
    )
    return row
  }
  const alertsAt = async (at: Club) =>
    query<{ kind: string; audience: string; permission: string | null; details: object }>(
      `select kind, audience, permission, details from restro.alerts
        where venue_id = $1 and done_at is null order by kind`,
      [at.venueId],
    )
  const kindsAt = async (at: Club) => (await alertsAt(at)).map((alert) => alert.kind)
  const logged = async (at: Club, kind: string) =>
    query<{ reason: string | null; details: Record<string, unknown> }>(
      'select reason, details from restro.log_entries where venue_id = $1 and kind = $2 order by seq',
      [at.venueId, kind],
    )
  const paying = async (at: Club) => {
    const read = await readTonight(pool, {
      tenantId: at.tenantId,
      venueId: at.venueId,
      actor: { kind: 'user', userId, sessionId: `sess-${randomUUID()}` },
    })
    if (!read.ok) throw new Error(`refused: ${read.code}`)
    return read.tonight.paying
  }
  const payment = async (id: string) =>
    (
      await query<{ state: string; reason: string | null }>(
        'select state, reason from restro.payments where id = $1',
        [id],
      )
    )[0]
  /** Waits for what the proof did: it runs beside the payment step that started it. */
  const eventually = (check: () => Promise<void>) =>
    vi.waitFor(check, { timeout: 8_000, interval: 40 })
  /** Long enough for a proof that must do nothing to have done it. */
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 400))
  const pausedFor = (at: Club, cause: string) =>
    eventually(async () => {
      expect(await account(at)).toMatchObject({ paused: true, cause })
    })
  /** The recovery pass once a minute for `minutes`, or until the venue takes cards again. */
  async function passes(minutes: number, at?: Club) {
    for (let n = 0; n < minutes; n += 1) {
      clock = new Date(clock.getTime() + 61_000)
      await recoverPayments({ pool, log, now: () => clock, queue }, deps())
      if (at !== undefined && (await account(at))?.paused === false) return
    }
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-access-tests', max: 6 })
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'Test person',
      `${userId}@example.test`,
    ])
    for (const [index, tenantId] of tenants.entries()) {
      await provisionTenant(pool, { tenantId, name: `Access group ${index}` })
      await query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
        tenantId,
        `Access group ${index}`,
        `access-${tenantId.slice(3, 11)}`,
      ])
      await query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${index}-${userId}`, tenantId, userId, 'owner'],
      )
    }
  })

  beforeEach(() => {
    clock = new Date()
    // A run of its own: two simulators must not hand out the same account's id to two clubs.
    engine = new SimPayEngine({
      clock: { now: () => new Date() },
      run: randomUUID().replaceAll('-', ''),
    })
    provider = createSimPayProvider({ env: 'test', engine })
    breakers = new PaymentBreakers(() => 0.5)
  })

  // Each test has its own clubs and simulator: an earlier test's club is no longer connected.
  afterEach(async () => {
    await quiet()
    await query(
      `update restro.payment_accounts
          set state = 'disconnected', paying_paused_at = null, breaker = null`,
    )
    await query(
      `update restro.alerts set done_at = now(), done_by = 'system', via = 'worker' where done_at is null`,
    ).catch(() => undefined)
    await query(`update restro.payments set settled_at = now() where settled_at is null`).catch(
      () => undefined,
    )
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  // --- The venue's account refuses Restro ---------------------------------------------------------

  it('the account refuses Restro and its own is fine: paying pauses, and both sides are told', async () => {
    const at = await club()
    const waiting = await held(at)
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)

    await pausedFor(at, 'access_refused')
    expect(await account(at)).toMatchObject({ state: 'connected', lost: null })
    const alerts = await alertsAt(at)
    expect(alerts).toEqual([
      expect.objectContaining({
        kind: 'payment_access_refused',
        audience: 'venue',
        permission: 'money.follow_up',
        details: expect.objectContaining({ providerKind: SIM_PAY_KIND }),
      }),
      expect.objectContaining({
        kind: 'payment_access_refused_team',
        audience: 'restro',
        details: expect.objectContaining({
          providerKind: SIM_PAY_KIND,
          controlAnswer: '200',
          controlRequestId: REQUEST_ID,
          actingAnswer: 'no_access',
          actingRequestId: REQUEST_ID,
        }),
      }),
    ])
    expect(await logged(at, 'paying.stopped')).toEqual([
      {
        reason: 'access_refused',
        details: expect.objectContaining({
          providerKind: SIM_PAY_KIND,
          controlAnswer: '200',
          actingAnswer: 'no_access',
          actingRequestId: REQUEST_ID,
        }),
      },
    ])
    expect(await paying(at)).toBe('refused')
    // No payment is ended by a refusal: only the provider's message does that (D213).
    expect(await payment(waiting.paymentId)).toMatchObject({ state: 'held' })
  })

  it("the account's own reading is refused as not found too (a removed account): the same pause", async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef), 'access', { unread: true })
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    expect(await account(at)).toMatchObject({ state: 'connected', lost: null })
    expect(await kindsAt(at)).toEqual(['payment_access_refused', 'payment_access_refused_team'])
  })

  it('a refused release and a refused payment read start the proof as a hold does', async () => {
    const released = await club()
    const one = await held(released)
    engine.refuseAccess(providerRef(released.accountRef))
    const { result } = await applyService(
      pool,
      {
        type: 'reservation.decline',
        reservationId: one.reservationId,
      } as ServiceCommand,
      staff(released),
    )
    expect(result).toMatchObject({ status: 'accepted' })
    await checkPayment(env(), target(released, one.paymentId), deps()).catch(() => undefined)
    await pausedFor(released, 'access_refused')

    const read = await club()
    const two = await asked(read)
    await preparePayment(env(), target(read, two.paymentId), deps())
    engine.refuseAccess(providerRef(read.accountRef))
    await checkPayment(env(), target(read, two.paymentId), deps()).catch(() => undefined)
    await pausedFor(read, 'access_refused')
  })

  it('good readings of the account do not lift it: three good reads made as the account do', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    expect(await provider.readConnection(providerRef(at.accountRef))).toMatchObject({
      complete: true,
    })
    await passes(12)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })

    const reads = vi.spyOn(engine, 'readAccess')
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false, cause: null })
    expect(reads.mock.results.filter((read) => read.type === 'return')).toHaveLength(3)
    expect(await kindsAt(at)).toEqual([])
    expect(await paying(at)).toBeNull()
  })

  it('the worker starts again during the pause: the cause is kept, and so is what lifts it', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    breakers = new PaymentBreakers(() => 0.5)
    await passes(6)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    engine.allowAccess(providerRef(at.accountRef))
    breakers = new PaymentBreakers(() => 0.5)
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
  })

  it("a booking's pay link is refused while paused, and works again after", async () => {
    const at = await club()
    const link = await linkSent(at)
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    expect((await guestPay(at, link)).result).toMatchObject({ status: 'refused' })
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect((await guestPay(at, link)).result).toMatchObject({ status: 'accepted' })
  })

  it('one pause, one pair of alerts and one entry, however many steps are refused', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await Promise.all([refusedHold(at), refusedHold(at)])
    await pausedFor(at, 'access_refused')
    await quiet()
    expect(await kindsAt(at)).toEqual(['payment_access_refused', 'payment_access_refused_team'])
    expect(await logged(at, 'paying.stopped')).toHaveLength(1)
  })

  // --- Removed, closed, restricted ----------------------------------------------------------------

  it("the provider's message after the pause ends the open payments as before, and says removed", async () => {
    const at = await club()
    const open = await held(at)
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')

    const { result } = await asWorker(at, {
      type: 'payment_account.lost',
      accountRef: at.accountRef,
    })
    expect(result).toMatchObject({ status: 'accepted' })
    expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'access_removed' })
    expect(await paying(at)).toBe('lost')
    await checkPayment(env(), target(at, open.paymentId), deps())
    expect(await payment(open.paymentId)).toEqual({
      state: 'not_charged',
      reason: 'access_removed',
    })
  })

  it('a closed account is a removal with its own reason, and the message after it changes nothing', async () => {
    const at = await club()
    const open = await held(at)
    engine.closeAccount(providerRef(at.accountRef))
    await refusedHold(at)
    await eventually(async () => {
      expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
    })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
    expect(await paying(at)).toBe('closed')
    await checkPayment(env(), target(at, open.paymentId), deps())
    expect(await payment(open.paymentId)).toEqual({
      state: 'not_charged',
      reason: 'access_removed',
    })

    const before = await logged(at, 'settings.changed')
    const { result } = await asWorker(at, {
      type: 'payment_account.lost',
      accountRef: at.accountRef,
    })
    expect(result).toMatchObject({ status: 'accepted' })
    expect(await logged(at, 'settings.changed')).toEqual(before)
    expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
  })

  it('a restricted account is read at once and recorded as restricted', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef), 'restricted')
    engine.restrictAccount(providerRef(at.accountRef), ['id_document'])
    await refusedHold(at)
    await eventually(async () => {
      expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_restricted' })
    })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
    expect(await paying(at)).toBe('restricted')
  })

  // --- Restro's own key ---------------------------------------------------------------------------

  it("Restro's own key refused: every venue of the provider pauses, and only Restro is told", async () => {
    const at = await club()
    const other = await club()
    const elsewhere = await club(tenants[1])
    engine.refusePlatform('access')
    for (const one of [at, other, elsewhere]) engine.refuseAccess(providerRef(one.accountRef))
    await refusedHold(at)

    for (const one of [at, other, elsewhere]) await pausedFor(one, 'restro_key')
    await eventually(async () => expect(await kindsAt(at)).toEqual(['payment_key_refused']))
    expect((await alertsAt(at))[0]).toMatchObject({
      audience: 'restro',
      details: { providerKind: SIM_PAY_KIND, venueCount: 3, requestId: REQUEST_ID },
    })
    expect([...(await alertsAt(other)), ...(await alertsAt(elsewhere))]).toEqual([])
    for (const one of [at, other, elsewhere]) {
      expect(await account(one)).toMatchObject({ state: 'connected', lost: null })
      expect(await paying(one)).toBe('restro_key')
      expect((await logged(one, 'paying.stopped')).map((entry) => entry.reason)).toEqual([
        'restro_key',
      ])
    }

    // A venue connected since pauses at its own first refusal; Restro is not told a second time.
    const since = await club()
    engine.refuseAccess(providerRef(since.accountRef))
    await refusedHold(since)
    await pausedFor(since, 'restro_key')
    await quiet()
    expect(await kindsAt(since)).toEqual([])
    expect(await kindsAt(at)).toEqual(['payment_key_refused'])
    engine.allowAccess(providerRef(since.accountRef))

    // The accounts answer again, the key does not: nothing lifts. Then the key works.
    for (const one of [at, other, elsewhere]) engine.allowAccess(providerRef(one.accountRef))
    await passes(6)
    for (const one of [at, other, elsewhere]) {
      expect(await account(one)).toMatchObject({ paused: true, cause: 'restro_key' })
    }
    engine.refusePlatform(null)
    await passes(12)
    for (const one of [at, other, elsewhere]) {
      expect(await account(one)).toMatchObject({ paused: false, cause: null })
      expect(await kindsAt(one)).toEqual([])
    }
  })

  it("the key belongs to another of Restro's accounts: paused as a key at fault", async () => {
    const at = await club()
    const other = await club(tenants[1])
    engine.changePlatform()
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    for (const one of [at, other]) await pausedFor(one, 'restro_key')
    await eventually(async () => expect(await kindsAt(at)).toEqual(['payment_key_refused']))
    expect(await kindsAt(other)).toEqual([])
    // It answers, but not as the account the venues are connected to: still at fault.
    await passes(8)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'restro_key' })
  })

  it("no stored account of Restro's: nothing to compare, so the venue's refusal is what counts", async () => {
    const at = await club()
    await query(
      `update restro.payment_accounts set checks = checks - 'platformRef' where venue_id = $1`,
      [at.venueId],
    )
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    const [row] = await query<{ ref: string | null }>(
      `select checks->>'platformRef' as ref from restro.payment_accounts where venue_id = $1`,
      [at.venueId],
    )
    expect(row?.ref).toBe(PLATFORM)
  })

  it.each([
    ['a call on the venue’s account', () => {}, 'read as the account'],
    [
      'the read of Restro’s own account',
      () => engine.refusePlatform('permission'),
      'read the platform',
    ],
  ])(
    'the key lacks a permission for %s: nothing pauses, Restro is told once',
    async (_, also, call) => {
      const at = await club()
      engine.refuseAccess(providerRef(at.accountRef), 'permission')
      also()
      await refusedHold(at)
      await eventually(async () =>
        expect(await kindsAt(at)).toEqual(['payment_permission_missing']),
      )
      clock = new Date(clock.getTime() + 5 * 60_000)
      await refusedHold(at)
      await quiet()
      expect(await alertsAt(at)).toEqual([
        expect.objectContaining({
          kind: 'payment_permission_missing',
          audience: 'restro',
          details: expect.objectContaining({
            call,
            providerKind: SIM_PAY_KIND,
            requestId: REQUEST_ID,
          }),
        }),
      ])
      expect(await account(at)).toMatchObject({ state: 'connected', paused: false })
      expect(await paying(at)).toBeNull()
    },
  )

  // --- What proves nothing ------------------------------------------------------------------------

  it('a refusal that is not about access starts no proof, and the same step refused for access does', async () => {
    const at = await club()
    const control = vi.spyOn(engine, 'readPlatform')
    engine.fault('createHold', { kind: 'refuse', code: 'amount_too_small' })
    await refusedHold(at)
    engine.clearFaults()
    await quiet()
    expect(control).not.toHaveBeenCalled()

    // The same step refused for access does start it.
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await eventually(async () => expect(control).toHaveBeenCalled())
  })

  it('a pause an outage started takes the refused access over; one for an access stands', async () => {
    const at = await club()
    const now = clock.getTime()
    const step = stepBreaker(
      closedBreaker(),
      { kind: 'refused', cause: PROVIDER_UNREACHABLE_CAUSE },
      now,
      () => 0.5,
    )
    const { result } = await asWorker(at, {
      type: 'paying.breaker',
      action: 'pause',
      cause: PROVIDER_UNREACHABLE_CAUSE,
      breaker: { ...step.state },
      unstable: false,
    })
    expect(result).toMatchObject({ status: 'accepted' })
    expect(await kindsAt(at)).toEqual(['paying_paused'])
    const times = async () =>
      (
        await query(
          `select breaker->'open'->'since' as since, breaker->'open'->'holdUntil' as hold_until
             from restro.payment_accounts where venue_id = $1`,
          [at.venueId],
        )
      )[0]
    const outage = await times()
    clock = new Date(clock.getTime() + 60_000)

    const facts = {
      controlAnswer: '200',
      controlRequestId: null,
      actingAnswer: 'account_invalid',
      actingRequestId: null,
    }
    const ref = { tenantId: at.tenantId, venueId: at.venueId }
    const pauseFor = (cause: 'access_refused' | 'restro_key') =>
      breakers.pauseFor({ pool, log, now: () => clock }, ref, cause, {
        providerKind: SIM_PAY_KIND,
        facts,
      })
    expect(await pauseFor('access_refused')).toBe(true)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    // One pause: it began with the outage, and its shortest length still counts from there.
    expect(await times()).toEqual(outage)
    // The outage's own alert is not said to be over: paying never came back between the two.
    const both = ['payment_access_refused', 'payment_access_refused_team', 'paying_paused']
    expect((await kindsAt(at)).sort()).toEqual([...both].sort())

    // The account's refusal stands, so what lifts it stays the read it refuses.
    expect(await pauseFor('restro_key')).toBe(true)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    expect((await kindsAt(at)).sort()).toEqual([...both].sort())
    expect(await logged(at, 'paying.stopped')).toHaveLength(1)
    engine.refuseAccess(providerRef(at.accountRef))
    await passes(5, at)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
  })

  it("no answer about Restro's own account proves nothing, and the next try waits", async () => {
    const at = await club()
    const control = vi.spyOn(engine, 'readPlatform')
    engine.refusePlatform('unknown')
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await eventually(async () => expect(control).toHaveBeenCalledTimes(1))
    await quiet()
    expect(await account(at)).toMatchObject({ paused: false })
    expect(await kindsAt(at)).toEqual([])

    engine.refusePlatform(null)
    await refusedHold(at)
    await quiet()
    expect(control).toHaveBeenCalledTimes(1)
    clock = new Date(clock.getTime() + 61_000)
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
  })

  it('proves nothing about an account the venue no longer uses, nor again while its pause stands', async () => {
    const at = await club()
    const control = vi.spyOn(engine, 'readPlatform')
    engine.refuseAccess(providerRef(at.accountRef))
    // A worker that has proven nothing yet each time: only what is stored can stop it.
    const prove = async (accountRef: string) => {
      const proofs = new AccessProofs()
      const ref = { tenantId: at.tenantId, venueId: at.venueId }
      proofs.start({ env: env(), ref, provider, accountRef, breakers })
      await proofs.settled()
    }
    await prove(engine.addAccount().provider)
    expect(control).not.toHaveBeenCalled()
    expect(await account(at)).toMatchObject({ paused: false })

    await prove(at.accountRef)
    expect(control).toHaveBeenCalledTimes(1)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await prove(at.accountRef)
    expect(control).toHaveBeenCalledTimes(1)
  })

  // --- Bookings' links ----------------------------------------------------------------------------

  /** A booking taken by phone, its payment link sent: no prepayment is made yet. */
  async function linkSent(at: Club): Promise<string> {
    const { result } = await applyService(
      pool,
      {
        type: 'reservation.create',
        serviceDate: at.night,
        startsAt: new Date(`${at.night}T22:00:00Z`).toISOString(),
        kind: 'booking',
        status: 'reserved',
        partySize: 3,
        guestName: 'Иван Колев',
        phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
        spotIds: [],
      } as ServiceCommand,
      staff(at),
    )
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    const reservationId = result.details.reservationId as string
    const sent = await applyService(
      pool,
      {
        type: 'reservation.send_payment_link',
        reservationId,
        tokenHash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
        email: 'ivan-1290@example.test',
      } as ServiceCommand,
      staff(at),
    )
    expect(sent.result).toMatchObject({ status: 'accepted' })
    return reservationId
  }
  /** The pay step of the guest's own link, as the booking's page sends it. */
  function guestPay(at: Club, reservationId: string) {
    return applyService(
      pool,
      {
        type: 'reservation.guest_pay',
        actionId: randomUUID(),
        tokenHash: guestLinkTokenHash(guestLinkToken(LINK_KEY, reservationId)),
        handleHash: randomBytes(32).toString('hex'),
      } as ServiceCommand,
      {
        tenantId: at.tenantId,
        venueId: at.venueId,
        origin: 'guest',
        actor: { kind: 'guest' },
        jobId: `guest-booking-${randomUUID()}`,
        via: 'guest_page',
      },
    )
  }
})
