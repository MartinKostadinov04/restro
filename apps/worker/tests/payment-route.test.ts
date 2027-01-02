// The payment route after the hold (#111) on Postgres through the worker's real code, against a
// real simulator server over HTTP and the simulated card provider: a held payment takes a free
// payment table, its lines move there under the real table's write turn, the last check reads the
// isolated bill and the real table fresh, the close and the capture follow, and the payment table
// is free again once it reads empty. The fault scripts time out every write, before and after it
// lands: each ends captured, released or unconfirmed, and nothing is released once a close was
// attempted until a manager answers "No receipt". A failed check puts the lines back; lines that
// can't go back are stranded; a refused capture is the owners'. The model test runs two guests'
// payments on one table under random fault scripts and checks four invariants: a capture only
// after proof of a close; no release once a close was attempted; a line never in two payments; a
// payment table never used by two payments at once. A write that lands late, inside the read-back
// window, is read back and never sent again; two runs of one payment at once (a job pg-boss ran
// again while its first run went on) move the lines once and close the bill once. In the model a
// waiter also acts at the POS's own front end right before any call (voids, moves a line away,
// adds a sent order, closes in cash, on the real table or the payment table); the provider drops the
// hold (cancelled, run out) or sends notices (held again, a stale failed, captured, a refund),
// stored and handled by the real notice job beside the route, now, late or twice; and a manager
// answers each close the POS did not confirm through `payment.answer`, as the till shows it. Two
// more invariants: the money taken is the card payment Restro's close put on the bill, and a bill
// Restro closed is captured or the owners are told; every notice is handled and every refund
// recorded. A close may land after the read-back window too (C52), after a manager who looked
// too early answered "No receipt": a hold is never released while the till shows Restro's card
// payment on a closed bill, unless a manager answered "No receipt" again with the items missing.
// The model's notices run beside the route, so a night's order hangs on the database's timing; with
// PAYMENT_MODEL_ORDER=fixed each connector call waits for the notice jobs before it, and a failing
// night replays from its seed (F6).
// The recovery (#112): a worker killed right after it recorded any step of the route, before or
// after the call, leaves a payment the recovery's pass alone brings to captured, released or
// unconfirmed. A hold that runs out while its payment waits for a table or a manager's answer
// settles `released`, reason `expired`, and the open questions close.

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ORDERING_SETTINGS,
  hashTableCode,
  type IntegrationId,
  JOB_NAMES,
  newId,
  type PaymentJob,
  type PaymentProvider,
  type ProviderPayment,
  providerRef,
  SERVICE_TIMINGS,
  type ServiceConnector,
  type VenueId,
} from '@restro/core'
import {
  createIntegration,
  mapBarsyVenue,
  setFloorSource,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { DEFAULT_ROLE_PERMISSIONS } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  BUDGET_WAIT_MS,
  closedBreaker,
  forgetGuestCodes,
  GUEST_LIMITS,
  type GuestLimit,
  GuestLimiter,
  type GuestLimitName,
  guestAct,
  guestPayment,
  guestState,
  HOLD_READ_TRIES,
  LEASE_MARGIN_MS,
  PAYMENT_STUCK_MS,
  readNightPayments,
  stepBreaker,
} from '@restro/core/service'
import { recordProviderNotice } from '@restro/core/service/notices'
import { createPool, type DbPool } from '@restro/db'
import {
  createSimPayProvider,
  SIM_PAY_KIND,
  ManualClock as SimPayClock,
  SimPayEngine,
} from '@restro/sim-pay'
import {
  buildEngine,
  createSimPosConnector,
  createSimServer,
  type FaultRule,
  fetchTransport,
  loadScenarioFile,
  PosRefusal,
  readingLogin,
  ManualClock as SimPosClock,
  type SimServer,
  SimSetupError,
  type SimSwitches,
  UndefinedBehaviour,
} from '@restro/sim-pos'
import fc from 'fast-check'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { deliverAlerts } from '../src/alerts/deliver'
import { readFloorOf } from '../src/jobs/floor'
import { recoverPayments } from '../src/jobs/payment-recovery'
import {
  checkPayment,
  createPaymentJobs,
  PAYMENT_RUN_MS,
  type PaymentJobDeps,
  type PaymentRunOutcome,
  PaymentStepRetry,
  partOfLines,
  paymentStepMs,
  preparePayment,
} from '../src/jobs/payments'
import { handleProviderNotices } from '../src/jobs/provider-notices'
import { ReadingBudgets, readTableOf, TABLE_READ_MIN_GAP_MS } from '../src/jobs/readings'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { serviceConnectorFor } from '../src/service-connectors'
import { accessWatch } from './access-watch'
import { captureStops, duringTheFirstRead, duringTheHold } from './capture-stopped'
import { checkFailedTold, toldEverywhere } from './check-failed-told'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { moneyTold, ONE_NOT_CHARGED } from './money-told'
import { namingCalls, notEndedOf, requestIdsOf } from './payment-trace'
import { removedAccess } from './removed-access'
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'
import { STOPPED_BY, stopCauses } from './stop-cause'
import { type WatchedCaptures, watchedProvider } from './watched-provider'

allowSlowSetup()

/**
 * Points the venue's account row at another account, as a payment from before its own account was
 * recorded meets it (#1290): one with an account recorded goes on being asked there.
 */
const VENUE_ACCOUNT_IS = `with cards as (update restro.payment_holds set provider_account_ref = null
    where venue_id = $2), asked as (update restro.payments set provider_account_ref = null
    where venue_id = $2)
  update restro.payment_accounts set account_ref = $1 where venue_id = $2`

const KEY = 'payment-route-test-key-'.padEnd(48, 'x')
/** Demo Bar's table 1 and its two payment tables in the main hall, on the simulator. */
const POS_TABLE = '30001'
const PAYMENT_TABLES = ['39001', 'pay main 2']
/** How long one connector call takes on the simulator's clock: a read is two calls, the limit 5 a second. */
const CALL_MS = 500
/** A short read timeout, and the tests' write timeout (sim-pace.ts): a hanging call is `unknown` after it. */
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
/** A late write lands this long after its call: inside the read-back window (D115's minute). */
const LATE_LANDING_MS = 20_000
/** A late write that lands after the read-back window, which barsy's docs don't rule out (C52). */
const PAST_WINDOW_MS = TIMINGS.readBackWindowMs + 20_000
/** How much time passes between two runs of a job: its read-back, on both clocks. */
const BETWEEN_RUNS_MS = 5_000
/** A capture refused for Restro's access is sent again after this long, not every few seconds (#1290). */
const CAPTURE_AGAIN_MS = 60_000

const LOOSE = new GuestLimiter(
  Object.fromEntries(
    Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
  ) as Record<GuestLimitName, GuestLimit>,
)

/** The states a run ends in when nobody needs to act. */
const SETTLED = [
  'captured',
  'released',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
]
/**
 * The model's order: `fixed` makes each connector call wait for the notice jobs started before it,
 * so a night replays from its seed (F6); by default they run beside the route, as in production.
 */
const FIXED_ORDER = process.env.PAYMENT_MODEL_ORDER === 'fixed'

describe('the prepare job', () => {
  it('gives a run its deadline and one step more before pg-boss runs it again', () => {
    const [prepare] = createPaymentJobs({
      sim: { env: 'test', allowHosts: [] },
      providers: new Map(),
    })
    const expire = (prepare?.options.queue.expireInSeconds ?? 0) * 1_000
    expect(expire).toBeGreaterThanOrEqual(
      PAYMENT_RUN_MS + paymentStepMs(SERVICE_TIMINGS) + LEASE_MARGIN_MS,
    )
  })
})

describe.skipIf(!hasDatabase)('the payment route', () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  const simClock = new SimPosClock()
  // The provider's clock starts at the run's own now, like the route's (`clock`): a fixed start
  // made every hold read as run out once the calendar passed its window (`hold_expired`).
  const payClock = new SimPayClock(new Date())
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  let log: Awaited<ReturnType<typeof createLogger>>
  /** Every line the worker logged, as written. */
  const logged: string[] = []
  let clock = new Date()
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let tableId: `tb_${string}`
  let code: string
  let accountRef: string
  /** A manager at the venue (`payments.todo_see`), who answers a close the POS did not confirm. */
  let managerId: string
  /** Called before every connector method, with its name and arguments (a test's waiter). */
  let beforeCall: (method: string, args: unknown[]) => void | Promise<void> = () => {}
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
  const moneyOf = moneyTold({
    pool: () => pool,
    query,
    venue: () => ({ tenantId, venueId: demo.venueId }),
    manager: () => ({ kind: 'user', userId: managerId, sessionId: 'session-manager' }),
  })
  const causesOf = stopCauses(query)
  const notEnded = notEndedOf(query)
  const requestIds = requestIdsOf(query)

  const policy = { env: 'test', allowHosts: [] } as const
  const env = () => ({ pool, log, now: () => clock, queue, jobId: `payment-${randomUUID()}` })
  /** The real connector, with the test's waiter acting before each call. */
  const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
    const connector = serviceConnectorFor(integration, simPolicy)
    return new Proxy(connector, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          // Each call takes a moment on the simulator's clock, as one over the network does.
          simClock.advance(CALL_MS)
          const before = beforeCall(String(name), args)
          if (before instanceof Promise) return before.then(() => value.apply(target, args))
          return value.apply(target, args)
        }
      },
    }) as ServiceConnector
  }
  const watch = accessWatch(
    (sql, values) => query(sql, values),
    () => demo.venueId,
  )
  const deps = (overrides: Partial<PaymentJobDeps> = {}): PaymentJobDeps => ({
    ...watch.deps(),
    sim: policy,
    providers: new Map([[SIM_PAY_KIND, provider]]),
    budgets: simBudgets(simClock),
    connectorFor,
    timings: TIMINGS,
    // The route's pause before a write passes on the simulator's clock (its per-second limit).
    sleep: async (ms) => {
      simClock.advance(ms)
    },
    ...overrides,
  })
  const target = (paymentId: string): PaymentJob => ({
    tenantId,
    venueId: demo.venueId,
    paymentId: paymentId as PaymentJob['paymentId'],
  })

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-payment-route-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Route club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Route club', $2)`,
      [tenantId, `route-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void logged.push(line) },
    })
    sim = createSimServer({ scenario: 'demo-bar', print: () => {}, clock: simClock })
    const host = `127.0.0.1:${await sim.listen(0)}`

    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Demo Bar',
      slug: testSlug('route'),
    })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Demo Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    demo = { venueId: venue.id as VenueId, integrationId: integrationId as IntegrationId }
    await setFloorSource(pool, seedAuthority(tenantId), {
      venueId: demo.venueId,
      source: { halls: null, bars: null, paymentTables: ['PM1', 'PM2'] },
    })
    simClock.advance(1100)
    const floor = await readFloorOf(
      { pool, log, now: () => clock },
      { tenantId, ...demo },
      { sim: policy, budgets: simBudgets(simClock) },
    )
    expect(floor.kind).toBe('read')
    // A POS table starts Not assigned (D194 §2); these tests seat guests at its tables: Guest.
    await query(
      `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
      [demo.venueId],
    )
    const [table] = await query<{ id: `tb_${string}` }>(
      `select id from restro.tables where venue_id = $1 and number = '1'`,
      [demo.venueId],
    )
    if (table === undefined) throw new Error('no table 1')
    tableId = table.id
    const marked = await query<{ number: string }>(
      `select number from restro.tables where venue_id = $1 and is_payment_table order by number`,
      [demo.venueId],
    )
    expect(marked.map((row) => row.number)).toEqual(['PM1', 'PM2'])
    // Paying is on only with a payment table in every bar (D125 2.3): PM1 and PM2 are the first
    // bar's, PU1 is the second's.
    await query(`update restro.tables set tag = 'payment' where venue_id = $1 and number = 'PU1'`, [
      demo.venueId,
    ])
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false })],
    )

    const account = engine.addAccount()
    engine.finishConnecting(account)
    accountRef = account.provider
    // The venue's legal details are part of what turns paying on (#198).
    await query(
      `update restro.venues set settings = settings || '{"legalDetails":{"name":"Club EOOD","eik":"123456789","address":"Sofia, 1 Vitosha Blvd","privacyUrl":"https://club.example/privacy"}}'::jsonb where id = $1`,
      [demo.venueId],
    )
    await query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
       values ($1, $2, $3, $4, 'connected', '{"cardPayments":true,"ticks":{"cardTypeInTill":{"at":"2026-10-27T00:00:00Z","by":"system"},"receiptEmailsOff":{"at":"2026-10-27T00:00:00Z","by":"system"}}}'::jsonb, now(), 'restro', 'system', 'test-seed')`,
      [tenantId, demo.venueId, SIM_PAY_KIND, accountRef],
    )

    managerId = `route-manager-${randomUUID()}`
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      managerId,
      'Manager',
      `${managerId}@example.test`,
    ])
    await query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${managerId}`, tenantId, managerId, 'member'],
    )
    const roles = roleRowsBy(query, tenantId)
    const roleId = await roles.venueRole({
      venueId: demo.venueId,
      name: 'Manager',
      permissions: DEFAULT_ROLE_PERMISSIONS.manager,
    })
    await roles.holdAtVenue(await roles.personOf(managerId, 'Manager'), demo.venueId, roleId)
  })

  afterAll(async () => {
    await sim?.close()
    await pool?.end()
    await db?.drop()
  })

  beforeEach(() => reset())

  /** A fresh night: a new till with table 1's sent order, nothing in flight, a new sitting. */
  async function reset(lateLandingMs = LATE_LANDING_MS) {
    await watch.fresh()
    forgetGuestCodes()
    LOOSE.clear()
    sent.length = 0
    beforeCall = () => {}
    engine.clearFaults()
    // A fresh till, with the pilot's limit of calls per second; a late write lands in the window.
    const scenario = loadScenarioFile('demo-bar')
    sim.host.engine = buildEngine(
      { ...scenario, switches: { ...scenario.switches, lateLandingMs } },
      { clock: simClock },
    )
    // What earlier tests left: their payments over, their payment tables free.
    await query(
      `update restro.payments set state = 'released', reason = 'test', form_values = null,
         payment_table_id = null, settled_at = coalesce(settled_at, now()),
         receipt_to_bring_at = null
       where venue_id = $1`,
      [demo.venueId],
    )
    await query(`update restro.locks set holder = null, deadline = null where venue_id = $1`, [
      demo.venueId,
    ])
    // Notices earlier nights left are handled.
    await query('update restro.provider_notices set handled_at = now() where handled_at is null')
    await query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
       where table_id = $1 and ended_at is null`,
      [tableId],
    )
    await query(
      `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', 'staff', 'system', 'test')`,
      [newId('st'), tenantId, demo.venueId, tableId, new Date().toISOString().slice(0, 10)],
    )
    code = `code${randomUUID().replaceAll('-', '')}`
    await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      await hashTableCode(code),
    ])
    sim.host.engine.waiter.addRound(POS_TABLE, [
      { article: '2001' },
      { article: '2002', quantity: '2' },
    ])
    await read()
  }

  async function read() {
    simClock.advance(1100)
    clock = new Date(clock.getTime() + TABLE_READ_MIN_GAP_MS + 1)
    const outcome = await readTableOf(
      { pool, log, now: () => clock },
      { tenantId, venueId: demo.venueId, tableId },
      {
        sim: policy,
        billIdKey: KEY,
        budgets: simBudgets(simClock),
        readingBudgets: new ReadingBudgets(),
      },
    )
    expect(outcome).toMatchObject({ kind: 'recorded', complete: true })
  }

  async function lines() {
    const answer = await guestState(pool, { code, view: 'bill', limiter: LOOSE })
    if (!answer.ok || answer.answer.unchanged) throw new Error('no state')
    return answer.answer.bill?.parts.flatMap((part) => part.lines) ?? []
  }

  /** A guest's Pay of the line at `index` (or every line), held at the provider. */
  async function held(index: number | 'all' = 1): Promise<string> {
    const id = await tryHeld(index)
    if (id === null) throw new Error('the Pay was refused')
    return id
  }

  /** A guest's Pay of the line at `index` (or every line), as the phone sends it. */
  async function payStart(index: number | 'all', tipMinor: number | null = null) {
    const shown = await lines()
    const picked = index === 'all' ? shown : [shown[index] as (typeof shown)[number]]
    return guestAct(pool, {
      code,
      command: {
        type: 'pay.start',
        actionId: randomUUID(),
        pick: { kind: 'lines', lines: picked.map((l) => ({ lineId: l.id, quantity: l.quantity })) },
        seen: picked.map((l) => ({
          lineId: l.id,
          quantity: l.quantity,
          amountMinor: l.amountMinor,
        })),
        tipMinor,
        tipPercent: null,
      },
      ageMs: 10,
      view: 'bill',
      phone: randomUUID(),
      limiter: LOOSE,
      check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
      humanCheck: async () => 'passed',
    })
  }

  /** The handle of each paying phone, by its payment. */
  const handles = new Map<string, string>()

  /** The same, or null when the Pay is refused (another phone is paying for its lines). */
  async function tryHeld(
    index: number | 'all',
    tipMinor: number | null = null,
    overrides: Partial<PaymentJobDeps> = {},
  ): Promise<string | null> {
    const answer = await payStart(index, tipMinor)
    if (!answer.ok || answer.result.status !== 'accepted') return null
    const id = answer.result.subjectId as string
    if (answer.handle !== null) handles.set(id, answer.handle)
    expect(await preparePayment(env(), target(id), deps(overrides))).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    engine.guest.pay(providerRef((await stored(id))?.provider_payment_ref ?? ''))
    expect(await checkPayment(env(), target(id), deps(overrides))).toEqual({
      kind: 'at',
      state: 'held',
    })
    return id
  }

  /**
   * Runs the prepare job as pg-boss would, a retry after each step that concluded nothing, until
   * the payment is settled with its table free, or waits for a person (unconfirmed). Between two
   * runs a few seconds pass, on the simulator's clock and on the database's for the payment's
   * steps (their read-back windows).
   */
  async function drive(
    id: string,
    runs = 40,
    overrides: Partial<PaymentJobDeps> = {},
    betweenMs = BETWEEN_RUNS_MS,
  ) {
    const retries: string[] = []
    for (let run = 0; run < runs; run += 1) {
      if (run > 0) await pass(id, betweenMs)
      try {
        await preparePayment(env(), target(id), deps(overrides))
      } catch (error) {
        if (!(error instanceof PaymentStepRetry)) throw error
        retries.push(error.message)
      }
      const row = await stored(id)
      if (row === undefined) throw new Error('the payment is gone')
      if (SETTLED.includes(row.state) && row.payment_table_id === null) break
      if (
        row.state === 'unconfirmed' &&
        !['receipt_printed', 'no_receipt'].includes(row.reason ?? '')
      ) {
        break
      }
    }
    return { row: await stored(id), retries }
  }

  /** Time passes for the payment's recorded steps and on the simulator. */
  async function pass(id: string, ms: number) {
    simClock.advance(ms)
    await query(
      `update restro.payment_steps set at = at - make_interval(secs => $2) where payment_id = $1`,
      [id, ms / 1_000],
    )
  }
  /** The calls of one POS method the simulator received. */
  const calls = (method: string) =>
    sim.host.engine.calls().filter((call) => call.method === method).length

  const stored = async (id: string) =>
    (
      await query<{
        state: string
        reason: string | null
        amount_minor: string | null
        captured_minor: string | null
        provider_payment_ref: string | null
        payment_table_id: string | null
        refunded_minor: string
        settled: boolean
      }>(
        `select state, reason, amount_minor, captured_minor, provider_payment_ref, payment_table_id,
                refunded_minor, settled_at is not null as settled
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  // A move back's `attempting` row also names the bill it empties (#1465): left out here, so that a
  // move back reads the same everywhere below.
  const steps = async (id: string) =>
    (
      await query<{ step: string; outcome: string; answer: string | null }>(
        `select step, outcome,
                case when step = 'undoIsolate' and outcome = 'attempting' then null else answer end as answer
           from restro.payment_steps where payment_id = $1 order by seq`,
        [id],
      )
    ).map((row) => `${row.step}:${row.outcome}${row.answer === null ? '' : `:${row.answer}`}`)
  const states = async (id: string) =>
    (
      await query<{ to_state: string; reason: string | null }>(
        `select to_state, reason from restro.log_entries
          where kind = 'payment.state' and payment_id = $1 order by seq`,
        [id],
      )
    ).map((row) => row.to_state)
  const alertsOf = async (id: string) =>
    (
      await query<{ kind: string; permission: string | null }>(
        'select kind, permission from restro.alerts where subject_id = $1 order by kind',
        [id],
      )
    ).map((row) => `${row.kind}:${row.permission}`)
  /** The open rows on a POS table, by article. */
  const rowsOn = (posTable: string) =>
    sim.host.engine.state.bills
      .filter((bill) => bill.table === posTable && bill.state === 'open')
      .flatMap((bill) => bill.rows.map((row) => row.article))
      .sort()
  const paymentTablesEmpty = () => PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)
  const heldLocks = async () =>
    (
      await query<{ holder: string | null }>(
        `select holder from restro.locks where venue_id = $1 and holder is not null`,
        [demo.venueId],
      )
    ).map((row) => row.holder)
  /** A manager's answer through `payment.answer`, as the Tonight screen sends it. */
  const answer = async (
    id: string,
    value: 'receipt_printed' | 'no_receipt' | 'close_on_till',
    answering: 'close' | 'lines_not_back' = 'close',
  ) =>
    (
      await applyService(
        pool,
        { type: 'payment.answer', paymentId: id, answering, answer: value },
        {
          tenantId,
          venueId: demo.venueId,
          origin: 'staff',
          actor: { kind: 'user', userId: managerId, sessionId: 'session-manager' },
          jobId: `answer-${randomUUID()}`,
          via: 'tonight',
        },
      )
    ).result
  const fault = (...rules: FaultRule[]) => sim.host.engine.faults.add(...rules)

  class Killed extends Error {}
  /** Nobody touched the payment for two minutes (as the owner, past the `updated_at` trigger). */
  const untouched = (id: string) =>
    withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(
        `update restro.payments set updated_at = updated_at - interval '2 minutes' where id = $1`,
        [id],
      )
      await client.query('commit')
    })

  /** Runs the payment's route until the worker dies right after it records `step` `outcome`. */
  async function killAfter(
    id: string,
    step: string,
    outcome: string,
    overrides: Partial<PaymentJobDeps> = {},
  ) {
    const killed = {
      ...env(),
      onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
        if (recorded.step === step && recorded.outcome === outcome) throw new Killed(step)
      },
    }
    let died = false
    for (let run = 0; run < 10 && !died; run += 1) {
      try {
        await preparePayment(killed, target(id), deps(overrides))
      } catch (error) {
        if (error instanceof Killed) died = true
        else if (!(error instanceof PaymentStepRetry)) throw error
      }
    }
    expect(died).toBe(true)
  }
  /** The recovery's pass, after the worker was down: it queues the payment's prepare. */
  async function recoverAfterDowntime(id: string) {
    await pass(id, 120_000)
    await untouched(id)
    sent.length = 0
    await recoverPayments({ pool, log, now: () => clock, queue }, deps())
    expect(sent).toContainEqual(
      expect.objectContaining({
        name: JOB_NAMES.paymentPrepare,
        options: expect.objectContaining({ singletonKey: id }),
      }),
    )
  }

  /**
   * A single-card payment in flight when D202 shipped: D127's worker sent the close after the last
   * check and before any capture, and the close never answered. Recovered, it is `unconfirmed`
   * (`close_unknown`) with nothing taken, its hold kept and its lines on the payment table: the
   * route D127 gave it (the move back after "No receipt", `lines_not_back`, `stranded`, the capture
   * after "Receipt printed") still runs for it.
   */
  async function closedBeforeD202(): Promise<string> {
    const id = await held(1)
    // The run dies right after the check, its capture recorded but never sent.
    await killAfter(id, 'capture', 'attempting')
    // What D127's worker left instead: no capture, the close attempted and never answered.
    await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(
        `delete from restro.payment_steps where payment_id = $1 and step = 'capture'`,
        [id],
      )
      await client.query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, idempotency_key, source, actor, job_id)
         values ($1, $2, $3, 'payAndClose', 'attempting', $4, 'worker', 'system', 'test-seed')`,
        [tenantId, demo.venueId, id, `${id}-close`],
      )
      await client.query('commit')
    })
    expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
    await recoverAfterDowntime(id)
    expect((await drive(id)).row).toMatchObject({
      state: 'unconfirmed',
      reason: 'close_unknown',
      captured_minor: null,
      settled: true,
    })
    expect(paymentTablesEmpty()).toBe(false)
    return id
  }
  /** The close D127's worker sent lands late: the payment table's bill closes by card. */
  const landTheOldClose = () => {
    const till = sim.host.engine
    for (const bill of till.state.bills) {
      if (PAYMENT_TABLES.includes(bill.table) && bill.state === 'open') {
        till.waiter.closeBill(bill.id, 'card')
      }
    }
  }

  it('pays a line: a payment table, the move, the check, the capture, the close', async () => {
    const id = await held(1)
    const { row } = await drive(id)
    // Two of article 2002 at 11.00 each.
    expect(row).toMatchObject({
      settled: true,
      state: 'captured',
      amount_minor: '2200',
      captured_minor: '2200',
      payment_table_id: null,
    })
    expect(await steps(id)).toEqual([
      'createHold:attempting',
      'createHold:done',
      'isolateLines:attempting',
      'isolateLines:done',
      // D202: the money is taken before the POS closes the bill.
      'capture:attempting',
      'capture:done',
      expect.stringMatching(/^payAndClose:attempting:/),
      'payAndClose:done',
    ])
    expect(await states(id)).toEqual([
      'held',
      'queued',
      'isolated',
      'checked',
      'checked',
      'closed',
      'captured',
      'captured',
    ])
    // The real table's bill no longer has the line; the payment table is empty and free.
    expect(rowsOn(POS_TABLE)).toEqual(['2001'])
    expect(paymentTablesEmpty()).toBe(true)
    expect(await heldLocks()).toEqual([])
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
    ])
    await read()
    expect((await lines()).map((line) => line.amountMinor)).toEqual([1_050])
  })

  describe('a timeout at every write', () => {
    it.each([
      ['the move, before it lands', { on: 'moveRows', fault: { kind: 'hang' } }],
      ['the move, after it landed', { on: 'moveRows', fault: { kind: 'landsThenHangs' } }],
    ] as const)('%s: still captured', async (_, rule) => {
      const id = await held(1)
      fault(rule as FaultRule)
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect((await steps(id)).filter((step) => step.startsWith('isolateLines'))).toContain(
        'isolateLines:unknown:late',
      )
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      expect(paymentTablesEmpty()).toBe(true)
    })

    it('the move, landing late inside the read-back window: read back, never sent again', async () => {
      const id = await held(1)
      fault({ on: 'moveRows', fault: { kind: 'landsLate' } })
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('moveRows')).toBe(1)
      expect((await steps(id)).filter((step) => step === 'isolateLines:attempting')).toHaveLength(1)
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      expect(paymentTablesEmpty()).toBe(true)
    })

    it('the close, before it lands: "Paid by card, not closed on the till", never refunded or released', async () => {
      const id = await held(1)
      fault({ on: 'closeBill', fault: { kind: 'hang' } })
      const first = await drive(id)
      // The money was taken before the close (D202): the close not proven, a manager is asked.
      expect(first.row).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_unknown',
        captured_minor: '2200',
      })
      expect(await steps(id)).toContain('capture:done')
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      expect(
        await query<{ question: string | null }>(
          `select details->>'question' as question from restro.alerts where subject_id = $1`,
          [id],
        ),
      ).toEqual([{ question: 'paid' }])
      // Nothing undoes, refunds or releases it on its own: another run changes nothing.
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_unknown',
        refunded_minor: '0',
      })
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
      // "No receipt" releases nothing any more: the money is the venue's until a manager refunds it.
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
      const moves = calls('moveRows')
      expect(await answer(id, 'close_on_till')).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      expect(await stored(id)).toMatchObject({
        state: 'captured',
        reason: 'close_on_till',
        captured_minor: '2200',
      })
      expect(await answer(id, 'close_on_till')).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect(await answer(id, 'receipt_printed')).toMatchObject({
        status: 'refused',
        code: 'payment_answered',
      })
      await drive(id, 3)
      // Nothing is moved back and nothing closed twice: the lines wait for the manager's close.
      expect(calls('moveRows')).toBe(moves)
      expect(calls('closeBill')).toBe(1)
      expect(paymentTablesEmpty()).toBe(false)
    })

    it('the close, landing late: a manager is asked only after the read-back window', async () => {
      // The close lands after a write's longest time but inside D115's read-back window, so only
      // waiting out the window (not the in-flight bound alone) lets it land before the question.
      const lateLandingMs = 50_000
      expect(BUDGET_WAIT_MS + TIMINGS.writeTimeoutMs + LEASE_MARGIN_MS).toBeLessThan(lateLandingMs)
      expect(lateLandingMs).toBeLessThan(TIMINGS.readBackWindowMs)
      await reset(lateLandingMs)
      const id = await held(1)
      fault(
        { on: 'closeBill', fault: { kind: 'landsLate' } },
        { on: 'moveRows', from: 2, fault: { kind: 'landsLate' } },
      )
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      // Inside the window the close landed before the manager was asked: a receipt printed. A
      // landing later than the window is not ruled out (C52).
      sim.host.engine.settle()
      expect(sim.host.engine.pendingLateWrites()).toBe(0)
      expect(paymentTablesEmpty()).toBe(true)
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      expect((await drive(id)).row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('closeBill')).toBe(1)
    })

    it('the close, after it landed: unconfirmed; "Receipt printed" captures it', async () => {
      const id = await held(1)
      fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
      expect((await drive(id)).row).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_unknown',
      })
      // An empty payment table is no proof of the close.
      expect(paymentTablesEmpty()).toBe(true)
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      const { row } = await drive(id)
      expect(row).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
    })

    // RR-15, RR-22 (D127): the third proof of a close, where the connector reads closed bills.
    describe('an unknown close, on a POS that reads closed bills', () => {
      const TIP_ITEM = '2999'
      /** A till with these switches, table 1's sent order on it, and a connector that matches. */
      async function till(switches: Partial<SimSwitches>, seam: Partial<ServiceConnector> = {}) {
        const scenario = loadScenarioFile('demo-bar')
        const all = {
          ...scenario.switches,
          lateLandingMs: LATE_LANDING_MS,
          readClosedBills: true,
          ...switches,
        }
        sim.host.engine = buildEngine({ ...scenario, switches: all }, { clock: simClock })
        sim.host.engine.waiter.addRound(POS_TABLE, [
          { article: '2001' },
          { article: '2002', quantity: '2' },
        ])
        await read()
        const connector: typeof connectorFor = (integration, simPolicy) => {
          const real = createSimPosConnector({
            transport: fetchTransport(`http://${integration.host}`, {
              env: simPolicy.env,
              allowHosts: simPolicy.allowHosts,
            }),
            login: readingLogin(scenario),
            switches: all,
            tipItem: TIP_ITEM,
          })
          return new Proxy(
            { ...real, ...seam },
            {
              get(target, name, receiver) {
                const value = Reflect.get(target, name, receiver)
                if (typeof value !== 'function') return value
                return (...args: unknown[]) => {
                  simClock.advance(CALL_MS)
                  return value.apply(target, args)
                }
              },
            },
          ) as ServiceConnector
        }
        return connector
      }
      const receiptOf = async (id: string) =>
        (
          await query<{ receipt_number: string | null }>(
            'select receipt_number from restro.payments where id = $1',
            [id],
          )
        )[0]?.receipt_number

      it('a closed bill with a receipt number captures it, with no one asked', async () => {
        const connectorFor = await till({ receiptNumberOnClose: true })
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(await receiptOf(id)).not.toBeNull()
        expect(await alertsOf(id)).toEqual([])
        expect(calls('closeBill')).toBe(1)
      })

      it("a closed bill with Restro's reference and no receipt number captures it", async () => {
        const connectorFor = await till({ lineCarriesCallerRef: true, tipAsLine: true })
        const tips = (on: boolean) =>
          query(
            `update restro.integrations
                set config = jsonb_set(config, '{service_capabilities,record_tip_on_close}', $2::jsonb)
              where id = $1`,
            [demo.integrationId, JSON.stringify(on)],
          )
        await tips(true)
        let id: string | null
        try {
          id = await tryHeld(1, 50, { connectorFor })
        } finally {
          await tips(false)
        }
        if (id === null) throw new Error('the tipped Pay was refused')
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'captured', captured_minor: '2250' })
        expect(await receiptOf(id)).toBeNull()
        expect(await alertsOf(id)).toEqual([])
      })

      it('a closed bill with neither stays Payment unconfirmed, and its table empty is no proof', async () => {
        const connectorFor = await till({})
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(paymentTablesEmpty()).toBe(true)
        expect(
          sim.host.engine.state.bills.filter(
            (bill) => bill.state !== 'open' && bill.payments.length > 0,
          ),
        ).toHaveLength(1)
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      })

      it('a payment table emptied by a waiter stays Payment unconfirmed', async () => {
        const connectorFor = await till({ receiptNumberOnClose: true })
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        // The close never lands; a waiter takes the lines back to the real table.
        const run = await drive(id, 3, { connectorFor })
        expect(run.row?.state).not.toBe('captured')
        const moved = sim.host.engine.state.bills.find(
          (bill) => PAYMENT_TABLES.includes(bill.table) && bill.state === 'open',
        )
        if (moved === undefined) throw new Error('expected the bill on the payment table')
        sim.host.engine.waiter.moveLines(
          moved.id,
          moved.rows.map((row) => ({ row: row.id })),
          POS_TABLE,
        )
        expect(paymentTablesEmpty()).toBe(true)
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      })

      it("another payment's closed bill on the payment table, with a receipt number, proves nothing", async () => {
        const connectorFor = await till({ receiptNumberOnClose: true })
        for (const table of PAYMENT_TABLES) {
          const { bill } = sim.host.engine.waiter.addRound(table, [{ article: '2002' }])
          sim.host.engine.waiter.closeBill(bill, 'card')
        }
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      })

      it('a read of the closed bills that fails concludes nothing', async () => {
        const connectorFor = await till(
          { receiptNumberOnClose: true },
          {
            readClosedBill: async () => {
              throw new Error('no answer')
            },
          },
        )
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      })

      it('a connector without the capability behaves as today, whatever the POS shows', async () => {
        const connectorFor = await till({ readClosedBills: false, receiptNumberOnClose: true })
        const id = await held(1)
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        const { row } = await drive(id, 40, { connectorFor })
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      })
    })

    it.each([
      ['before it reaches the provider', 'timeout_before'],
      ['after it landed', 'land_then_timeout'],
      ['with a server error the provider keeps under its key', 'server_error'],
    ] as const)('the capture, %s: captured once with its key', async (_, kind) => {
      const id = await held(1)
      engine.fault('capture', { kind })
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
      // Read back: landed is captured; not landed is captured with a new key.
      expect(await steps(id)).toContain(
        kind === 'land_then_timeout' ? 'capture:unknown:landed' : 'capture:unknown:not_landed',
      )
    })

    it('the move back after a failed check, before it lands: released', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'hang' } })
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
      expect(await steps(id)).toContain('undoIsolate:unknown:late')
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
      expect(paymentTablesEmpty()).toBe(true)
    })
  })

  /**
   * The first move gets no answer, and the run that sent it ends. A minute's window later it has
   * landed ('landsLate'), or never will ('hang').
   */
  async function movedWithNoAnswer(id: string, kind: 'landsLate' | 'hang') {
    fault({ on: 'moveRows', fault: { kind } })
    await drive(id, 1)
    expect(await steps(id)).toContain('isolateLines:unknown:late')
    expect(paymentTablesEmpty()).toBe(true)
    await pass(id, LATE_LANDING_MS + 1_000)
    sim.host.engine.settle()
    expect(paymentTablesEmpty()).toBe(kind === 'hang')
  }

  /** A waiter puts a sent order on the payment's bill on its payment table, after the move. */
  function slipSentOrderOntoPaymentTable() {
    let done = false
    beforeCall = (method, args) => {
      if (method !== 'readIsolated' || done) return
      done = true
      const isolated = args[1] as { table: { pos: string } }
      sim.host.engine.waiter.addRound(isolated.table.pos, [{ article: '2001' }])
    }
  }

  it('stops a payment whose bill changed at the last check, and puts its lines back', async () => {
    const id = await held(1)
    slipSentOrderOntoPaymentTable()
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'check_failed', payment_table_id: null })
    expect(await steps(id)).not.toContain('payAndClose:attempting')
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
  })

  describe('a cancel says "returned" only for items it moved back or saw back (#1429)', () => {
    /** Runs `act` before each of the worker's calls to the POS, after what the test set before. */
    function alsoBefore(act: (method: string, args: unknown[]) => void) {
      const earlier = beforeCall
      beforeCall = (method, args) => {
        act(method, args)
        return earlier(method, args)
      }
    }
    /** A waiter moves what the payment tables hold to a table of nobody's. */
    function parkedElsewhere() {
      const till = sim.host.engine
      for (const bill of till.state.bills.filter(
        (one) => PAYMENT_TABLES.includes(one.table) && one.state === 'open',
      )) {
        till.waiter.moveLines(
          bill.id,
          bill.rows.map((row) => ({ row: row.id })),
          '30002',
        )
      }
    }
    /** The worker's calls to the POS from the move back on, with the table each one reads. */
    function callsFromTheUndo() {
      const seen: string[] = []
      alsoBefore((method, args) => {
        const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
        const on = PAYMENT_TABLES.includes(table) ? 'payment' : 'guests'
        if (method === 'readTable') seen.push(`read ${on}`)
        if (method === 'readIsolated' || method === 'undoIsolate') seen.push(method)
      })
      return () => seen.slice(seen.lastIndexOf('readIsolated') + 1)
    }

    it('an ordinary cancel: at once, with no reading more than before', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      const after = callsFromTheUndo()
      const { row, retries } = await drive(id, 1)
      expect(retries).toEqual([])
      expect(row).toMatchObject({ state: 'released', payment_table_id: null })
      expect(after()).toEqual(['read payment', 'undoIsolate', 'read payment'])
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    })

    it('a bill a waiter held at the first try: moved at the second, still with no reading more', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
      const after = callsFromTheUndo()
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
      expect(await steps(id)).toContain('undoIsolate:refused:bill_locked')
      expect(after()).toEqual([
        'read payment',
        'undoIsolate',
        'read payment',
        'undoIsolate',
        'read payment',
      ])
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    })

    it('the items moved to another table before the move back: stranded, and the team is told', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      let failed = false
      alsoBefore((method, args) => {
        const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
        if (method === 'readIsolated') failed = true
        // The first reading of the payment table after the failed check is the move back's.
        else if (failed && PAYMENT_TABLES.includes(table)) parkedElsewhere()
      })
      const { row } = await drive(id)
      expect(rowsOn('30002')).toEqual(['2001', '2002'])
      expect(row).toMatchObject({ state: 'stranded', payment_table_id: null })
      expect(await steps(id)).not.toContain('undoIsolate:attempting')
      expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
    })

    it('a move back with no answer, the bill then gone from the payment table: it needs a sight of them', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'hang' } })
      let tried = false
      alsoBefore((method) => {
        if (method === 'undoIsolate') tried = true
        else if (tried) parkedElsewhere()
      })
      const { row } = await drive(id)
      expect(await steps(id)).toContain('undoIsolate:unknown:late')
      expect(row).toMatchObject({ state: 'stranded' })
      expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
    })

    it('a move back with no answer that landed: seen on the guests’ table, and released', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'landsLate' } })
      const { row } = await drive(id)
      expect(await steps(id)).toContain('undoIsolate:unknown:late')
      expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    })

    describe('only when every item of the payment is back (#1442)', () => {
      const till = () => sim.host.engine
      const openBills = (on: readonly string[]) =>
        till().state.bills.filter((one) => on.includes(one.table) && one.state === 'open')
      /** The open row of `article` on `tables`, with its bill. */
      function rowOf(article: string, tables: readonly string[]) {
        for (const bill of openBills(tables)) {
          const row = bill.rows.find((one) => one.article === article)
          if (row !== undefined) return { bill: bill.id, row }
        }
        throw new Error(`no ${article} there`)
      }
      /** `act`, once, between the check that failed and the move back. */
      function beforeTheMoveBack(act: () => void) {
        slipSentOrderOntoPaymentTable()
        let failed = false
        let acted = false
        alsoBefore((method) => {
          if (method === 'readIsolated') failed = true
          else if (failed && !acted) {
            acted = true
            act()
          }
        })
      }
      /** A waiter moves the payment's `article` (the first of it there) off the payment table. */
      const itemTo = (article: string, table: string) => {
        const { bill, row } = rowOf(article, PAYMENT_TABLES)
        till().waiter.moveLines(bill, [{ row: row.id }], table)
      }
      const secondItemTo = (table: string) => itemTo('2002', table)
      /** The POS gives every line on the payment table a new reference, as a move may. */
      const newReferences = () => {
        for (const bill of openBills(PAYMENT_TABLES))
          for (const [index, row] of bill.rows.entries())
            Object.assign(row, { id: `given-at-the-move-${index}` })
      }
      const CHECK_ONLY = ['payment_check_failed:calls.see']
      const TOLD = [...CHECK_ONLY, 'payment_stranded:calls.see']
      const ORDINARY = ['read payment', 'undoIsolate', 'read payment']
      /** The guests' tables read once, after the move back. */
      const ONE_LOOK = ['read payment', 'undoIsolate', 'read guests', 'read payment']

      it('a waiter moved one item to a third table: stranded, the team told, after one look', async () => {
        const id = await held('all')
        beforeTheMoveBack(() => secondItemTo('30002'))
        const after = callsFromTheUndo()
        const { row } = await drive(id)
        expect(await steps(id)).toContain('undoIsolate:done')
        expect(rowsOn('30002')).toEqual(['2002'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
        expect(after()).toEqual(ONE_LOOK)
      })

      it('an item voided on the payment table: stranded, the team told', async () => {
        const id = await held('all')
        beforeTheMoveBack(() => {
          const { bill, row } = rowOf('2002', PAYMENT_TABLES)
          till().waiter.voidLine(bill, row.id)
        })
        const { row } = await drive(id)
        expect(await steps(id)).toContain('undoIsolate:done')
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('part of an item voided on the payment table: stranded, the team told', async () => {
        const id = await held(1)
        beforeTheMoveBack(() => {
          const { bill, row } = rowOf('2002', PAYMENT_TABLES)
          till().waiter.voidLine(bill, row.id, '1')
        })
        const { row } = await drive(id)
        expect(await steps(id)).toContain('undoIsolate:done')
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('the missing item already back on the guests’ table: released after one look, no alert', async () => {
        const id = await held('all')
        beforeTheMoveBack(() => secondItemTo(POS_TABLE))
        const after = callsFromTheUndo()
        const { row } = await drive(id)
        expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
        expect(await alertsOf(id)).toEqual(CHECK_ONLY)
        expect(after()).toEqual(ONE_LOOK)
      })

      it('a waiter’s identical order on the guests’ table is not the missing item: stranded', async () => {
        const id = await held('all')
        beforeTheMoveBack(() => {
          secondItemTo('30002')
          till().waiter.addRound(POS_TABLE, [{ article: '2002', quantity: '2' }])
        })
        const { row } = await drive(id)
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('a waiter’s identical order on the payment’s own bill is not the missing item: stranded', async () => {
        const id = await held('all')
        // The payment's own, the first of the two: the waiter's stays and goes back with the bill.
        beforeTheMoveBack(() => itemTo('2001', '30002'))
        const { row } = await drive(id)
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('two equal items with new references, one taken away: the other is not both, stranded', async () => {
        till().waiter.addRound(POS_TABLE, [{ article: '2002', quantity: '2' }])
        await read()
        const id = await held('all')
        beforeTheMoveBack(() => {
          newReferences()
          secondItemTo('30002')
        })
        const { row } = await drive(id)
        expect(rowsOn('30002')).toEqual(['2002'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      /**
       * A waiter raises the item's quantity before the move, at a POS that moves part of a line:
       * the POS splits it, and the reference that was picked stays with the rest.
       */
      async function heldAndSplit(article = '2002', times = 2) {
        const scenario = loadScenarioFile('demo-bar')
        const switches = {
          ...scenario.switches,
          lateLandingMs: LATE_LANDING_MS,
          movePartialQuantity: true,
        }
        sim.host.engine = buildEngine({ ...scenario, switches }, { clock: simClock })
        till().waiter.addRound(POS_TABLE, [{ article: '2001' }, { article: '2002', quantity: '2' }])
        await read()
        const id = await held('all')
        const { row } = rowOf(article, [POS_TABLE])
        Object.assign(row, {
          quantity: row.quantity * times,
          amountMinor: row.amountMinor * times,
        })
        const splitting: typeof connectorFor = (integration, simPolicy) => {
          const real = createSimPosConnector({
            transport: fetchTransport(`http://${integration.host}`, {
              env: simPolicy.env,
              allowHosts: simPolicy.allowHosts,
            }),
            login: readingLogin(scenario),
            switches,
          })
          // As it is asked everywhere else, but for the move of part of a line.
          return {
            ...connectorFor(integration, simPolicy),
            isolateLines: (...args: Parameters<ServiceConnector['isolateLines']>) =>
              real.isolateLines(...args),
          } as ServiceConnector
        }
        return { id, splitting }
      }

      it('what is left of a split line is not the missing item: stranded', async () => {
        const { id, splitting } = await heldAndSplit()
        beforeTheMoveBack(() => secondItemTo('30002'))
        const { row } = await drive(id, 40, { connectorFor: splitting })
        // The rest of the line stands on the guests' table with the reference that was picked.
        expect(rowsOn(POS_TABLE)).toContain('2002')
        expect(rowsOn('30002')).toEqual(['2002'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('the whole item gone, a waiter’s identical order beside a split line: stranded', async () => {
        const { id, splitting } = await heldAndSplit()
        beforeTheMoveBack(() => itemTo('2001', '30002'))
        const { row } = await drive(id, 40, { connectorFor: splitting })
        expect(rowsOn('30002')).toEqual(['2001'])
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toEqual(TOLD)
        // The split line is the payment's second.
        expect(await steps(id)).toContain('isolateLines:attempting:part_of_line_2')
      })

      it('the whole item already back, the split part beside a waiter’s item: it stays, stranded (#1452)', async () => {
        const { id, splitting } = await heldAndSplit('2001')
        beforeTheMoveBack(() => secondItemTo(POS_TABLE))
        const { row } = await drive(id, 40, { connectorFor: splitting })
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await steps(id)).not.toContain('undoIsolate:attempting')
        // The split part and the waiter's item: neither has a reference that proves the bill.
        expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(['2001', '2001'])
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('the whole item already back, the split part alone: released after one look, no alert (#1452)', async () => {
        const { id, splitting } = await heldAndSplit('2001')
        const paymentRef = providerRef((await stored(id))?.provider_payment_ref ?? '')
        const after = callsFromTheUndo()
        let failed = false
        let moved = false
        alsoBefore((method) => {
          if (method === 'readIsolated' && !failed) {
            failed = true
            // The hold gone at the provider: the check fails, with nothing added to the bill.
            engine.release({
              accountRef: providerRef(accountRef),
              paymentRef,
              idempotencyKey: `${id}:outside`,
            })
          } else if (failed && !moved) {
            moved = true
            secondItemTo(POS_TABLE)
          }
        })
        const { row } = await drive(id, 40, { connectorFor: splitting })
        expect(paymentTablesEmpty()).toBe(true)
        expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
        expect(after()).toEqual(ONE_LOOK)
        expect(await alertsOf(id)).toEqual(CHECK_ONLY)
        expect(await steps(id)).toContain('isolateLines:attempting:part_of_line_1')
      })

      it('the note of the split lines is a short code: with too many, it means every line', () => {
        expect(partOfLines([])).toBeNull()
        expect(partOfLines([1, 3])).toBe('part_of_line_1_3')
        expect(partOfLines(Array.from({ length: 50 }, (_, at) => at))).toBe('part_of_line')
      })

      it.each([
        ['two items', 'all', () => {}],
        [
          'a waiter’s discount on the payment table',
          1,
          () => Object.assign(rowOf('2002', PAYMENT_TABLES).row, { amountMinor: 1_100 }),
        ],
      ] as const)(
        'an ordinary full cancel, %s: released with no reading more',
        async (_, picked, act) => {
          const id = await held(picked)
          beforeTheMoveBack(act)
          const after = callsFromTheUndo()
          const { row } = await drive(id)
          expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
          expect(after()).toEqual(ORDINARY)
          expect(await alertsOf(id)).toEqual(CHECK_ONLY)
        },
      )

      it('references the POS changed at the move, and a waiter’s item on the bill: it stays, stranded (#1452)', async () => {
        const id = await held('all')
        beforeTheMoveBack(newReferences)
        const { row } = await drive(id)
        expect(row).toMatchObject({ state: 'stranded' })
        expect(await steps(id)).not.toContain('undoIsolate:attempting')
        // The payment's two items and the waiter's: nothing on the bill proves whose it is.
        expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(['2001', '2001', '2002'])
        expect(await alertsOf(id)).toEqual(TOLD)
      })

      it('an ordinary full cancel of a split line: released with no reading more', async () => {
        const { id, splitting } = await heldAndSplit()
        slipSentOrderOntoPaymentTable()
        const after = callsFromTheUndo()
        const { row } = await drive(id, 40, { connectorFor: splitting })
        expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
        expect(after()).toEqual(ORDINARY)
        expect(await alertsOf(id)).toEqual(CHECK_ONLY)
      })

      it('two items, the move back tried twice: released with no reading more', async () => {
        const id = await held('all')
        slipSentOrderOntoPaymentTable()
        fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
        const after = callsFromTheUndo()
        const { row } = await drive(id)
        expect(await steps(id)).toContain('undoIsolate:refused:bill_locked')
        expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
        expect(after()).not.toContain('read guests')
        expect(await alertsOf(id)).toEqual(CHECK_ONLY)
      })

      describe('a bill with none of the payment’s references goes back only when every line on it is the payment’s (#1452)', () => {
        /** A waiter's own bill: one line like the payment's (two of 2002), and one more item. */
        const LOOK_ALIKE = [{ article: '2002', quantity: '2' }, { article: '2003' }]
        /** The payment's bill taken to a third table, the waiter's own bill then in its place. */
        function takenForAnother() {
          const table = openBills(PAYMENT_TABLES)[0]?.table ?? ''
          parkedElsewhere()
          till().waiter.addRound(table, LOOK_ALIKE)
        }
        /** The waiter's bill never moved, and staff are told of the payment's items. */
        async function leftAlone(id: string, there: readonly string[]) {
          expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(there)
          expect(await steps(id)).not.toContain('undoIsolate:attempting')
          expect(await stored(id)).toMatchObject({ state: 'stranded' })
          expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
        }

        it('a move with no answer, its bill taken away, a waiter’s with one like line there: it stays, stranded', async () => {
          const id = await held(1)
          await movedWithNoAnswer(id, 'landsLate')
          takenForAnother()
          await drive(id)
          await leftAlone(id, ['2002', '2003'])
          expect(rowsOn(POS_TABLE)).toEqual(['2001'])
        })

        it('the same after a failed last check: it stays, stranded', async () => {
          const id = await held(1)
          beforeTheMoveBack(takenForAnother)
          await drive(id)
          await leftAlone(id, ['2002', '2003'])
          expect(rowsOn(POS_TABLE)).toEqual(['2001'])
        })

        it.each([
          ['on a waiter’s bill', 2, ['2003']],
          // Three times the picked quantity: the rest is no look-alike of the part that was moved.
          ['alone on a bill', 3, []],
        ] as const)(
          'the rest of a split line, with the reference that was picked, %s: it stays, stranded',
          async (_, times, beside) => {
            const { id, splitting } = await heldAndSplit('2002', times)
            beforeTheMoveBack(() => {
              const table = openBills(PAYMENT_TABLES)[0]?.table ?? ''
              parkedElsewhere()
              const { bill, row } = rowOf('2002', [POS_TABLE])
              till().waiter.moveLines(bill, [{ row: row.id }], table)
              for (const article of beside) till().waiter.addRound(table, [{ article }])
            })
            await drive(id, 40, { connectorFor: splitting })
            await leftAlone(id, ['2002', ...beside])
          },
        )

        /** The last check fails with nothing added to the bill, whose lines have new references. */
        async function newReferencesAlone() {
          const id = await held('all')
          const paymentRef = providerRef((await stored(id))?.provider_payment_ref ?? '')
          const after = callsFromTheUndo()
          let done = false
          alsoBefore((method) => {
            if (method !== 'readIsolated' || done) return
            done = true
            newReferences()
            // The hold gone at the provider: the check fails, with nothing added to the bill.
            engine.release({
              accountRef: providerRef(accountRef),
              paymentRef,
              idempotencyKey: `${id}:outside`,
            })
          })
          return { id, after }
        }

        it('its own bill, every line with a new reference: moved back, with no reading more', async () => {
          const { id, after } = await newReferencesAlone()
          const { row } = await drive(id)
          expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
          expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
          expect(after()).toEqual(ORDINARY)
          expect(await alertsOf(id)).toEqual(CHECK_ONLY)
        })

        it('the same, its move back with no answer yet when a waiter adds an item: waited for, then released', async () => {
          const { id } = await newReferencesAlone()
          fault({ on: 'moveRows', from: 2, fault: { kind: 'landsLate' } })
          for (let run = 0; run < 10; run += 1) {
            if ((await steps(id)).includes('undoIsolate:unknown:late')) break
            await drive(id, 1)
          }
          till().waiter.addRound(openBills(PAYMENT_TABLES)[0]?.table ?? '', [{ article: '2003' }])
          await drive(id, 1)
          // The bill no longer proves itself, but the move back may still land.
          expect((await stored(id))?.state).toBe('isolated')
          expect(calls('moveRows')).toBe(2)
          await pass(id, LATE_LANDING_MS + 1_000)
          till().settle()
          const { row } = await drive(id)
          expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
          expect(calls('moveRows')).toBe(2)
          expect(await alertsOf(id)).toEqual(CHECK_ONLY)
        })
      })
    })

    describe('the move onto the payment table: "nothing moved" needs the POS’s no, or a sight of the items', () => {
      /** The guests' table gone from the POS's floor while `act` runs. */
      async function withoutItsPlace(act: () => Promise<void>) {
        const [place] = await query<{ id: string; state: string }>(
          'select id, state from restro.places where table_id = $1',
          [tableId],
        )
        await query(`update restro.places set state = 'deleted' where id = $1`, [place?.id])
        try {
          await act()
        } finally {
          await query('update restro.places set state = $2 where id = $1', [
            place?.id,
            place?.state,
          ])
        }
      }
      const released = (id: string) =>
        expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
          expect.objectContaining({ status: 'released' }),
        ])
      /** Ended with the items on neither table: the hold let go, and the team told. */
      async function strandedAndTold(id: string) {
        expect(await stored(id)).toMatchObject({ state: 'stranded' })
        expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
        released(id)
      }
      /** Ended with nothing moved: the hold let go, and nobody asked about the items. */
      async function free(id: string, alerts: string[] = []) {
        expect(await stored(id)).toMatchObject({ state: 'released' })
        expect(await alertsOf(id)).toEqual(alerts)
        released(id)
      }

      it.each([
        ['another bill on the payment table', ['2003']],
        ['the payment table empty', []],
      ])(
        'no answer, landed late, its bill taken to a third table, %s: stranded',
        async (_, beside) => {
          const id = await held(1)
          await movedWithNoAnswer(id, 'landsLate')
          const table = PAYMENT_TABLES.find((one) => rowsOn(one).length > 0) ?? ''
          parkedElsewhere()
          for (const article of beside) sim.host.engine.waiter.addRound(table, [{ article }])
          await drive(id)
          expect(rowsOn(POS_TABLE)).toEqual(['2001'])
          expect(calls('moveRows')).toBe(1)
          await strandedAndTold(id)
        },
      )

      it('no answer and never landed, a waiter’s bill on the payment table: free, no alert about items', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        for (const table of PAYMENT_TABLES)
          sim.host.engine.waiter.addRound(table, [{ article: '2003' }])
        await drive(id)
        expect(calls('moveRows')).toBe(1)
        // The one alert is about the bill on the payment table.
        await free(id, ['payment_check_failed:calls.see'])
      })

      it('no answer and never landed, the items still there: sent again and paid, no alert', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        const { row } = await drive(id)
        expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(calls('moveRows')).toBe(2)
        expect(await alertsOf(id)).toEqual([])
      })

      it('sent again and refused, the items still there: free, no alert about items', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
        await drive(id)
        expect(await steps(id)).toContain('isolateLines:refused:bill_locked')
        await free(id)
      })

      it('sent again and refused, the items taken away under it: stranded', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        let taken = false
        alsoBefore((method) => {
          if (method !== 'isolateLines' || taken) return
          taken = true
          const till = sim.host.engine
          for (const bill of till.state.bills.filter(
            (one) => one.table === POS_TABLE && one.state === 'open',
          )) {
            const row = bill.rows.find((one) => one.article === '2002')
            if (row !== undefined) till.waiter.moveLines(bill.id, [{ row: row.id }], '30002')
          }
        })
        await drive(id)
        expect(taken).toBe(true)
        expect(
          (await steps(id)).filter((one) => one.startsWith('isolateLines:refused')),
        ).toHaveLength(1)
        await strandedAndTold(id)
      })

      it('refused plainly: free, with no reading of the guests’ table after it', async () => {
        const id = await held(1)
        fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
        const seen: string[] = []
        alsoBefore((method, args) => {
          const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
          if (method === 'isolateLines') seen.push(method)
          if (method === 'readTable')
            seen.push(PAYMENT_TABLES.includes(table) ? 'payment' : 'guests')
        })
        await drive(id)
        expect(seen.slice(seen.lastIndexOf('isolateLines') + 1)).not.toContain('guests')
        await free(id)
      })

      it('refused plainly, the worker stopped before it said so, the items then taken away: free', async () => {
        const id = await held(1)
        fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
        await killAfter(id, 'isolateLines', 'refused')
        const till = sim.host.engine
        const bill = till.state.bills.find((one) => one.table === POS_TABLE && one.state === 'open')
        const row = bill?.rows.find((one) => one.article === '2002')
        till.waiter.moveLines(bill?.id ?? '', [{ row: row?.id ?? '' }], '30002')
        // The POS said no to the only move: Restro moved nothing, so the items are the till's own.
        await drive(id)
        await free(id)
      })

      it('moved, the guests’ table then gone from the floor: stranded, and it ends', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await withoutItsPlace(async () => {
          await drive(id, 3)
          await strandedAndTold(id)
        })
      })

      it('no answer, the guests’ table then gone from the floor: stranded, and it ends', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        await withoutItsPlace(async () => {
          await drive(id, 3)
          await strandedAndTold(id)
        })
      })

      it('refused plainly, the guests’ table then gone from the floor: free', async () => {
        const id = await held(1)
        fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
        await killAfter(id, 'isolateLines', 'refused')
        await withoutItsPlace(async () => {
          await drive(id, 3)
          await free(id)
        })
      })
    })
  })

  it('releases the hold after a failed check, past a server error, with a new key', async () => {
    const id = await held(1)
    slipSentOrderOntoPaymentTable()
    engine.fault('release', { kind: 'server_error' })
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
    expect(await steps(id)).toContain('release:unknown:not_landed')
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
  })

  it('stops before the close when the hold is gone at the provider', async () => {
    const id = await held(1)
    const paymentRef = providerRef((await stored(id))?.provider_payment_ref ?? '')
    let done = false
    beforeCall = (method) => {
      if (method !== 'readIsolated' || done) return
      done = true
      // Cancelled at the provider (or run out) while its lines sat on the payment table.
      engine.release({
        accountRef: providerRef(accountRef),
        paymentRef,
        idempotencyKey: `${id}:outside`,
      })
    }
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'check_failed', settled: true })
    expect(await steps(id)).not.toContain('payAndClose:attempting')
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    expect(paymentTablesEmpty()).toBe(true)
  })

  it('strands lines the POS would not move back, and tells staff', async () => {
    const id = await held(1)
    slipSentOrderOntoPaymentTable()
    // A waiter keeps the bill: tried again for the read-back window, then stranded.
    fault({ on: 'moveRows', from: 2, times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'stranded', reason: 'stranded' })
    expect(calls('moveRows')).toBeGreaterThan(2)
    expect(await alertsOf(id)).toEqual([
      'payment_check_failed:calls.see',
      'payment_stranded:calls.see',
    ])
    // The payment table keeps the lines, and stays the payment's until staff clear it.
    expect(row?.payment_table_id).not.toBeNull()
    expect(paymentTablesEmpty()).toBe(false)
    expect(await heldLocks()).toEqual([id])
  })

  it('lowers the amount for a line voided after the move, and captures that', async () => {
    const id = await held('all')
    let done = false
    beforeCall = (method, args) => {
      if (method !== 'readIsolated' || done) return
      done = true
      const isolated = args[1] as { ref: { pos: string } }
      const bill = sim.host.engine.state.bills.find((b) => b.id === isolated.ref.pos)
      const row = bill?.rows.find((r) => r.article === '2001')
      if (bill === undefined || row === undefined) throw new Error('no row to void')
      sim.host.engine.waiter.voidLine(bill.id, row.id)
    }
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'captured', amount_minor: '2200', captured_minor: '2200' })
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'captured', amountMinor: 3_250, capturedMinor: 2_200 }),
    ])
  })

  it('a capture the provider refuses before the close: nothing charged, no close, the lines back', async () => {
    const id = await held(1)
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
    const { row } = await drive(id)
    expect(row).toMatchObject({
      state: 'released',
      reason: 'capture_refused',
      payment_table_id: null,
      captured_minor: null,
    })
    expect(await steps(id)).toContain('capture:refused:capture_refused')
    expect((await steps(id)).some((step) => step.startsWith('payAndClose'))).toBe(false)
    expect(calls('closeBill')).toBe(0)
    // Its own reason: the card was refused, the bill did not change; nobody is asked to refund.
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    expect(paymentTablesEmpty()).toBe(true)
  })

  describe('the provider’s own id of each call, on the call’s own record (#1290)', () => {
    const paidWith = () => {
      const naming = namingCalls(provider)
      return { naming, overrides: { providers: new Map([[SIM_PAY_KIND, naming.provider]]) } }
    }

    it('a payment taken: its hold and its capture, and nothing the POS answered', async () => {
      const { naming, overrides } = paidWith()
      const id = (await tryHeld(1, null, overrides)) as string
      await drive(id, 40, overrides)
      expect(await stored(id)).toMatchObject({ state: 'captured' })
      expect(naming.named).toEqual(['createHold:done:req_Call1', 'capture:done:req_Call2'])
      expect(await requestIds(id)).toEqual(naming.named)
    })

    it('a refused capture and the release after it', async () => {
      const { naming, overrides } = paidWith()
      const id = (await tryHeld(1, null, overrides)) as string
      engine.fault('capture', { kind: 'refuse' })
      await drive(id, 40, overrides)
      expect(naming.named.slice(0, 3)).toEqual([
        'createHold:done:req_Call1',
        'capture:refused:req_Call2',
        'release:done:req_Call3',
      ])
      expect(await requestIds(id)).toEqual(naming.named)
    })

    it('a call that got no answer has none', async () => {
      const { naming, overrides } = paidWith()
      const id = (await tryHeld(1, null, overrides)) as string
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1, overrides)
      expect(await steps(id)).toContain('capture:unknown:not_landed')
      expect(naming.named).toEqual(['createHold:done:req_Call1'])
      expect(await requestIds(id)).toEqual(naming.named)
    })
  })

  describe('a capture whose server error the provider keeps under its key, the hold gone', () => {
    const holdOf = (id: string) => engine.paymentsOf(providerRef(accountRef), id as never)[0]
    /** The provider, with `change` done once just before the first capture reaches it. */
    function beforeCapture(change: () => void): Partial<PaymentJobDeps> {
      let done = false
      const wrapped = new Proxy(provider, {
        get(target, name) {
          const value = Reflect.get(target, name, target)
          if (typeof value !== 'function') return value
          if (name !== 'capture') return value.bind(target)
          return async (...args: Parameters<typeof provider.capture>) => {
            if (!done) {
              done = true
              change()
            }
            return provider.capture(...args)
          }
        },
      })
      return { providers: new Map([[SIM_PAY_KIND, wrapped]]) }
    }
    /** The route's end when a capture before the close takes nothing (D202). */
    async function nothingCharged(id: string) {
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
      expect(calls('closeBill')).toBe(0)
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(paymentTablesEmpty()).toBe(true)
    }

    it('ran out before the capture: nothing charged, the lines back, never tried again', async () => {
      const id = await held(1)
      engine.fault('capture', { kind: 'server_error' })
      const before = clock
      const overrides = beforeCapture(() => {
        payClock.advance(engine.switches.holdDays * 24 * 60 * 60 * 1000)
        clock = new Date(Date.parse(holdOf(id)?.captureBefore ?? '') + 1_000)
      })
      try {
        const { row } = await drive(id, 40, overrides)
        expect(row).toMatchObject({
          state: 'released',
          reason: 'capture_refused',
          captured_minor: null,
          settled: true,
        })
      } finally {
        clock = before
      }
      expect(await steps(id)).toContain('capture:unknown:gone')
      await nothingCharged(id)
      expect(holdOf(id)).toMatchObject({ capturedMinor: 0 })
    })

    it('the payment read failed at the provider: nothing charged, the lines back', async () => {
      const id = await held(1)
      engine.fault('capture', { kind: 'server_error' })
      // The provider shows the payment failed once the capture was sent.
      let sent = false
      const failing = new Proxy(provider, {
        get(target, name) {
          const value = Reflect.get(target, name, target)
          if (typeof value !== 'function') return value
          if (name === 'capture') {
            return async (...args: Parameters<typeof provider.capture>) => {
              sent = true
              return provider.capture(...args)
            }
          }
          if (name !== 'readPayment') return value.bind(target)
          return async (...args: Parameters<typeof provider.readPayment>) => {
            const read = await provider.readPayment(...args)
            if (!sent || !read.complete) return read
            return { ...read, value: { ...read.value, status: 'failed' as const, heldMinor: 0 } }
          }
        },
      })
      const { row } = await drive(id, 40, { providers: new Map([[SIM_PAY_KIND, failing]]) })
      expect(row).toMatchObject({
        state: 'released',
        reason: 'capture_refused',
        captured_minor: null,
      })
      expect(await steps(id)).toContain('capture:unknown:gone')
      await nothingCharged(id)
    })

    it('a read that fails part-way concludes nothing: tried again, then ended once it reads', async () => {
      const id = await held(1)
      engine.fault('capture', { kind: 'server_error' })
      const overrides = beforeCapture(() => {
        payClock.advance(engine.switches.holdDays * 24 * 60 * 60 * 1000)
        engine.failReads()
      })
      const { row, retries } = await drive(id, 3, overrides)
      expect(row).toMatchObject({ state: 'checked', captured_minor: null })
      expect(retries).toEqual(Array(3).fill('the capture has an unknown outcome'))
      expect(await steps(id)).not.toContain('capture:unknown:gone')
      expect(calls('closeBill')).toBe(0)
      // The reads come back; the server error stays under the key.
      engine.clearFaults()
      expect((await drive(id)).row).toMatchObject({ state: 'released', reason: 'capture_refused' })
      expect(await steps(id)).toContain('capture:unknown:gone')
      await nothingCharged(id)
    })
  })

  // A capture that landed and never answered has taken the guest's money, so a refusal after it says
  // nothing about the guest until the provider's own reading does (#1290).
  describe('a capture refused after one that went unanswered (#1290)', () => {
    const { asWorker, records } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    const own = () => providerRef(accountRef)
    /** An account the provider does not let Restro into: a capture there is `access_lost`. */
    const closedOff = () => providerRef(`${accountRef}_other`)
    const venueAccountIs = (ref: string) => query(VENUE_ACCOUNT_IS, [ref, demo.venueId])
    const watching = (captures: WatchedCaptures = {}) => {
      const { provider: watched, calls: asked } = watchedProvider(provider, captures)
      return { overrides: { providers: new Map([[SIM_PAY_KIND, watched]]) }, asked }
    }
    const captureSteps = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))

    /** A payment whose capture went out and got no answer, the read after it lost too. */
    async function unanswered(kind: 'land_then_timeout' | 'timeout_before' = 'land_then_timeout') {
      const id = await held(1)
      engine.fault('capture', { kind })
      const { row } = await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
      expect(row).toMatchObject({ state: 'checked', captured_minor: null })
      expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
      engine.clearFaults()
      return id
    }
    /** Nothing says the guest did not pay: the lines are still theirs and nobody is told "refused". */
    async function notCalledRefused(id: string) {
      expect(await stored(id)).toMatchObject({
        state: 'checked',
        captured_minor: null,
        settled: false,
      })
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      expect(paymentTablesEmpty()).toBe(false)
      expect(await states(id)).not.toContain('released')
      expect(await alertsOf(id)).toEqual([])
      expect(calls('closeBill')).toBe(0)
    }
    async function endsPaidOnce(id: string, movedBefore: number) {
      expect(await stored(id)).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(engine.movedMinor(own()) - movedBefore).toBe(2_200)
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      expect(calls('closeBill')).toBe(1)
      expect(await alertsOf(id)).toEqual([])
    }
    const holdStatus = (id: string) =>
      engine.paymentsOf(own(), id as never).map((payment) => payment.status)
    /** The provider drops the hold: it ran out, or was cancelled there. */
    const holdGoes = async (id: string) =>
      engine.release({
        accountRef: own(),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        idempotencyKey: `gone-${id}`,
      })
    /** One run of the worker, with `then` right after it records `step` `outcome`. */
    async function runActing(id: string, step: string, then: () => Promise<unknown>) {
      const acting = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (`${recorded.step}:${recorded.outcome}` === step) await then()
        },
      }
      await preparePayment(acting, target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
    }
    /**
     * The refusal stands: nothing charged, the lines back, and the payment and its alert say what was
     * refused: Restro's access, with the record that the payment is never charged, or the card itself.
     */
    async function endsRefused(id: string, movedBefore: number, reason = 'access_refused') {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason,
        captured_minor: null,
        payment_table_id: null,
      })
      expect(engine.movedMinor(own())).toBe(movedBefore)
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      const ofAccess = reason === 'access_refused'
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
      const [raised] = await query<{ reason: string | null }>(
        `select details->>'reason' as reason from restro.alerts where subject_id = $1`,
        [id],
      )
      expect(raised?.reason).toBe(ofAccess ? 'access_refused' : null)
      expect(await records(id)).toBe(ofAccess ? 1 : 0)
      expect(holdStatus(id)).toEqual(['released'])
      expect(calls('closeBill')).toBe(0)
    }

    it.each([
      ['access_lost', () => closedOff()],
      [
        'not_found',
        () => {
          const next = engine.addAccount()
          engine.finishConnecting(next)
          return next
        },
      ],
    ] as const)(
      'landed, then refused %s with no reading: not refused, however often, then paid once it reads',
      async (code, account) => {
        const moved = engine.movedMinor(own())
        const id = await unanswered()
        await venueAccountIs(account().provider)
        try {
          const retries: unknown[] = []
          for (let time = 0; time < 3; time += 1) {
            if (time > 0) await pass(id, CAPTURE_AGAIN_MS)
            retries.push(...(await drive(id, 1, {}, CAPTURE_AGAIN_MS)).retries)
            // A refused access stops paying, and nothing is asked again until that lifts.
            await watch.fresh()
          }
          await notCalledRefused(id)
          expect(retries).toHaveLength(3)
          expect((await captureSteps(id)).filter((step) => step.includes('refused'))).toEqual(
            Array(3).fill(`capture:refused:${code}`),
          )
        } finally {
          await venueAccountIs(accountRef)
        }
        await drive(id)
        await endsPaidOnce(id, moved)
      },
    )

    it('no reading for ten minutes: Restro’s team is told the payment is stuck', async () => {
      const id = await unanswered()
      await venueAccountIs(closedOff().provider)
      try {
        await drive(id, 2)
        await notCalledRefused(id)
        await withOwnerClient(db.ownerUrl, async (client) => {
          await client.query('begin')
          await client.query('set local session_replication_role = replica')
          await client.query(
            `update restro.payments set updated_at = updated_at - make_interval(secs => $2) where id = $1`,
            [id, PAYMENT_STUCK_MS / 1_000],
          )
          await client.query('commit')
        })
        await pass(id, PAYMENT_STUCK_MS)
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        expect(await alertsOf(id)).toEqual(['payment_stuck:null'])
        expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      } finally {
        await venueAccountIs(accountRef)
      }
    })

    it('the reading after the refusal says captured: paid, with what the provider took', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered()
      const { overrides, asked } = watching({ at: closedOff() })
      await drive(id, 1, overrides)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      expect(await captureSteps(id)).toContain('capture:refused:access_lost')
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('answered "already captured" with no reading, then refused: read back first, not refused', async () => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      // The money is taken under a key this capture does not carry.
      const taken = watching({
        before: (paymentRef) => {
          engine.capture({
            accountRef: own(),
            paymentRef: providerRef(paymentRef),
            amountMinor: 2_200,
            idempotencyKey: `earlier-${id}`,
          })
          engine.failReads()
        },
      })
      await drive(id, 1, taken.overrides)
      expect(await captureSteps(id)).toEqual([
        'capture:attempting',
        'capture:refused:already_captured',
      ])
      const { overrides, asked } = watching({ at: closedOff() })
      await drive(id, 1, overrides)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      expect((await captureSteps(id)).at(-1)).toBe('capture:refused:access_lost')
      await notCalledRefused(id)
      engine.clearFaults()
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    // Held at the time says nothing of a call still on its way: it could land after "not charged".
    it('refused for access while the hold still stands: it waits, and is paid once access is back', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      const { overrides, asked } = watching({ at: closedOff() })
      const { retries } = await drive(id, 3, overrides, CAPTURE_AGAIN_MS)
      expect(asked).toEqual(Array(3).fill(['capture', 'readPayment']).flat())
      expect(retries).toHaveLength(3)
      await notCalledRefused(id)
      expect(await records(id)).toBe(0)
      expect(holdStatus(id)).toEqual(['held'])
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('refused for access at its own account: asked again under a new key, so it is paid', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      // The provider keeps this answer under the key it was asked with.
      engine.fault('capture', { kind: 'refuse', code: 'account_restricted' })
      const { retries } = await drive(id, 1)
      expect(retries).toHaveLength(1)
      await notCalledRefused(id)
      expect((await captureSteps(id)).slice(-2)).toEqual([
        'capture:refused:account_restricted',
        'capture:unknown:not_landed',
      ])
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('refused for access while it waits, and the first attempt lands late: paid once', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      const { overrides } = watching({ at: closedOff() })
      await drive(id, 2, overrides)
      await notCalledRefused(id)
      await engine.capture({
        accountRef: own(),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        amountMinor: 2_200,
        idempotencyKey: `${id}:capture`,
      })
      await drive(id, 40, overrides)
      await endsPaidOnce(id, moved)
    })

    it('refused for access and the hold is gone: never charged, on the record, and it says why', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      const { overrides, asked } = watching({ at: closedOff() })
      await drive(id, 2, overrides)
      await notCalledRefused(id)
      await holdGoes(id)
      asked.length = 0
      await drive(id, 40, overrides)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      expect((await captureSteps(id)).at(-1)).toBe('capture:unknown:gone')
      await endsRefused(id, moved)
    })

    describe('refused by the card itself', () => {
      it('the hold still stands: let go at the provider first, then the refusal stands', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        engine.fault('capture', { kind: 'refuse' })
        const { overrides, asked } = watching()
        // The first of them: the payment's own release, once its lines are back, is another.
        let atRelease: unknown
        await runActing(id, 'release:done', async () => {
          atRelease ??= { row: await stored(id), hold: holdStatus(id), alerts: await alertsOf(id) }
        })
        expect(atRelease).toMatchObject({
          row: { state: 'checked', captured_minor: null },
          hold: ['released'],
          alerts: [],
        })
        await drive(id, 40, overrides)
        expect(asked).not.toContain('capture')
        await endsRefused(id, moved, 'capture_refused')
      })

      it('the release lands and does not answer: read as released, the refusal stands', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        engine.fault('capture', { kind: 'refuse' })
        engine.fault('release', { kind: 'land_then_timeout' })
        const { retries } = await drive(id)
        // The reading is enough: core takes it, and no other run is needed.
        expect(retries).toEqual([])
        expect(await steps(id)).toContain('release:unknown:landed')
        await endsRefused(id, moved, 'capture_refused')
      })

      it('the release does not land: nothing is called refused, and it runs again', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        engine.fault('capture', { kind: 'refuse' })
        engine.fault('release', { kind: 'timeout_before' })
        const { retries } = await drive(id, 1)
        expect(retries).toHaveLength(1)
        expect((await steps(id)).slice(-2)).toEqual([
          'release:attempting',
          'release:unknown:not_landed',
        ])
        await notCalledRefused(id)
        // The card is refused again: the hold is asked for again, under a new key, and goes.
        engine.fault('capture', { kind: 'refuse' })
        await drive(id)
        await endsRefused(id, moved, 'capture_refused')
      })

      it('the release does not land and the next capture does: paid once', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        engine.fault('capture', { kind: 'refuse' })
        engine.fault('release', { kind: 'timeout_before' })
        await drive(id, 1)
        await notCalledRefused(id)
        await drive(id)
        await endsPaidOnce(id, moved)
      })

      it('the release is refused: it waits for the hold to go, and asks for no second release', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        for (let run = 0; run < 2; run += 1) {
          engine.fault('capture', { kind: 'refuse' })
          if (run === 0) engine.fault('release', { kind: 'refuse', code: 'not_supported' })
          const { retries } = await drive(id, 1)
          expect(retries).toHaveLength(1)
          await notCalledRefused(id)
          expect(holdStatus(id)).toEqual(['held'])
        }
        const releases = (await steps(id)).filter((step) => step.startsWith('release:'))
        expect(releases).toHaveLength(2)
        expect(releases[0]).toBe('release:attempting')
        expect(releases[1]).toMatch(/^release:refused:/)
        await holdGoes(id)
        engine.fault('capture', { kind: 'refuse' })
        await drive(id)
        await endsRefused(id, moved, 'capture_refused')
      })

      it('the release finds the money taken: recorded as paid, once', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        engine.fault('capture', { kind: 'refuse' })
        await runActing(id, 'release:attempting', async () =>
          engine.capture({
            accountRef: own(),
            paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
            amountMinor: 2_200,
            idempotencyKey: `late-${id}`,
          }),
        )
        expect(await steps(id)).toContain('release:refused:already_captured')
        // Recorded from the reading after the release, by the same run.
        expect(await stored(id)).toMatchObject({ captured_minor: '2200' })
        expect(await states(id)).not.toContain('released')
        await drive(id)
        await endsPaidOnce(id, moved)
      })

      it('the hold is gone: the refusal stands, with no release before it', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        await holdGoes(id)
        engine.fault('capture', { kind: 'refuse' })
        await runActing(id, 'capture:unknown', async () => {
          expect(await steps(id)).not.toContain('release:attempting')
        })
        expect(await captureSteps(id)).toContain('capture:unknown:gone')
        await drive(id)
        await endsRefused(id, moved, 'capture_refused')
      })
    })

    describe('while the provider refuses Restro’s access', () => {
      const MINUTE = 60_000
      const releases = async (id: string) =>
        (await steps(id)).filter((step) => step.startsWith('release:'))
      /** The keys the releases went out with, in order. */
      const releaseKeys = async (id: string) =>
        (
          await query<{ key: string }>(
            `select idempotency_key as key from restro.payment_steps
              where payment_id = $1 and step = 'release' and outcome = 'attempting' order by seq`,
            [id],
          )
        ).map((row) => row.key)
      const teamAlerts = (id: string) =>
        query<{ kind: string; audience: string; details: Record<string, unknown> }>(
          `select kind, audience, details from restro.alerts where subject_id = $1 order by id`,
          [id],
        )
      /** One run in which the card is refused, and its release answered so. */
      async function cardRefused(
        id: string,
        release: 'access_lost' | 'account_restricted' | 'not_supported' | null,
      ) {
        await pass(id, MINUTE)
        engine.fault('capture', { kind: 'refuse' })
        if (release !== null) engine.fault('release', { kind: 'refuse', code: release })
        return drive(id, 1)
      }

      it('a release refused for access is asked again, each time under a new key, until the hold goes', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        for (const [run, code] of (['access_lost', 'account_restricted'] as const).entries()) {
          expect((await cardRefused(id, code)).retries).toHaveLength(1)
          await notCalledRefused(id)
          expect(holdStatus(id)).toEqual(['held'])
          expect(await releaseKeys(id)).toHaveLength(run + 1)
        }
        await cardRefused(id, null)
        // The third let the hold go. The payment's own release, once its lines are back, repeats
        // that key: nothing is left to let go.
        const [first, second, third, ...after] = await releaseKeys(id)
        expect(new Set([first, second, third]).size).toBe(3)
        expect(after).toEqual([third])
        expect(holdStatus(id)).toEqual(['released'])
        await drive(id)
        await endsRefused(id, moved, 'capture_refused')
      })

      it('a release the provider refused for the card is asked again after a refusal of access', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        await cardRefused(id, 'not_supported')
        // Refused for the card alone: not asked again.
        await cardRefused(id, null)
        expect(await releases(id)).toEqual(['release:attempting', 'release:refused:not_supported'])
        await pass(id, MINUTE)
        await drive(id, 1, watching({ at: closedOff() }).overrides)
        await notCalledRefused(id)
        await cardRefused(id, null)
        await drive(id)
        await endsRefused(id, moved, 'capture_refused')
      })

      it('a phone left open sends no capture every few seconds', async () => {
        const moved = engine.movedMinor(own())
        const id = await unanswered('timeout_before')
        const { overrides, asked } = watching({ at: closedOff() })
        const captures = () => asked.filter((name) => name === 'capture')
        // A run every five seconds, as the phone's own polls queue them.
        const { retries } = await drive(id, 6, overrides)
        expect(captures()).toHaveLength(1)
        expect(retries).toHaveLength(6)
        await notCalledRefused(id)
        await pass(id, MINUTE)
        await drive(id, 1, overrides)
        expect(captures()).toHaveLength(2)
        await pass(id, MINUTE)
        await drive(id)
        await endsPaidOnce(id, moved)
      })

      it('tells Restro’s team once when a card has waited 30 minutes', async () => {
        const id = await unanswered('timeout_before')
        const { overrides } = watching({ at: closedOff() })
        // Unanswered for an hour before the first refusal: the half hour counts from the refusal.
        await pass(id, 60 * MINUTE)
        await drive(id, 1, overrides)
        await pass(id, 29 * MINUTE)
        await drive(id, 1, overrides)
        expect(await teamAlerts(id)).toEqual([])
        for (let run = 0; run < 2; run += 1) {
          await pass(id, 2 * MINUTE)
          await drive(id, 1, overrides)
        }
        expect(await teamAlerts(id)).toEqual([
          {
            kind: 'payment_access_waiting',
            audience: 'restro',
            details: expect.objectContaining({
              paymentId: id,
              providerKind: SIM_PAY_KIND,
              step: 'capture',
            }),
          },
        ])
        expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      })

      it('a wait that ended and starts again counts anew', async () => {
        const id = await unanswered('timeout_before')
        const { overrides } = watching({ at: closedOff() })
        await drive(id, 1, overrides)
        await pass(id, 20 * MINUTE)
        // Access is back: this capture is answered, and refused for the card itself.
        await cardRefused(id, 'not_supported')
        await pass(id, 20 * MINUTE)
        await drive(id, 1, overrides)
        expect(await teamAlerts(id)).toEqual([])
        await pass(id, 31 * MINUTE)
        await drive(id, 1, overrides)
        expect(await teamAlerts(id)).toMatchObject([{ kind: 'payment_access_waiting' }])
      })

      it('tells Restro’s team once when a release has waited 30 minutes', async () => {
        const id = await unanswered('timeout_before')
        await cardRefused(id, 'access_lost')
        expect(await teamAlerts(id)).toEqual([])
        await pass(id, 30 * MINUTE)
        await cardRefused(id, 'access_lost')
        await cardRefused(id, 'access_lost')
        expect(await teamAlerts(id)).toMatchObject([
          {
            kind: 'payment_access_waiting',
            audience: 'restro',
            details: { paymentId: id, providerKind: SIM_PAY_KIND, step: 'release' },
          },
        ])
      })
    })

    it('answered "already captured" and the hold is gone: the refusal stands, on the record', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      await holdGoes(id)
      engine.fault('capture', { kind: 'refuse', code: 'already_captured' })
      await drive(id)
      expect((await captureSteps(id)).slice(-3)).toEqual([
        'capture:attempting',
        'capture:refused:already_captured',
        'capture:unknown:gone',
      ])
      await endsRefused(id, moved, 'capture_refused')
    })

    it('core takes no refusal while an attempt has no answer, whoever says so', async () => {
      const id = await unanswered('timeout_before')
      const refused = {
        type: 'payment.captured',
        paymentId: id,
        outcome: 'refused',
        capturedMinor: null,
        code: 'capture_refused',
      } as const
      expect(await asWorker(refused)).toMatchObject({
        status: 'refused',
        code: 'capture_unanswered',
      })
      await notCalledRefused(id)
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
    })

    it('core counts a release of the hold as an answer only once it landed', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      const say = (outcome: string, answer: string) =>
        asWorker({
          type: 'payment.step',
          paymentId: id,
          holdId: null,
          step: 'release',
          outcome,
          answer,
          idempotencyKey: `${id}-said`,
        } as Parameters<typeof asWorker>[0])
      const refuse = () =>
        asWorker({
          type: 'payment.captured',
          paymentId: id,
          outcome: 'refused',
          capturedMinor: null,
          code: 'capture_refused',
        } as const)
      for (const [outcome, answer] of [
        ['unknown', 'not_landed'],
        ['unknown', 'unknown'],
        ['refused', 'capture_refused'],
      ] as const) {
        await say(outcome, answer)
        expect(await refuse()).toMatchObject({ status: 'refused', code: 'capture_unanswered' })
      }
      await notCalledRefused(id)
      await say('unknown', 'landed')
      expect(await refuse()).toMatchObject({ status: 'accepted' })
      await drive(id)
      await endsRefused(id, moved, 'capture_refused')
    })

    it('the worker dies once the hold is recorded as gone: the next run records it no second time', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      await holdGoes(id)
      engine.fault('capture', { kind: 'refuse' })
      await killAfter(id, 'capture', 'unknown')
      expect(await stored(id)).toMatchObject({ state: 'checked' })
      engine.fault('capture', { kind: 'refuse' })
      await drive(id)
      const said = await captureSteps(id)
      expect(said.filter((step) => step === 'capture:refused:capture_refused')).toHaveLength(2)
      expect(said.filter((step) => step === 'capture:unknown:gone')).toHaveLength(1)
      await endsRefused(id, moved, 'capture_refused')
    })

    it('two refusals in a row after it: the second is read back too', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered()
      const { overrides } = watching({ at: closedOff() })
      engine.failReads()
      await drive(id, 1, overrides)
      await notCalledRefused(id)
      engine.clearFaults()
      await pass(id, CAPTURE_AGAIN_MS)
      await drive(id, 1, overrides)
      expect((await captureSteps(id)).slice(2)).toEqual([
        'capture:attempting',
        'capture:refused:access_lost',
        'capture:attempting',
        'capture:refused:access_lost',
      ])
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('read as still held at the time (`not_landed`), then refused with no reading: not refused', async () => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:not_landed'])
      await venueAccountIs(closedOff().provider)
      try {
        await drive(id, 2)
        await notCalledRefused(id)
      } finally {
        await venueAccountIs(accountRef)
        // The refused access stopped paying: while it stands the held card would be let go.
        await watch.fresh()
      }
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('the worker died with the capture sent, then refused with no reading: not refused', async () => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      await killAfter(id, 'capture', 'attempting')
      // The call the dead worker made landed: the provider took the money.
      await engine.capture({
        accountRef: own(),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        amountMinor: 2_200,
        idempotencyKey: `${id}:capture`,
      })
      await venueAccountIs(closedOff().provider)
      try {
        await drive(id, 2)
        await notCalledRefused(id)
      } finally {
        await venueAccountIs(accountRef)
      }
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('the worker died with the money taken and only its step recorded, then refused: not refused', async () => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      await killAfter(id, 'capture', 'done')
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      await venueAccountIs(closedOff().provider)
      try {
        await drive(id, 2)
        await notCalledRefused(id)
      } finally {
        await venueAccountIs(accountRef)
      }
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('a refusal with every attempt before it answered: as before, with no reading', async () => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      engine.fault('capture', { kind: 'refuse' })
      const { overrides, asked } = watching()
      await drive(id, 40, overrides)
      expect(await captureSteps(id)).toEqual([
        'capture:attempting',
        'capture:refused:capture_refused',
      ])
      expect(asked).toEqual(['capture', 'release'])
      await endsRefused(id, moved, 'capture_refused')
    })
  })

  it('waits while a send holds the real table’s turn, then moves the lines', async () => {
    const id = await held(1)
    await query(
      `insert into restro.locks (tenant_id, venue_id, scope, key, holder, fence, taken_at, deadline,
         source, actor, job_id)
       values ($1, $2, 'order_slot', $3, 'so_test', 1, now(), now() + interval '1 minute',
         'restro', 'system', 'test')
       on conflict (tenant_id, scope, key) do update
         set holder = 'so_test', deadline = now() + interval '1 minute'`,
      [tenantId, demo.venueId, tableId],
    )
    expect(await preparePayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'queued' })
    expect(await stored(id)).toMatchObject({ state: 'queued' })
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    expect(sent).toContainEqual(
      expect.objectContaining({
        name: 'payment-prepare',
        options: expect.objectContaining({ startAfter: 2 }),
      }),
    )
    await query(
      `update restro.locks set holder = null, deadline = null
        where venue_id = $1 and scope = 'order_slot' and key = $2`,
      [demo.venueId, tableId],
    )
    expect((await drive(id)).row).toMatchObject({ state: 'captured' })
  })

  describe('two runs of one payment at once (a job pg-boss ran again while its first went on)', () => {
    it('from the hold: the lines move once, the bill closes once, captured', async () => {
      const id = await held(1)
      // One worker's two runs share its budgets at the POS.
      const shared = deps()
      await Promise.allSettled([
        preparePayment(env(), target(id), shared),
        preparePayment(env(), target(id), shared),
      ])
      const { row } = await drive(id)
      expect(row).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(calls('moveRows')).toBe(1)
      expect(calls('closeBill')).toBe(1)
      expect(await alertsOf(id)).toEqual([])
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
    })

    it('while the first is inside the close: the second waits, and the close is proven', async () => {
      const id = await held(1)
      let second: PaymentRunOutcome | null = null
      beforeCall = async (method) => {
        if (method !== 'payAndClose' || second !== null) return
        second = await preparePayment(env(), target(id), deps())
      }
      // A close slow enough for the second run to look while it is out.
      const { row } = await drive(id, 40, { timings: { ...TIMINGS, writeTimeoutMs: 10_000 } })
      expect(second).toEqual({ kind: 'at', state: 'checked' })
      expect(row).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(calls('closeBill')).toBe(1)
      expect(await alertsOf(id)).toEqual([])
    })
  })

  describe('a worker killed after a recorded step (the recovery alone finishes it)', () => {
    // `payAndClose done` is recorded with the state in one transaction, so a worker killed after
    // it finds the payment `closed` already; the recorded close without its state is below (F4).
    it.each([
      ['isolateLines', 'attempting'],
      ['isolateLines', 'done'],
      ['payAndClose', 'attempting'],
      ['payAndClose', 'done'],
      ['capture', 'attempting'],
      ['capture', 'done'],
    ])('after %s %s: captured, released or unconfirmed', async (step, outcome) => {
      const id = await held(1)
      await killAfter(id, step, outcome)
      await recoverAfterDowntime(id)
      const { row } = await drive(id)
      expect(['captured', 'released', 'unconfirmed']).toContain(row?.state)
      // Each write was sent at most once more than it was attempted, and the bill closed once.
      expect(calls('closeBill')).toBeLessThanOrEqual(1)
      if (row?.state === 'captured') {
        expect(row).toMatchObject({ captured_minor: '2200', payment_table_id: null })
        expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      }
      if (row?.state === 'unconfirmed') {
        // A close that was never sent: the manager is asked, never a release on its own.
        expect(row.reason).toBe('close_unknown')
        expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
          expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
        ])
      }
      // Only the close, killed before it was sent, may leave the manager a question.
      if (!(step === 'payAndClose' && outcome === 'attempting')) {
        expect(row?.state).toBe('captured')
      }
    })

    it.each(['attempting', 'done'])(
      'after undoIsolate %s: released, the lines back, the hold released',
      async (outcome) => {
        const id = await held(1)
        // The bill changes at the last check: the route puts the lines back.
        slipSentOrderOntoPaymentTable()
        await killAfter(id, 'undoIsolate', outcome)
        await recoverAfterDowntime(id)
        const { row } = await drive(id)
        expect(row).toMatchObject({
          state: 'released',
          reason: 'check_failed',
          payment_table_id: null,
        })
        expect(calls('closeBill')).toBe(0)
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2001', '2002'])
        expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
          expect.objectContaining({ status: 'released' }),
        ])
      },
    )

    // A payment in flight when D202 shipped: the worker before it sent the close after the last
    // check and before any capture (D127's order), and the close never landed. It ends as it did
    // before D202: unconfirmed with the hold kept, asked "Receipt printed" or "No receipt", and
    // "No receipt" puts the lines back and releases the hold.
    it('a close sent before the capture (in flight at D202), then "No receipt": the lines back, released', async () => {
      const id = await closedBeforeD202()
      // Nothing was taken: the old question, never "Paid by card", and no capture sent.
      expect(
        await query<{ question: string | null }>(
          `select details->>'question' as question from restro.alerts where subject_id = $1`,
          [id],
        ),
      ).toEqual([{ question: null }])
      expect(await steps(id)).not.toContain('capture:attempting')
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
      expect(await answer(id, 'close_on_till')).toMatchObject({ status: 'refused' })
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'released', reason: 'no_receipt', payment_table_id: null })
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(paymentTablesEmpty()).toBe(true)
      expect(calls('closeBill')).toBe(0)
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
    })

    it('"No receipt" after a move back with no lines recorded: not back, and no move sent (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      // An earlier move back whose lines could not be recorded (too many, say): what it took is
      // unknown, so nothing proves the lines back.
      await query(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, idempotency_key, source, actor, job_id)
         values ($1, $2, $3, 'undoIsolate', 'attempting', $4, 'worker', 'system', 'test-seed')`,
        [tenantId, demo.venueId, id, `${id}-undo`],
      )
      await pass(id, TIMINGS.readBackWindowMs)
      const moves = calls('moveRows')
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'lines_not_back' })
      expect(calls('moveRows')).toBe(moves)
      expect(paymentTablesEmpty()).toBe(false)
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
    })

    it('"No receipt", the move back landing after its run: the recorded lines prove it back (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      const moves = calls('moveRows')
      fault({ on: 'moveRows', fault: { kind: 'landsLate' } })
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      // The move back's answer is late: still on the payment table, read back on a later run.
      expect((await drive(id, 1)).row).toMatchObject({ state: 'unconfirmed', reason: 'no_receipt' })
      expect(paymentTablesEmpty()).toBe(false)
      const [recorded] = await query<{ lines: unknown }>(
        `select lines from restro.payment_steps
          where payment_id = $1 and step = 'undoIsolate' and outcome = 'attempting'`,
        [id],
      )
      expect(recorded?.lines).toEqual([
        { pos: expect.any(String), quantity: '2', amountMinor: 2200 },
      ])
      // It lands; the next run finds the payment table empty and the recorded line on the table.
      await pass(id, LATE_LANDING_MS + 1_000)
      sim.host.engine.settle()
      expect(paymentTablesEmpty()).toBe(true)
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'released', reason: 'no_receipt', payment_table_id: null })
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(calls('moveRows')).toBe(moves + 1)
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
    })

    it('the close, landing after the read-back window, then "No receipt": the hold stays (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      // The manager looks before the close lands: no receipt yet.
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      // The close lands before the worker puts the lines back: the payment table reads empty.
      landTheOldClose()
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'lines_not_back' })
      expect(row?.payment_table_id).not.toBeNull()
      expect(await alertsOf(id)).toEqual([
        'payment_lines_not_back:payments.todo_see',
        'payment_unconfirmed:payments.todo_see',
      ])
      expect(await steps(id)).not.toContain('release:attempting')
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      // A late "Receipt printed" to the first question is refused: it was answered.
      expect(await answer(id, 'receipt_printed')).toMatchObject({
        status: 'refused',
        code: 'payment_answered',
      })
      // Asked again, the manager finds the receipt: captured.
      expect(await answer(id, 'receipt_printed', 'lines_not_back')).toMatchObject({
        status: 'accepted',
      })
      expect((await drive(id)).row).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(calls('closeBill')).toBe(0)
    })

    it('"No receipt", and the close lands as the lines go back (bill_closed): the hold stays (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      // The close lands right after the worker read the payment table, before its move back.
      beforeCall = (method) => {
        if (method === 'undoIsolate') landTheOldClose()
      }
      const { row } = await drive(id)
      expect(await steps(id)).toContain('undoIsolate:refused:bill_closed')
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'lines_not_back' })
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
    })

    it('"No receipt" and lines the POS would not move back: the hold stays until asked again (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      const isolating = calls('moveRows')
      fault({ on: 'moveRows', times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
      const first = await drive(id)
      expect(first.row).toMatchObject({ state: 'unconfirmed', reason: 'lines_not_back' })
      expect(calls('moveRows')).toBeGreaterThan(isolating + 1)
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
      expect(await alertsOf(id)).toEqual([
        'payment_lines_not_back:payments.todo_see',
        'payment_unconfirmed:payments.todo_see',
      ])
      // A late "No receipt" to the first question (a second manager, a retry, an old push) is not
      // the second answer: nothing changes, the hold stays.
      const moves = calls('moveRows')
      expect(await answer(id, 'no_receipt')).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'lines_not_back' })
      expect((await drive(id)).row).toMatchObject({
        state: 'unconfirmed',
        reason: 'lines_not_back',
      })
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'held' }),
      ])
      // The manager checks the till again, the items missing from the table: released, stranded.
      expect(await answer(id, 'no_receipt', 'lines_not_back')).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      expect(await answer(id, 'no_receipt', 'lines_not_back')).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      expect(await answer(id, 'receipt_printed', 'lines_not_back')).toMatchObject({
        status: 'refused',
        code: 'payment_answered',
      })
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'stranded', reason: 'stranded', settled: true })
      // No move back is tried again: the manager saw the items missing.
      expect(calls('moveRows')).toBe(moves)
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
    })

    // Hot spot 5 (B14c): the hardest kill, the POS closed the bill and the worker died before any
    // answer was written, so only `attempting` is on record. The close is never sent again, a
    // manager is asked only after the read-back window, nothing is released meanwhile, and
    // "Receipt printed" captures what the close took.
    it('after the close landed, with only attempting recorded: asked, never closed twice', async () => {
      const id = await held(1)
      let call: { readonly context: unknown; readonly isolated: unknown } | null = null
      beforeCall = (method, args) => {
        if (method === 'readIsolated') call = { context: args[0], isolated: args[1] }
      }
      await killAfter(id, 'payAndClose', 'attempting')
      beforeCall = () => {}
      if (call === null) throw new Error('the isolated bill was never read')
      const { context, isolated } = call as { context: never; isolated: never }
      // What the dead worker's call did: the POS closed the bill with its card payment.
      const integrations = await query<{ kind: string; host: string; config: unknown }>(
        'select kind, host, config from restro.integrations where id = $1',
        [demo.integrationId],
      )
      const connector = connectorFor(integrations[0] as never, policy)
      simClock.advance(1_100)
      const landed = await connector.payAndClose(context, {
        isolated,
        amountMinor: 2_200,
        tipMinor: 0,
        paymentType: null,
        ref: `${id}-close`,
      })
      expect(landed.kind).toBe('done')
      expect(calls('closeBill')).toBe(1)

      await recoverAfterDowntime(id)
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      expect(calls('closeBill')).toBe(1)
      // D202: the capture came before the close; nothing is taken twice, nothing refunded.
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])

      expect((await answer(id, 'receipt_printed')).status).toBe('accepted')
      const after = await drive(id)
      expect(after.row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('closeBill')).toBe(1)
    })

    /** A close answer recorded without its state (F4): the run died between them. */
    const recordClose = (id: string, outcome: 'done' | 'refused', answer: string) =>
      withOwnerClient(db.ownerUrl, async (client) => {
        await client.query(
          `insert into restro.payment_steps
             (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
              source, actor, job_id)
           values ($1, $2, $3, 'payAndClose', $4, $5, $6, 'worker', 'system', 'test-seed')`,
          [tenantId, demo.venueId, id, outcome, answer, `${id}-close`],
        )
      })

    it.each([
      ['done', 'R-7781', 'R-7781'],
      ['refused', 'already_done', null],
    ] as const)(
      'routes a recorded close %s %s as proof: captured, no question (F4)',
      async (outcome, answer, receipt) => {
        const id = await held(1)
        await killAfter(id, 'payAndClose', 'attempting')
        expect(await stored(id)).toMatchObject({ state: 'checked' })
        await recordClose(id, outcome, answer)
        await recoverAfterDowntime(id)
        await drive(id, 6)
        expect(await stored(id)).toMatchObject({ state: 'captured' })
        const [kept] = await query<{ receipt_number: string | null }>(
          'select receipt_number from restro.payments where id = $1',
          [id],
        )
        expect(kept?.receipt_number ?? null).toBe(receipt)
        // The recorded answer is the outcome: the close is not sent again, and nobody is asked.
        expect(calls('closeBill')).toBe(0)
        expect(await alertsOf(id)).toEqual([])
      },
    )
  })

  describe('a hold that runs out while its payment waits (#112)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000

    it('waiting for a payment table: released, reason expired, its lines free', async () => {
      for (const table of PAYMENT_TABLES)
        sim.host.engine.waiter.addRound(table, [{ article: '2001' }])
      const id = await held(1)
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'queued',
      })
      // Still held: the check changes nothing.
      expect(await checkPayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'queued' })
      payClock.advance(engine.switches.holdDays * DAY_MS)
      expect(await checkPayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await stored(id)).toMatchObject({ reason: 'expired', settled: true })
      expect((await lines()).every((line) => !line.beingPaid)).toBe(true)
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    })

    it("waiting for a manager's answer with the money taken: nothing runs out or is released", async () => {
      const id = await held(1)
      fault({ on: 'closeBill', fault: { kind: 'hang' } })
      expect((await drive(id)).row).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_unknown',
        captured_minor: '2200',
      })
      payClock.advance(engine.switches.holdDays * DAY_MS)
      await checkPayment(env(), target(id), deps())
      // D202: the money is the venue's; only a manager's answer or refund ends it.
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
    })
  })

  it('cancels a payment busy for a minute with no free payment table', async () => {
    for (const table of PAYMENT_TABLES)
      sim.host.engine.waiter.addRound(table, [{ article: '2001' }])
    const id = await held(1)
    expect(await preparePayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'queued' })
    expect(await stored(id)).toMatchObject({ state: 'queued', payment_table_id: null })
    await query(
      `update restro.payments set queue_ends_at = now() - interval '1 second' where id = $1`,
      [id],
    )
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'busy' })
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
  })

  // D195, #960: a Payment table gone from the POS's floor is never claimed; the queue uses another
  // or waits. (With every payment table of a bar gone, paying is off there: the Pay is refused.)
  describe('a gone payment table (D195)', () => {
    let pm1: string
    let pm2: string
    const setGone = (ids: readonly string[], state: 'missing' | 'active') =>
      query(`update restro.places set state = $2 where table_id = any($1)`, [ids, state])
    /** How often each payment table was taken (its lease's fence rises on every take). */
    const takes = async () => {
      const rows = await query<{ key: string; fence: string }>(
        `select key, fence from restro.locks where scope = 'payment_table' and key = any($1)`,
        [[pm1, pm2]],
      )
      const fence = (id: string) => Number(rows.find((row) => row.key === id)?.fence ?? 0)
      return [fence(pm1), fence(pm2)] as const
    }

    beforeAll(async () => {
      const rows = await query<{ id: string; number: string }>(
        `select id, number from restro.tables where venue_id = $1 and number in ('PM1', 'PM2')`,
        [demo.venueId],
      )
      pm1 = rows.find((row) => row.number === 'PM1')?.id as string
      pm2 = rows.find((row) => row.number === 'PM2')?.id as string
    })
    afterEach(async () => {
      await setGone([pm1, pm2], 'active')
    })

    it('is never claimed: the queue uses another', async () => {
      // The queue offers the free tables in id order: the one it would take first is gone.
      const pm1First = pm1 < pm2
      await setGone([pm1First ? pm1 : pm2], 'missing')
      const [pm1Before, pm2Before] = await takes()
      const { row } = await drive(await held(1))
      expect(row).toMatchObject({ settled: true, state: 'captured' })
      expect(await takes()).toEqual(
        pm1First ? [pm1Before, pm2Before + 1] : [pm1Before + 1, pm2Before],
      )
    })

    it('is never claimed: with the other busy the queue waits, and takes it once it is back', async () => {
      await setGone([pm1], 'missing')
      sim.host.engine.waiter.addRound(PAYMENT_TABLES[1] as string, [{ article: '2001' }])
      const [pm1Before] = await takes()
      const id = await held(1)
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'queued',
      })
      expect(await stored(id)).toMatchObject({ state: 'queued', payment_table_id: null })
      expect((await takes())[0]).toBe(pm1Before)
      await setGone([pm1], 'active')
      const { row } = await drive(id)
      expect(row).toMatchObject({ settled: true, state: 'captured' })
      expect((await takes())[0]).toBe(pm1Before + 1)
    })
  })

  // Repair-review loops (A5). A hold is never left without a release or capture path, and the
  // money taken is the lines plus the tip in minor units (rule 8).
  describe('signed POS amounts and tips through the close and the capture', () => {
    /** The route's connector with each `readIsolated` answer's bill passed through `edit`. */
    const editingIsolated =
      (edit: (bill: { totalMinor: number; lines: unknown[] }) => object): typeof connectorFor =>
      (integration, simPolicy) => {
        const connector = connectorFor(integration, simPolicy)
        return new Proxy(connector, {
          get(target, name, receiver) {
            const value = Reflect.get(target, name, receiver)
            if (name !== 'readIsolated' || typeof value !== 'function') return value
            return async (...callArgs: unknown[]) => {
              const answer = await value.apply(target, callArgs)
              if (!answer.complete || answer.value.bill === null) return answer
              return { ...answer, value: { ...answer.value, bill: edit(answer.value.bill) } }
            }
          },
        }) as ServiceConnector
      }

    // RR-11: a bill the guest confirmed with its discount line pays through at its signed total.
    // The simulator has no discounts, so the connector adds the line to what it reads, keeps it out
    // of the move, and closes for what the simulator's own rows come to.
    it('a bill with a discount pays through to capture at its signed total', async () => {
      const line = {
        ref: { pos: 'discount-1' },
        item: null,
        name: 'Discount',
        quantity: '1',
        amountMinor: -100,
        enteredBy: 'staff',
        enteredAt: null,
        restroRef: null,
      }
      let moved = false
      const withDiscount = <T extends { totalMinor: number; lines: unknown[] }>(bill: T): T => ({
        ...bill,
        totalMinor: bill.totalMinor - 100,
        lines: [...bill.lines, line],
      })
      const discounted: typeof connectorFor = (integration, simPolicy) => {
        const real = connectorFor(integration, simPolicy)
        return {
          ...real,
          readTable: async (context, table) => {
            const answer = await real.readTable(context, table)
            const here = table.pos === POS_TABLE ? !moved : moved
            const [bill, ...others] = answer.complete ? answer.value.bills : []
            if (!answer.complete || bill === undefined || !here) return answer
            return { ...answer, value: { ...answer.value, bills: [withDiscount(bill), ...others] } }
          },
          readIsolated: async (context, handle) => {
            const answer = await real.readIsolated(context, handle)
            if (!answer.complete || answer.value.bill === null || !moved) return answer
            return {
              ...answer,
              value: { ...answer.value, bill: withDiscount(answer.value.bill) },
            }
          },
          isolateLines: async (context, request) => {
            const answer = await real.isolateLines(context, {
              ...request,
              picks: request.picks.filter((pick) => pick.line.pos !== line.ref.pos),
            })
            moved = true
            return answer
          },
          payAndClose: (context, request) =>
            real.payAndClose(context, { ...request, amountMinor: request.amountMinor + 100 }),
        }
      }
      simClock.advance(1100)
      clock = new Date(clock.getTime() + TABLE_READ_MIN_GAP_MS + 1)
      await readTableOf(
        { pool, log, now: () => clock },
        { tenantId, venueId: demo.venueId, tableId },
        {
          sim: policy,
          billIdKey: KEY,
          budgets: simBudgets(simClock),
          readingBudgets: new ReadingBudgets(),
          connectorFor: discounted,
        },
      )
      const shown = await lines()
      expect(shown.map((shownLine) => shownLine.amountMinor)).toContain(-100)
      const total = shown.reduce((sum, shownLine) => sum + shownLine.amountMinor, 0)
      const id = await tryHeld('all', null, { connectorFor: discounted })
      if (id === null) throw new Error('the Pay was refused')
      const { row } = await drive(id, 40, { connectorFor: discounted })
      expect(row).toMatchObject({
        settled: true,
        state: 'captured',
        amount_minor: String(total),
        captured_minor: String(total),
        payment_table_id: null,
      })
      expect(await alertsOf(id)).toEqual([])
    })

    // RR-11: a discount line (negative, as `BillLineSchema` allows) on the isolated bill: a
    // waiter's discount given on the payment table before the last check. The guest did not
    // confirm it, so the check fails, the lines go back and the card is released; the route must
    // never throw on the signed amount and leave the card held with the payment `isolated`.
    it('a discount line on the isolated bill fails the check and releases the card', async () => {
      const id = await held(1)
      const discounted = editingIsolated((bill) => ({
        ...bill,
        totalMinor: bill.totalMinor - 100,
        lines: [
          ...bill.lines,
          {
            ref: { pos: 'discount-1' },
            item: null,
            name: 'Discount',
            quantity: '1',
            amountMinor: -100,
            enteredBy: 'staff',
            enteredAt: null,
            restroRef: null,
          },
        ],
      }))
      let thrown: unknown = null
      try {
        await drive(id, 40, { connectorFor: discounted })
      } catch (error) {
        thrown = error
      }
      const row = await stored(id)
      expect({ thrown: thrown === null ? null : String(thrown), state: row?.state }).toEqual({
        thrown: null,
        state: 'released',
      })
      expect(row).toMatchObject({ reason: 'check_failed', payment_table_id: null })
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
    })

    // RR-37 / M5: a guest's tip goes to the POS with the close and into the capture: the card
    // pays lines + tip, the till's card payment is that, and the tip is a row on the closed bill.
    describe('a tip above 0', () => {
      const TIP_ITEM = '2999'
      const tips = (on: boolean) =>
        query(
          `update restro.integrations
              set config = jsonb_set(config, '{service_capabilities,record_tip_on_close}', $2::jsonb)
            where id = $1`,
          [demo.integrationId, JSON.stringify(on)],
        )
      /** The sim connector of a POS that records a tip as a row of its tip article (Q41). */
      const tipping: typeof connectorFor = (integration, simPolicy) => {
        const scenario = loadScenarioFile('demo-bar')
        const connector = createSimPosConnector({
          transport: fetchTransport(`http://${integration.host}`, {
            env: simPolicy.env,
            allowHosts: simPolicy.allowHosts,
          }),
          login: readingLogin(scenario),
          switches: { ...scenario.switches, tipAsLine: true },
          tipItem: TIP_ITEM,
        })
        return new Proxy(connector, {
          get(target, name, receiver) {
            const value = Reflect.get(target, name, receiver)
            if (typeof value !== 'function') return value
            return (...args: unknown[]) => {
              simClock.advance(CALL_MS)
              return value.apply(target, args)
            }
          },
        }) as ServiceConnector
      }

      it.each([1, 50, 333])(
        'a line of 22.00 with a tip of %i: captured lines + tip, the till shows the same',
        async (tipMinor) => {
          const scenario = loadScenarioFile('demo-bar')
          sim.host.engine = buildEngine(
            {
              ...scenario,
              switches: { ...scenario.switches, tipAsLine: true, lateLandingMs: LATE_LANDING_MS },
            },
            { clock: simClock },
          )
          sim.host.engine.waiter.addRound(POS_TABLE, [
            { article: '2001' },
            { article: '2002', quantity: '2' },
          ])
          await read()
          await tips(true)
          let id: string | null
          try {
            id = await tryHeld(1, tipMinor, { connectorFor: tipping })
          } finally {
            await tips(false)
          }
          if (id === null) throw new Error('the tipped Pay was refused')
          const { row } = await drive(id, 40, { connectorFor: tipping })
          const total = 2_200 + tipMinor
          expect(row).toMatchObject({
            state: 'captured',
            amount_minor: String(total),
            captured_minor: String(total),
          })
          expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
            expect.objectContaining({ status: 'captured', capturedMinor: total }),
          ])
          const closed = sim.host.engine.state.bills.filter(
            (bill) => bill.state !== 'open' && bill.payments.length > 0,
          )
          expect(closed).toHaveLength(1)
          const [bill] = closed
          expect(bill?.payments.map((payment) => payment.amountMinor)).toEqual([total])
          expect(
            bill?.rows.filter((r) => r.article === TIP_ITEM).map((r) => r.amountMinor),
          ).toEqual([tipMinor])
        },
      )
    })
  })

  // Repair-review, RR-14: a line is never in two payments (D112), and `unconfirmed` is not over: a
  // manager is still asked, and "Receipt printed" still captures its hold. So its lines stay
  // greyed while the question stands, even when they read back on the real table.
  describe('an unconfirmed payment’s lines', () => {
    async function unconfirmedWithLinesBack() {
      const id = await held(1)
      fault({ on: 'closeBill', fault: { kind: 'hang' } })
      expect((await drive(id)).row).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      // A waiter puts the lines back on the guest's table while the manager is still asked.
      const till = sim.host.engine
      const onPaymentTable = till.state.bills.filter(
        (bill) => PAYMENT_TABLES.includes(bill.table) && bill.state === 'open',
      )
      for (const bill of onPaymentTable) {
        till.waiter.moveLines(
          bill.id,
          bill.rows.map((row) => ({ row: row.id })),
          POS_TABLE,
        )
      }
      await read()
      return id
    }

    it('stay greyed while a manager is asked: a second Pay on them is refused', async () => {
      const first = await unconfirmedWithLinesBack()
      expect(await stored(first)).toMatchObject({ state: 'unconfirmed' })
      const shown = await lines()
      expect(shown.map((line) => line.amountMinor)).toContain(2_200)
      const index = shown.findIndex((line) => line.amountMinor === 2_200)
      expect(shown[index]?.beingPaid).toBe(true)
      expect(await tryHeld(index)).toBeNull()
    })

    it('never leads to two cards captured for one line', async () => {
      const first = await unconfirmedWithLinesBack()
      const shown = await lines()
      const second = await tryHeld(shown.findIndex((line) => line.amountMinor === 2_200))
      if (second !== null) await drive(second)
      expect((await answer(first, 'receipt_printed')).status).toBe('accepted')
      await drive(first)
      const captured = (
        await query<{ id: string }>(
          `select id from restro.payments where id = any($1) and state = 'captured'`,
          [[first, second].filter((id) => id !== null)],
        )
      ).map((row) => row.id)
      expect(captured.length).toBeLessThanOrEqual(1)
    })

    /** Whether each of the payment's lines is still claimed (`payment_lines.open`). */
    const claims = async (id: string) =>
      (
        await query<{ open: boolean }>(
          'select open from restro.payment_lines where payment_id = $1 order by position',
          [id],
        )
      ).map((row) => row.open)
    /** A payment whose close the POS never answered, a manager still asked; its lines claimed. */
    async function asked(): Promise<string> {
      const id = await held(1)
      fault({ on: 'closeBill', fault: { kind: 'hang' } })
      expect((await drive(id)).row).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_unknown',
        settled: true,
      })
      expect(await claims(id)).toEqual([true])
      return id
    }

    // The one fact the fix stands on: the claim is on the POS's reference, so it holds only because
    // a line keeps that reference when it moves. Here: to the payment table and back, by a waiter.
    it('a line keeps its POS reference through both moves, so the claim follows the drink', async () => {
      const first = await unconfirmedWithLinesBack()
      const claimed = await query<{ ref: string }>(
        'select pos_line_ref as ref from restro.payment_lines where payment_id = $1',
        [first],
      )
      const onTable = sim.host.engine.state.bills
        .filter((bill) => bill.table === POS_TABLE && bill.state === 'open')
        .flatMap((bill) => bill.rows.map((row) => row.id))
      expect(claimed).toHaveLength(1)
      expect(onTable).toContain(claimed[0]?.ref)
    })

    it('the whole honest path: the second Pay is refused and only one card is captured', async () => {
      const first = await unconfirmedWithLinesBack()
      const shown = await lines()
      const second = await payStart(shown.findIndex((line) => line.amountMinor === 2_200))
      expect(second).toMatchObject({ ok: true, result: { code: 'being_paid' } })
      // The first guest's screen and the manager's question are as they were.
      expect(await alertsOf(first)).toEqual(['payment_unconfirmed:payments.todo_see'])
      // The manager checks the till and answers "Receipt printed": the first card, and only it.
      expect(await answer(first, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      expect((await drive(first)).row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      // No other payment was made after it: the refused Pay held no card.
      expect(
        await query(
          `select id from restro.payments
            where created_at > (select created_at from restro.payments where id = $1)`,
          [first],
        ),
      ).toEqual([])
      expect(engine.paymentsOf(providerRef(accountRef), first as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
    })

    it('a manager’s "Receipt printed" ends it captured, the money taken already: the lines are free', async () => {
      const id = await asked()
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(await claims(id)).toEqual([false])
    })

    it('a manager’s "I’ll close it on the till" ends it captured; "No receipt" is not offered', async () => {
      const id = await asked()
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
      expect(await claims(id)).toEqual([true])
      expect(await answer(id, 'close_on_till')).toMatchObject({ status: 'accepted' })
      expect(await stored(id)).toMatchObject({ state: 'captured', reason: 'close_on_till' })
      expect(await claims(id)).toEqual([false])
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
    })

    it('a manager’s "No receipt" with the items missing ends it stranded: the lines are free (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      fault({ on: 'moveRows', times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
      await answer(id, 'no_receipt')
      expect((await drive(id)).row).toMatchObject({ reason: 'lines_not_back' })
      expect(await claims(id)).toEqual([true])
      await answer(id, 'no_receipt', 'lines_not_back')
      expect((await drive(id)).row).toMatchObject({ state: 'stranded' })
      expect(await claims(id)).toEqual([false])
    })

    it('a "Receipt printed" whose capture the provider refuses ends it capture_failed: the lines are free (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
      await answer(id, 'receipt_printed')
      expect((await drive(id)).row).toMatchObject({ state: 'capture_failed' })
      expect(await claims(id)).toEqual([false])
    })

    it('a hold that runs out unanswered ends it released: the lines are free (in flight before D202)', async () => {
      const id = await closedBeforeD202()
      payClock.advance(engine.switches.holdDays * 24 * 60 * 60 * 1000)
      expect(await checkPayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await claims(id)).toEqual([false])
    })

    // Rule 3: its lines read as being paid, and that is all a phone learns of it.
    it('carries no provider value of the payment in any guest answer', async () => {
      const first = await unconfirmedWithLinesBack()
      const [row] = await query<Record<string, string | null>>(
        `select provider_payment_ref, authorisation_code, three_ds_result, form_values::text as form
           from restro.payments where id = $1`,
        [first],
      )
      const values = Object.values(row ?? {}).flatMap((value) => (value === null ? [] : [value]))
      expect(row?.provider_payment_ref).toEqual(expect.any(String))
      expect(row?.form).toBeNull()
      const handle = handles.get(first)
      if (handle === undefined) throw new Error('no handle')
      const answers = [
        await guestState(pool, { code, view: 'bill', limiter: LOOSE }),
        await guestState(pool, { code, view: 'menu', limiter: LOOSE }),
        await guestPayment(pool, { code, handle, limiter: LOOSE }),
      ]
      for (const reply of answers) {
        expect(reply.ok).toBe(true)
        const text = JSON.stringify(reply)
        for (const value of values) expect(text).not.toContain(value)
      }
    })
  })

  // Repair-review, RR-18 (D125: lost access; D127: nobody is left guessing): the provider will not
  // show the hold any more (the venue's access is gone) while the payment is past `held`. The reads
  // are bounded; then the check fails as any other does: the guest's lines go back and a manager is
  // told. The hold is neither released nor captured on that read, whatever the time.
  it('a hold the provider stops showing, past held: someone is told, the lines do not just wait', async () => {
    const id = await held(1)
    let reads = 0
    const lost = new Proxy(provider, {
      get(target, name) {
        const value = Reflect.get(target, name, target)
        if (name === 'readPayment') {
          return async () => {
            reads += 1
            return {
              complete: false as const,
              reason: 'access to the account was lost',
            }
          }
        }
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const overrides = { providers: new Map([[SIM_PAY_KIND, lost]]) }
    const once = async () => {
      try {
        await preparePayment(env(), target(id), deps(overrides))
      } catch (error) {
        if (!(error instanceof PaymentStepRetry)) throw error
      }
      await pass(id, BETWEEN_RUNS_MS)
    }
    // Inside the tries the lines wait: a provider that answers again goes on to the close.
    for (let run = 0; run < 40 && reads < HOLD_READ_TRIES - 1; run += 1) await once()
    expect(reads).toBe(HOLD_READ_TRIES - 1)
    expect(await stored(id)).toMatchObject({ state: 'isolated', reason: null })
    expect(await alertsOf(id)).toEqual([])
    // The last of them ends the route's own way: the lines go back, a manager is told.
    for (let run = 0; run < 40 && (await stored(id))?.state !== 'cancelling'; run += 1) await once()
    expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: 'check_failed' })
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    // Half an hour on: the hold read again, never released or captured, and Restro's team told.
    await withOwnerClient(db.ownerUrl, async (client) => {
      await client.query('begin')
      await client.query('set local session_replication_role = replica')
      await client.query(
        `update restro.payments set updated_at = updated_at - interval '30 minutes' where id = $1`,
        [id],
      )
      await client.query('commit')
    })
    for (let pass_ = 0; pass_ < 6; pass_ += 1) {
      await once()
      await pass(id, 5 * 60_000)
      await recoverPayments({ pool, log, now: () => clock, queue }, deps(overrides))
    }
    expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: 'check_failed' })
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see', 'payment_stuck:null'])
    expect(calls('closeBill')).toBe(0)
    expect((await steps(id)).filter((step) => /^(release|capture):/.test(step))).toEqual([])
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'held' }),
    ])
  })

  // The guest finished with the card form and Restro cannot read it any more: a card may be held, and
  // nobody at the table or the venue can see it. Restro's team is told, by the check itself.
  describe('a card form that is over and cannot be read (#1294)', () => {
    /** The form's time ended this long ago, on the database's own clock. */
    const formOverFor = (id: string, ms: number) =>
      query(
        `update restro.payments
            set session_ends_at = clock_timestamp() - make_interval(secs => $2::float8 / 1000)
          where id = $1`,
        [id, ms],
      )
    /** A guest's Pay with its card form open at the provider. */
    async function atTheForm() {
      const answer = await payStart(1)
      if (!answer.ok || answer.result.status !== 'accepted') throw new Error('the Pay was refused')
      const id = answer.result.subjectId as string
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'awaiting_guest',
      })
      return { id, ref: providerRef((await stored(id))?.provider_payment_ref ?? '') }
    }
    const check = (id: string) => checkPayment(env(), target(id), deps())
    const setAccount = (ref: string | null) =>
      query(
        VENUE_ACCOUNT_IS.replace('account_ref = $1 where', 'account_ref = $1, state = $3 where'),
        [ref, demo.venueId, ref === null ? 'connecting' : 'connected'],
      )

    it.each(['the reads fail', 'the venue has no account'])(
      "tells Restro's team once, not before the bound, and goes on trying: %s",
      async (what) => {
        const { id, ref } = await atTheForm()
        engine.guest.pay(ref)
        if (what === 'the reads fail') engine.failReads()
        else await setAccount(null)
        try {
          for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - 30_000]) {
            await formOverFor(id, ms)
            await expect(check(id)).rejects.toThrow(PaymentStepRetry)
            expect(await alertsOf(id)).toEqual([])
          }
          await formOverFor(id, PAYMENT_STUCK_MS)
          await expect(check(id)).rejects.toThrow(PaymentStepRetry)
          await expect(check(id)).rejects.toThrow(PaymentStepRetry)
          expect(await alertsOf(id)).toEqual(['payment_stuck:null'])
          // Closed by a person: still told once.
          await query('update restro.alerts set done_at = now() where subject_id = $1', [id])
          await expect(check(id)).rejects.toThrow(PaymentStepRetry)
          expect(await alertsOf(id)).toEqual(['payment_stuck:null'])
          expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
        } finally {
          await setAccount(accountRef)
        }
      },
    )

    it('says nothing of a form that reads as not completed, however late', async () => {
      const { id } = await atTheForm()
      await formOverFor(id, PAYMENT_STUCK_MS + 60 * 60_000)
      expect(await check(id)).toEqual({ kind: 'at', state: 'cancelling' })
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await alertsOf(id)).toEqual([])
    })

    // The provider answers, and Restro refuses the answer: the payment stays where it was all the same.
    it('tells the team of a reading Restro refuses to record, once and not before the bound', async () => {
      const { id, ref } = await atTheForm()
      engine.guest.pay(ref)
      const other = new Proxy(provider, {
        get(target, name) {
          const value = Reflect.get(target, name, target)
          if (name === 'readPayment') {
            return async (...args: Parameters<typeof provider.readPayment>) => {
              const read = await target.readPayment(...args)
              if (!read.complete) throw new Error('the double could not read the payment')
              const value: ProviderPayment = { ...read.value, ref: providerRef('another_payment') }
              return { ...read, value }
            }
          }
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      const refused = deps({ providers: new Map([[SIM_PAY_KIND, other]]) })
      logged.length = 0
      for (const ms of [-60_000, 1_000, PAYMENT_STUCK_MS - 30_000]) {
        await formOverFor(id, ms)
        expect(await checkPayment(env(), target(id), refused)).toEqual({
          kind: 'at',
          state: 'awaiting_guest',
        })
        expect(await alertsOf(id)).toEqual([])
      }
      await formOverFor(id, PAYMENT_STUCK_MS)
      for (let time = 0; time < 2; time += 1) await checkPayment(env(), target(id), refused)
      expect(await alertsOf(id)).toEqual(['payment_stuck:null'])
      const refusals = logged.filter((line) => line.includes('a payment step was refused'))
      expect(refusals).toHaveLength(5)
      expect(refusals.every((line) => line.includes('"code":"payment_mismatch"'))).toBe(true)
      expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
    })

    it('fails as it did when the alert cannot be raised', async () => {
      const { id } = await atTheForm()
      await formOverFor(id, PAYMENT_STUCK_MS)
      // The database goes away between the provider's answer and the alert.
      const gone = createPool(db.appUrl, { applicationName: 'restro-worker-gone', max: 1 })
      const lost = new Proxy(provider, {
        get(target, name) {
          const value = Reflect.get(target, name, target)
          if (name === 'readPayment') {
            return async () => {
              await gone.end()
              return { complete: false as const, reason: 'access to the account was lost' }
            }
          }
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
      await expect(
        checkPayment(
          { ...env(), pool: gone },
          target(id),
          deps({ providers: new Map([[SIM_PAY_KIND, lost]]) }),
        ),
      ).rejects.toThrow(PaymentStepRetry)
      expect(await alertsOf(id)).toEqual([])
    })
  })

  // The double's own refusal: the hold is not on the account the venue has now. Once a read shows
  // it again it is released, on that read.
  it.each([
    // The refusal stops paying at the venue, and that is why the payment ends.
    ['refuses Restro', 'paying_paused', () => `${accountRef}_other`],
    [
      'has no such hold',
      'check_failed',
      () => {
        const next = engine.addAccount()
        engine.finishConnecting(next)
        return next.provider
      },
    ],
  ] as const)(
    'a hold not on the venue’s account now, which %s: not released until a read shows it',
    async (_, reason, other) => {
      const id = await held(1)
      await query(VENUE_ACCOUNT_IS, [other(), demo.venueId])
      try {
        for (let run = 0; run < 40 && (await stored(id))?.state !== 'cancelling'; run += 1) {
          try {
            await preparePayment(env(), target(id), deps())
          } catch (error) {
            if (!(error instanceof PaymentStepRetry)) throw error
          }
          await pass(id, BETWEEN_RUNS_MS)
        }
        expect(await stored(id)).toMatchObject({ state: 'cancelling', reason })
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
        expect((await steps(id)).filter((step) => step.startsWith('release:'))).toEqual([])
        expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
          expect.objectContaining({ status: 'held' }),
        ])
      } finally {
        await query(VENUE_ACCOUNT_IS, [accountRef, demo.venueId])
      }
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'released', reason })
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
    },
  )

  // Repair-review, hot spot 4 (RR-12): only the payment's own bill is ever moved back. The move's
  // answer is lost and it never landed; a waiter parks a bill of their own on the payment table.
  // That bill is not the payment's: it is not read as the move landing, and never lands on the
  // guest's table.
  it('a move that never landed, a waiter’s bill on the payment table: never moved to the guest', async () => {
    const id = await held(1)
    fault({ on: 'moveRows', fault: { kind: 'hang' } })
    try {
      await preparePayment(env(), target(id), deps())
    } catch (error) {
      if (!(error instanceof PaymentStepRetry)) throw error
    }
    expect(await steps(id)).toContain('isolateLines:attempting')
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    for (const table of PAYMENT_TABLES) {
      sim.host.engine.waiter.addRound(table, [{ article: '2003' }])
    }
    const { row } = await drive(id)
    // The waiter's sent order stays where the waiter put it; the guest's table has only its own lines.
    expect(rowsOn(POS_TABLE).filter((article) => article === '2003')).toEqual([])
    expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(['2003', '2003'])
    expect(calls('closeBill')).toBe(0)
    expect(row?.state).toBe('released')
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
  })

  /** Once the move landed, a waiter's bill of its own beside it (a POS with several per table). */
  function waitersBillBeside(amountMinor: number | null) {
    let done = false
    beforeCall = (method, args) => {
      if (method !== 'readTable' || done) return
      const table = args[1] as { pos: string }
      if (!PAYMENT_TABLES.includes(table.pos) || rowsOn(table.pos).length === 0) return
      done = true
      const bill = sim.host.engine.state.bills.find(
        (candidate) => candidate.table === table.pos && candidate.state === 'open',
      )
      if (bill === undefined) return
      sim.host.engine.state.bills.push({
        ...bill,
        id: 'waiters-bill',
        rows: bill.rows.map((row) => ({
          ...row,
          id: 'waiters-row',
          article: '2003',
          amountMinor: amountMinor ?? row.amountMinor,
        })),
      })
    }
  }

  // The check fails on the two bills. Only the payment's own goes back.
  it('a failed check with a waiter’s bill on the payment table: only the payment’s bill goes back', async () => {
    const id = await held(1)
    waitersBillBeside(777)
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
    expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(['2003'])
    expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
  })

  // A waiter's item on the payment's own bill, and beside it a waiter's bill like the payment's: the
  // reference is on one, every line matches on the other, so neither is taken (#1452).
  it('its own bill with a waiter’s item, a waiter’s bill like the payment’s beside it: neither moves, staff are told', async () => {
    const id = await held(1)
    waitersBillBeside(null)
    const beside = beforeCall
    beforeCall = (method, args) => {
      beside(method, args)
      const own = sim.host.engine.state.bills.find(
        (bill) =>
          PAYMENT_TABLES.includes(bill.table) &&
          bill.state === 'open' &&
          bill.id !== 'waiters-bill',
      )
      const both = sim.host.engine.state.bills.some((bill) => bill.id === 'waiters-bill')
      if (!both || own === undefined || own.rows.length > 1) return
      own.rows.push({ ...(own.rows[0] as (typeof own.rows)[number]), id: 'added', amountMinor: 1 })
    }
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'stranded' })
    expect(await steps(id)).not.toContain('undoIsolate:attempting')
    expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toHaveLength(3)
  })

  // Two bills the same to the line: which one the payment moved can't be told, so neither moves.
  it('a waiter’s bill the same as the payment’s: neither moves, staff are told', async () => {
    const id = await held(1)
    waitersBillBeside(null)
    const { row } = await drive(id)
    expect(row).toMatchObject({ state: 'stranded' })
    expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toHaveLength(2)
    expect(calls('closeBill')).toBe(0)
    expect((await alertsOf(id)).length).toBeGreaterThan(0)
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
  })

  // The venue removes Restro at the provider: nothing more can be asked of that account, so a
  // payment left open there ends by what Restro already knows (D213, #1290).
  describe('the venue removed Restro at the provider (D213, #1290)', () => {
    const own = () => providerRef(accountRef)
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    const worker = access.asWorker
    const removed = () => access.remove(accountRef)
    /** The venue connects again, which makes a new account; the one before stays marked. */
    async function reconnected() {
      accountRef = await access.reconnect()
    }
    // Every test starts at an account that works.
    afterEach(async () => {
      engine.clearFaults()
      await access.noticeOfRemoval(accountRef)
      await reconnected()
    })

    const ended = async (id: string) =>
      (
        await query<{ back: boolean; form: boolean; kept: boolean; account: string | null }>(
          `select lines_back_at is not null as back, form_values is not null as form,
                  retain_until is not null as kept, provider_account_ref as account
             from restro.payments where id = $1`,
          [id],
        )
      )[0]
    const claims = async (id: string) =>
      (
        await query<{ open: boolean }>(
          'select open from restro.payment_lines where payment_id = $1 order by position',
          [id],
        )
      ).map((row) => row.open)
    const watching = (captures: WatchedCaptures = {}) => ({
      providers: new Map([[SIM_PAY_KIND, watchedProvider(provider, captures).provider]]),
    })
    /** A payment whose capture went out and got no answer. */
    async function unanswered(kind: 'land_then_timeout' | 'timeout_before' = 'land_then_timeout') {
      const id = await held(1)
      engine.fault('capture', { kind })
      await drive(id, 1, watching({ before: () => engine.failReads() }))
      engine.clearFaults()
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      return id
    }
    /** What a payment left on its payment table goes back to the guests' table by hand. */
    /** A waiter moves what the payment tables hold back to the guests' table. */
    function movedOnTheTill() {
      sim.host.engine.faults.clear()
      const till = sim.host.engine
      for (const bill of till.state.bills.filter(
        (one) => PAYMENT_TABLES.includes(one.table) && one.state === 'open',
      )) {
        till.waiter.moveLines(
          bill.id,
          bill.rows.map((row) => ({ row: row.id })),
          POS_TABLE,
        )
      }
    }
    async function movedBackByHand() {
      movedOnTheTill()
      await read()
    }
    const managerActor = () =>
      ({ kind: 'user', userId: managerId, sessionId: 'session-manager' }) as const
    /** The one answer of the alert about items left on the payment table, tapped on Tonight. */
    async function answerStranded(id: string) {
      const [alert] = await query<{ id: string }>(
        `select id from restro.alerts where kind = 'payment_stranded' and subject_id = $1`,
        [id],
      )
      const answered = await applyService(
        pool,
        { type: 'alert.done', alertId: alert?.id ?? '' },
        {
          tenantId,
          venueId: demo.venueId,
          origin: 'staff',
          actor: managerActor(),
          jobId: `answered-${randomUUID()}`,
          via: 'tonight',
        },
      )
      return answered.result
    }
    const refusedAs = async (index: number | 'all') => {
      const again = await payStart(index)
      return again.ok ? again.result : null
    }

    it('records the account before the hold is asked for, and asks there for the rest of its life', async () => {
      const id = await held(1)
      expect((await ended(id))?.account).toBe(accountRef)
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'captured' })
      expect((await ended(id))?.account).toBe(accountRef)
    })

    it('a held card never asked for: not charged, the items free at once, and paid at the new account', async () => {
      const id = await held(1)
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
      })
      expect(await ended(id)).toMatchObject({ back: true, form: false, kept: true })
      expect(await claims(id)).toEqual([false])
      expect(await causesOf(id)).toEqual([`payment.state > ${STOPPED_BY.removal}`])
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(await alertsOf(id)).toEqual([])

      await reconnected()
      const next = await held(1)
      await drive(next)
      expect(await stored(next)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect((await ended(next))?.account).toBe(accountRef)
    })

    it('the items already on the payment table, nothing asked for: they go back first, then not charged', async () => {
      const id = await held(1)
      await killAfter(id, 'isolateLines', 'done')
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      await removed()
      const { row } = await drive(id)
      expect(row).toMatchObject({ state: 'not_charged', payment_table_id: null })
      expect(await ended(id)).toMatchObject({ back: true })
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(paymentTablesEmpty()).toBe(true)
      expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
    })

    it('items left on the payment table: refused `being_paid` until they are proven back, then paid', async () => {
      const id = await held(1)
      await killAfter(id, 'isolateLines', 'done')
      await removed()
      fault({ on: 'moveRows', times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
      await movedBackByHand()
      await reconnected()
      const moved = (await lines()).length - 1
      expect(await refusedAs(moved)).toMatchObject({ code: 'being_paid' })
      expect(await claims(id)).toEqual([true])

      await query('update restro.payments set lines_back_at = now() where id = $1', [id])
      expect(await claims(id)).toEqual([false])
      const next = await held(moved)
      await drive(next)
      expect(await stored(next)).toMatchObject({ state: 'captured', captured_minor: '2200' })
    })

    describe('the items left on the payment table, once a reading shows them back (#1290)', () => {
      const GUEST = POS_TABLE
      const till = () => sim.host.engine
      type SimBill = ReturnType<typeof till>['state']['bills'][number]
      const openBillsOn = (tables: readonly string[]) =>
        till().state.bills.filter((bill) => tables.includes(bill.table) && bill.state === 'open')
      /** What the readings after the ending concluded, in order. */
      const checked = async (id: string) =>
        (
          await query<{ reason: string }>(
            `select reason from restro.log_entries
              where payment_id = $1 and kind = 'payment.lines_checked' order by seq`,
            [id],
          )
        ).map((row) => row.reason)
      const linesLeft = async (id: string) =>
        (
          await query<{ lines: { pos: string }[] }>(
            `select lines from restro.payment_steps where payment_id = $1 and step = 'linesLeft'`,
            [id],
          )
        ).map((row) => row.lines.length)
      /**
       * The payment ended not charged with its items still on the payment table: the POS refused to
       * move them back. `meanwhile` is what a waiter does there before the payment ends.
       */
      async function leftBehind(id: string, meanwhile: () => void = () => {}, after = 0) {
        await killAfter(id, 'isolateLines', 'done')
        await removed()
        fault({ on: 'moveRows', times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
        let waited = false
        for (let run = 0; run < 40; run += 1) {
          await drive(id, 1)
          const state = (await stored(id))?.state
          if (state === 'not_charged') break
          // From here on the payment knows that its items stand on the payment table.
          if (state === 'isolated' && !waited && (await movesBack(id)) >= after) {
            waited = true
            meanwhile()
          }
          await pass(id, BETWEEN_RUNS_MS)
        }
        expect(waited).toBe(true)
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        expect(await ended(id)).toMatchObject({ back: false })
        expect((await claims(id)).every((open) => open)).toBe(true)
        till().faults.clear()
        await pass(id, BETWEEN_RUNS_MS)
        return id
      }
      const movesBack = async (id: string) =>
        (await steps(id)).filter((step) => step === 'undoIsolate:attempting').length
      const stillLocked = async (id: string) => {
        expect(await ended(id)).toMatchObject({ back: false })
        expect((await claims(id)).every((open) => open)).toBe(true)
        expect(await openAlerts(id)).toContain('payment_stranded')
      }
      /** The line a hand move put on the guests' bill. */
      const movedRow = (): SimBill['rows'][number] => {
        const row = openBillsOn([GUEST])
          .flatMap((bill) => bill.rows)
          .find((one) => one.article === '2002')
        if (row === undefined) throw new Error('nothing was moved back')
        return row
      }
      /** A waiter moves what the payment tables hold to a table of nobody's. */
      const parkedOn = (table: string) => {
        for (const bill of openBillsOn(PAYMENT_TABLES)) {
          till().waiter.moveLines(
            bill.id,
            bill.rows.map((row) => ({ row: row.id })),
            table,
          )
        }
      }
      const openAlerts = async (id: string) =>
        (
          await query<{ kind: string }>(
            'select kind from restro.alerts where subject_id = $1 and done_at is null',
            [id],
          )
        ).map((row) => row.kind)

      it('moved back by hand: free, the alert closed, logged, and paid at the new account', async () => {
        const id = await leftBehind(await held(1))
        expect(await linesLeft(id)).toEqual([1])
        await movedBackByHand()
        await drive(id, 2)
        expect(await ended(id)).toMatchObject({ back: true })
        expect(await claims(id)).toEqual([false])
        expect(await checked(id)).toEqual(['not_found', 'back'])
        expect(await openAlerts(id)).not.toContain('payment_stranded')
        expect(await stored(id)).toMatchObject({ state: 'not_charged', payment_table_id: null })

        await reconnected()
        const next = await held((await lines()).length - 1)
        await drive(next)
        expect(await stored(next)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      })

      it('"Moved back" tapped with the items still away: locked, and the same result logged once', async () => {
        const id = await leftBehind(await held(1))
        expect(await answerStranded(id)).toMatchObject({ status: 'accepted' })
        await drive(id, 3)
        expect(await ended(id)).toMatchObject({ back: false })
        expect(await claims(id)).toEqual([true])
        expect(await checked(id)).toEqual(['not_found'])
      })

      it('a line on the guests’ table with the reference that was picked, not the one left: locked', async () => {
        // A POS may give the moved line a new reference and leave the picked one to what is left of
        // a split line. The simulated POS keeps a whole line's, so it is changed by hand here.
        let picked = ''
        const id = await leftBehind(await held(1), () => {
          const row = openBillsOn(PAYMENT_TABLES)[0]?.rows[0]
          if (row === undefined) throw new Error('nothing was moved')
          picked = row.id
          Object.assign(row, { id: 'given-at-the-move' })
        })
        expect(await linesLeft(id)).toEqual([1])
        await movedBackByHand()
        Object.assign(movedRow(), { id: picked })
        await drive(id, 2)
        expect(rowsOn(GUEST)).toEqual(['2001', '2002'])
        await stillLocked(id)
        expect(await checked(id)).toEqual(['not_found'])
      })

      it('the same items entered again by a waiter: locked', async () => {
        const id = await leftBehind(await held(1))
        parkedOn('30002')
        till().waiter.addRound(GUEST, [{ article: '2002', quantity: '2' }])
        await drive(id, 2)
        expect(rowsOn(GUEST)).toEqual(['2001', '2002'])
        await stillLocked(id)
        expect(await checked(id)).toEqual(['not_found'])
      })

      it.each([
        ['quantity', { quantity: 1_000 }],
        ['amount', { amountMinor: 1_100 }],
      ])('back with a smaller %s: locked', async (_, less) => {
        const id = await leftBehind(await held(1))
        await movedBackByHand()
        Object.assign(movedRow(), less)
        await drive(id, 2)
        await stillLocked(id)
        expect(await checked(id)).toEqual(['not_found'])
      })

      it('the same line on both tables: locked', async () => {
        const id = await leftBehind(await held(1))
        const [there] = openBillsOn(PAYMENT_TABLES).map((bill) => structuredClone(bill))
        if (there === undefined) throw new Error('nothing was left')
        await movedBackByHand()
        till().state.bills.push({ ...there, id: 'still-there' })
        await drive(id, 2)
        expect(rowsOn(GUEST)).toEqual(['2001', '2002'])
        await stillLocked(id)
        expect(await checked(id)).toEqual(['not_found'])
      })

      it.each([
        ['the guests’ table', [GUEST]],
        ['the payment table', PAYMENT_TABLES],
      ])(
        'an incomplete reading of %s proves nothing, and the next full one frees',
        async (_, on) => {
          const id = await leftBehind(await held(1))
          await movedBackByHand()
          /** The POS answers, and says that it didn't show all it has there. */
          const partial: typeof connectorFor = (integration, simPolicy) => {
            const real = connectorFor(integration, simPolicy)
            return {
              ...real,
              readTable: async (context, table) => {
                const answer = await real.readTable(context, table)
                return on.includes(table.pos)
                  ? { complete: false, reason: 'a page failed' }
                  : answer
              },
            } as ServiceConnector
          }
          await drive(id, 2, { connectorFor: partial })
          await stillLocked(id)
          expect(await checked(id)).toEqual(['not_found', 'incomplete'])

          await pass(id, BETWEEN_RUNS_MS)
          await drive(id, 2)
          expect(await ended(id)).toMatchObject({ back: true })
          expect(await checked(id)).toEqual(['not_found', 'incomplete', 'back'])
        },
      )

      it('only part of its items still on the payment table when it ended: nothing kept, locked', async () => {
        const id = await leftBehind(await held('all'), () => {
          const bill = openBillsOn(PAYMENT_TABLES)[0]
          const gone = bill?.rows.find((row) => row.article === '2001')
          if (bill === undefined || gone === undefined) throw new Error('nothing was moved')
          till().waiter.voidLine(bill.id, gone.id)
        })
        expect(await linesLeft(id)).toEqual([])
        await movedBackByHand()
        await drive(id, 2)
        expect(rowsOn(GUEST)).toEqual(['2002'])
        await stillLocked(id)
        // Its bill gone, both items as the first move back recorded them are looked for (#1429): the
        // voided one never comes back.
        expect(await linesLeft(id)).toEqual([2])
        expect(await checked(id)).toEqual(['not_recorded', 'not_found'])
      })

      it('another payment’s bill on the payment table: never kept as its own', async () => {
        const id = await leftBehind(await held(1), () => {
          const table = openBillsOn(PAYMENT_TABLES)[0]?.table
          if (table === undefined) throw new Error('nothing was moved')
          parkedOn('30002')
          // One of its lines is like the payment's own: while it stands there, nothing is kept.
          till().waiter.addRound(table, [{ article: '2002', quantity: '2' }, { article: '2001' }])
        })
        expect(await linesLeft(id)).toEqual([])
        // That bill on the guests' table proves nothing about this payment's items.
        await movedBackByHand()
        await drive(id, 2)
        await stillLocked(id)
        // No move back took that bill, so only the payment's own line is recorded (#1452). The bill
        // gone, that line is looked for by its reference, and it is not on the guests' table.
        expect(await checked(id)).toEqual(['not_recorded', 'not_found'])
      })

      it('a bill of others beside its own on the payment table: its own is kept, and freed', async () => {
        const id = await leftBehind(await held(1), () => {
          const own = openBillsOn(PAYMENT_TABLES)[0]
          if (own === undefined) throw new Error('nothing was moved')
          const others = structuredClone(own)
          const row = { ...others.rows[0], id: 'of-others', article: '2001', amountMinor: 700 }
          till().state.bills.push({ ...others, id: 'others', rows: [row] } as SimBill)
        })
        expect(await linesLeft(id)).toEqual([1])
        const own = openBillsOn(PAYMENT_TABLES).find((bill) => bill.id !== 'others')
        if (own === undefined) throw new Error('nothing was left')
        till().waiter.moveLines(
          own.id,
          own.rows.map((row) => ({ row: row.id })),
          GUEST,
        )
        await drive(id, 2)
        expect(await ended(id)).toMatchObject({ back: true })
        expect(await checked(id)).toEqual(['not_found', 'back'])
        // The others' bill stays where it is.
        expect(openBillsOn(PAYMENT_TABLES).map((bill) => bill.id)).toEqual(['others'])
      })

      /** What stands on the payment table once a waiter took the payment's bill off it. */
      const BESIDE = [
        ['another bill on the payment table', ['2003']],
        ['the payment table empty', []],
      ] as const
      /** A waiter moves the payment's bill to a table of nobody's; another bill may come there. */
      const takenAway = (beside: readonly string[]) => {
        const table = openBillsOn(PAYMENT_TABLES)[0]?.table
        if (table === undefined) throw new Error('nothing was moved')
        parkedOn('30002')
        if (beside.length > 0) {
          till().waiter.addRound(
            table,
            beside.map((article) => ({ article })),
          )
        }
      }
      const backFrom = (table: string) => {
        for (const bill of openBillsOn([table])) {
          till().waiter.moveLines(
            bill.id,
            bill.rows.map((row) => ({ row: row.id })),
            GUEST,
          )
        }
      }

      it.each(BESIDE)(
        'its bill on a third table before any move back, %s: locked, the team told (#1429)',
        async (_, beside) => {
          const id = await held(1)
          await killAfter(id, 'isolateLines', 'done')
          takenAway(beside)
          await removed()
          await drive(id, 3)
          expect(await stored(id)).toMatchObject({ state: 'not_charged' })
          expect(await movesBack(id)).toBe(0)
          await stillLocked(id)
          // Nothing recorded says which lines to look for: staff's to answer.
          expect(await linesLeft(id)).toEqual([])
          backFrom('30002')
          await pass(id, BETWEEN_RUNS_MS)
          await drive(id, 2)
          await stillLocked(id)
          expect(await checked(id)).toEqual(['not_recorded'])
        },
      )

      it.each(BESIDE)(
        'its first move landed late with no answer, its bill then on a third table, %s: locked, the team told (#1429)',
        async (_, beside) => {
          const id = await held(1)
          await movedWithNoAnswer(id, 'landsLate')
          takenAway(beside)
          await removed()
          await drive(id)
          expect(await stored(id)).toMatchObject({ state: 'not_charged' })
          await stillLocked(id)
        },
      )

      it('its first move never landed, a waiter’s bill on the payment table: free, no alert about items (#1429)', async () => {
        const id = await held(1)
        await movedWithNoAnswer(id, 'hang')
        for (const table of PAYMENT_TABLES) till().waiter.addRound(table, [{ article: '2003' }])
        await removed()
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        expect(await ended(id)).toMatchObject({ back: true })
        expect(await claims(id)).toEqual([false])
        expect(await openAlerts(id)).not.toContain('payment_stranded')
      })

      it.each(BESIDE)(
        'its bill on a third table after refused moves back, %s: locked, and free once it is back (#1429)',
        async (_, beside) => {
          const id = await leftBehind(await held('all'), () => takenAway(beside), 2)
          expect(await movesBack(id)).toBe(2)
          await drive(id, 2)
          await stillLocked(id)
          // Two tries recorded the same two lines: they are the payment's once.
          expect(await linesLeft(id)).toEqual([2])
          backFrom('30002')
          await drive(id, 2)
          expect(await ended(id)).toMatchObject({ back: true })
          expect(await claims(id)).toEqual([false, false])
          expect(await checked(id)).toEqual(['not_found', 'back'])
          expect(await openAlerts(id)).not.toContain('payment_stranded')
          // The other bill stays where it is.
          expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(beside)
        },
      )

      it('the refused move back held only part of its items: never kept, locked (#1429)', async () => {
        const id = await held('all')
        let voided = false
        beforeCall = (method) => {
          const bill = openBillsOn(PAYMENT_TABLES)[0]
          const row = bill?.rows.find((one) => one.article === '2001')
          if (method !== 'readTable' || voided || bill === undefined || row === undefined) return
          voided = true
          till().waiter.voidLine(bill.id, row.id)
        }
        await leftBehind(id, () => takenAway([]), 1)
        expect(voided).toBe(true)
        expect(await linesLeft(id)).toEqual([])
        backFrom('30002')
        await drive(id, 2)
        await stillLocked(id)
        expect(await checked(id)).toEqual(['not_recorded'])
      })

      it('its bill closed under the move back: not proven, locked (#1429)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await removed()
        beforeCall = (method) => {
          if (method === 'undoIsolate') landTheOldClose()
        }
        await drive(id, 3)
        expect(await steps(id)).toContain('undoIsolate:refused:bill_closed')
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        await stillLocked(id)
      })

      it('the worker stopped right after the move back landed: free at the next run, no alert (#1429)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await removed()
        await killAfter(id, 'undoIsolate', 'done')
        expect(rowsOn(GUEST)).toEqual(['2001', '2002'])
        await drive(id, 1)
        expect(await stored(id)).toMatchObject({ state: 'not_charged', payment_table_id: null })
        expect(await ended(id)).toMatchObject({ back: true })
        expect(await claims(id)).toEqual([false])
        expect(await openAlerts(id)).not.toContain('payment_stranded')
      })

      it('the same stop, the items moved on, a bill like it on the payment table: locked (#1429)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        const table = openBillsOn(PAYMENT_TABLES)[0]?.table ?? ''
        await removed()
        await killAfter(id, 'undoIsolate', 'done')
        const bill = openBillsOn([GUEST]).find((one) => one.rows.includes(movedRow()))
        till().waiter.moveLines(bill?.id ?? '', [{ row: movedRow().id }], '30002')
        // Its only line is like the payment's own, so the next move back takes it.
        till().waiter.addRound(table, [{ article: '2002', quantity: '2' }])
        await drive(id, 3)
        expect(await movesBack(id)).toBe(2)
        // That move was answered `done`, and says nothing of the lines the earlier one took.
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        await stillLocked(id)
      })

      it('the same stop, the items moved on, a waiter’s bill with one like line there: it stays, locked (#1452)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        const table = openBillsOn(PAYMENT_TABLES)[0]?.table ?? ''
        await removed()
        await killAfter(id, 'undoIsolate', 'done')
        const bill = openBillsOn([GUEST]).find((one) => one.rows.includes(movedRow()))
        till().waiter.moveLines(bill?.id ?? '', [{ row: movedRow().id }], '30002')
        till().waiter.addRound(table, [{ article: '2002', quantity: '2' }, { article: '2003' }])
        await drive(id, 3)
        expect(await movesBack(id)).toBe(1)
        expect(rowsOn(table)).toEqual(['2002', '2003'])
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        await stillLocked(id)
      })

      it('the same stop, then a waiter moved the items on: locked, the team told (#1429)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await removed()
        await killAfter(id, 'undoIsolate', 'done')
        const bill = openBillsOn([GUEST]).find((one) => one.rows.includes(movedRow()))
        till().waiter.moveLines(bill?.id ?? '', [{ row: movedRow().id }], '30002')
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        await stillLocked(id)
        // The move back recorded the lines, so the reading can free them once they are back.
        expect(await linesLeft(id)).toEqual([1])
        backFrom('30002')
        await pass(id, BETWEEN_RUNS_MS)
        await drive(id, 2)
        expect(await ended(id)).toMatchObject({ back: true })
      })

      it('a move back that landed with no lines recorded: not proven, locked (#1429)', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await removed()
        await killAfter(id, 'undoIsolate', 'done')
        await withOwnerClient(db.ownerUrl, async (client) => {
          await client.query('begin')
          await client.query('set local session_replication_role = replica')
          await client.query(
            `update restro.payment_steps set lines = null
              where payment_id = $1 and step = 'undoIsolate' and outcome = 'attempting'`,
            [id],
          )
          await client.query('commit')
        })
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        await stillLocked(id)
        expect(await linesLeft(id)).toEqual([])
      })

      it('its bill still on the payment table, with an item of a waiter added: not kept as gone (#1429)', async () => {
        const id = await held(1)
        let added = false
        beforeCall = async (method) => {
          const own = openBillsOn(PAYMENT_TABLES)[0]
          if (method !== 'readTable' || added || own === undefined) return
          // After the last refused move back, before the reading that keeps what was left.
          if ((await stored(id))?.state !== 'not_charged') return
          added = true
          till().waiter.addRound(own.table, [{ article: '2003' }])
        }
        await leftBehind(id)
        expect(added).toBe(true)
        expect(openBillsOn(PAYMENT_TABLES).map((bill) => bill.rows.length)).toEqual([2])
        expect(await linesLeft(id)).toEqual([])
        await stillLocked(id)
      })

      it('the payment table freed first by another payment: looked for later, and free', async () => {
        const id = await leftBehind(await held(1))
        const parked = '30002'
        parkedOn(parked)
        await reconnected()
        const other = await held(0)
        await drive(other)
        expect(await stored(other)).toMatchObject({ state: 'captured' })
        expect(await stored(id)).toMatchObject({ state: 'not_charged', payment_table_id: null })
        await stillLocked(id)

        for (const bill of openBillsOn([parked])) {
          till().waiter.moveLines(
            bill.id,
            bill.rows.map((row) => ({ row: row.id })),
            GUEST,
          )
        }
        await read()
        await recoverAfterDowntime(id)
        await drive(id, 1)
        expect(await ended(id)).toMatchObject({ back: true })
        expect(await claims(id)).toEqual([false])
        expect(await checked(id)).toEqual(['not_found', 'back'])

        // Nothing is left to look for.
        sent.length = 0
        await pass(id, 120_000)
        await untouched(id)
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        expect(sent.filter((job) => Object(job.options).singletonKey === id)).toEqual([])
      })

      it('the guests gone before the items were back: not looked for again', async () => {
        const id = await leftBehind(await held(1))
        await query('update restro.payments set payment_table_id = null where id = $1', [id])
        await query(
          `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
            where ended_at is null and id = (select sitting_id from restro.payments where id = $1)`,
          [id],
        )
        movedOnTheTill()
        await pass(id, 120_000)
        await untouched(id)
        sent.length = 0
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        expect(sent.filter((job) => Object(job.options).singletonKey === id)).toEqual([])
        await drive(id, 1)
        expect(await ended(id)).toMatchObject({ back: false })
      })
    })

    it('a stranded cancel: not charged, staff told, and "Moved back" does not free the items', async () => {
      const id = await held(1)
      slipSentOrderOntoPaymentTable()
      fault({ on: 'moveRows', from: 2, times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
      // The till never moves the items back, and the release of the hold never lands.
      for (let run = 0; run < 40; run += 1) {
        engine.fault('release', { kind: 'server_error' })
        await drive(id, 1)
        if ((await stored(id))?.state === 'cancelling') break
        await pass(id, BETWEEN_RUNS_MS)
      }
      expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: 'stranded' })
      engine.clearFaults()
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
      })
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
      expect(await claims(id)).toEqual([true])

      await movedBackByHand()
      expect(await answerStranded(id)).toMatchObject({
        status: 'accepted',
        details: { state: 'done' },
      })
      await reconnected()
      await drive(id, 2)
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await claims(id)).toEqual([true])
      expect(await refusedAs('all')).toMatchObject({ code: 'being_paid' })
    })

    /** The provider lets the payment's hold go by itself: a later reading shows it gone. */
    const goneAtProvider = async (id: string) =>
      engine.release({
        accountRef: own(),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        idempotencyKey: `gone-${id}`,
      })
    /**
     * A capture with no answer, then a refused one after which Restro learned that the card can't be
     * charged any more: the worker dies right after it recorded `last`.
     */
    async function answeredAfter(last: 'capture:unknown' | 'release:done' | 'release:unknown') {
      const id = await unanswered('timeout_before')
      if (last === 'capture:unknown') await goneAtProvider(id)
      if (last === 'release:unknown') engine.fault('release', { kind: 'land_then_timeout' })
      engine.fault('capture', { kind: 'refuse' })
      const [step = '', outcome = ''] = last.split(':')
      await killAfter(id, step, outcome)
      engine.clearFaults()
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      return id
    }

    it.each([
      ['its hold read as gone', 'capture:unknown', 'unknown', 'gone'],
      ['its hold let go', 'release:done', 'done', null],
      ['its release read as landed', 'release:unknown', 'unknown', 'landed'],
    ] as const)(
      'a capture with no answer, then %s: not charged, the items back and free (#1523)',
      async (_, last, outcome, answer) => {
        const before = rowsOn(POS_TABLE)
        const id = await answeredAfter(last)
        const [step] = last.split(':')
        const recorded = await query<{ outcome: string; answer: string | null }>(
          `select outcome, answer from restro.payment_steps
            where payment_id = $1 and step = $2 order by seq desc limit 1`,
          [id, step],
        )
        expect(recorded).toEqual([{ outcome, answer }])
        await removed()
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({
          state: 'not_charged',
          reason: 'access_removed',
          captured_minor: null,
          settled: true,
        })
        expect(await moneyOf(id)).toEqual({
          counted: ONE_NOT_CHARGED,
          listedUnknown: false,
          looks: [],
        })
        expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
        expect(await ended(id)).toMatchObject({ back: true, form: false })
        expect(rowsOn(POS_TABLE)).toEqual(before)
        expect(await claims(id)).toEqual([false])
        expect(calls('closeBill')).toBe(0)
      },
    )

    it('a capture with no answer, its hold gone, and the removal while the items go back: it ends once they are (#1523)', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await answeredAfter('capture:unknown')
      await killAfter(id, 'undoIsolate', 'attempting')
      expect(await stored(id)).toMatchObject({ state: 'isolated' })
      expect(rowsOn(POS_TABLE)).not.toEqual(before)
      await removed()
      const moving: string[] = []
      const seeing = {
        ...env(),
        onStep: async ({ step, outcome }: { readonly step: string; readonly outcome: string }) => {
          moving.push(`${step}:${outcome} ${(await stored(id))?.state}`)
        },
      }
      for (let run = 0; run < 3; run += 1) {
        // The move the worker died in may still land until the read-back window is over.
        await pass(id, TIMINGS.readBackWindowMs)
        await preparePayment(seeing, target(id), deps()).catch((error) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
      }
      // The move back is recorded while the payment is open, never on one that had ended.
      expect(moving).toContain('undoIsolate:done isolated')
      expect(moving.filter((said) => !said.endsWith(' isolated'))).toEqual([])
      expect(await stored(id)).toMatchObject({ state: 'not_charged', settled: true })
      expect(await ended(id)).toMatchObject({ back: true })
      expect(rowsOn(POS_TABLE)).toEqual(before)
      expect(await alertsOf(id)).not.toContain('payment_outcome_unknown:null')
    })

    it('a capture with no answer: outcome unknown, the team and staff told, the items never free', async () => {
      const id = await unanswered()
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'outcome_unknown',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
      })
      expect(await ended(id)).toMatchObject({ back: false, form: false, kept: true })
      expect(await alertsOf(id)).toEqual([
        'payment_outcome_unknown:null',
        'payment_stranded:calls.see',
      ])
      expect(calls('closeBill')).toBe(0)
      await movedBackByHand()
      await reconnected()
      const moved = (await lines()).length - 1
      expect(await refusedAs(moved)).toMatchObject({ code: 'being_paid' })
      // Nothing frees them by itself, a later run included.
      await drive(id, 2)
      expect(await claims(id)).toEqual([true])
      expect(await refusedAs(moved)).toMatchObject({ code: 'being_paid' })

      // "Payment table is clear" on Tonight answers the alert, and nothing else.
      expect(await answerStranded(id)).toMatchObject({
        status: 'accepted',
        details: { state: 'done' },
      })
      expect(await stored(id)).toMatchObject({ state: 'outcome_unknown', captured_minor: null })
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await claims(id)).toEqual([true])
      expect(await refusedAs(moved)).toMatchObject({ code: 'being_paid' })
      const night = await readNightPayments(pool, {
        tenantId,
        venueId: demo.venueId,
        actor: managerActor(),
      })
      expect(night.ok && night.payments.unknown.map((row) => row.paymentId)).toContain(id)
    })

    it('unanswered, then read as still held, then refused: still unknown', async () => {
      const id = await unanswered('timeout_before')
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      // A refusal with a reading that says "held" ends the payment. This one has no reading.
      engine.clearFaults()
      engine.fault('capture', { kind: 'refuse' })
      await drive(id, 1, watching({ before: () => engine.failReads() }))
      engine.clearFaults()
      const captures = (await steps(id)).filter((step) => step.startsWith('capture:'))
      expect(captures).toContain('capture:unknown:not_landed')
      expect(captures.at(-1)).toMatch(/^capture:refused/)
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'outcome_unknown' })
    })

    it('the worker died with the capture sent: unknown', async () => {
      const id = await held(1)
      await killAfter(id, 'capture', 'attempting')
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'outcome_unknown' })
    })

    // Every answer that is not "the venue removed Restro" keeps the payment open (D213).
    it.each<[string, () => void]>([
      ['refused access (401, 403) with no removal notice', () => engine.revokeAccess(own())],
      [
        'a restricted account (another 403)',
        () => {
          engine.restrictAccount(own(), ['card_payments'])
          engine.failReads()
          engine.fault('capture', { kind: 'refuse', code: 'account_restricted' })
        },
      ],
      [
        'a timeout',
        () => {
          engine.failReads()
          engine.fault('capture', { kind: 'timeout_before' })
        },
      ],
      [
        'an outage',
        () => {
          engine.failReads()
          engine.fault('capture', { kind: 'server_error' })
        },
      ],
    ])('%s: the payment stays open', async (_what, happens) => {
      const id = await unanswered('timeout_before')
      for (let run = 0; run < 3; run += 1) {
        happens()
        await drive(id, 1)
      }
      // Nothing says the access was removed, so the job never asked to end it.
      expect(await notEnded(id)).toEqual([])
      const { result } = await worker({ type: 'payment.account_gone', paymentId: id })
      expect(result).toMatchObject({
        status: 'accepted',
        details: { changed: false, notEnded: 'account_not_removed' },
      })
      expect(await stored(id)).toMatchObject({ captured_minor: null, settled: false })
      expect(await claims(id)).toEqual([true])
      expect(await alertsOf(id)).not.toContain('payment_outcome_unknown:null')
    })

    it('no recorded account: never closed by this rule', async () => {
      const id = await unanswered()
      await query('update restro.payments set provider_account_ref = null where id = $1', [id])
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'checked', settled: false })
      // The job itself said why, and once, however often it looked.
      expect(await notEnded(id)).toEqual(['account_unrecorded'])
      const { result } = await worker({ type: 'payment.account_gone', paymentId: id })
      expect(result).toMatchObject({
        status: 'accepted',
        details: { changed: false, notEnded: 'account_unrecorded' },
      })
      expect(await notEnded(id)).toEqual(['account_unrecorded'])
    })

    it('no recorded account and nothing removed: the job goes on and says nothing', async () => {
      const id = await unanswered()
      await query('update restro.payments set provider_account_ref = null where id = $1', [id])
      await drive(id, 3)
      expect(await notEnded(id)).toEqual([])
    })

    it('money already taken when the access goes: kept on the payment, which goes on as before', async () => {
      const id = await held(1)
      await query('update restro.payments set captured_minor = amount_minor where id = $1', [id])
      const before = await stored(id)
      await removed()
      await preparePayment(env(), target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
      expect(await notEnded(id)).toEqual(['payment_captured'])
      expect(await stored(id)).toMatchObject({ captured_minor: before?.captured_minor })
      expect((await stored(id))?.state).not.toBe('not_charged')
    })

    it('a removal at the account used before: only the payment there ends, the new one is taken', async () => {
      const before = await held(1)
      await removed()
      await reconnected()
      const now = await held(0)
      await drive(before, 3)
      await drive(now)
      expect(await stored(before)).toMatchObject({ state: 'not_charged' })
      expect(await stored(now)).toMatchObject({ state: 'captured' })
      expect(await alertsOf(now)).toEqual([])
    })

    it('two jobs at once: ended once, told once', async () => {
      const id = await unanswered()
      await removed()
      const both = await Promise.all([
        worker({ type: 'payment.account_gone', paymentId: id }),
        worker({ type: 'payment.account_gone', paymentId: id }),
      ])
      expect(both.map(({ result }) => result.details?.changed).sort()).toEqual([false, true])
      expect((await states(id)).filter((state) => state === 'outcome_unknown')).toHaveLength(1)
      expect(await alertsOf(id)).toEqual([
        'payment_outcome_unknown:null',
        'payment_stranded:calls.see',
      ])
    })

    it('a payment waiting for its table is ended by the recovery, and its bill reads free', async () => {
      const id = await held(1)
      await removed()
      await recoverAfterDowntime(id)
      await preparePayment(env(), target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect((await lines()).map((line) => line.beingPaid)).toEqual([false, false])
    })
  })

  describe('a payment Restro will never charge: its capture stopped (#1290)', () => {
    const {
      asWorker,
      stop,
      attempt,
      records,
      atTheSameMoment,
      pausePaying,
      liftPaying,
      readAccount,
    } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    const own = () => providerRef(accountRef)
    const stopped = { status: 'accepted', details: { changed: true } }
    afterEach(async () => {
      engine.clearFaults()
      await payingIs('connected', false)
    })
    const payingIs = (state: 'connected' | 'lost_access', paused: boolean) =>
      query(
        `update restro.payment_accounts
            set state = $2, paying_paused_at = case when $3 then now() end where venue_id = $1`,
        [demo.venueId, state, paused],
      )
    /** The provider as it is, with the captures it is asked for. */
    const watching = (captures: WatchedCaptures = {}, over: PaymentProvider = provider) => {
      const { provider: watched, captured } = watchedProvider(over, captures)
      return { overrides: { providers: new Map([[SIM_PAY_KIND, watched]]) }, captured }
    }
    /** One run of the worker, with `then` right after it records `step` `outcome`. */
    async function runUntil(id: string, step: string, then: () => Promise<unknown>) {
      const acting = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (`${recorded.step}:${recorded.outcome}` === step) await then()
        },
      }
      await preparePayment(acting, target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
    }
    const captureSteps = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))
    /** Nothing was charged: the hold let go on the provider's answer, the bill as it was. */
    async function letGo(id: string, alerts: readonly string[]) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason: 'paying_paused',
        captured_minor: null,
        payment_table_id: null,
        settled: true,
      })
      expect(await captureSteps(id)).toEqual([])
      expect((await steps(id)).slice(-2)).toEqual(['release:attempting', 'release:done'])
      expect(engine.paymentsOf(own(), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(paymentTablesEmpty()).toBe(true)
      expect(calls('closeBill')).toBe(0)
      expect(await alertsOf(id)).toEqual(alerts)
    }

    it('while it waits for a payment table: the hold let go, nothing moved on the bill', async () => {
      const id = await held(1)
      expect(await stop(id)).toMatchObject(stopped)
      await drive(id)
      await letGo(id, [])
      expect(await steps(id)).not.toContain('isolateLines:attempting')
      expect(await alertsOf(id)).toEqual([])
    })

    it('with its items on the payment table: they go back, then the hold is let go', async () => {
      const id = await held(1)
      await runUntil(id, 'isolateLines:done', async () => {
        expect(await stop(id)).toMatchObject(stopped)
      })
      await drive(id)
      await letGo(id, ['payment_check_failed:calls.see'])
    })

    it('between the last check and the capture: the attempt is refused, and it ends the same', async () => {
      const id = await held(1)
      const { overrides, captured } = watching(
        {},
        duringTheFirstRead(provider, async () => {
          expect(await steps(id)).toContain('isolateLines:done')
          expect(await stop(id)).toMatchObject(stopped)
        }),
      )
      const { retries } = await drive(id, 40, overrides)
      expect(await records(id)).toBe(1)
      expect(captured).toEqual([])
      await letGo(id, ['payment_check_failed:calls.see'])
      // Told apart from a step that was not recorded: never tried again and again.
      expect(retries).toEqual([])
    })

    it('with the card form still open: the form is closed, and no card is ever asked again', async () => {
      const started = await payStart(1)
      if (!started.ok || started.result.status !== 'accepted')
        throw new Error('the Pay was refused')
      const id = started.result.subjectId as string
      await preparePayment(env(), target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
      expect(await stop(id)).toMatchObject(stopped)
      await drive(id, 6)
      await letGo(id, [])
    })

    it('is written once: the same command again changes nothing', async () => {
      const id = await held(1)
      expect(await stop(id)).toMatchObject(stopped)
      expect(await stop(id)).toMatchObject({ status: 'accepted', details: { changed: false } })
      expect(await records(id)).toBe(1)
      expect(await stored(id)).toMatchObject({ state: 'held' })
      // Settled since: the record still stands, and says so.
      await drive(id)
      expect(await stop(id)).toMatchObject({ status: 'accepted', details: { changed: false } })
      expect(await records(id)).toBe(1)
    })

    it('is written by its own command only, and refuses a capture alone', async () => {
      const id = await held(1)
      const step = (name: string, outcome = 'attempting') =>
        asWorker({
          type: 'payment.step',
          paymentId: id,
          step: name,
          outcome,
          answer: null,
          idempotencyKey: `${id}-${name}`,
        } as Parameters<typeof asWorker>[0])
      expect((await step('stopCapture', 'done')).status).not.toBe('accepted')
      expect(await records(id)).toBe(0)
      expect(await stop(id)).toMatchObject(stopped)
      expect(await step('capture')).toMatchObject({ status: 'refused', code: 'capture_stopped' })
      expect(await step('release')).toMatchObject({ status: 'accepted' })
      expect(await captureSteps(id)).toEqual([])
    })

    it('is refused while a capture has no answer, and the guest is charged once', async () => {
      const id = await held(1)
      const moved = engine.movedMinor(own())
      engine.fault('capture', { kind: 'land_then_timeout' })
      await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
      expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
      expect(await stop(id)).toMatchObject({ status: 'refused', code: 'capture_unanswered' })
      expect(await records(id)).toBe(0)
      engine.clearFaults()
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(engine.movedMinor(own()) - moved).toBe(2_200)
    })

    it('is refused once the money is taken, and once the payment is over', async () => {
      const paid = await held(1)
      await killAfter(paid, 'payAndClose', 'attempting')
      expect(await stored(paid)).toMatchObject({ state: 'checked', captured_minor: '2200' })
      expect(await stop(paid)).toMatchObject({ status: 'refused', code: 'payment_captured' })
      expect(await records(paid)).toBe(0)

      const over = await held(0)
      engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
      await drive(over)
      expect(await stored(over)).toMatchObject({ state: 'released', settled: true })
      expect(await stop(over)).toMatchObject({ status: 'refused', code: 'payment_final' })
      expect(await records(over)).toBe(0)
    })

    it.each(['the attempt first', 'the record first'])(
      'the attempt and the record at the same moment, %s: one of them stands',
      async (order) => {
        const id = await held(1)
        const attemptFirst = order === 'the attempt first'
        const answers = await atTheSameMoment(
          id,
          attemptFirst ? attempt : stop,
          attemptFirst ? stop : attempt,
        )
        expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'refused'])
        expect(answers[1]).toMatchObject({
          code: attemptFirst ? 'capture_unanswered' : 'capture_stopped',
        })
        expect(await records(id)).toBe(attemptFirst ? 0 : 1)
        expect(await captureSteps(id)).toEqual(attemptFirst ? ['capture:attempting'] : [])
      },
    )

    it.each([0, 4, 8, 16, 32])(
      'the worker at its capture and the record %i ms after the last read: charged, or stopped',
      async (after) => {
        const id = await held(1)
        let answer: ReturnType<typeof stop> | undefined
        const { overrides, captured } = watching(
          {},
          duringTheFirstRead(provider, async () => {
            // Not awaited: the worker goes on to its attempt meanwhile.
            answer = new Promise((resolve) => setTimeout(resolve, after)).then(() => stop(id))
          }),
        )
        await drive(id, 40, overrides)
        const isStopped = (await answer)?.status === 'accepted'
        expect(await records(id)).toBe(isStopped ? 1 : 0)
        expect(captured).toHaveLength(isStopped ? 0 : 1)
        expect(await stored(id)).toMatchObject(
          isStopped
            ? { state: 'released', captured_minor: null }
            : { state: 'captured', captured_minor: '2200' },
        )
      },
    )

    it('is refused once the bill is closed on the till, before and after a person answers', async () => {
      const id = await closedBeforeD202()
      expect(await stop(id)).toMatchObject({ status: 'refused', code: 'close_attempted' })
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      expect(await stop(id)).toMatchObject({ status: 'refused', code: 'close_attempted' })
      expect(await records(id)).toBe(0)
    })

    // The provider refuses Restro's access, not the card (D214, number 2): another card can't help.
    describe('a capture refused because the provider refuses Restro’s access', () => {
      /** What a refused access leaves behind: the refusal, then the record, then the items back. */
      async function endedByAccess(id: string, code: string) {
        expect(await stored(id)).toMatchObject({
          state: 'released',
          reason: 'access_refused',
          captured_minor: null,
          payment_table_id: null,
          settled: true,
        })
        expect(await captureSteps(id)).toEqual(['capture:attempting', `capture:refused:${code}`])
        expect(await records(id)).toBe(1)
        const all = await steps(id)
        const recorded = all.findIndex((step) => step.startsWith('stopCapture:'))
        expect(recorded).toBeGreaterThan(all.indexOf(`capture:refused:${code}`))
        expect(recorded).toBeLessThan(all.indexOf('undoIsolate:attempting'))
        expect(all.slice(-2)).toEqual(['release:attempting', 'release:done'])
        expect(engine.paymentsOf(own(), id as never)).toEqual([
          expect.objectContaining({ status: 'released' }),
        ])
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
        expect(paymentTablesEmpty()).toBe(true)
        expect(calls('closeBill')).toBe(0)
        // The table's own alert, whatever the proof then finds out about the venue's account.
        expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
        expect(await alertReasons(id)).toEqual(['access_refused'])
        // The alert names the provider, and the Log's line keeps what the alert was about.
        const [raised] = await query<{ provider: string; reason: string }>(
          `select a.details->>'providerKind' as provider,
                  (select l.details->>'reason' from restro.log_entries l
                    where l.venue_id = a.venue_id and l.kind = 'alert.raised' and l.reason = a.kind
                    order by l.seq desc limit 1) as reason
             from restro.alerts a
            where a.subject_id = $1`,
          [id],
        )
        expect(raised).toEqual({ provider: SIM_PAY_KIND, reason: 'access_refused' })
      }
      const alertReasons = async (id: string) =>
        (
          await query<{ reason: string | null }>(
            `select details->>'reason' as reason from restro.alerts
              where subject_id = $1 order by kind`,
            [id],
          )
        ).map((row) => row.reason)

      it.each(['access_lost', 'account_restricted'] as const)(
        '%s: it says so, the capture is stopped before the items go back, and one attempt was made',
        async (code) => {
          const id = await held(1)
          engine.fault('capture', { kind: 'refuse', code })
          const { overrides, captured } = watching()
          const { retries } = await drive(id, 40, overrides)
          await endedByAccess(id, code)
          expect(captured).toHaveLength(1)
          expect(retries).toEqual([])
        },
      )

      /** The venue's own open alerts about paying. */
      const venueAlerts = async () =>
        (
          await query<{ kind: string }>(
            `select kind from restro.alerts
              where venue_id = $1 and subject_id = $1 and done_at is null and kind like 'pay%'
              order by kind`,
            [demo.venueId],
          )
        ).map((row) => row.kind)
      const read = { code: 'no_access', call: 'read as the account', status: 403 } as const
      const answers = (why: 'access' | 'permission') =>
        ({ ...read, answer: 'refused', why, requestId: 'req_simacting' }) as const
      const unread = { ...read, answer: 'unknown', status: null, requestId: null } as const

      // Whoever serves the table and whoever may pause paying are different people: each is told.
      it.each([
        ['finds everything in order', () => vi.spyOn(engine, 'readAccess'), []],
        ['proves nothing', () => vi.spyOn(engine, 'readPlatform').mockReturnValue(unread), []],
        [
          'finds a permission missing',
          () => vi.spyOn(engine, 'readAccess').mockReturnValue(answers('permission')),
          ['payment_permission_missing'],
        ],
        [
          "finds Restro's own key at fault",
          () => vi.spyOn(engine, 'readPlatform').mockReturnValue(answers('access')),
          ['payment_key_refused'],
        ],
        [
          'finds the account refusing Restro',
          () => vi.spyOn(engine, 'readAccess').mockReturnValue(answers('access')),
          ['payment_access_refused', 'payment_access_refused_team'],
        ],
      ] as const)(
        'the proof %s: the table is told all the same (#1290)',
        async (_case, during, told) => {
          const id = await held(1)
          engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
          const watched = during()
          try {
            await drive(id)
            await watch.settled()
            await endedByAccess(id, 'access_lost')
            expect(await venueAlerts()).toEqual(told)
          } finally {
            watched.mockRestore()
          }
        },
      )

      /** A pause for the account's refusal as the worker stores it. */
      const refusedPause = () =>
        stepBreaker(
          closedBreaker(),
          { kind: 'refused', cause: 'access_refused' },
          Date.now(),
          () => 0.5,
        ).state

      it('the venue is paused for it already: the next table is told too (#1290)', async () => {
        const id = await held(1)
        const refusing = vi.spyOn(engine, 'readAccess').mockReturnValue(answers('access'))
        try {
          engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
          // Another table's refusal pauses the venue once this one's attempt is recorded: any
          // earlier, and no capture is asked for at all.
          await runUntil(id, 'capture:attempting', () =>
            query(
              `update restro.payment_accounts
                  set paying_paused_at = now(), breaker = $2::jsonb where venue_id = $1`,
              [demo.venueId, JSON.stringify(refusedPause())],
            ),
          )
          await drive(id)
          await watch.settled()
          await endedByAccess(id, 'access_lost')
          // The pause's own alerts were raised with it: this table adds none about the venue.
          expect(await venueAlerts()).toEqual([])
        } finally {
          refusing.mockRestore()
        }
      })

      // The proof runs beside the worker, so its pause can land at any moment after the refusal.
      it('the pause lands before the worker’s own record: the table is told why all the same', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
        await runUntil(id, 'capture:refused', pausePaying)
        expect(await records(id)).toBe(1)
        await drive(id)
        await endedByAccess(id, 'access_lost')
      })

      it('the pause lands before the refusal and the worker dies after it: the table is told why', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
        // The attempt is recorded and unanswered as the pause lands, so the pause leaves it alone.
        const { overrides } = watching({ before: pausePaying })
        await killAfter(id, 'capture', 'refused', overrides)
        expect(await records(id)).toBe(0)
        await drive(id)
        await endedByAccess(id, 'access_lost')
      })

      it('the access back and every job run again: never captured', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
        const { overrides, captured } = watching()
        // The items are on their way back when the access returns.
        await runUntil(id, 'capture:refused', async () => engine.clearFaults())
        for (let run = 0; run < 3; run += 1) {
          await drive(id, 40, overrides)
          await pass(id, 120_000)
          await untouched(id)
          await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        }
        await endedByAccess(id, 'access_lost')
        expect(captured).toEqual([])
        expect(await attempt(id)).toMatchObject({ status: 'refused' })
      })

      it('the worker dies right after the record: it still ends by the refused access', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
        await killAfter(id, 'capture', 'refused')
        expect(await stop(id, 'access_refused')).toMatchObject(stopped)
        engine.clearFaults()
        const { overrides, captured } = watching()
        await drive(id, 40, overrides)
        await endedByAccess(id, 'access_lost')
        expect(captured).toEqual([])
      })

      it('the card itself refused: ends as before, with nothing stopped', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'released', reason: 'capture_refused' })
        expect(await records(id)).toBe(0)
        expect(await alertsOf(id)).toEqual(['payment_check_failed:calls.see'])
        expect(await alertReasons(id)).toEqual([null])
      })
    })

    // Paying stops at the venue: an outage's pause, or the provider restricting the account.
    describe('paying stops while a payment is under way', () => {
      const STOPS = [
        ['an outage’s pause', pausePaying, liftPaying, STOPPED_BY.outage],
        [
          'the account restricted',
          () => readAccount(accountRef, false),
          () => readAccount(accountRef, true),
          STOPPED_BY.restriction,
        ],
      ] as const
      // The pause and the account's daily read leave more on the account than `payingIs` puts back.
      afterEach(() =>
        query(
          `update restro.payment_accounts
              set checks = jsonb_set(checks - 'lostReason', '{cardPayments}', 'true'),
                  breaker = '{}'::jsonb
            where venue_id = $1`,
          [demo.venueId],
        ),
      )
      /** Paying is back, and every job runs again. */
      async function backAndRunAgain(
        id: string,
        back: () => ReturnType<typeof liftPaying>,
        overrides: Partial<PaymentJobDeps>,
      ) {
        expect(await back()).toMatchObject({ status: 'accepted' })
        for (let run = 0; run < 3; run += 1) {
          await drive(id, 40, overrides)
          await pass(id, 120_000)
          await untouched(id)
          await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        }
      }
      /** A Pay whose card form is not made yet. */
      async function started(): Promise<string> {
        const answer = await payStart(1)
        if (!answer.ok || answer.result.status !== 'accepted')
          throw new Error('the Pay was refused')
        return answer.result.subjectId as string
      }
      const formOf = async (id: string) =>
        (
          await query<{ form: unknown }>(
            'select form_values as form from restro.payments where id = $1',
            [id],
          )
        )[0]?.form

      it.each(STOPS)(
        '%s with the items moved: recorded with it, and never captured after it lifts',
        async (_, stopPaying, back, cause) => {
          const id = await held(1)
          await runUntil(id, 'isolateLines:done', async () => {
            expect(await stopPaying()).toMatchObject({ status: 'accepted' })
            expect(await records(id)).toBe(1)
          })
          const { overrides, captured } = watching()
          await backAndRunAgain(id, back, overrides)
          expect(captured).toEqual([])
          expect(await records(id)).toBe(1)
          await letGo(id, ['payment_check_failed:calls.see'])
          expect(await causesOf(id)).toEqual([`payment.state > ${cause}`])
        },
      )

      it.each(STOPS)(
        '%s that stays: the items go back and the hold goes before it lifts',
        async (_, stopPaying) => {
          const id = await held(1)
          await runUntil(id, 'isolateLines:done', stopPaying)
          const { overrides, captured } = watching()
          const { retries } = await drive(id, 40, overrides)
          expect(captured).toEqual([])
          expect(retries).toEqual([])
          await letGo(id, ['payment_check_failed:calls.see'])
        },
      )

      it('the worker restarted in between: the recovery ends it, paying still stopped', async () => {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        await pausePaying()
        await recoverAfterDowntime(id)
        await drive(id)
        await letGo(id, ['payment_check_failed:calls.see'])
      })

      it('its capture unanswered: nothing is recorded, and the guest is charged once', async () => {
        const id = await held(1)
        const moved = engine.movedMinor(own())
        engine.fault('capture', { kind: 'land_then_timeout' })
        await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
        expect(await pausePaying()).toMatchObject({ status: 'accepted', details: { paused: true } })
        expect(await records(id)).toBe(0)
        engine.clearFaults()
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(engine.movedMinor(own()) - moved).toBe(2_200)
      })

      it('its capture never landed: read back while paying is stopped, then let go', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'timeout_before' })
        await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
        expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
        await pausePaying()
        expect(await records(id)).toBe(0)
        engine.clearFaults()
        const { overrides, captured } = watching()
        await drive(id, 40, overrides)
        expect(captured).toEqual([])
        expect(await stored(id)).toMatchObject({ state: 'released', captured_minor: null })
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      })

      it('its capture never landed and the release is not answered: held back between tries', async () => {
        const id = await held(1)
        engine.fault('capture', { kind: 'timeout_before' })
        await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
        await pausePaying()
        engine.clearFaults()
        const releases = async () =>
          (await steps(id)).filter((step) => step.startsWith('release:attempting'))
        engine.fault('release', { kind: 'timeout_before' })
        await drive(id, 1)
        expect(await releases()).toHaveLength(1)
        // The guest's open phone runs it again at once: nothing more is sent.
        for (let run = 0; run < 3; run += 1) await drive(id, 1)
        expect(await releases()).toHaveLength(1)
        expect(await records(id)).toBe(0)
        expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
        // A minute later it is tried again, and the payment is let go.
        await pass(id, 60_000)
        await drive(id)
        expect(await records(id)).toBe(1)
        expect(await stored(id)).toMatchObject({ state: 'released', captured_minor: null })
      })

      it('the attempt is refused in core while paying is stopped, record or no record', async () => {
        const id = await held(1)
        await payingIs('connected', true)
        expect(await records(id)).toBe(0)
        expect(await attempt(id)).toMatchObject({ status: 'refused', code: 'paying_stopped' })
        await payingIs('lost_access', false)
        expect(await attempt(id)).toMatchObject({ status: 'refused', code: 'paying_stopped' })
        expect(await captureSteps(id)).toEqual([])
        await payingIs('connected', false)
        expect(await attempt(id)).toMatchObject({ status: 'accepted' })
      })

      it('between the worker’s last look and its attempt: the record instead of a charge', async () => {
        const id = await held(1)
        const { overrides, captured } = watching(
          {},
          // Paying stopped with nothing recorded, as when the pause met another payment’s command.
          duringTheFirstRead(provider, () => payingIs('connected', true)),
        )
        const { retries } = await drive(id, 40, overrides)
        expect(captured).toEqual([])
        expect(await records(id)).toBe(1)
        expect(retries).toEqual([])
        await letGo(id, ['payment_check_failed:calls.see'])
      })

      it.each(['the attempt first', 'the pause first'])(
        'the attempt and the pause at the same moment, %s: one of them stands',
        async (order) => {
          const id = await held(1)
          const attemptFirst = order === 'the attempt first'
          const answers = await atTheSameMoment(
            id,
            attemptFirst ? attempt : pausePaying,
            attemptFirst ? pausePaying : attempt,
          )
          // The pause always stands: an attempt under way must not keep paying open.
          expect(answers.map((answer) => answer.status)).toEqual(
            attemptFirst ? ['accepted', 'accepted'] : ['accepted', 'refused'],
          )
          expect(await records(id)).toBe(attemptFirst ? 0 : 1)
          expect(await captureSteps(id)).toEqual(attemptFirst ? ['capture:attempting'] : [])
        },
      )

      it('the card held after paying stopped: recorded with the hold, and let go', async () => {
        const id = await started()
        await preparePayment(env(), target(id), deps())
        engine.guest.pay(providerRef((await stored(id))?.provider_payment_ref ?? ''))
        await payingIs('connected', true)
        expect(await records(id)).toBe(0)
        await checkPayment(env(), target(id), deps())
        expect(await stored(id)).toMatchObject({ state: 'held' })
        expect(await records(id)).toBe(1)
        const { overrides, captured } = watching()
        await payingIs('connected', false)
        await drive(id, 40, overrides)
        expect(captured).toEqual([])
        await letGo(id, [])
      })

      it('between the hold’s call and its answer: no card form, and the hold is let go', async () => {
        const id = await started()
        const answers: unknown[] = []
        const { overrides } = watching(
          {},
          duringTheHold(provider, async (made) => {
            await pausePaying()
            // What the worker records next: core opens no form, not even for a moment.
            answers.push(await asWorker({ type: 'payment.hold_created', paymentId: id, ...made }))
          }),
        )
        await drive(id, 1, overrides)
        expect(answers).toMatchObject([{ status: 'accepted', details: { state: 'cancelling' } }])
        expect(await records(id)).toBe(1)
        expect(await formOf(id)).toBeNull()
        await drive(id, 6)
        expect(await formOf(id)).toBeNull()
        await letGo(id, [])
      })

      it('recorded before its form was made: no card form opens, paying back or not', async () => {
        const id = await started()
        expect(await stored(id)).toMatchObject({ state: 'requested' })
        await pausePaying()
        expect(await records(id)).toBe(1)
        await liftPaying()
        const { overrides } = watching()
        await drive(id, 6, overrides)
        expect(await formOf(id)).toBeNull()
        expect(await stored(id)).toMatchObject({
          state: 'released',
          reason: 'paying_paused',
          captured_minor: null,
          settled: true,
        })
        expect(await causesOf(id)).toEqual([`payment.state > ${STOPPED_BY.outage}`])
        // No card was ever asked for a hold.
        expect(engine.paymentsOf(own(), id as never)).toEqual([])
      })

      it('the card form open: closed, whoever pays into it, and nothing is taken', async () => {
        const id = await started()
        await preparePayment(env(), target(id), deps())
        await pausePaying()
        expect(await records(id)).toBe(1)
        await liftPaying()
        // Nothing but the recovery’s pass looks at it again.
        sent.length = 0
        await pass(id, 120_000)
        await untouched(id)
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        const { overrides, captured } = watching()
        for (const job of sent.filter((one) => one.name === JOB_NAMES.paymentCheck)) {
          expect(job.options).toMatchObject({ singletonKey: id })
          await checkPayment(env(), target(id), deps(overrides))
        }
        // The check hands it on at once: its form does not stay open until its deadline.
        expect(sent.map((job) => job.name)).toContain(JOB_NAMES.paymentPrepare)
        await drive(id, 6, overrides)
        expect(captured).toEqual([])
        await letGo(id, [])
      })

      it('the bill closed on the till: the pause leaves it alone', async () => {
        const id = await closedBeforeD202()
        await pausePaying()
        expect(await records(id)).toBe(0)
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        expect(await records(id)).toBe(0)
        expect(await attempt(id)).toMatchObject({ status: 'refused', code: 'paying_stopped' })
        expect(await captureSteps(id)).toEqual([])
      })

      it('the bill closed and a capture unanswered: read back while paying is stopped', async () => {
        const moved = engine.movedMinor(own())
        const id = await closedBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        engine.fault('capture', { kind: 'land_then_timeout' })
        await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
        expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
        engine.clearFaults()
        await pausePaying()
        const { overrides, captured } = watching()
        await drive(id, 4, overrides)
        expect(captured).toEqual([])
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(engine.movedMinor(own()) - moved).toBe(2_200)
      })

      it('the bill closed and a capture that never landed: it waits, and is asked again after', async () => {
        const moved = engine.movedMinor(own())
        const id = await closedBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        engine.fault('capture', { kind: 'timeout_before' })
        await drive(id, 1, watching({ before: () => engine.failReads() }).overrides)
        engine.clearFaults()
        await pausePaying()
        const { overrides, captured } = watching()
        const waiting = await drive(id, 4, overrides)
        expect(captured).toEqual([])
        expect(waiting.retries).toEqual([])
        expect(waiting.row).toMatchObject({ state: 'unconfirmed', reason: 'receipt_printed' })
        await liftPaying()
        await recoverAfterDowntime(id)
        await drive(id, 40, overrides)
        expect(captured).toHaveLength(1)
        expect(engine.movedMinor(own()) - moved).toBe(2_200)
      })
    })

    // The bill is closed on the till: this payment is never stopped, it waits.
    it.each([
      ['paused', () => payingIs('connected', true)],
      ['without the venue’s access', () => payingIs('lost_access', false)],
    ])(
      'the bill closed already and paying %s: no attempt, and captured once when paying is back',
      async (_, stopPaying) => {
        const moved = engine.movedMinor(own())
        const id = await closedBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        const told = await alertsOf(id)

        await stopPaying()
        sent.length = 0
        const { overrides, captured } = watching()
        const waiting = await drive(id, 4, overrides)
        expect(captured).toEqual([])
        expect(await captureSteps(id)).toEqual([])
        expect(waiting.row).toMatchObject({ state: 'unconfirmed', reason: 'receipt_printed' })
        // It neither fails nor queues itself, and tells nobody anything new: the recovery's pass
        // brings it back.
        expect(waiting.retries).toEqual([])
        expect(sent).toEqual([])
        expect(await alertsOf(id)).toEqual(told)

        await payingIs('connected', false)
        await recoverAfterDowntime(id)
        await drive(id, 40, overrides)
        expect(captured).toHaveLength(1)
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(engine.movedMinor(own()) - moved).toBe(2_200)
      },
    )

    // An account Restro was removed from never comes back, so nothing is waited for there: the
    // provider refuses the capture, and an owner is told the bill is closed and the card not charged.
    describe('the bill closed already and Restro removed from its account', () => {
      const access = removedAccess({
        pool: () => pool,
        query,
        engine,
        providerKind: SIM_PAY_KIND,
        venue: () => ({ tenantId, venueId: demo.venueId }),
      })
      afterEach(async () => {
        engine.clearFaults()
        await access.noticeOfRemoval(accountRef)
        accountRef = await access.reconnect()
      })
      const REFUSED = ['capture:attempting', 'capture:refused:access_lost']
      const bills: readonly (readonly [string, () => Promise<string>])[] = [
        ['closed', closedNotCharged],
        ['answered "Receipt printed"', receiptPrinted],
      ]
      async function receiptPrinted(): Promise<string> {
        const id = await closedBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        return id
      }
      /** `closed`, as D127's worker left it when it died between the close and the capture. */
      async function closedNotCharged(): Promise<string> {
        const id = await closedBeforeD202()
        await withOwnerClient(db.ownerUrl, async (client) => {
          await client.query('begin')
          await client.query('set local session_replication_role = replica')
          await client.query(
            `update restro.payments set state = 'closed', reason = null, settled_at = null
              where id = $1`,
            [id],
          )
          await client.query('commit')
        })
        return id
      }

      it.each(bills)(
        '%s: the refusal ends it, and an owner is told, the pause of the removal or not',
        async (_, bill) => {
          const id = await bill()
          await access.remove(accountRef)
          await payingIs('lost_access', true)
          const { row } = await drive(id)
          expect(await captureSteps(id)).toEqual(REFUSED)
          expect(row).toMatchObject({
            state: 'capture_failed',
            captured_minor: null,
            settled: true,
          })
          expect(await alertsOf(id)).toContain('payment_capture_failed:payments.todo_see')
          expect(engine.paymentsOf(own(), id as never)).toEqual([
            expect.objectContaining({ status: 'held' }),
          ])
        },
      )

      it.each(bills)(
        '%s, an earlier attempt unanswered, then the card refused: the hold goes before it ends',
        async (_, bill) => {
          const id = await bill()
          engine.failReads()
          engine.fault('capture', { kind: 'timeout_before' })
          await drive(id, 1)
          expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
          engine.clearFaults()
          engine.fault('capture', { kind: 'refuse' })
          await pass(id, BETWEEN_RUNS_MS)
          let atRelease: unknown
          const acting = {
            ...env(),
            onStep: async ({
              step,
              outcome,
            }: {
              readonly step: string
              readonly outcome: string
            }) => {
              if (step === 'release' && outcome === 'done') {
                atRelease ??= (await stored(id))?.state
              }
            },
          }
          await preparePayment(acting, target(id), deps()).catch((error) => {
            if (!(error instanceof PaymentStepRetry)) throw error
          })
          expect(['closed', 'unconfirmed']).toContain(atRelease)
          expect((await drive(id)).row).toMatchObject({
            state: 'capture_failed',
            captured_minor: null,
          })
          expect(engine.paymentsOf(own(), id as never)).toEqual([
            expect.objectContaining({ status: 'released' }),
          ])
        },
      )

      // Nobody knows whether the earlier attempt landed, and nobody can ask any more: it is never
      // called "not charged", and it is not asked again for ever.
      it.each(bills)(
        '%s, with an earlier attempt nobody knows the outcome of: not known if charged, a person told',
        async (_, bill) => {
          const id = await bill()
          engine.failReads()
          engine.fault('capture', { kind: 'timeout_before' })
          await drive(id, 1)
          expect(await captureSteps(id)).toEqual(['capture:attempting', 'capture:unknown:unknown'])
          const told = await alertsOf(id)

          await access.remove(accountRef)
          const { overrides, captured } = watching()
          const { row, retries } = await drive(id, 4, overrides)
          expect(row).toMatchObject({
            state: 'outcome_unknown',
            captured_minor: null,
            settled: true,
          })
          expect(captured).toEqual([])
          expect(retries).toEqual([])
          const added = (await alertsOf(id)).filter((alert) => !told.includes(alert))
          expect(added).toContain('payment_outcome_unknown:null')
          expect(added).toContain('payment_capture_failed:payments.todo_see')
          const [owners] = await query<{ outcome: string | null }>(
            `select details->>'outcome' as outcome from restro.alerts
              where subject_id = $1 and kind = 'payment_capture_failed'`,
            [id],
          )
          // Never told as "the card was not charged".
          expect(owners?.outcome).toBe('unknown')
        },
      )

      // The worker died between recording what became of the hold and ending the payment. The bill is
      // closed and its money owed, and no later run may ask the account again, so this ends it.
      it.each(
        bills.flatMap(([name, bill]) =>
          (
            [
              ['let go', 'done'],
              ['read as let go', 'unknown'],
            ] as const
          ).map(([how, outcome]) => [name, how, outcome, bill] as const),
        ),
      )(
        '%s, an earlier attempt unanswered, the hold %s just before the removal: it ends, and is not asked for ever (#1523)',
        async (_, __, outcome, bill) => {
          const id = await bill()
          engine.failReads()
          engine.fault('capture', { kind: 'timeout_before' })
          await drive(id, 1)
          engine.clearFaults()
          engine.fault('capture', { kind: 'refuse' })
          if (outcome === 'unknown') engine.fault('release', { kind: 'land_then_timeout' })
          await pass(id, BETWEEN_RUNS_MS)
          await killAfter(id, 'release', outcome)
          engine.clearFaults()
          expect(['closed', 'unconfirmed']).toContain((await stored(id))?.state)

          await access.remove(accountRef)
          const { overrides, captured } = watching()
          const { row, retries } = await drive(id, 4, overrides)
          expect(row).toMatchObject({
            state: 'outcome_unknown',
            captured_minor: null,
            settled: true,
          })
          expect(captured).toEqual([])
          expect(retries).toEqual([])
          const added = await alertsOf(id)
          expect(added).toContain('payment_outcome_unknown:null')
          expect(added).toContain('payment_capture_failed:payments.todo_see')
        },
      )

      it('still on Restro’s account, however long the answer takes: not ended', async () => {
        const id = await receiptPrinted()
        engine.failReads()
        engine.fault('capture', { kind: 'timeout_before' })
        await drive(id, 1)
        engine.revokeAccess(own())
        const { row } = await drive(id, 3)
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'receipt_printed' })
        expect(await alertsOf(id)).not.toContain('payment_outcome_unknown:null')
      })
    })
  })

  // A payment stopped before its close says one thing to staff, on Tonight and in the venue's
  // Telegram group: whether a card was charged, and what the guests can do (#1516).
  describe('what staff are told when one card’s payment stops before its close (#1516)', () => {
    const told = checkFailedTold({
      pool: () => pool,
      query,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      staff: () => ({ kind: 'user', userId: managerId, sessionId: 'session-manager' }),
    })
    const own = () => providerRef(accountRef)
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    const { stop } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    /** The payment's alerts, and whether each is still open. */
    const alertRows = (id: string) =>
      query(
        `select kind, done_at is null as open, details->>'code' as code, done_by as "doneBy"
           from restro.alerts where subject_id = $1 order by kind, done_at nulls last`,
        [id],
      )
    /** One run of the worker, with `then` right after it records `step` `outcome`. */
    async function runActing(id: string, step: string, then: () => Promise<unknown>) {
      const acting = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (`${recorded.step}:${recorded.outcome}` === step) await then()
        },
      }
      await preparePayment(acting, target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
    }
    const paymentRef = async (id: string) =>
      providerRef((await stored(id))?.provider_payment_ref ?? '')
    /** A person at the venue charges the held card in the provider's own dashboard. */
    const chargedByHand = async (id: string) =>
      engine.capture({
        accountRef: own(),
        paymentRef: await paymentRef(id),
        amountMinor: 2_200,
        idempotencyKey: `by-hand-${id}`,
      })
    const waitersBills = () => {
      for (const table of PAYMENT_TABLES)
        sim.host.engine.waiter.addRound(table, [{ article: '2003' }])
    }
    /** The move got no answer and never landed. */
    async function moveLost(id: string) {
      fault({ on: 'moveRows', fault: { kind: 'hang' } })
      await preparePayment(env(), target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    }
    // Every test starts at an account that works.
    afterEach(async () => {
      engine.clearFaults()
      const [account] = await query(
        'select state from restro.payment_accounts where account_ref = $1',
        [accountRef],
      )
      if (account?.state !== 'connected') accountRef = await access.reconnect()
    })

    it.each([
      ['the bill changed at the last check', async () => slipSentOrderOntoPaymentTable()],
      [
        'the card was refused',
        async () => engine.fault('capture', { kind: 'refuse', code: 'capture_refused' }),
      ],
      [
        'the hold was gone at the provider',
        async (id: string) => {
          const ref = await paymentRef(id)
          let done = false
          beforeCall = (method) => {
            if (method !== 'readIsolated' || done) return
            done = true
            engine.release({ accountRef: own(), paymentRef: ref, idempotencyKey: `${id}:gone` })
          }
        },
      ],
      [
        'a waiter’s bill took the payment table',
        async (id: string) => {
          await moveLost(id)
          waitersBills()
        },
      ],
      [
        'a waiter’s bill took the payment table, the items in sight nowhere',
        async (id: string) => {
          await moveLost(id)
          waitersBills()
          const till = sim.host.engine
          const bill = till.state.bills.find(
            (one) => one.table === POS_TABLE && one.rows.some((row) => row.article === '2002'),
          )
          const row = bill?.rows.find((one) => one.article === '2002')
          till.waiter.moveLines(bill?.id ?? '', [{ row: row?.id ?? '' }], '30002')
        },
      ],
      [
        'paying was stopped with the items on the payment table',
        async (id: string) => runActing(id, 'isolateLines:done', () => stop(id)),
      ],
    ])('%s: no card was charged', async (_name, happens) => {
      const moved = engine.movedMinor(own())
      const id = await held(1)
      await happens(id)
      await drive(id)
      expect(engine.movedMinor(own())).toBe(moved)
      expect(await told(id)).toEqual(toldEverywhere('not_charged'))
    })

    it('the provider refused Restro’s access: that, and the provider is named', async () => {
      const id = await held(1)
      engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'released', captured_minor: null })
      expect(await told(id)).toEqual(toldEverywhere('access_refused'))
    })

    it('the venue removed Restro at the provider: no card was charged, and no paying again there', async () => {
      const id = await held(1)
      await killAfter(id, 'isolateLines', 'done')
      await access.remove(accountRef)
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'not_charged', captured_minor: null })
      expect(await told(id)).toEqual(toldEverywhere('access_removed'))
    })

    describe('the provider says later that the card was charged (#1529)', () => {
      /** The payment ended with the card not charged, as access was gone. Restro is let in again. */
      async function endedNotCharged(): Promise<string> {
        const id = await held(1)
        await killAfter(id, 'isolateLines', 'done')
        engine.refuseAccess(own())
        await access.noticeOfRemoval(accountRef)
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'not_charged', captured_minor: null })
        expect(await told(id)).toEqual(toldEverywhere('access_removed'))
        engine.allowAccess(own())
        return id
      }
      /** The provider's notice, stored and handled by the worker's notice job. */
      async function noticed(
        event: { readonly id: string; readonly object: string },
        kind: string,
      ) {
        await recordProviderNotice(pool, {
          providerKind: SIM_PAY_KIND,
          live: false,
          notice: {
            id: event.id,
            type: kind,
            kind: kind as 'refund' | 'dispute',
            accountRef: own(),
            objectRef: providerRef(event.object),
            providerAt: null,
          },
          jobId: 'late-notice',
        })
        await handleProviderNotices(
          { pool, log, now: () => clock, jobId: `notices-${randomUUID()}`, queue },
          { providers: new Map([[SIM_PAY_KIND, provider]]) },
        )
      }
      const done = async (id: string) => {
        const [alert] = await query(
          `select id from restro.alerts
            where subject_id = $1 and kind = 'payment_check_failed' and done_at is null`,
          [id],
        )
        const { result } = await applyService(
          pool,
          { type: 'alert.done', alertId: alert?.id as string },
          {
            tenantId,
            venueId: demo.venueId,
            origin: 'staff',
            actor: { kind: 'user', userId: managerId, sessionId: 'session-manager' },
            jobId: `req-${randomUUID()}`,
          },
        )
        expect(result).toMatchObject({ status: 'accepted' })
      }

      it('the alert is open: its words change, and nothing is raised twice', async () => {
        const id = await endedNotCharged()
        await chargedByHand(id)
        await noticed(engine.bank.opensDispute(own(), await paymentRef(id)), 'dispute')
        expect(await told(id)).toEqual(toldEverywhere('late'))
        expect(await alertRows(id)).toMatchObject([{ kind: 'payment_check_failed', open: true }])
        // Restro moves no money for it.
        expect(await stored(id)).toMatchObject({ state: 'not_charged', captured_minor: null })
        expect(
          await query('select * from restro.payment_refunds where payment_id = $1', [id]),
        ).toEqual([])
      })

      it('the alert was done: it is raised once more, however often the charge is read', async () => {
        const id = await endedNotCharged()
        await done(id)
        await chargedByHand(id)
        await noticed(engine.bank.opensDispute(own(), await paymentRef(id)), 'dispute')
        const rows = [
          { kind: 'payment_check_failed', open: false },
          { kind: 'payment_check_failed', open: true },
        ]
        const open = async () =>
          (await alertRows(id)).sort((a, b) => Number(a.open) - Number(b.open))
        expect(await open()).toMatchObject(rows)
        expect(await told(id)).toEqual(toldEverywhere('late'))
        await noticed(engine.venue.refundsInDashboard(own(), await paymentRef(id), 100), 'refund')
        expect(await open()).toMatchObject(rows)
        // Cleared again by somebody who may follow up payments: another reading raises nothing.
        await done(id)
        await noticed(engine.venue.refundsInDashboard(own(), await paymentRef(id), 200), 'refund')
        expect((await alertRows(id)).map((row) => row.open)).toEqual([false, false])
      })
    })

    describe('the hold is refused its release after the alert', () => {
      it('Done was tapped, then the card turns out charged by hand: staff are told so', async () => {
        const id = await held(1)
        slipSentOrderOntoPaymentTable()
        engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        await drive(id)
        const [refused] = await query(
          `select id from restro.alerts where subject_id = $1 and kind = 'payment_release_refused'`,
          [id],
        )
        const { result } = await applyService(
          pool,
          { type: 'alert.done', alertId: refused?.id as string },
          {
            tenantId,
            venueId: demo.venueId,
            origin: 'staff',
            actor: { kind: 'user', userId: managerId, sessionId: 'session-manager' },
            jobId: `req-${randomUUID()}`,
          },
        )
        expect(result).toMatchObject({ status: 'accepted' })
        await chargedByHand(id)
        await drive(id, 1)
        const rows = await alertRows(id)
        expect(rows).toEqual([
          { kind: 'payment_check_failed', open: false, code: null, doneBy: 'system' },
          {
            kind: 'payment_release_refused',
            open: false,
            code: 'not_supported',
            doneBy: `user:${managerId}`,
          },
          { kind: 'payment_release_refused', open: true, code: 'already_captured', doneBy: null },
        ])
        // The release is tried again: nothing is raised twice.
        await drive(id, 3)
        expect(await alertRows(id)).toEqual(rows)
      })

      it('the card was charged by hand: the alert closes, and the refused release is told instead', async () => {
        const id = await held(1)
        slipSentOrderOntoPaymentTable()
        await runActing(id, 'release:attempting', () => chargedByHand(id))
        await drive(id)
        const rows = await alertRows(id)
        expect(rows).toEqual([
          { kind: 'payment_check_failed', open: false, code: null, doneBy: 'system' },
          {
            kind: 'payment_release_refused',
            open: true,
            code: 'already_captured',
            doneBy: null,
          },
        ])
        // The Log keeps both alerts.
        const logged = await query(
          `select l.reason from restro.log_entries l
             join restro.payments p on p.sitting_id = l.sitting_id and l.at >= p.created_at
            where p.id = $1 and l.kind = 'alert.raised' order by l.reason`,
          [id],
        )
        expect(logged.map((row) => row.reason)).toEqual([
          'payment_check_failed',
          'payment_release_refused',
        ])
      })

      it('for any other reason: nothing was charged, and the alert stays', async () => {
        const id = await held(1)
        slipSentOrderOntoPaymentTable()
        engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        await drive(id)
        expect(await alertRows(id)).toMatchObject([
          { kind: 'payment_check_failed', open: true },
          { kind: 'payment_release_refused', open: true, code: 'not_supported' },
        ])
        expect(await told(id)).toEqual(toldEverywhere('not_charged'))
      })

      it('for another reason, then the card is charged by hand: told as charged, once', async () => {
        /** What one pass of the worker's delivery sends Restro's team about a refused release. */
        const teamTold = async (minutes: number) => {
          const texts: string[] = []
          await deliverAlerts({
            pool,
            log: { warn: console.warn, error: console.error },
            now: () => new Date(Date.now() + minutes * 60_000),
            push: null,
            telegram: {
              async sendMessage(chatId, text) {
                texts.push(text)
                return { chatId, messageId: texts.length }
              },
              async editMessage() {},
              async answerCallback() {},
              async getMe() {
                return { username: 'restro_bot' }
              },
              async getUpdates() {
                return []
              },
            },
            teamChatId: '-1001517',
          })
          return texts.filter((text) => text.includes('при доставчика на плащания'))
        }
        /** Every row that holds money, or a step that moves it. */
        const money = async (id: string) => ({
          payment: await query(
            `select state, reason, amount_minor, captured_minor, refunded_minor, settled_at
               from restro.payments where id = $1`,
            [id],
          ),
          refunds: await query('select * from restro.payment_refunds where payment_id = $1', [id]),
          holds: await query('select * from restro.payment_holds where payment_id = $1', [id]),
          steps: await query(
            'select step, outcome, answer from restro.payment_steps where payment_id = $1 order by seq',
            [id],
          ),
          moved: engine.movedMinor(own()),
        })
        const logged = (id: string) =>
          query(
            `select l.kind, l.reason from restro.log_entries l
               join restro.payments p on p.sitting_id = l.sitting_id and l.at >= p.created_at
              where p.id = $1 order by l.seq`,
            [id],
          )
        await teamTold(5)

        const id = await held(1)
        slipSentOrderOntoPaymentTable()
        engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        await drive(id)
        expect(await teamTold(10)).toEqual([expect.stringContaining('Картата не е таксувана')])

        await chargedByHand(id)
        const before = await money(id)
        expect(before.payment).toMatchObject([{ state: 'cancelling', captured_minor: null }])
        await drive(id, 1)
        expect(await alertRows(id)).toEqual([
          { kind: 'payment_check_failed', open: false, code: null, doneBy: 'system' },
          { kind: 'payment_release_refused', open: false, code: 'not_supported', doneBy: 'system' },
          { kind: 'payment_release_refused', open: true, code: 'already_captured', doneBy: null },
        ])
        // Restro moves no money for it, as before: the payment waits for the provider.
        expect(await money(id)).toEqual(before)
        // Told of the charge, and never that the payment is cancelled at the provider after all.
        expect(await teamTold(15)).toEqual([expect.stringContaining('Картата е таксувана.')])

        const entries = await logged(id)
        const rows = await alertRows(id)
        await drive(id, 3)
        expect(await alertRows(id)).toEqual(rows)
        expect(await logged(id)).toEqual(entries)
        expect(await money(id)).toEqual(before)
        expect(await teamTold(16)).toEqual([])
      })
    })
  })

  describe('the model', () => {
    /** A timeout, an error or a refusal at each POS write; `from: 2` is the move back. */
    const POS_FAULTS: FaultRule[] = [
      { on: 'moveRows', fault: { kind: 'hang' } },
      { on: 'moveRows', fault: { kind: 'landsThenHangs' } },
      { on: 'moveRows', fault: { kind: 'landsLate' } },
      { on: 'moveRows', fault: { kind: 'fail' } },
      { on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } },
      { on: 'moveRows', from: 2, fault: { kind: 'hang' } },
      { on: 'moveRows', from: 2, fault: { kind: 'landsThenHangs' } },
      { on: 'moveRows', from: 2, fault: { kind: 'landsLate' } },
      { on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } },
      { on: 'closeBill', fault: { kind: 'hang' } },
      { on: 'closeBill', fault: { kind: 'landsThenHangs' } },
      { on: 'closeBill', fault: { kind: 'landsLate' } },
      { on: 'closeBill', fault: { kind: 'fail' } },
      { on: 'closeBill', fault: { kind: 'refuse', code: 'bill_locked' } },
    ]
    const PROVIDER_FAULTS = [
      ['capture', { kind: 'timeout_before' }],
      ['capture', { kind: 'land_then_timeout' }],
      ['capture', { kind: 'server_error' }],
      ['capture', { kind: 'refuse', code: 'capture_refused' }],
      ['release', { kind: 'timeout_before' }],
      ['release', { kind: 'land_then_timeout' }],
      ['release', { kind: 'server_error' }],
    ] as const
    const pick = fc.constantFrom<number | 'all'>(0, 1, 'all')
    /** The connector calls a happening comes right before: the `nth` of that call in the night. */
    const MOMENTS = [
      'readTable',
      'isolateLines',
      'readIsolated',
      'payAndClose',
      'undoIsolate',
    ] as const
    const moment = fc.record({
      before: fc.constantFrom(...MOMENTS),
      nth: fc.integer({ min: 1, max: 3 }),
    })
    /** A waiter at the POS's own front end (`engine.waiter`), on the real table or a payment table. */
    const waiterAct = fc.record({
      kind: fc.constant('waiter' as const),
      at: moment,
      where: fc.constantFrom('real' as const, 'payment' as const),
      act: fc.constantFrom(
        'void' as const,
        'void_part' as const,
        'move_away' as const,
        'add' as const,
        'close_cash' as const,
      ),
      row: fc.nat({ max: 2 }),
    })
    /**
     * Something at the provider outside the route, and its notice: the hold's notice again, a
     * stale `failed`, the hold cancelled or run out, the capture's notice, a refund the venue makes
     * in its dashboard. The notice comes now, late (after the first runs) or twice.
     */
    const providerAct = fc.record({
      kind: fc.constant('provider' as const),
      at: moment,
      payment: fc.constantFrom(0, 1),
      event: fc.constantFrom(
        'held' as const,
        'failed' as const,
        'cancelled' as const,
        'expired' as const,
        'captured' as const,
        'refunded' as const,
      ),
      notice: fc.constantFrom('now' as const, 'late' as const, 'twice' as const),
    })
    type WaiterAct = typeof waiterAct extends fc.Arbitrary<infer T> ? T : never
    type ProviderAct = typeof providerAct extends fc.Arbitrary<infer T> ? T : never
    type Happening = WaiterAct | ProviderAct
    const nights = fc.record({
      picks: fc.tuple(pick, fc.option(pick, { nil: null })),
      pos: fc.subarray(POS_FAULTS, { maxLength: 3 }),
      provider: fc.option(fc.constantFrom(...PROVIDER_FAULTS), { nil: null }),
      slip: fc.boolean(),
      order: fc.array(fc.constantFrom(0, 1), { minLength: 1, maxLength: 4 }),
      happenings: fc.array(fc.oneof(waiterAct, providerAct), { maxLength: 3 }),
      /** The manager taps the answer again, and another taps the other one. */
      tapsAgain: fc.boolean(),
      /** A late write lands inside the read-back window, or after it (C52). */
      lateLanding: fc.constantFrom(LATE_LANDING_MS, PAST_WINDOW_MS),
      /** How long after the managers' answers the worker's next runs come. */
      lag: fc.constantFrom(0, 30_000),
    })
    /** A refund the venue makes in its dashboard. */
    const REFUND_MINOR = 500
    const DAY_MS = 24 * 60 * 60 * 1000
    /** Where a waiter moves a line away to. */
    const OTHER_TABLE = '30002'

    // 25 nights on the real database take about 95 s alone; with the whole suite running, the
    // file's 120 s is a false failure.
    it('takes the money before any close, never gives it back on its own, shares no line and no table, matches the till', async () => {
      await fc.assert(
        fc.asyncProperty(nights, async (night) => {
          await reset(night.lateLanding)
          const ids: string[] = []
          for (const picked of night.picks) {
            if (picked === null) continue
            const id = await tryHeld(picked)
            if (id !== null) ids.push(id)
          }
          fault(...night.pos)
          if (night.provider !== null) engine.fault(night.provider[0], night.provider[1])
          // A waiter's sent order onto the payment's bill after the move, before the last check.
          const slip: Happening[] = night.slip
            ? [
                {
                  kind: 'waiter',
                  at: { before: 'readIsolated', nth: 1 },
                  where: 'payment',
                  act: 'add',
                  row: 0,
                },
              ]
            : []
          const played = await play([...slip, ...night.happenings], ids)
          // The payments' jobs in the night's order, then each until nothing is left to do. What
          // never came comes after the first runs; a manager answers each close the POS did not
          // confirm, as the till shows it.
          for (const which of night.order) {
            const id = ids[which]
            if (id === undefined) continue
            try {
              await preparePayment(env(), target(id), deps())
            } catch (error) {
              if (!(error instanceof PaymentStepRetry)) throw error
            }
          }
          // Two answers at most: the second when the items are not back on the table.
          for (let sentOrder = 0; sentOrder < 4; sentOrder += 1) {
            for (const id of ids) await drive(id)
            if (sentOrder === 0) await played.rest()
            await played.settled()
            if (sentOrder === 3) break
            for (const id of ids) await answerAsTheTillShows(id, played, night.tapsAgain)
            if (night.lag > 0) await passAll(ids, night.lag)
          }
          await played.end()
          await invariants(ids, played)
        }),
        {
          numRuns: 25,
          examples: [
            // The provider cancels the hold while a late close waits for its answer: the payment
            // is released as expired (Restro sends no release) and the owners are told (CI seed
            // -1494489421).
            [
              {
                picks: [0, null],
                pos: [{ on: 'closeBill', fault: { kind: 'landsLate' } }],
                provider: null,
                slip: false,
                order: [0],
                happenings: [
                  {
                    kind: 'provider',
                    at: { before: 'undoIsolate', nth: 1 },
                    payment: 0,
                    event: 'cancelled',
                    notice: 'now',
                  },
                ],
                tapsAgain: false,
                lateLanding: 20_000,
                lag: 0,
              },
            ],
            // A close that lands after the read-back window, the money taken before it (D202): the
            // manager's answer, whatever the till shows by then, never gives the money back.
            [
              {
                picks: [1, null],
                pos: [{ on: 'closeBill', fault: { kind: 'landsLate' } }],
                provider: null,
                slip: false,
                order: [0],
                happenings: [],
                tapsAgain: true,
                lateLanding: PAST_WINDOW_MS,
                lag: 30_000,
              },
            ],
            // A close that never lands while the POS refuses every move: the money is taken, so
            // nothing is moved back and the manager closes it on the till (D202).
            [
              {
                picks: [1, null],
                pos: [
                  { on: 'closeBill', fault: { kind: 'hang' } },
                  {
                    on: 'moveRows',
                    from: 2,
                    times: 100,
                    fault: { kind: 'refuse', code: 'bill_locked' },
                  },
                ],
                provider: null,
                slip: false,
                order: [0],
                happenings: [],
                tapsAgain: true,
                lateLanding: LATE_LANDING_MS,
                lag: 0,
              },
            ],
            // The same, with a waiter's identical sent order on the real table before the close: the
            // twin line is no proof that the payment's line is back.
            [
              {
                picks: [0, null],
                pos: [{ on: 'closeBill', fault: { kind: 'landsLate' } }],
                provider: null,
                slip: false,
                order: [0],
                happenings: [
                  {
                    kind: 'waiter',
                    at: { before: 'payAndClose', nth: 1 },
                    where: 'real',
                    act: 'add',
                    row: 0,
                  },
                ],
                tapsAgain: false,
                lateLanding: PAST_WINDOW_MS,
                lag: 30_000,
              },
            ],
            // A capture whose server error the provider keeps under its key while every hold runs
            // out: nothing charged and no close (D202), never tried again forever (CI seed
            // 1085069335).
            [
              {
                picks: [1, 0],
                pos: [{ on: 'closeBill', fault: { kind: 'landsThenHangs' } }],
                provider: ['capture', { kind: 'server_error' }],
                slip: true,
                order: [0],
                happenings: [
                  {
                    kind: 'provider',
                    at: { before: 'undoIsolate', nth: 2 },
                    payment: 0,
                    event: 'expired',
                    notice: 'now',
                  },
                ],
                tapsAgain: false,
                lateLanding: 20_000,
                lag: 0,
              },
            ],
            // The hold runs out at the provider right before the close, and the capture gets a
            // server error: the payment must still settle, never stay `checked` (CI seed
            // -950485348, replayed by the repair-review, RR-4).
            [
              {
                picks: [0, null],
                pos: [],
                provider: ['capture', { kind: 'server_error' }],
                slip: false,
                order: [0],
                happenings: [
                  {
                    kind: 'provider',
                    at: { before: 'payAndClose', nth: 1 },
                    payment: 0,
                    event: 'expired',
                    notice: 'now',
                  },
                ],
                tapsAgain: false,
                lateLanding: 20_000,
                lag: 0,
              },
            ],
          ],
        },
      )
    }, 300_000)

    /** Time passes for every payment's recorded steps and on the simulator. */
    async function passAll(ids: readonly string[], ms: number) {
      simClock.advance(ms)
      await query(
        `update restro.payment_steps set at = at - make_interval(secs => $2) where payment_id = any($1)`,
        [ids, ms / 1_000],
      )
    }

    /** A provider's notice as the notice route stores it. */
    interface Notice {
      readonly id: string
      readonly type: string
      readonly kind: 'payment' | 'refund'
      readonly object: string
    }

    /** What the night did outside the route, for the invariants. */
    interface Played {
      /** What never came (its call never happened) comes now, then the late notices. */
      rest(): Promise<void>
      /** Waits for the notice job's runs still going. */
      settled(): Promise<void>
      /** The refunds that waited for a capture, the notices still to come, the notice job again. */
      end(): Promise<void>
      /** The payments whose hold the provider dropped itself (cancelled, run out). */
      readonly dropped: ReadonlySet<string>
      /** The payment's close at the till: closed with Restro's card payment, and how much. */
      till(id: string): { readonly closed: boolean; readonly cardMinor: number }
    }

    /**
     * Plays the night's happenings, each right before its connector call. A waiter acts and the
     * provider moves at once; a notice is stored and handled by the notice job beside the route
     * (one run at a time, as `exclusive`), and the checks it queues run as pg-boss runs them.
     */
    async function play(happenings: readonly Happening[], ids: readonly string[]): Promise<Played> {
      const pending = [...happenings]
      const seen = new Map<string, number>()
      const late: Notice[] = []
      const refunds: string[] = []
      const dropped = new Set<string>()
      /** The bill each payment's close named. */
      const closes = new Map<string, string>()
      const refs = new Map<string, string>()
      for (const id of ids) refs.set(id, (await stored(id))?.provider_payment_ref ?? '')
      const account = providerRef(accountRef)
      const statusOf = (id: string) => engine.paymentsOf(account, id as never)[0]?.status
      let outside = 0
      let jobs: Promise<void> = Promise.resolve()
      const failures: unknown[] = []

      async function noticeJob() {
        const from = sent.length
        await handleProviderNotices(
          { pool, log, now: () => clock, jobId: `notices-${randomUUID()}`, queue },
          { providers: new Map([[SIM_PAY_KIND, provider]]) },
        )
        for (const job of sent.slice(from)) {
          if (job.name !== JOB_NAMES.paymentCheck) continue
          await checkPayment(env(), target((job.data as PaymentJob).paymentId), deps())
        }
      }
      function deliver(notice: Notice) {
        jobs = jobs.then(async () => {
          try {
            await recordProviderNotice(pool, {
              providerKind: SIM_PAY_KIND,
              live: false,
              notice: {
                id: notice.id,
                type: notice.type,
                kind: notice.kind,
                accountRef: account,
                objectRef: providerRef(notice.object),
                providerAt: null,
              },
              jobId: 'model-notice',
            })
            await noticeJob()
          } catch (error) {
            failures.push(error)
          }
        })
      }

      function providerDoes(id: string, event: ProviderAct['event']): Notice | null {
        const paymentRef = providerRef(refs.get(id) ?? '')
        const about = (type: string): Notice => ({
          id: `evt_${randomUUID()}`,
          type,
          kind: 'payment',
          object: paymentRef.provider,
        })
        if (event === 'cancelled') {
          // Cancelled outside Restro (a scripted fault at the release may take this call).
          const before = statusOf(id)
          outside += 1
          engine.release({
            accountRef: account,
            paymentRef,
            idempotencyKey: `${id}:outside:${outside}`,
          })
          if (before === 'held' && statusOf(id) === 'released') dropped.add(id)
          return about('payment.cancelled')
        }
        if (event === 'expired') {
          // The provider's clock passes every hold's capture-by: all of them run out.
          for (const other of ids) if (statusOf(other) === 'held') dropped.add(other)
          payClock.advance(engine.switches.holdDays * DAY_MS)
          return about('payment.expired')
        }
        if (event === 'refunded') {
          const [now] = engine.paymentsOf(account, id as never)
          if (now?.status !== 'captured' || now.capturedMinor - now.refundedMinor < REFUND_MINOR) {
            refunds.push(id)
            return null
          }
          const made = engine.venue.refundsInDashboard(account, paymentRef, REFUND_MINOR)
          return { id: made.id, type: made.type, kind: 'refund', object: made.object }
        }
        return about(`payment.${event}`)
      }

      function waiterDoes(act: WaiterAct) {
        const till = sim.host.engine
        till.settle()
        const tables = act.where === 'real' ? [POS_TABLE] : PAYMENT_TABLES
        const bill = till.state.bills.find(
          (b) => tables.includes(b.table) && b.state === 'open' && b.rows.length > 0,
        )
        const row = bill?.rows[act.row % bill.rows.length]
        if (bill === undefined || row === undefined) return
        try {
          if (act.act === 'void') till.waiter.voidLine(bill.id, row.id)
          else if (act.act === 'void_part') till.waiter.voidLine(bill.id, row.id, '1')
          else if (act.act === 'move_away') {
            till.waiter.moveLines(bill.id, [{ row: row.id }], OTHER_TABLE)
          } else if (act.act === 'add') {
            till.waiter.addRound(bill.table, [{ article: '2001' }], { bill: bill.id })
          } else till.waiter.closeBill(bill.id)
        } catch (error) {
          // What the POS does not let a waiter do is not done.
          const refused =
            error instanceof PosRefusal ||
            error instanceof SimSetupError ||
            error instanceof UndefinedBehaviour
          if (!refused) throw error
        }
      }

      function happen(happening: Happening) {
        if (happening.kind === 'waiter') {
          waiterDoes(happening)
          return
        }
        const id = ids[happening.payment]
        if (id === undefined) return
        const notice = providerDoes(id, happening.event)
        if (notice === null) return
        if (happening.notice === 'late') {
          late.push(notice)
          return
        }
        deliver(notice)
        // Sent again: once under the same event id (stored once), once as a new event.
        if (happening.notice === 'twice') late.push(notice, { ...notice, id: `${notice.id}-again` })
      }

      beforeCall = (method, args) => {
        if (method === 'payAndClose') {
          const request = args[1] as {
            readonly isolated: { readonly ref: { readonly pos: string } }
            readonly ref: string
          }
          closes.set(request.ref.replace(/-close$/, ''), request.isolated.ref.pos)
        }
        const nth = (seen.get(method) ?? 0) + 1
        seen.set(method, nth)
        for (const due of pending.filter((h) => h.at.before === method && h.at.nth === nth)) {
          pending.splice(pending.indexOf(due), 1)
          happen(due)
        }
        // Fixed order (F6): the notice jobs started so far finish before the call goes.
        return FIXED_ORDER ? jobs : undefined
      }

      const settled = async () => {
        await jobs
        if (failures.length > 0) throw failures[0]
      }
      return {
        dropped,
        settled,
        async rest() {
          for (const due of pending.splice(0)) happen(due)
          for (const notice of late.splice(0)) deliver(notice)
          await settled()
        },
        async end() {
          for (const id of refunds.splice(0)) {
            const notice = providerDoes(id, 'refunded')
            if (notice !== null) deliver(notice)
          }
          for (const notice of late.splice(0)) deliver(notice)
          await settled()
          // The notices that waited (a refund before the capture was recorded) are handled now.
          await noticeJob()
        },
        till(id) {
          const pos = sim.host.engine
          pos.settle()
          const bill = pos.state.bills.find((b) => b.id === closes.get(id))
          const api = new Set(pos.apiLogins().map((login) => login.id))
          const card = new Set(
            pos.state.paymentTypes.filter((type) => type.kind === 'card').map((type) => type.id),
          )
          const ours =
            bill?.state === 'closed'
              ? bill.payments.filter((p) => api.has(p.by) && card.has(p.type))
              : []
          return {
            closed: ours.length > 0,
            cardMinor: ours.reduce((sum, p) => sum + p.amountMinor, 0),
          }
        },
      }
    }

    /**
     * A manager looks at the till and answers a close the POS did not confirm, through
     * `payment.answer`: "Receipt printed" when Restro's card payment closed the bill, "No receipt"
     * otherwise; again when the items were not back on the table after a "No receipt", naming that
     * question. Tapping again changes nothing; another manager's other answer is refused. Late taps
     * on the first question once the second is asked (a second manager, a retry, an old push), and
     * an early one on the second, change nothing.
     */
    async function answerAsTheTillShows(id: string, played: Played, tapsAgain: boolean) {
      const row = await stored(id)
      if (row?.state !== 'unconfirmed') return
      if (!['close_unknown', 'close_refused', 'lines_not_back'].includes(row.reason ?? '')) return
      if (row.captured_minor !== null) {
        // "Paid by card, not closed on the till" (D202): "No receipt" is not an answer any more.
        expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
        const taken = played.till(id).closed ? 'receipt_printed' : 'close_on_till'
        expect(await answer(id, taken)).toMatchObject({
          status: 'accepted',
          details: { changed: true },
        })
        if (!tapsAgain) return
        expect(await answer(id, taken)).toMatchObject({
          status: 'accepted',
          details: { changed: false },
        })
        const other = taken === 'receipt_printed' ? 'close_on_till' : 'receipt_printed'
        expect(await answer(id, other)).toMatchObject({
          status: 'refused',
          code: 'payment_answered',
        })
        return
      }
      const answering = row.reason === 'lines_not_back' ? 'lines_not_back' : 'close'
      const stale = async () => {
        if (answering === 'lines_not_back') {
          expect(await answer(id, 'no_receipt', 'close')).toMatchObject({
            status: 'accepted',
            details: { changed: false },
          })
          expect(await answer(id, 'receipt_printed', 'close')).toMatchObject({
            status: 'refused',
            code: 'payment_answered',
          })
        } else {
          expect(await answer(id, 'no_receipt', 'lines_not_back')).toMatchObject({
            status: 'refused',
            code: 'payment_not_asked',
          })
        }
      }
      await stale()
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: row.reason })
      const value = played.till(id).closed ? 'receipt_printed' : 'no_receipt'
      expect(await answer(id, value, answering)).toMatchObject({
        status: 'accepted',
        details: { changed: true },
      })
      if (!tapsAgain) return
      expect(await answer(id, value, answering)).toMatchObject({
        status: 'accepted',
        details: { changed: false },
      })
      const other = value === 'receipt_printed' ? 'no_receipt' : 'receipt_printed'
      expect(await answer(id, other, answering)).toMatchObject({
        status: 'refused',
        code: 'payment_answered',
      })
      if (answering === 'lines_not_back') await stale()
    }

    async function invariants(ids: string[], played: Played) {
      const allSteps = await query<{
        payment_id: string
        step: string
        outcome: string
        answer: string | null
      }>(
        `select payment_id, step, outcome, answer from restro.payment_steps
          where payment_id = any($1) order by seq`,
        [ids],
      )
      for (const id of ids) {
        const row = await stored(id)
        // Every payment ends settled: a manager answered each close the POS did not confirm.
        expect(SETTLED).toContain(row?.state)
        expect(row?.settled).toBe(true)
        const own = allSteps.filter((step) => step.payment_id === id)
        const closeAttempt = own.findIndex(
          (step) => step.step === 'payAndClose' && step.outcome === 'attempting',
        )
        const [provider] = engine.paymentsOf(providerRef(accountRef), id as never)
        // The one release after a close Restro did not send: the provider dropped the hold itself
        // while the close waited for an answer, and the owners are told (#112).
        const expired = row?.state === 'released' && row.reason === 'expired'
        if (expired && closeAttempt >= 0) {
          expect(played.dropped.has(id)).toBe(true)
          expect(await alertsOf(id)).toContain('payment_hold_expired:payments.todo_see')
        }
        // 1. The money is taken before any close (D202): a close is sent only after a capture that
        // took it (done, or read back as landed).
        const taken = own.findIndex(
          (step) =>
            step.step === 'capture' && (step.outcome === 'done' || step.answer === 'landed'),
        )
        if (closeAttempt >= 0) {
          expect(taken).toBeGreaterThanOrEqual(0)
          expect(taken).toBeLessThan(closeAttempt)
        }
        // 2. Money taken is never given back on its own: no release after it, and the payment ends
        // captured (a manager's answer), never released or refunded by the route.
        if (taken >= 0) {
          expect(own.slice(taken).some((step) => step.step === 'release')).toBe(false)
          expect(row?.state).toBe('captured')
          expect(provider?.status).toBe('captured')
        }
        if (provider?.status === 'captured') expect(taken).toBeGreaterThanOrEqual(0)
        // A hold the provider dropped itself ends a payment only before its money was taken.
        if (expired) expect(closeAttempt).toBeLessThan(0)
        // 5. The money matches the till: a bill Restro closed was paid by the card it took, for
        // what the close put on the bill.
        const till = played.till(id)
        if (till.closed) {
          expect(provider?.status).toBe('captured')
          expect(provider?.capturedMinor).toBe(till.cardMinor)
          expect(row?.state).toBe('captured')
        }
        // Nothing taken: no close was ever sent, and the card was not charged.
        if (taken < 0) {
          expect(closeAttempt).toBeLessThan(0)
          expect(provider?.capturedMinor ?? 0).toBe(0)
        }
        if (row?.state === 'stranded') {
          expect(await alertsOf(id)).toContain('payment_stranded:calls.see')
        }
        if (row?.state === 'capture_failed')
          expect(await alertsOf(id)).toContain('payment_capture_failed:payments.todo_see')
        // 6. A refund the venue made is recorded from its notice.
        expect(Number(row?.refunded_minor ?? 0)).toBe(provider?.refundedMinor ?? 0)
      }
      // 6. Every notice was handled, however late or often it came.
      const [waiting] = await query<{ count: number }>(
        'select count(*)::int as count from restro.provider_notices where handled_at is null',
      )
      expect(waiting?.count).toBe(0)
      // 3. A line is never in two payments that went past the last check.
      const kept = await query<{ pos_line_ref: string }>(
        `select l.pos_line_ref from restro.payment_lines l
           join restro.payments p on p.tenant_id = l.tenant_id and p.id = l.payment_id
          where l.payment_id = any($1) and l.pos_line_ref is not null
            and p.state in ('closed', 'captured', 'unconfirmed', 'capture_failed', 'stranded')`,
        [ids],
      )
      const refs = kept.map((line) => line.pos_line_ref)
      expect(new Set(refs).size).toBe(refs.length)
      // 4. A payment table is held by one payment at a time: each claim finds it free.
      const entries = await query<{
        payment_id: string
        to_state: string
        reason: string | null
        table: string | null
      }>(
        `select payment_id, to_state, reason, details->>'paymentTableId' as table
           from restro.log_entries
          where kind = 'payment.state' and payment_id = any($1) order by seq`,
        [ids],
      )
      const holder = new Map<string, string>()
      for (const entry of entries) {
        if (entry.table === null) continue
        if (entry.reason === 'table_freed') {
          expect(holder.get(entry.table)).toBe(entry.payment_id)
          holder.delete(entry.table)
        } else if (entry.to_state === 'queued') {
          expect(holder.get(entry.table)).toBeUndefined()
          holder.set(entry.table, entry.payment_id)
        }
      }
    }
  })

  // Before the charge a "busy" answer means "ask again shortly": nothing was written, and the
  // payment's own wait (`queueEndsAt`) bounds the asking.
  describe('the POS answers "busy" before the charge (#1521)', () => {
    const BUSY = { kind: 'refuse', code: 'busy' } as const
    const MINUTE = 60_000
    const { stop, pausePaying, liftPaying } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    afterEach(async () => {
      engine.clearFaults()
      await query(
        `update restro.pauses set lifted_at = now() where venue_id = $1 and lifted_at is null`,
        [demo.venueId],
      )
    })
    /** What is left of the payment's wait, on the clock its runs read. */
    const waits = (id: string, ms: number) =>
      query('update restro.payments set queue_ends_at = $2 where id = $1', [
        id,
        new Date(clock.getTime() + ms),
      ])
    /** One run of the payment's job. */
    const run = async (id: string) => {
      await pass(id, 2_000)
      await preparePayment(env(), target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
    }
    const moves = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('isolateLines'))
    const ONE_NO = ['isolateLines:attempting', 'isolateLines:refused:busy']
    /** A Pay whose move the POS answered "busy" `times` times so far, its wait still running. */
    async function busyOnce(times = 1) {
      const id = await held(1)
      await waits(id, MINUTE)
      fault({ on: 'moveRows', times, fault: BUSY })
      sent.length = 0
      await run(id)
      expect(await moves(id)).toEqual(ONE_NO)
      expect(await stored(id)).toMatchObject({ state: 'queued', captured_minor: null })
      return id
    }
    /** Nothing was charged and nothing stays moved: the hold let go, every table free. */
    async function letGo(id: string, reason: string) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason,
        captured_minor: null,
        payment_table_id: null,
        settled: true,
      })
      expect((await steps(id)).filter((step) => step.startsWith('capture:'))).toEqual([])
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'released' }),
      ])
      expect(calls('closeBill')).toBe(0)
      expect(paymentTablesEmpty()).toBe(true)
      expect(await heldLocks()).toEqual([])
    }
    /** Paid once: one move that landed, one charge, and the items off the guests' table. */
    async function paidOnce(id: string) {
      expect((await drive(id)).row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect((await moves(id)).filter((step) => step === 'isolateLines:done')).toHaveLength(1)
      expect(rowsOn(POS_TABLE)).toEqual(['2001'])
      expect(paymentTablesEmpty()).toBe(true)
      expect(await heldLocks()).toEqual([])
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
      expect(await alertsOf(id)).toEqual([])
    }

    /** A waiter moves the payment's item to a table of another bill. */
    function takenElsewhere() {
      const till = sim.host.engine
      for (const bill of till.state.bills.filter(
        (one) => one.table === POS_TABLE && one.state === 'open',
      )) {
        const row = bill.rows.find((one) => one.article === '2002')
        if (row !== undefined) till.waiter.moveLines(bill.id, [{ row: row.id }], '30002')
      }
    }
    /** The stop's record says that the provider refused Restro's access. */
    const refusedAccessInstead = (id: string) =>
      query(
        `update restro.payment_steps set answer = 'access_refused'
          where payment_id = $1 and step = 'stopCapture'`,
        [id],
      )

    it('asks again in two seconds, and the items move once', async () => {
      const id = await busyOnce()
      expect(sent).toContainEqual(
        expect.objectContaining({
          name: JOB_NAMES.paymentPrepare,
          options: expect.objectContaining({ singletonKey: id, startAfter: 2 }),
        }),
      )
      await paidOnce(id)
      expect(await moves(id)).toEqual([...ONE_NO, 'isolateLines:attempting', 'isolateLines:done'])
    })

    it('keeps its payment table between two tries, and nobody else’s turn at the table', async () => {
      const id = await busyOnce()
      expect(await heldLocks()).toEqual([id])
      // The rest of the bill is still theirs to read and to pay.
      expect((await lines()).map((line) => line.beingPaid)).toEqual([false, true])
      await paidOnce(id)
    })

    it('ends as busy once its wait is used up, with no further ask', async () => {
      const id = await busyOnce(Number.POSITIVE_INFINITY)
      await run(id)
      expect(await moves(id)).toEqual([...ONE_NO, ...ONE_NO])
      await waits(id, -1)
      await drive(id)
      await letGo(id, 'busy')
      expect(calls('moveRows')).toBe(2)
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
      expect(await alertsOf(id)).toEqual([])
    })

    it('a first "busy" after its wait is over ends it in the same run', async () => {
      const id = await held(1)
      await waits(id, -1)
      fault({ on: 'moveRows', fault: BUSY })
      await run(id)
      await letGo(id, 'busy')
      expect(calls('moveRows')).toBe(1)
    })

    it('any other no ends it at once', async () => {
      const id = await held(1)
      await waits(id, MINUTE)
      fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
      await drive(id)
      await letGo(id, 'isolate_refused')
      expect(calls('moveRows')).toBe(1)
    })

    it('its capture stopped between two tries: let go at once', async () => {
      const id = await busyOnce()
      expect(await stop(id)).toMatchObject({ status: 'accepted', details: { changed: true } })
      await run(id)
      await drive(id)
      await letGo(id, 'paying_paused')
      expect(calls('moveRows')).toBe(1)
    })

    it('paying paused for the venue between two tries: let go at once', async () => {
      const id = await busyOnce()
      await pausePaying()
      try {
        await drive(id)
        await letGo(id, 'paying_paused')
        expect(calls('moveRows')).toBe(1)
      } finally {
        await liftPaying()
      }
    })

    it('the venue’s provider account removed between two tries: nothing more is asked', async () => {
      const id = await busyOnce()
      await access.remove(accountRef)
      try {
        await drive(id, 6)
        expect(calls('moveRows')).toBe(1)
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
        expect(await stored(id)).toMatchObject({
          state: 'not_charged',
          reason: 'access_removed',
          captured_minor: null,
        })
        expect(
          await query(
            'select lines_back_at is not null as back from restro.payments where id = $1',
            [id],
          ),
        ).toEqual([{ back: true }])
        // Nothing of it was on the way to its payment table, so the Log says no such thing.
        expect(await notEnded(id)).toEqual([])
      } finally {
        await access.noticeOfRemoval(accountRef)
        accountRef = await access.reconnect()
      }
    })

    /** An ordering pause as a send left without an answer starts it: its id. */
    const pause = async (scope: 'table' | 'connection') => {
      const id = newId('pa')
      await query(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, details,
            source, actor, job_id)
         values ($1, $2, $3, current_date, $4, $5, 'order_unconfirmed', true, $6::jsonb, 'restro',
                 'system', 'test-seed')`,
        [
          id,
          tenantId,
          demo.venueId,
          scope,
          scope === 'table' ? tableId : demo.integrationId,
          JSON.stringify(scope === 'table' ? {} : { venueIds: [demo.venueId] }),
        ],
      )
      return id
    }
    /** Which pause the Log's lines name, for each step of the ending. */
    const pausesLogged = (id: string) =>
      query<{ to: string; by: string | null; pause: string | null }>(
        `select to_state as to, details->>'pausedBy' as by, details->>'pauseId' as pause
           from restro.log_entries
          where payment_id = $1 and kind = 'payment.state' and to_state in ('cancelling', 'released')
          and from_state <> to_state order by seq`,
        [id],
      )

    it.each(['table', 'connection'] as const)(
      'ordering paused between two tries (the %s): no ask until it is lifted',
      async (scope) => {
        const id = await busyOnce()
        await pause(scope)
        await run(id)
        await run(id)
        expect(calls('moveRows')).toBe(1)
        expect(await stored(id)).toMatchObject({ state: 'queued' })
        await query(
          'update restro.pauses set lifted_at = now() where venue_id = $1 and lifted_at is null',
          [demo.venueId],
        )
        await paidOnce(id)
      },
    )

    it.each(['table', 'connection'] as const)(
      'still paused when its wait is used up (the %s): let go as paused, with no ask',
      async (scope) => {
        const id = await busyOnce()
        const pauseId = await pause(scope)
        await waits(id, -1)
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'released', settled: true })
        expect(await pausesLogged(id)).toEqual([
          { to: 'cancelling', by: 'ordering', pause: pauseId },
          { to: 'released', by: 'ordering', pause: pauseId },
        ])
        // A paused connection reads nothing: the payment table is looked at once it is lifted.
        await query(
          'update restro.pauses set lifted_at = now() where venue_id = $1 and lifted_at is null',
          [demo.venueId],
        )
        await drive(id)
        await letGo(id, 'paying_paused')
        expect(calls('moveRows')).toBe(1)
      },
    )

    it('a pause already lifted when its wait is used up: busy, and no pause is named', async () => {
      const id = await busyOnce()
      await pause('table')
      await run(id)
      await query(
        'update restro.pauses set lifted_at = now() where venue_id = $1 and lifted_at is null',
        [demo.venueId],
      )
      await waits(id, -1)
      await drive(id)
      await letGo(id, 'busy')
      expect(await pausesLogged(id)).toEqual([
        { to: 'cancelling', by: null, pause: null },
        { to: 'released', by: null, pause: null },
      ])
    })

    describe('a long wait is counted', () => {
      /** How long the Log says the payment waited when its items moved, and if that was long. */
      const waited = (id: string, state = 'isolated') =>
        query<{ ms: string | null; long: string | null }>(
          `select details->>'waitedMs' as ms, details->>'longWait' as long
             from restro.log_entries
            where payment_id = $1 and kind = 'payment.state' and to_state = $2 order by seq`,
          [id, state],
        )
      const counted = (info: { mock: { calls: unknown[][] } }, id: string, what = 'busy POS') =>
        info.mock.calls.filter(
          ([fields, words]) =>
            (fields as { paymentId?: string }).paymentId === id &&
            words === `a payment waited long for a ${what}`,
        )
      let before: Date
      // The wait is measured on the database's clock, so the runs read the same one.
      beforeEach(() => {
        before = clock
        clock = new Date()
      })
      afterEach(() => {
        vi.restoreAllMocks()
        clock = before
      })

      it('over 10 s until the POS said yes: on the Log’s line of the move', async () => {
        const info = vi.spyOn(log, 'info')
        const id = await busyOnce()
        // The POS said "busy" half a minute ago, and half of the 60 s are gone.
        await pass(id, MINUTE / 2)
        await waits(id, MINUTE / 2)
        await paidOnce(id)
        const [line, ...more] = await waited(id)
        expect(more).toEqual([])
        expect(line?.long).toBe('true')
        expect(Number(line?.ms)).toBeGreaterThan(25_000)
        expect(Number(line?.ms)).toBeLessThan(60_000)
        expect(counted(info, id)).toHaveLength(1)
      })

      it('shorter: its length is kept, and it is not counted as long', async () => {
        const info = vi.spyOn(log, 'info')
        const id = await busyOnce()
        await paidOnce(id)
        expect(await waited(id)).toEqual([{ ms: expect.any(String), long: 'false' }])
        expect(counted(info, id)).toEqual([])
      })

      /** One "busy" right after 15 s of waiting for the payment table, which are counted once. */
      async function busyAfterTheTable() {
        const info = vi.spyOn(log, 'info')
        const id = await held(1)
        await waits(id, MINUTE - 15_000)
        fault({ on: 'moveRows', fault: BUSY })
        await run(id)
        expect(await moves(id)).toEqual(ONE_NO)
        expect(counted(info, id, 'payment table')).toHaveLength(1)
        return { id, info }
      }

      it('a short one after a long wait for the payment table: only the table’s is counted', async () => {
        const { id, info } = await busyAfterTheTable()
        await paidOnce(id)
        const [line, ...more] = await waited(id)
        expect(more).toEqual([])
        expect(line?.long).toBe('false')
        expect(Number(line?.ms)).toBeLessThan(10_000)
        expect(counted(info, id)).toEqual([])
        expect(counted(info, id, 'payment table')).toHaveLength(1)
      })

      it('the same, ending as the wait is used up: only the table’s is counted', async () => {
        const { id, info } = await busyAfterTheTable()
        await waits(id, -1)
        await drive(id)
        await letGo(id, 'busy')
        expect(await waited(id, 'cancelling')).toEqual([{ ms: expect.any(String), long: 'false' }])
        expect(counted(info, id)).toEqual([])
        expect(counted(info, id, 'payment table')).toHaveLength(1)
      })

      it('used up: on the line of its ending', async () => {
        const info = vi.spyOn(log, 'info')
        const id = await busyOnce()
        await pass(id, MINUTE)
        await waits(id, -1)
        await drive(id)
        expect(await waited(id, 'cancelling')).toEqual([{ ms: expect.any(String), long: 'true' }])
        expect(counted(info, id)).toHaveLength(1)
      })

      it('a payment the POS never answered "busy": its move’s line says nothing of a wait', async () => {
        const id = await held(1)
        await waits(id, MINUTE / 2)
        await paidOnce(id)
        expect(await waited(id)).toEqual([{ ms: null, long: null }])
      })
    })

    it('the item taken off the bill between two tries: the bill changed, nothing moves', async () => {
      const id = await busyOnce()
      takenElsewhere()
      await drive(id)
      await letGo(id, 'bill_changed')
      expect(calls('moveRows')).toBe(1)
    })

    it('a guest who cancels between two tries is answered as before the first one', async () => {
      const cancel = async (id: string) =>
        guestAct(pool, {
          code,
          command: { type: 'pay.cancel', actionId: randomUUID() },
          ageMs: 10,
          view: 'bill',
          phone: randomUUID(),
          limiter: LOOSE,
          check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
          humanCheck: async () => 'passed',
          handle: handles.get(id) ?? '',
        })
      const id = await held(1)
      const first = await cancel(id)
      expect(first).toMatchObject({ result: { status: 'rejected', code: 'too_late' } })
      await waits(id, MINUTE)
      fault({ on: 'moveRows', fault: BUSY })
      await run(id)
      expect(await cancel(id)).toMatchObject({ result: { status: 'rejected', code: 'too_late' } })
      await paidOnce(id)
    })

    it('a hold gone at the provider between two tries: nothing charged, the items back', async () => {
      const id = await busyOnce()
      engine.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        idempotencyKey: `${id}:outside`,
      })
      await drive(id)
      await letGo(id, 'check_failed')
      expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
    })

    it('a worker that dies after the "busy" answer: the next one asks again, and it is paid', async () => {
      const id = await held(1)
      fault({ on: 'moveRows', fault: BUSY })
      await killAfter(id, 'isolateLines', 'refused')
      expect(await stored(id)).toMatchObject({ state: 'queued' })
      await recoverAfterDowntime(id)
      await waits(id, MINUTE)
      await paidOnce(id)
      expect(calls('moveRows')).toBe(2)
    })

    it('a worker back only after the wait: let go, with no further ask', async () => {
      const id = await held(1)
      fault({ on: 'moveRows', fault: BUSY })
      await killAfter(id, 'isolateLines', 'refused')
      await recoverAfterDowntime(id)
      await waits(id, -1)
      await drive(id)
      await letGo(id, 'busy')
      expect(calls('moveRows')).toBe(1)
    })

    describe('after a move with no answer', () => {
      /** The first move got no answer and never landed; the one sent after its window is "busy". */
      async function unansweredThenBusy() {
        const id = await held(1)
        await waits(id, MINUTE)
        fault({ on: 'moveRows', fault: { kind: 'hang' } })
        fault({ on: 'moveRows', from: 2, fault: BUSY })
        await run(id)
        expect(await moves(id)).toEqual(['isolateLines:attempting', 'isolateLines:unknown:late'])
        // Inside its read-back window nothing is sent.
        await run(id)
        expect(calls('moveRows')).toBe(1)
        await pass(id, 61_000)
        await run(id)
        expect((await moves(id)).slice(-2)).toEqual(ONE_NO)
        expect(await stored(id)).toMatchObject({ state: 'queued' })
        return id
      }

      it('the items still on the guests’ table: asked again, and moved once', async () => {
        const id = await unansweredThenBusy()
        await paidOnce(id)
        expect(calls('moveRows')).toBe(3)
      })

      it('the wait used up, the items seen on the guests’ table: free', async () => {
        const id = await unansweredThenBusy()
        await waits(id, -1)
        await drive(id)
        await letGo(id, 'busy')
        expect(calls('moveRows')).toBe(2)
      })

      it('the wait used up, the items not seen there: never counted as not moved', async () => {
        const id = await unansweredThenBusy()
        takenElsewhere()
        await waits(id, -1)
        const { row } = await drive(id)
        expect(row).toMatchObject({ state: 'stranded', captured_minor: null })
        expect(calls('moveRows')).toBe(2)
      })

      it('its capture stopped: what may have moved is looked for before the hold is let go', async () => {
        const id = await unansweredThenBusy()
        await stop(id)
        await drive(id)
        expect(calls('moveRows')).toBe(2)
        expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
        await letGo(id, 'paying_paused')
      })

      it('paying paused for the venue: let go as paused, not as busy', async () => {
        const id = await unansweredThenBusy()
        await pausePaying()
        try {
          await drive(id)
          expect(calls('moveRows')).toBe(2)
          await letGo(id, 'paying_paused')
        } finally {
          await liftPaying()
        }
      })

      it('the provider refusing Restro’s access: let go with that reason', async () => {
        const id = await unansweredThenBusy()
        await stop(id)
        await refusedAccessInstead(id)
        await drive(id)
        expect(calls('moveRows')).toBe(2)
        await letGo(id, 'access_refused')
      })

      it('its capture stopped, the items not seen there: never counted as not moved', async () => {
        const id = await unansweredThenBusy()
        await stop(id)
        takenElsewhere()
        const { row } = await drive(id)
        expect(row).toMatchObject({ state: 'stranded', captured_minor: null })
        expect(calls('moveRows')).toBe(2)
      })

      it('ordering still paused when the wait is used up: let go as paused', async () => {
        const id = await unansweredThenBusy()
        const pauseId = await pause('table')
        await waits(id, -1)
        await drive(id)
        expect(calls('moveRows')).toBe(2)
        await letGo(id, 'paying_paused')
        expect(await pausesLogged(id)).toEqual([
          { to: 'cancelling', by: 'ordering', pause: pauseId },
          { to: 'released', by: 'ordering', pause: pauseId },
        ])
      })

      it('the venue’s provider account restricted when the wait is used up: let go as paused', async () => {
        const id = await unansweredThenBusy()
        const account = (state: string) =>
          query('update restro.payment_accounts set state = $2 where venue_id = $1', [
            demo.venueId,
            state,
          ])
        await account('lost_access')
        try {
          await waits(id, -1)
          await drive(id)
          expect(calls('moveRows')).toBe(2)
          await letGo(id, 'paying_paused')
        } finally {
          await account('connected')
        }
      })

      it('the venue’s provider account removed: ended as a removal says', async () => {
        const id = await unansweredThenBusy()
        await access.remove(accountRef)
        try {
          await drive(id, 6)
          expect(calls('moveRows')).toBe(2)
          expect(rowsOn(POS_TABLE)).toEqual(['2001', '2002'])
          expect(await stored(id)).toMatchObject({
            state: 'not_charged',
            reason: 'access_removed',
            captured_minor: null,
          })
        } finally {
          await access.noticeOfRemoval(accountRef)
          accountRef = await access.reconnect()
        }
      })
    })
  })
})
