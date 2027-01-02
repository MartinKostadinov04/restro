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
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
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

import { deliverAlerts } from '../src/alerts/deliver'
import type { PushSender } from '../src/alerts/push'
import type { TelegramClient } from '../src/alerts/telegram'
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
  roleRowsBy,
  type TestDatabase,
  testSlug,
  whileAccountIsLocked,
  withOwnerClient,
} from './database'
import { middayZone } from './midday-zone'

allowSlowSetup()

const DAY_MS = 24 * 3_600_000
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { mon: NIGHT, tue: NIGHT, wed: NIGHT, thu: NIGHT, fri: NIGHT, sat: NIGHT, sun: NIGHT }
const ALL_DAY = { opens: '07:00', lastOrders: '06:00', closes: '06:59' }
const ALWAYS_OPEN = {
  mon: ALL_DAY,
  tue: ALL_DAY,
  wed: ALL_DAY,
  thu: ALL_DAY,
  fri: ALL_DAY,
  sat: ALL_DAY,
  sun: ALL_DAY,
}
const TEAM_CHAT = '-1009000000001'
const LINK_KEY = `access-test-key-${'k'.repeat(32)}`
/** The simulator's name of Restro's own account; the ids of its answers. */
const PLATFORM = 'simplatform_restro'
const REQUEST_ID = expect.stringMatching(/^req_sim/)
/** What Restro's team hears when its key works again, whatever state the alert's venue is in. */
const KEY_ACCEPTED = expect.stringMatching(/^team: Restro’s key is accepted by .+ again$/)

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
  let proofs: AccessProofs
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
    accessProofs: proofs,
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
    const venue = await prepareVenue(pool, tenantId, { name, slug: testSlug('access') })
    await query(
      // Midday whenever the test runs: `listening` moves its clock on, and past an opening those who
      // were told of a pause are told that it still stands.
      `update restro.venues
          set settings = jsonb_set(settings, '{ordering}', $2::jsonb), timezone = $3
        where id = $1`,
      [
        venue.id,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS }),
        middayZone(new Date()),
      ],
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
      seenPrepaymentMinor: 2000,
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

  const refOf = (at: Club) => ({ tenantId: at.tenantId, venueId: at.venueId })
  /** A proof by a worker that has proven nothing yet, waited for. */
  async function prove(at: Club, accountRef: string = at.accountRef) {
    const own = new AccessProofs()
    own.start({ env: env(), ref: refOf(at), provider, accountRef, breakers })
    await own.settled()
  }
  /** What stores a pause an outage started: the breaker's own state after it tripped. */
  async function outageAt(at: Club) {
    const step = stepBreaker(
      closedBreaker(),
      { kind: 'refused', cause: PROVIDER_UNREACHABLE_CAUSE },
      clock.getTime(),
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
  }

  /** How the venue's account stops being one Restro works with, each as it is really recorded. */
  const ENDS = {
    removed: (at: Club) =>
      asWorker(at, { type: 'payment_account.lost', accountRef: at.accountRef } as ServiceCommand),
    closed: (at: Club) =>
      asWorker(at, {
        type: 'payment_account.lost',
        accountRef: at.accountRef,
        reason: 'account_closed',
      } as ServiceCommand),
    disconnected: async (at: Club) => {
      await query('update restro.payments set settled_at = now() where venue_id = $1', [at.venueId])
      return applyService(pool, { type: 'payment_account.disconnect' } as ServiceCommand, staff(at))
    },
    restricted: (at: Club) => {
      engine.restrictAccount(providerRef(at.accountRef), ['id_document'])
      return asWorker(at, {
        type: 'payment_account.observed',
        accountRef: at.accountRef,
        canTakePayments: false,
        missing: ['id_document'],
        afterReturn: false,
        guestHost: null,
        displayName: null,
      } as ServiceCommand)
    },
  }
  const end = async (at: Club, how: keyof typeof ENDS) =>
    expect((await ENDS[how](at)).result).toMatchObject({ status: 'accepted' })
  const connect = async (at: Club, providerKind: string = SIM_PAY_KIND) =>
    expect(
      (
        await applyService(
          pool,
          { type: 'payment_account.connect', providerKind } as ServiceCommand,
          staff(at),
        )
      ).result,
    ).toMatchObject({ status: 'accepted' })
  /**
   * The venue connects again and takes cards: with a new account after a removal or a closing, with
   * the same one after a disconnect or a restriction.
   */
  async function connectedAnew(at: Club): Promise<Club> {
    await connect(at)
    const [row] = await query<{ account_ref: string | null }>(
      'select account_ref from restro.payment_accounts where venue_id = $1',
      [at.venueId],
    )
    const kept = row?.account_ref ?? null
    const next = kept === null ? engine.addAccount() : providerRef(kept)
    engine.finishConnecting(next)
    for (const command of [
      { type: 'payment_account.started', accountRef: next.provider, guestHost: null },
      {
        type: 'payment_account.observed',
        accountRef: next.provider,
        canTakePayments: true,
        missing: [],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      },
    ]) {
      const { result } = await asWorker(at, command as ServiceCommand)
      expect(result).toMatchObject({ status: 'accepted' })
    }
    return { ...at, accountRef: next.provider }
  }

  /**
   * The people of one venue and Restro's team, listening: `hear` delivers what is due eleven minutes
   * later than the time before, and answers what each was sent (the first line, edits included).
   */
  async function listening(at: Club) {
    const chat = `-100${Math.floor(1_000_000_000 + Math.random() * 8_999_999_999)}`
    const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`
    await query(
      `update restro.venues
          set default_locale = 'en_US', settings = jsonb_set(settings, '{ordering}', $2::jsonb)
        where id = $1`,
      [
        at.venueId,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          serviceHours: ALWAYS_OPEN,
          alertRecipientUserIds: [userId],
          telegramChatId: chat,
        }),
      ],
    )
    const { result } = await applyService(
      pool,
      {
        type: 'push.subscribe',
        endpoint,
        p256dh: 'B'.repeat(87),
        auth: 'a'.repeat(22),
      } as ServiceCommand,
      staff(at),
    )
    expect(result).toMatchObject({ status: 'accepted' })
    let heard: string[] = []
    let messageId = 1
    let later = 0
    const first = (text: string) => text.split('\n')[0] ?? ''
    const push: PushSender = {
      async send(device, payload) {
        // One person's phone hears every venue they are told about: only this one's count.
        if (device.endpoint === endpoint && payload.title.includes(at.name))
          heard.push(`staff: ${payload.title}`)
        return 'sent'
      },
    }
    const telegram: TelegramClient = {
      async sendMessage(chatId, text) {
        if (chatId === chat) heard.push(`group: ${first(text)}`)
        // The key's closing line names no venue: it is every venue's.
        if (chatId === TEAM_CHAT && (text.includes(at.name) || text.includes('key is accepted'))) {
          heard.push(`team: ${first(text)}`)
        }
        messageId += 1
        return { chatId, messageId }
      },
      async editMessage(ref, text) {
        if (ref.chatId === chat) heard.push(`group, edited: ${first(text)}`)
      },
      async answerCallback() {},
      async getMe() {
        return { username: 'restro_bot' }
      },
      async getUpdates() {
        return []
      },
    }
    const retryAfter = new Map<string, number>()
    return {
      async hear(): Promise<string[]> {
        heard = []
        later += 11 * 60_000
        const at = Date.now() + later
        await deliverAlerts({
          pool,
          log,
          now: () => new Date(at),
          push,
          telegram,
          teamChatId: TEAM_CHAT,
          retryAfter,
        })
        return heard.sort()
      },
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
      await prepareTenant(pool, { tenantId, name: `Access group ${index}` })
      await query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
        tenantId,
        `Access group ${index}`,
        `access-${tenantId.slice(3, 11)}`,
      ])
      await query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${index}-${userId}`, tenantId, userId, 'member'],
      )
      await roleRowsBy(query, tenantId).holdEverywhere(userId, 'owner')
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
    proofs = new AccessProofs()
  })

  // Each test has its own clubs and simulator: an earlier test's club is no longer connected.
  afterEach(async () => {
    vi.restoreAllMocks()
    await proofs.settled()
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
        permission: 'payments.todo_see',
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

  it('a closed account found while the venue is busy is not over yet: the next proof records it', async () => {
    const at = await club()
    engine.closeAccount(providerRef(at.accountRef))
    await whileAccountIsLocked(db.ownerUrl, at.venueId, async () => {
      proofs.start({
        env: env(),
        ref: { tenantId: at.tenantId, venueId: at.venueId },
        provider,
        accountRef: at.accountRef,
        breakers,
        urgent: true,
        closedSeen: true,
      })
      await proofs.settled()
    })
    expect(await account(at)).toMatchObject({ state: 'connected', lost: null, paused: false })
    clock = new Date(clock.getTime() + 61_000)
    await refusedHold(at)
    await eventually(async () => {
      expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
    })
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

  const forgetPlatform = (at: Club) =>
    query(
      `update restro.payment_accounts set checks = checks - 'platformRef' where venue_id = $1`,
      [at.venueId],
    )
  const storedPlatform = async (at: Club) =>
    (
      await query<{ ref: string | null }>(
        `select checks->>'platformRef' as ref from restro.payment_accounts where venue_id = $1`,
        [at.venueId],
      )
    )[0]?.ref

  it("no stored account of Restro's: nothing to compare, so the venue's refusal is what counts", async () => {
    const at = await club()
    await forgetPlatform(at)
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
    // Restro's own account answered, the venue's refused it: a key of another account of ours would
    // look the same, and storing that one would make every later proof blame the venue.
    expect(await storedPlatform(at)).toBeNull()
  })

  it("Restro's own account is stored once a proof has reached the venue's with it", async () => {
    const at = await club()
    await forgetPlatform(at)
    engine.fault('createHold', { kind: 'refuse', code: 'access_lost' })
    await refusedHold(at)
    engine.clearFaults()
    await eventually(async () => expect(await storedPlatform(at)).toBe(PLATFORM))
    expect(await account(at)).toMatchObject({ paused: false })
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
        accountRef: at.accountRef,
        providerKind: SIM_PAY_KIND,
        facts,
      })
    expect(await pauseFor('access_refused')).toBe('paused')
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    // One pause: it began with the outage, and its shortest length still counts from there.
    expect(await times()).toEqual(outage)
    // The outage's own alert stays open: paying never came back between the two.
    const both = ['payment_access_refused', 'payment_access_refused_team', 'paying_paused']
    expect((await kindsAt(at)).sort()).toEqual([...both].sort())

    // The account's refusal stands, so what lifts it stays the read it refuses.
    expect(await pauseFor('restro_key')).toBe('stands')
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
    await prove(at, engine.addAccount().provider)
    expect(control).not.toHaveBeenCalled()
    expect(await account(at)).toMatchObject({ paused: false })

    await prove(at)
    expect(control).toHaveBeenCalledTimes(1)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await prove(at)
    expect(control).toHaveBeenCalledTimes(1)
  })

  // --- What a pause is about ----------------------------------------------------------------------

  it.each(['removed', 'closed', 'disconnected'] as const)(
    'the refused account is %s: its pause ends with it, and connecting again starts unpaused',
    async (how) => {
      const at = await club()
      const people = await listening(at)
      engine.refuseAccess(providerRef(at.accountRef))
      await refusedHold(at)
      await pausedFor(at, 'access_refused')
      await eventually(async () => expect(await kindsAt(at)).toHaveLength(2))
      expect(await people.hear()).toHaveLength(3)

      await end(at, how)
      expect(await account(at)).toMatchObject({ paused: false, cause: null })
      expect(await kindsAt(at)).toEqual(how === 'disconnected' ? [] : ['payment_account_lost'])
      // Paying did not come back: nobody is told that it did.
      expect((await people.hear()).filter((said) => said.includes('back'))).toEqual([])

      // The worker's memory of the pause ends too: no probe of an account that is over.
      const probes = vi.spyOn(engine, 'readAccess')
      const said = vi.spyOn(log, 'info')
      await passes(4)
      expect(probes).not.toHaveBeenCalled()
      const next = await connectedAnew(at)
      expect(await account(next)).toMatchObject({ state: 'connected', paused: false, cause: null })
      await passes(4)
      expect(probes).not.toHaveBeenCalled()
      expect(said).not.toHaveBeenCalledWith(expect.anything(), 'paying in the app is back')

      // And a refusal after that is proven like any other.
      engine.refuseAccess(providerRef(next.accountRef))
      await refusedHold(next)
      await pausedFor(next, 'access_refused')
      expect(await logged(next, 'paying.stopped')).toHaveLength(2)
    },
  )

  it('a restriction and a reconnection of the same account keep the pause; another provider ends it', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await end(at, 'restricted')
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await connect(at)
    expect(await account(at)).toMatchObject({ state: 'connecting', paused: true })
    await connect(at, 'other-pay')
    expect(await account(at)).toMatchObject({ state: 'connecting', paused: false, cause: null })
    const pause = ['payment_access_refused', 'payment_access_refused_team']
    expect((await kindsAt(at)).filter((kind) => pause.includes(kind))).toEqual([])
  })

  it.each(['removed', 'closed', 'restricted', 'disconnected'] as const)(
    "Restro's key works again and the account is %s: the team hears of the key once, and nobody of cards being back",
    async (how) => {
      const at = await club()
      const people = await listening(at)
      engine.refusePlatform('access')
      await prove(at)
      expect(await account(at)).toMatchObject({ paused: true, cause: 'restro_key' })
      expect(await kindsAt(at)).toEqual(['payment_key_refused'])
      expect(await people.hear()).toEqual([expect.stringMatching(/^team: /)])

      // The key is every account's: this one being gone does not mend it.
      await end(at, how)
      expect(await account(at)).toMatchObject({ paused: true, cause: 'restro_key' })
      const own = how === 'disconnected' ? [] : ['payment_account_lost']
      expect(await kindsAt(at)).toEqual([...own, 'payment_key_refused'])
      await people.hear()

      engine.refusePlatform(null)
      await passes(12, at)
      expect(await account(at)).toMatchObject({ paused: false, cause: null })
      expect(await kindsAt(at)).toEqual(own)
      expect(await people.hear()).toEqual([KEY_ACCEPTED])
      expect(await people.hear()).toEqual([])
    },
  )

  it("Restro's key works again at a venue that takes cards: Restro's team is told once", async () => {
    const at = await club()
    const people = await listening(at)
    engine.refusePlatform('access')
    await prove(at)
    await people.hear()
    engine.refusePlatform(null)
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
    expect(await people.hear()).toEqual([KEY_ACCEPTED])
    expect(await people.hear()).toEqual([])
  })

  it.each([
    ['connected and able to take cards', 'connected', true, 2],
    ['connected, its form not finished', 'connected', false, 0],
    ['still being connected', 'connecting', false, 0],
  ] as const)(
    'an outage is over and the account is %s: "back" is said only where it is true',
    async (_, state, cardPayments, told) => {
      const at = await club()
      const people = await listening(at)
      if (!cardPayments) engine.restrictAccount(providerRef(at.accountRef), ['id_document'])
      await query(
        `update restro.payment_accounts
            set state = $2, checks = checks || jsonb_build_object('cardPayments', $3::boolean)
          where venue_id = $1`,
        [at.venueId, state, cardPayments],
      )
      await outageAt(at)
      expect(await people.hear()).toHaveLength(2)
      await passes(12, at)
      expect(await account(at)).toMatchObject({ paused: false })
      expect(await kindsAt(at)).not.toContain('paying_paused')
      const back = (await people.hear()).filter((said) => said.includes('are back at'))
      expect(back).toHaveLength(told)
    },
  )

  it('a refusal took over an outage’s pause: one message says paying works again', async () => {
    const at = await club()
    const people = await listening(at)
    await outageAt(at)
    await people.hear()
    engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await people.hear()
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
    expect(await kindsAt(at)).toEqual([])
    const back = [...(await people.hear()), ...(await people.hear())]
    expect(back.filter((said) => said.startsWith('staff: '))).toEqual([
      `staff: ${at.name}: card payments are back on`,
    ])
    expect(back.filter((said) => said.includes('are back at'))).toEqual([])
  })

  // --- The sweep over every venue -----------------------------------------------------------------

  it('the sweep stops halfway: the venue that started it is paused and Restro knows of them all', async () => {
    const at = await club()
    const other = await club()
    const elsewhere = await club(tenants[1])
    engine.refusePlatform('access')
    const real = breakers.pauseFor.bind(breakers)
    let calls = 0
    const pauseFor = vi.spyOn(breakers, 'pauseFor').mockImplementation(async (...args) => {
      calls += 1
      if (calls > 1) throw new Error('the worker stopped')
      return real(...args)
    })
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'restro_key' })
    const [alert, ...more] = await alertsAt(at)
    expect(more).toEqual([])
    expect(alert).toMatchObject({ kind: 'payment_key_refused', details: { venueCount: 3 } })
    const { venues } = (alert ?? { details: {} }).details as { venues?: string[] }
    expect([...(venues ?? [])].sort()).toEqual([at.name, other.name, elsewhere.name].sort())
    for (const one of [other, elsewhere])
      expect(await account(one)).toMatchObject({ paused: false })

    // The next refusal, at another venue, finishes it, and Restro is not told twice.
    pauseFor.mockRestore()
    await prove(other)
    for (const one of [other, elsewhere]) {
      expect(await account(one)).toMatchObject({ paused: true, cause: 'restro_key' })
      expect(await kindsAt(one)).toEqual([])
    }
  })

  it('a venue that disconnects during the sweep is not paused, and the others are', async () => {
    const at = await club()
    const gone = await club()
    const elsewhere = await club(tenants[1])
    engine.refusePlatform('access')
    const real = breakers.pauseFor.bind(breakers)
    vi.spyOn(breakers, 'pauseFor').mockImplementation(async (...args) => {
      await query(`update restro.payment_accounts set state = 'disconnected' where venue_id = $1`, [
        gone.venueId,
      ])
      return real(...args)
    })
    await prove(at)
    for (const one of [at, elsewhere]) {
      expect(await account(one)).toMatchObject({ paused: true, cause: 'restro_key' })
    }
    expect(await account(gone)).toMatchObject({ state: 'disconnected', paused: false })
    expect((await breakers.state(env(), refOf(gone))).open).toBeNull()
  })

  it('the venue whose refusal started the sweep disconnects: the next one carries the alert', async () => {
    const at = await club()
    const other = await club()
    engine.refusePlatform('access')
    vi.spyOn(provider, 'readPlatform').mockImplementation(async () => {
      await query(`update restro.payment_accounts set state = 'disconnected' where venue_id = $1`, [
        at.venueId,
      ])
      return engine.readPlatform()
    })
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: false })
    expect(await account(other)).toMatchObject({ paused: true, cause: 'restro_key' })
    expect(await alertsAt(other)).toEqual([
      expect.objectContaining({
        kind: 'payment_key_refused',
        details: expect.objectContaining({ venueCount: 1, venues: [other.name] }),
      }),
    ])
  })

  it('the venue whose refusal started the sweep disconnects after the list was read: the next one carries the alert', async () => {
    const at = await club()
    const other = await club()
    engine.refusePlatform('access')
    const real = breakers.pauseFor.bind(breakers)
    vi.spyOn(breakers, 'pauseFor').mockImplementation(async (...args) => {
      await query(`update restro.payment_accounts set state = 'disconnected' where venue_id = $1`, [
        at.venueId,
      ])
      return real(...args)
    })
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: false })
    expect(await kindsAt(at)).toEqual([])
    expect(await account(other)).toMatchObject({ paused: true, cause: 'restro_key' })
    expect(await kindsAt(other)).toEqual(['payment_key_refused'])
  })

  it('one venue of the sweep cannot be paused: the others still are, and one of them carries the alert', async () => {
    const at = await club()
    const others = [await club(), await club(tenants[1])]
    engine.refusePlatform('access')
    vi.spyOn(breakers, 'pauseFor').mockRejectedValueOnce(new Error('the database is gone'))
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: false })
    const kinds: string[] = []
    for (const one of others) {
      expect(await account(one)).toMatchObject({ paused: true, cause: 'restro_key' })
      kinds.push(...(await kindsAt(one)))
    }
    expect(kinds).toEqual(['payment_key_refused'])
  })

  it('a venue paused for its own account already is not counted among those the key pauses', async () => {
    const at = await club()
    const refused = await club()
    engine.refuseAccess(providerRef(refused.accountRef))
    await prove(refused)
    engine.refusePlatform('access')
    await prove(at)
    expect(await account(refused)).toMatchObject({ paused: true, cause: 'access_refused' })
    expect((await alertsAt(at))[0]?.details).toMatchObject({ venueCount: 1, venues: [at.name] })
  })

  it('more venues than the alert can name: it names thirty and says how many there are', async () => {
    const at = await club()
    for (let n = 0; n < 31; n += 1) {
      const venue = await prepareVenue(pool, at.tenantId, {
        name: `Many ${n}`,
        slug: testSlug('access'),
      })
      await query(
        `insert into restro.payment_accounts
           (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
         values ($1, $2, $3, $4, 'connected', $5::jsonb, now(), 'restro', 'system', 'test-seed')`,
        [
          at.tenantId,
          venue.id,
          SIM_PAY_KIND,
          engine.addAccount().provider,
          JSON.stringify({ cardPayments: true, platformRef: PLATFORM }),
        ],
      )
    }
    engine.refusePlatform('access')
    await prove(at)
    const details = (await alertsAt(at))[0]?.details as { venueCount: number; venues: string[] }
    expect(details.venueCount).toBe(32)
    expect(details.venues).toHaveLength(30)
    expect(details.venues[0]).toBe(at.name)
  })

  // --- What was proven, against what is stored now ------------------------------------------------

  it('the venue changes its account while the proof runs: the new one is not paused for the old', async () => {
    const at = await club()
    const next = engine.addAccount()
    engine.finishConnecting(next)
    const becomes = (accountRef: string) =>
      query('update restro.payment_accounts set account_ref = $2 where venue_id = $1', [
        at.venueId,
        accountRef,
      ])
    engine.refuseAccess(providerRef(at.accountRef))
    const control = vi.spyOn(engine, 'readPlatform')
    vi.spyOn(provider, 'readAccess').mockImplementationOnce(async (ref) => {
      await becomes(next.provider)
      return engine.readAccess(ref)
    })
    const own = new AccessProofs()
    const again = async (accountRef: string) => {
      own.start({ env: env(), ref: refOf(at), provider, accountRef, breakers })
      await own.settled()
    }
    await again(at.accountRef)
    expect(await account(at)).toMatchObject({ paused: false, cause: null })
    expect(await kindsAt(at)).toEqual([])
    expect(await logged(at, 'paying.stopped')).toEqual([])
    // Nothing was paused, so nothing is remembered as paused.
    expect((await breakers.state(env(), refOf(at))).open).toBeNull()

    // The old account is waited for, as after any proof that paused nothing.
    await becomes(at.accountRef)
    await again(at.accountRef)
    expect(control).toHaveBeenCalledTimes(1)
    await becomes(next.provider)
    // The new one's own refusal is proven at once.
    engine.refuseAccess(next)
    await again(next.provider)
    expect(control).toHaveBeenCalledTimes(2)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
  })

  it('the account is recorded as closed while the proof runs: no pause on top of it', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    vi.spyOn(provider, 'readAccess').mockImplementationOnce(async (ref) => {
      await end(at, 'closed')
      return engine.readAccess(ref)
    })
    await prove(at)
    expect(await account(at)).toMatchObject({ state: 'lost_access', paused: false })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
  })

  it('another worker that does not know the refusal neither overwrites the pause nor lifts it', async () => {
    const at = await club()
    const other = new PaymentBreakers(() => 0.5)
    await other.state(env(), refOf(at))
    engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    const stored = async () =>
      (
        await query('select breaker from restro.payment_accounts where venue_id = $1', [at.venueId])
      )[0]
    const before = await stored()
    const kinds = await kindsAt(at)

    // The provider goes down as that worker sees it: it pauses, as for any outage.
    await other.record(env(), refOf(at), { kind: 'refused', cause: PROVIDER_UNREACHABLE_CAUSE })
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    expect(await stored()).toEqual(before)
    expect(await kindsAt(at)).toEqual(kinds)
    expect((await other.state(env(), refOf(at))).open?.cause).toBe('access_refused')

    // What such a worker writes while its own pause goes on, and when it thinks the outage is over.
    for (const action of ['progress', 'lift'] as const) {
      const { result } = await asWorker(at, {
        type: 'paying.breaker',
        action,
        cause: null,
        breaker: { ...closedBreaker() },
        unstable: false,
      })
      expect(result).toMatchObject({ status: 'accepted', details: { paused: true } })
      expect(await stored()).toEqual(before)
      expect(await kindsAt(at)).toEqual(kinds)
    }
  })

  it('a refusal is recorded while another worker lifts the outage: the pause stays, and that worker learns of it', async () => {
    const at = await club()
    await outageAt(at)
    // One good reading short of the end, and one is due.
    await query(
      `update restro.payment_accounts
          set breaker = jsonb_set(breaker, '{open}', (breaker->'open')
                || '{"goodInRow": 2, "holdUntil": 0, "nextProbeAt": 0}'::jsonb)
        where venue_id = $1`,
      [at.venueId],
    )
    // The other worker holds the account while it records the refusal: this one reads the outage and
    // waits with its lift until the refusal is written.
    const good = { kind: 'probe', outcome: 'good', cause: null } as const
    const after = await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      const { rows } = await client.query<{ pid: number }>(
        `update restro.payment_accounts
            set breaker = jsonb_set(breaker, '{open,cause}', '"access_refused"')
          where venue_id = $1 returning pg_backend_pid() as pid`,
        [at.venueId],
      )
      const lifting = breakers.record(env(), refOf(at), good)
      await eventually(async () =>
        expect(
          await query('select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))', [
            rows[0]?.pid,
          ]),
        ).toHaveLength(1),
      )
      await client.query('commit')
      return lifting
    })
    expect(after?.open?.cause).toBe('access_refused')
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    expect((await breakers.state(env(), refOf(at))).open?.cause).toBe('access_refused')
  })

  it('a refusal found by a worker that does not know of the outage keeps when the pause began', async () => {
    const at = await club()
    const other = new PaymentBreakers(() => 0.5)
    expect((await other.state(env(), refOf(at))).open).toBeNull()
    await outageAt(at)
    const since = (await breakers.state(env(), refOf(at))).open?.since
    expect(since).toBeTypeOf('number')
    clock = new Date(clock.getTime() + 90_000)
    const facts = {
      controlAnswer: '200',
      controlRequestId: null,
      actingAnswer: 'account_invalid',
      actingRequestId: null,
    }
    expect(
      await other.pauseFor(env(), refOf(at), 'access_refused', {
        accountRef: at.accountRef,
        providerKind: SIM_PAY_KIND,
        facts,
      }),
    ).toBe('paused')
    expect((await other.state(env(), refOf(at))).open).toMatchObject({
      cause: 'access_refused',
      since,
    })
  })

  it('the account is over while the pause is being probed: the answer starts no pause of its own', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    const probe = vi.spyOn(provider, 'readAccess').mockImplementationOnce(async (ref) => {
      await end(at, 'removed')
      return engine.readAccess(ref)
    })
    clock = new Date(clock.getTime() + 61_000)
    const ref = providerRef(at.accountRef)
    expect(await breakers.probeIfDue(env(), refOf(at), provider, ref)).toBe(false)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(await account(at)).toMatchObject({ state: 'lost_access', paused: false, cause: null })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
  })

  it('a restriction whose reading did not come back whole records nothing', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef), 'restricted', { unread: true })
    const learnt = () =>
      query(`select state, checks, breaker from restro.payment_accounts where venue_id = $1`, [
        at.venueId,
      ])
    const before = await learnt()
    await prove(at)
    expect(await account(at)).toMatchObject({ state: 'connected', paused: false, lost: null })
    expect(await learnt()).toEqual(before)
    expect(await kindsAt(at)).toEqual([])
  })

  it('a proof that fails leaves the payment step alone, and is tried again after a minute', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    const pauseFor = vi
      .spyOn(breakers, 'pauseFor')
      .mockRejectedValue(new Error('the database is gone'))
    const booking = await refusedHold(at)
    await proofs.settled()
    expect(pauseFor).toHaveBeenCalledTimes(1)
    expect(await payment(booking.paymentId)).toMatchObject({ state: 'released' })
    expect(await account(at)).toMatchObject({ paused: false })
    pauseFor.mockRestore()

    await refusedHold(at)
    await proofs.settled()
    expect(await account(at)).toMatchObject({ paused: false })
    clock = new Date(clock.getTime() + 61_000)
    await refusedHold(at)
    await pausedFor(at, 'access_refused')
  })

  // --- The slow watch: a venue nobody pays at ------------------------------------------------------

  /** Connected `days` ago: long enough for the watch to look at it, were nobody paying there. */
  const connectedFor = (at: Club, days: number) =>
    query(
      `update restro.payment_accounts set connected_at = now() - make_interval(days => $2)
        where venue_id = $1`,
      [at.venueId, days],
    )
  /** A connected venue nobody has paid at for days. */
  async function idleClub() {
    const at = await club()
    await connectedFor(at, 3)
    return at
  }
  /** The readings made as each of these venues' accounts, from now on. */
  function actingReads() {
    const spy = vi.spyOn(provider, 'readAccess')
    return (at: Club) =>
      spy.mock.calls.filter(([accountRef]) => accountRef.provider === at.accountRef).length
  }

  it('the watch finds the refused access of a venue nobody pays at, and the proof pauses it', async () => {
    const at = await idleClub()
    // The account's own reading still answers and says nothing is wrong: it alone would not do.
    engine.refuseAccess(providerRef(at.accountRef))
    await passes(1)
    await pausedFor(at, 'access_refused')
    expect(await kindsAt(at)).toEqual(['payment_access_refused', 'payment_access_refused_team'])
  })

  it('the watch never decides by itself: with the key at fault the proof says so', async () => {
    const at = await idleClub()
    engine.refuseAccess(providerRef(at.accountRef))
    engine.refusePlatform('access')
    await passes(1)
    await pausedFor(at, 'restro_key')
    expect(await kindsAt(at)).toEqual(['payment_key_refused'])
  })

  it('the watch finds a closed account nobody was told of, and removes it as closed', async () => {
    const at = await idleClub()
    engine.closeAccount(providerRef(at.accountRef))
    await passes(1)
    await eventually(async () => {
      expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
    })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
  })

  it('the watch finds an account closed by its record alone, while the reading made as it still answers', async () => {
    const at = await idleClub()
    const stillGood = await engine.readAccess(providerRef(at.accountRef))
    expect(stillGood.answer).toBe('good')
    engine.closeAccount(providerRef(at.accountRef))
    vi.spyOn(provider, 'readAccess').mockResolvedValue(stillGood)
    await passes(1)
    await eventually(async () => {
      expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
    })
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])
  })

  it('the watch reads an account once a day, a worker started again included', async () => {
    const at = await idleClub()
    const reads = actingReads()
    await passes(3)
    expect(reads(at)).toBe(1)

    breakers = new PaymentBreakers(() => 0.5)
    proofs = new AccessProofs()
    await passes(2)
    expect(reads(at)).toBe(1)

    clock = new Date(clock.getTime() + DAY_MS)
    await passes(2)
    expect(reads(at)).toBe(2)
  })

  it('a watch reading that did not come back concludes nothing, and waits for the next day', async () => {
    const at = await idleClub()
    const reads = actingReads()
    engine.refuseAccess(providerRef(at.accountRef), 'unknown', { unread: true })
    await passes(3)
    await proofs.settled()
    expect(reads(at)).toBe(1)
    expect(await account(at)).toMatchObject({ state: 'connected', paused: false })
    expect(await kindsAt(at)).toEqual([])

    engine.refuseAccess(providerRef(at.accountRef))
    clock = new Date(clock.getTime() + DAY_MS)
    await passes(1)
    await pausedFor(at, 'access_refused')
  })

  it('the watch leaves alone a venue whose payments reached the provider today, or connected today', async () => {
    const [idle, busy, fresh] = [await idleClub(), await idleClub(), await club()]
    await held(busy)
    const reads = actingReads()
    await passes(2)
    expect([reads(idle), reads(busy), reads(fresh)]).toEqual([1, 0, 0])

    // A day after that payment it is watched as the others are.
    clock = new Date(clock.getTime() + DAY_MS)
    await passes(1)
    expect(reads(busy)).toBe(1)
  })

  it('the watch spreads its first look at many venues over several passes', async () => {
    const clubs: Club[] = []
    for (let n = 0; n < 7; n += 1) clubs.push(await idleClub())
    const reads = actingReads()
    const total = () => clubs.reduce((sum, at) => sum + reads(at), 0)
    await passes(1)
    expect(total()).toBe(5)
    await passes(1)
    expect(clubs.map(reads)).toEqual(clubs.map(() => 1))
  })

  it.each(['access_refused', 'outage'] as const)(
    'an account closed while its pause (%s) stands is learnt by the watch, and removed as closed',
    async (pause) => {
      const at = await idleClub()
      if (pause === 'outage') await outageAt(at)
      else {
        engine.refuseAccess(providerRef(at.accountRef))
        await prove(at)
        expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
      }
      // Its message is never delivered.
      engine.closeAccount(providerRef(at.accountRef))
      await passes(1)
      await eventually(async () => {
        expect(await account(at)).toMatchObject({ state: 'lost_access', lost: 'account_closed' })
      })
      expect(await kindsAt(at)).toContain('payment_account_lost')
    },
  )

  // --- The same call, refused three times in a row -------------------------------------------------

  /** One more payment's hold refused, whatever for, while every reading of the account is good. */
  async function refusedOnce(at: Club) {
    engine.fault('createHold', { kind: 'refuse', code: 'access_lost' })
    await refusedHold(at)
    await proofs.settled()
  }

  it('one call refused three times running: nothing is paused, and Restro hears of the call once', async () => {
    const at = await club()
    const people = await listening(at)
    await refusedOnce(at)
    await refusedOnce(at)
    expect(await kindsAt(at)).toEqual([])

    await refusedOnce(at)
    await eventually(async () => {
      expect(await alertsAt(at)).toEqual([
        {
          kind: 'payment_call_refused',
          audience: 'restro',
          permission: null,
          details: {
            providerKind: SIM_PAY_KIND,
            call: 'createHold',
            code: 'access_lost',
            requestId: null,
          },
        },
      ])
    })
    expect(await account(at)).toMatchObject({ state: 'connected', paused: false })
    await refusedOnce(at)
    await quiet()
    expect(await logged(at, 'alert.raised')).toHaveLength(1)
    expect(await people.hear()).toEqual([
      expect.stringMatching(/^team: .+: the same call was refused by .+ three times in a row$/),
    ])

    // The same call works for the next payment: closed, and nobody is told.
    await refusedHold(at)
    await eventually(async () => {
      expect(await kindsAt(at)).toEqual([])
    })
    expect(await people.hear()).toEqual([])
    expect(await account(at)).toMatchObject({ state: 'connected', paused: false })
  })

  it('a good answer to the same call starts the count again', async () => {
    const at = await club()
    await refusedOnce(at)
    await refusedOnce(at)
    await refusedHold(at)
    await refusedOnce(at)
    await refusedOnce(at)
    await quiet()
    expect(await kindsAt(at)).toEqual([])
    await refusedOnce(at)
    await eventually(async () => {
      expect(await kindsAt(at)).toEqual(['payment_call_refused'])
    })
  })

  it('a worker started again closes the alert the one before it raised', async () => {
    const at = await club()
    for (let n = 0; n < 3; n += 1) await refusedOnce(at)
    await eventually(async () => {
      expect(await kindsAt(at)).toEqual(['payment_call_refused'])
    })
    breakers = new PaymentBreakers(() => 0.5)
    proofs = new AccessProofs()
    await refusedHold(at)
    await eventually(async () => {
      expect(await kindsAt(at)).toEqual([])
    })
  })

  it("a good answer at the venue's earlier account leaves the alert about its present one open", async () => {
    const before = await club()
    await end(before, 'removed')
    const at = await connectedAnew(before)
    expect(at.accountRef).not.toBe(before.accountRef)
    for (let n = 0; n < 3; n += 1) await refusedOnce(at)
    await eventually(async () => {
      expect(await kindsAt(at)).toEqual(['payment_call_refused'])
    })

    /** The held money of a payment is let go at the account it was held on, whichever that is. */
    const goodAt = async (accountRef: string) => {
      proofs.heard(
        { env: env(), ref: refOf(at), provider, accountRef, breakers },
        {
          accountRef: providerRef(accountRef),
          call: 'createHold',
          outcome: 'good',
          code: null,
          requestId: null,
        },
      )
      await proofs.settled()
    }
    await goodAt(before.accountRef)
    expect(await kindsAt(at)).toEqual(['payment_call_refused'])
    await goodAt(at.accountRef)
    expect(await kindsAt(at)).toEqual([])
  })

  it('the refusals a proof explained are not counted on: after the pause the count starts again', async () => {
    const at = await club()
    await refusedOnce(at)
    await refusedOnce(at)
    engine.refuseAccess(providerRef(at.accountRef))
    await refusedHold(at)
    await proofs.settled()
    expect(await account(at)).toMatchObject({ paused: true, cause: 'access_refused' })
    await query('update restro.payments set settled_at = now() where venue_id = $1', [at.venueId])
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
    await refusedOnce(at)
    await refusedOnce(at)
    await quiet()
    expect(await kindsAt(at)).toEqual([])
  })

  it("Restro's key explains the refusals of every venue it pauses, not only of the one that found it", async () => {
    const [at, other] = [await club(), await club()]
    await refusedOnce(other)
    await refusedOnce(other)
    engine.refusePlatform('access')
    await refusedOnce(at)
    expect(await account(other)).toMatchObject({ paused: true, cause: 'restro_key' })
    await query('update restro.payments set settled_at = now() where venue_id = $1', [
      other.venueId,
    ])
    engine.refusePlatform(null)
    await passes(12, other)
    expect(await account(other)).toMatchObject({ paused: false })
    await refusedOnce(other)
    await quiet()
    expect(await kindsAt(other)).toEqual([])
  })

  it('a refusal heard while the pause stands is explained by it, and not counted on', async () => {
    const at = await club()
    engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    const start = { env: env(), ref: refOf(at), provider, accountRef: at.accountRef, breakers }
    // Two steps that were under way when the pause came: each is a refusal, and starts a proof.
    for (let n = 0; n < 2; n += 1) {
      proofs.start(start)
      proofs.heard(start, {
        accountRef: providerRef(at.accountRef),
        call: 'createHold',
        outcome: 'refused',
        code: 'access_lost',
        requestId: null,
      })
      await proofs.settled()
    }
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
    await refusedOnce(at)
    await quiet()
    expect(await kindsAt(at)).toEqual([])
  })

  // --- "Back" is said once, when it is true --------------------------------------------------------

  type Pause = 'outage' | 'key' | 'access_refused'
  /** A pause of each kind, as it is really recorded, and what caused it over again. */
  async function pausedBy(at: Club, pause: Pause) {
    if (pause === 'outage') return outageAt(at)
    if (pause === 'key') engine.refusePlatform('access')
    else engine.refuseAccess(providerRef(at.accountRef))
    await prove(at)
    expect(await account(at)).toMatchObject({ paused: true })
  }
  async function mended(at: Club) {
    engine.refusePlatform(null)
    engine.allowAccess(providerRef(at.accountRef))
    await passes(12, at)
    expect(await account(at)).toMatchObject({ paused: false })
  }
  const back = (said: string[]) => said.filter((line) => /\bback\b/.test(line))

  it.each([
    ['outage', 'removed'],
    ['key', 'removed'],
    ['access_refused', 'restricted'],
  ] as const)(
    'a lost account connected again while a pause (%s) stands: "back" is said once, when it lifts',
    async (pause, how) => {
      const at = await club()
      const people = await listening(at)
      await pausedBy(at, pause)
      await people.hear()
      await end(at, how)
      expect(await people.hear()).toContainEqual(expect.stringMatching(/^staff: /))

      const again = await connectedAnew(at)
      expect(await account(again)).toMatchObject({ state: 'connected', paused: true })
      expect(await kindsAt(again)).not.toContain('payment_account_lost')
      expect(back(await people.hear())).toEqual([])

      await mended(again)
      const told = back([...(await people.hear()), ...(await people.hear())])
      expect(told).toEqual([
        expect.stringMatching(/^group/),
        `staff: ${at.name}: card payments are back on`,
        `team: ${at.name}: card payments are back on`,
      ])
    },
  )

  it.each([
    // The group is not told of an outage, so it is not told that one is over.
    ['outage', 'removed', [/^staff: .+ are back at /, /^team: .+ are back at /]],
    [
      'access_refused',
      'restricted',
      [/^group/, /^staff: .+: card payments are back on$/, /^team: .+: card payments are back on$/],
    ],
  ] as const)(
    'nobody heard that the account was lost: the pause (%s) says itself that paying is back',
    async (pause, how, lines) => {
      const at = await club()
      const people = await listening(at)
      await pausedBy(at, pause)
      expect(await people.hear()).toHaveLength(lines.length)
      // Lost and connected again before a message went out.
      await end(at, how)
      const again = await connectedAnew(at)
      await mended(again)
      const told = back([...(await people.hear()), ...(await people.hear())])
      expect(told).toEqual(lines.map((line) => expect.stringMatching(line)))
    },
  )

  it('the lost account was heard of by some only: each hears once that paying is back', async () => {
    const at = await club()
    const people = await listening(at)
    await pausedBy(at, 'outage')
    await people.hear()
    await end(at, 'removed')
    await people.hear()
    // The push never went out to anybody's phone.
    const reached = await query(
      `update restro.alerts set details = details #- '{delivery,push}'
        where venue_id = $1 and kind = 'payment_account_lost' and details #> '{delivery,push}' is not null
        returning id`,
      [at.venueId],
    )
    expect(reached).toHaveLength(1)
    await mended(await connectedAnew(at))
    expect(back([...(await people.hear()), ...(await people.hear())])).toEqual([
      expect.stringMatching(/^group/),
      expect.stringMatching(/^staff: .+ are back at /),
      `team: ${at.name}: card payments are back on`,
    ])
  })

  it('the pause lifts while the account takes no cards: "back" is said only once it does again', async () => {
    const at = await club()
    const people = await listening(at)
    await pausedBy(at, 'outage')
    await people.hear()
    await end(at, 'restricted')
    expect(await people.hear()).toContainEqual(expect.stringMatching(/^staff: /))
    await mended(at)
    expect(back([...(await people.hear()), ...(await people.hear())])).toEqual([])
    expect(await kindsAt(at)).toEqual(['payment_account_lost'])

    await connectedAnew(at)
    expect(back([...(await people.hear()), ...(await people.hear())])).toEqual([
      expect.stringMatching(/^group/),
      expect.stringMatching(/^staff: .+: card payments are back on$/),
      expect.stringMatching(/^team: .+: card payments are back on$/),
    ])
  })

  it('the refused account was disconnected: a later outage tells of its own end, not of the old loss', async () => {
    const at = await club()
    const people = await listening(at)
    await pausedBy(at, 'access_refused')
    await end(at, 'restricted')
    await people.hear()
    const again = await connectedAnew(at)
    expect(await account(again)).toMatchObject({ state: 'connected', paused: true })
    // The pause ends with the account: nothing lifts, and nobody is told that paying is back.
    await end(again, 'disconnected')
    expect(await account(again)).toMatchObject({ paused: false })
    engine.allowAccess(providerRef(again.accountRef))
    const later = await connectedAnew(again)
    await people.hear()

    await outageAt(later)
    expect(await people.hear()).toHaveLength(2)
    await mended(later)
    expect(back([...(await people.hear()), ...(await people.hear())])).toEqual([
      expect.stringMatching(/^staff: .+ are back at /),
      expect.stringMatching(/^team: .+ are back at /),
    ])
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
