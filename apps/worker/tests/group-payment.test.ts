// Sharing a bill by amount (#543, D160 §3, model (a)) on Postgres through the worker's real code,
// against a real simulator server over HTTP that closes one bill with several card payments, and
// the simulated card provider. Guests share table 1's €100 bill: each guest's card is a hold of its
// own. Holds of 40/30/15/15 close the bill once, with four card payments and one receipt, and each
// hold is captured once. A part above what is left, below €0.50, or leaving a rest below €0.50 is
// refused. Ten minutes after the first hold, staff's "Cancel sharing", the last hold withdrawn and
// a shared line voided at the POS each let every hold go: nothing is charged. The races each end
// one way. A capture refused three times raises the owners' alert with that hold's amount. Without
// the POS's several card payments on one close, sharing is not offered. Only the simulator is ever
// called (rule 7).

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ORDERING_SETTINGS,
  DEFAULT_PAY_FIRST_SETTINGS,
  hashTableCode,
  type IntegrationId,
  JOB_NAMES,
  newId,
  type PaymentJob,
  type PaymentProvider,
  prepareJob,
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
import { seedAuthority } from '@restro/core/seed-authority'
import {
  alertMessage,
  applyService,
  forgetGuestCodes,
  GUEST_LIMITS,
  type GuestLimit,
  GuestLimiter,
  type GuestLimitName,
  type GuestStateInput,
  gatheringShares,
  guestAct,
  guestShare,
  guestState,
  quietReceivers,
  REFUND_CARD_TRIES,
  readLog,
  readNightPayments,
  readPaymentDetail,
  readTonight,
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
import {
  buildEngine,
  createSimPosConnector,
  createSimServer,
  fetchTransport,
  loadScenarioFile,
  readingLogin,
  ManualClock as SimPosClock,
  type SimServer,
  type SimSwitches,
} from '@restro/sim-pos'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { readFloorOf } from '../src/jobs/floor'
import { RELEASE_READ_BACK_SECONDS, recoverPayments } from '../src/jobs/payment-recovery'
import { runPaymentRefunds } from '../src/jobs/payment-refunds'
import {
  checkPayment,
  PAYMENT_RUN_MS,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
} from '../src/jobs/payments'
import { ReadingBudgets, readTableOf, TABLE_READ_MIN_GAP_MS } from '../src/jobs/readings'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import type { serviceConnectorFor } from '../src/service-connectors'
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
import { moneyTold, ONE_CHARGED, ONE_NOT_CHARGED, ONE_UNKNOWN } from './money-told'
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

const KEY = 'group-payment-test-key-'.padEnd(48, 'x')
/** Demo Bar's table 1 on the simulator, of the main hall's bar. */
const POS_TABLE = '30001'
/** The main hall's payment tables. */
const PAYMENT_TABLES = ['39001', 'pay main 2']
/** A till that closes one bill with several card payments (`closeWithSeveralPayments`). */
const SEVERAL: Partial<SimSwitches> = { severalPaymentsPerClose: true }
const CALL_MS = 500
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
const BETWEEN_RUNS_MS = 5_000

/** How long a capture waits after one refused for Restro's access, or whose release was refused. */
const CAPTURE_AGAIN_MS = 60_000
const SETTLED = [
  'captured',
  'released',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
]

const LOOSE = new GuestLimiter(
  Object.fromEntries(
    Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
  ) as Record<GuestLimitName, GuestLimit>,
)

type Part = number | 'rest'

describe.skipIf(!hasDatabase)('sharing a bill by amount', () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  const simClock = new SimPosClock()
  const payClock = new SimPayClock(new Date())
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  const ownerId = `svc-${newId('us').slice(3)}`
  let log: Awaited<ReturnType<typeof createLogger>>
  let clock = new Date()
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let accountRef: string
  let tableId: `tb_${string}`
  let code: string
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
    manager: () => staff().actor,
  })
  const causesOf = stopCauses(query)
  const notEnded = notEndedOf(query)
  const requestIds = requestIdsOf(query)

  const policy = { env: 'test', allowHosts: [] } as const
  const env = (now: Date = clock) => ({
    pool,
    log,
    now: () => now,
    queue,
    jobId: `payment-${randomUUID()}`,
  })
  // The till's switches beyond Demo Bar's (`reset`): the connector declares from the same ones.
  let switched: Partial<SimSwitches> = SEVERAL
  const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
    const scenario = loadScenarioFile('demo-bar')
    const connector = createSimPosConnector({
      transport: fetchTransport(`http://${integration.host}`, simPolicy),
      login: readingLogin(scenario),
      switches: { ...scenario.switches, ...switched },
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
  const watch = accessWatch(
    (sql, values) => query(sql, values),
    () => demo.venueId,
  )
  const deps = (paidWith: PaymentProvider = provider): PaymentJobDeps => ({
    ...watch.deps(),
    sim: policy,
    providers: new Map([[SIM_PAY_KIND, paidWith]]),
    budgets: simBudgets(simClock),
    connectorFor,
    timings: TIMINGS,
    sleep: async (ms) => {
      simClock.advance(ms)
    },
  })
  const target = (paymentId: string): PaymentJob => ({
    tenantId,
    venueId: demo.venueId,
    paymentId: paymentId as PaymentJob['paymentId'],
  })
  const staff = (): ServiceContext => ({
    tenantId,
    venueId: demo.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })

  /** Reads the till's floor again: the connector's capabilities are recorded from it. */
  async function readFloor() {
    simClock.advance(1100)
    const floor = await readFloorOf(
      { pool, log, now: () => clock },
      { tenantId, ...demo },
      { sim: policy, budgets: simBudgets(simClock), connectorFor },
    )
    expect(floor.kind).toBe('read')
    // A POS table starts Not assigned (D194 §2); these tests seat guests at its tables: Guest.
    await query(
      `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
      [demo.venueId],
    )
  }

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-share-tests', max: 6 })
    await prepareTenant(pool, { tenantId, name: 'Sharing club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Sharing club', $2)`,
      [tenantId, `sharing-${newId('tn').slice(3, 11)}`],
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
    sim = createSimServer({ scenario: 'demo-bar', print: () => {}, clock: simClock })
    const host = `127.0.0.1:${await sim.listen(0)}`

    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Demo Bar',
      slug: testSlug('share'),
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
    sim.host.engine = buildEngine(
      (() => {
        const scenario = loadScenarioFile('demo-bar')
        return { ...scenario, switches: { ...scenario.switches, ...SEVERAL } }
      })(),
      { clock: simClock },
    )
    await readFloor()
    const [table] = await query<{ id: `tb_${string}` }>(
      `select id from restro.tables where venue_id = $1 and number = '1'`,
      [demo.venueId],
    )
    if (table === undefined) throw new Error('no table 1')
    tableId = table.id
    // Paying is on only with a payment table in every bar (D125 2.3).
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
  })

  afterAll(async () => {
    await sim?.close()
    await pool?.end()
    await db?.drop()
  })

  beforeEach(() => reset())

  /**
   * A fresh till whose table 1 has a €100 bill (ten of article 2005, in `rows` rows), nothing in
   * flight, the table read, and a fresh sitting. Earlier tests' payments are over.
   */
  async function reset(switches: Partial<SimSwitches> = SEVERAL, rows = 1) {
    await watch.fresh()
    switched = switches
    clock = new Date()
    forgetGuestCodes()
    LOOSE.clear()
    engine.clearFaults()
    const scenario = loadScenarioFile('demo-bar')
    sim.host.engine = buildEngine(
      { ...scenario, switches: { ...scenario.switches, ...switches } },
      { clock: simClock },
    )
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
    await query('update restro.payment_accounts set paying_paused_at = null where venue_id = $1', [
      demo.venueId,
    ])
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
    const quantity = String(10 / rows)
    for (let row = 0; row < rows; row += 1) {
      sim.host.engine.waiter.addRound(POS_TABLE, [{ article: '2005', quantity }])
    }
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

  /** The table's bill lines as a phone sees them. */
  async function lines() {
    const answer = await guestState(pool, { code, view: 'bill', limiter: LOOSE })
    if (!answer.ok || answer.answer.unchanged) throw new Error('no state')
    return answer.answer.bill?.parts.flatMap((part) => part.lines) ?? []
  }

  const guest = (command: Record<string, unknown> & { type: string }, handle?: string) =>
    guestAct(pool, {
      code,
      command: { actionId: randomUUID(), ...command },
      ageMs: 10,
      view: 'bill',
      phone: randomUUID(),
      limiter: LOOSE,
      check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
      humanCheck: async () => 'passed',
      ...(handle === undefined ? {} : { handle }),
    })

  /** A phone starts sharing "The whole bill". */
  async function startShare() {
    const shown = await lines()
    return guest({
      type: 'share.start',
      pick: { kind: 'whole' },
      seen: shown.map((l) => ({ lineId: l.id, quantity: l.quantity, amountMinor: l.amountMinor })),
    })
  }

  /** A share of the whole bill, priced: gathering. */
  async function shared(): Promise<string> {
    const answer = await startShare()
    if (!answer.ok || answer.result.status !== 'accepted') {
      throw new Error(`sharing was refused: ${JSON.stringify(answer)}`)
    }
    // The share is the table's: no phone gets its handle.
    expect(answer.handle).toBeNull()
    const id = answer.result.subjectId as string
    expect(await preparePayment(env(), target(id), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    return id
  }

  /** A phone asks for its part of the share. */
  const askHold = (id: string, part: Part) =>
    guest({
      type: 'share.hold',
      paymentId: id,
      part: part === 'rest' ? { kind: 'rest' } : { kind: 'amount', minor: part },
      tipMinor: null,
      tipPercent: null,
    })

  /** A hold made at the provider, its card form open: the guest entered no card yet. */
  async function atTheForm(id: string, part: Part) {
    const answer = await askHold(id, part)
    if (!answer.ok || answer.result.status !== 'accepted' || answer.handle === null) {
      throw new Error(`the hold was refused: ${JSON.stringify(answer)}`)
    }
    const [hold] = await query<{ id: string }>(
      'select id from restro.payment_holds where action_id = $1',
      [answer.result.actionId],
    )
    if (hold === undefined) throw new Error('no hold')
    await preparePayment(env(), target(id), deps())
    const row = (await holdsOf(id)).find((h) => h.id === hold.id)
    expect(row).toMatchObject({ state: 'awaiting_guest' })
    const ref = providerRef(row?.provider_payment_ref ?? '')
    return { holdId: hold.id, handle: answer.handle, ref }
  }

  /** A hold made at the provider and the guest's card entered: `paid`, not yet read. */
  async function carded(id: string, part: Part) {
    const { ref, ...made } = await atTheForm(id, part)
    engine.guest.pay(ref)
    return made
  }

  /** A hold held: the guest's card entered and read back. */
  async function holding(id: string, part: Part) {
    const made = await carded(id, part)
    await checkPayment(env(), target(id), deps())
    expect((await holdsOf(id)).find((h) => h.id === made.holdId)).toMatchObject({ state: 'held' })
    return made
  }

  async function drive(
    id: string,
    runs = 60,
    before: () => void = () => {},
    paidWith: PaymentProvider = provider,
    betweenMs = BETWEEN_RUNS_MS,
  ) {
    for (let run = 0; run < runs; run += 1) {
      if (run > 0) await pass(id, betweenMs)
      before()
      try {
        await preparePayment(env(), target(id), deps(paidWith))
      } catch (error) {
        if (!(error instanceof PaymentStepRetry)) throw error
      }
      const row = await stored(id)
      if (row === undefined) throw new Error('the payment is gone')
      if (SETTLED.includes(row.state) && row.payment_table_id === null) break
    }
    return stored(id)
  }

  async function pass(id: string, ms: number) {
    simClock.advance(ms)
    await query(
      `update restro.payment_steps set at = at - make_interval(secs => $2) where payment_id = $1`,
      [id, ms / 1_000],
    )
  }
  /** The gathering's ten minutes are over (the database's clock decides). */
  const overdue = (id: string) =>
    query(
      `update restro.payments set gathering_ends_at = now() - interval '1 second' where id = $1`,
      [id],
    )
  const calls = (method: string) =>
    sim.host.engine.calls().filter((call) => call.method === method).length
  const stored = async (id: string) =>
    (
      await query<{
        state: string
        reason: string | null
        amount_minor: string | null
        captured_minor: string | null
        shared_minor: string | null
        payment_table_id: string | null
        settled: boolean
      }>(
        `select state, reason, amount_minor, captured_minor, shared_minor, payment_table_id,
                settled_at is not null as settled
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const holdsOf = (id: string) =>
    query<{
      id: string
      state: string
      reason: string | null
      amount_minor: string
      captured_minor: string | null
      provider_payment_ref: string | null
    }>(
      `select id, state, reason, amount_minor, captured_minor, provider_payment_ref
         from restro.payment_holds where payment_id = $1 order by created_at, id`,
      [id],
    )
  const steps = async (id: string) =>
    (
      await query<{ step: string; outcome: string }>(
        `select step, outcome from restro.payment_steps where payment_id = $1 order by seq`,
        [id],
      )
    ).map((row) => `${row.step}:${row.outcome}`)
  /** The open rows on a POS table, by article and quantity. */
  const rowsOn = (posTable: string) =>
    sim.host.engine.state.bills
      .filter((bill) => bill.table === posTable && bill.state === 'open')
      .flatMap((bill) => bill.rows.map((row) => `${row.article}x${row.quantity}`))
      .sort()
  const atProvider = (id: string) => engine.paymentsOf(providerRef(accountRef), id as never)
  /** What a phone of the table sees, with no hold of its own. */
  async function seen() {
    const answer = await guestShare(pool, { code, limiter: LOOSE })
    if (!answer.ok) throw new Error(`no share: ${JSON.stringify(answer)}`)
    return answer.answer
  }
  /** What the phone holding this part is told of its own card. */
  async function ownCard(handle: string) {
    const answer = await guestShare(pool, { code, handle, limiter: LOOSE })
    if (!answer.ok) throw new Error(`no share: ${JSON.stringify(answer)}`)
    return answer.answer?.mine?.state
  }
  /** Why the phone holding this part is told its own card ended as it did. */
  async function ownReason(handle: string) {
    const answer = await guestShare(pool, { code, handle, limiter: LOOSE })
    if (!answer.ok) throw new Error(`no share: ${JSON.stringify(answer)}`)
    return answer.answer?.mine?.reason
  }
  /** The provider refuses the card's whole refund that is waiting: the refund job's answer. */
  async function refuseRefund(id: string) {
    const [live] = await query<{ id: string }>(
      `select id from restro.payment_refunds
        where payment_id = $1 and origin = 'share_ended' and failed_at is null`,
      [id],
    )
    if (live === undefined) throw new Error('no refund waiting')
    const { result } = await applyService(
      pool,
      { type: 'payment.refund_sent', refundId: live.id, outcome: 'failed', code: 'declined' },
      worker(),
    )
    expect(result).toMatchObject({ status: 'accepted' })
  }
  /** The venue gives a card's whole charge back on the provider's own page, and Restro reads it. */
  async function venueRefunds(id: string, holdId: string, amountMinor: number) {
    const [hold] = await query<{ kind: string; ref: string }>(
      'select provider_kind as kind, provider_payment_ref as ref from restro.payment_holds where id = $1',
      [holdId],
    )
    const { result } = await applyService(
      pool,
      {
        type: 'payment.observe',
        paymentId: id,
        providerKind: hold?.kind ?? '',
        providerPaymentRef: hold?.ref ?? '',
        capturedMinor: amountMinor,
        refunds: [{ ref: `re_page_${holdId}`, amountMinor, failed: false, pending: false }],
        dispute: null,
      },
      worker(),
    )
    expect(result).toMatchObject({ status: 'accepted' })
  }
  /** What the staff are told of a refund the venue made of one card, everywhere one is told. */
  const refundMoved = (refundId: string, days: number) =>
    query('update restro.payment_refunds set service_date = service_date + $2::int where id = $1', [
      refundId,
      days,
    ])

  async function refundTold(id: string, holdId: string) {
    const [row] = await query<{ id: string; origin: string }>(
      `select id, origin from restro.payment_refunds
        where payment_id = $1 and provider_refund_ref = $2`,
      [id, `re_page_${holdId}`],
    )
    if (row === undefined) throw new Error('the refund was not recorded')
    const [alert] = await query<{ kind: string; details: Record<string, unknown> }>(
      `select kind, details from restro.alerts
        where kind = 'payment_refunded' and details ->> 'refundId' = $1`,
      [row.id],
    )
    if (alert === undefined) throw new Error('no alert')
    const quiet = quietReceivers(alert.kind, alert.details, { ordering: true })
    const words = {
      locale: 'en',
      venueName: 'Club',
      tableLabel: 'Table 12',
      source: 'the till',
      provider: 'the provider',
    } as const
    const input = { tenantId, venueId: demo.venueId, actor: staff().actor }
    const tonight = await readTonight(pool, input)
    if (!tonight.ok) throw new Error(tonight.code)
    const nightOf = async (day?: string) => {
      const night = await readNightPayments(pool, {
        ...input,
        ...(day === undefined ? {} : { day }),
      })
      if (!night.ok) throw new Error(night.code)
      return {
        fix: night.payments.stornoFix.some((one) => one.refundId === row.id),
        listed: (night.payments.money?.refunds ?? []).find((one) => one.refundId === row.id),
      }
    }
    // The same refund a night later: on its own night's page, and on the next one's.
    const night = await nightOf()
    await refundMoved(row.id, -1)
    const later = await nightOf()
    await refundMoved(row.id, 1)
    const sheet = await readPaymentDetail(pool, { ...input, paymentId: id })
    if (!sheet.ok) throw new Error(sheet.code)
    // The sheet lists its refunds as the evidence does, in the same order.
    const at = (sheet.detail?.refunds ?? []).findIndex((one) => one.refundId === row.id)
    const { noReceipt } = sheet.detail?.refunds[at] ?? {}
    const seenInLog = await query(
      `select 1 from restro.log_entries
        where payment_id = $1 and kind = 'payment.refund_seen' and details ->> 'refundId' = $2`,
      [id, row.id],
    )
    const totals = await query<{ card: string; payment: string }>(
      `select h.refunded_minor as card, p.refunded_minor as payment
         from restro.payment_holds h join restro.payments p on p.id = h.payment_id where h.id = $1`,
      [holdId],
    )
    const answered = await applyService(
      pool,
      { type: 'payment.storno_done', refundId: row.id },
      { ...staff(), via: 'tonight' },
    )
    return {
      origin: row.origin,
      /** The words the venue's group gets; null where it is told nothing. */
      group: quiet.includes('venueTelegram')
        ? null
        : alertMessage(alert, words, 'new', 'venueTelegram').title,
      ownersPushed: !quiet.includes('push'),
      onTonight: (tonight.tonight.refunds?.storno ?? []).some((one) => one.refundId === row.id),
      nightToDo: night.fix,
      onItsNight: night.listed === undefined ? null : { noReceipt: night.listed.noReceipt },
      onALaterNight: later.listed !== undefined,
      onTheSheet: { noReceipt, evidence: sheet.detail?.evidence?.refunds[at]?.noReceipt },
      logged: seenInLog.length,
      card: Number(totals[0]?.card),
      payment: Number(totals[0]?.payment),
      storno: answered.result.status === 'accepted' ? 'accepted' : answered.result.code,
    }
  }
  /** Told for what it is, with no storno asked for or taken anywhere: no receipt was printed. */
  const noStornoAsked = {
    origin: 'provider',
    group: null,
    ownersPushed: true,
    onTonight: false,
    nightToDo: false,
    onItsNight: { noReceipt: true },
    onTheSheet: { noReceipt: true, evidence: true },
    onALaterNight: false,
    logged: 1,
    storno: 'invalid_command',
  }
  const worker = () =>
    ({
      tenantId,
      venueId: demo.venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `refund-${randomUUID()}`,
    }) as const
  /** What a phone of the table is answered by the state, the table's share with it (#596). */
  async function stateOf(
    input: { since?: number; handle?: string; queuePayment?: GuestStateInput['queuePayment'] } = {},
  ) {
    const answer = await guestState(pool, { code, view: 'menu', limiter: LOOSE, ...input })
    if (!answer.ok) throw new Error(`no state: ${JSON.stringify(answer)}`)
    return answer.answer
  }
  /** Everything was let go: every hold released at the provider, the bill as it was. */
  async function nothingCharged(id: string, reason: string, before: readonly string[]) {
    expect(await stored(id)).toMatchObject({ state: 'released', reason, settled: true })
    for (const hold of await holdsOf(id)) expect(hold.state).toBe('released')
    for (const made of atProvider(id)) expect(made.status).toBe('released')
    expect(calls('closeBill')).toBe(0)
    expect(rowsOn(POS_TABLE)).toEqual(before)
    expect((await lines()).every((line) => !line.beingPaid)).toBe(true)
    expect(await seen()).toMatchObject({ state: 'released', reason })
  }

  it('a shared payment whose move the POS answers "busy" once: moved and charged once (#1521)', async () => {
    const id = await shared()
    await holding(id, 4_000)
    await holding(id, 'rest')
    await query('update restro.payments set queue_ends_at = $2 where id = $1', [
      id,
      new Date(clock.getTime() + 60_000),
    ])
    sim.host.engine.faults.add({ on: 'moveRows', fault: { kind: 'refuse', code: 'busy' } })
    await drive(id, 1)
    expect(await stored(id)).toMatchObject({ state: 'queued', captured_minor: null })
    expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    expect((await steps(id)).filter((step) => step.startsWith('isolateLines'))).toEqual([
      'isolateLines:attempting',
      'isolateLines:refused',
      'isolateLines:attempting',
      'isolateLines:done',
    ])
    expect(calls('closeBill')).toBe(1)
    expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
      ['captured', '4000'],
      ['captured', '6000'],
    ])
  })

  it('closes €100 once with holds of 40, 30, 15 and the rest: four card payments, one receipt', async () => {
    const id = await shared()
    expect(await stored(id)).toMatchObject({ state: 'awaiting_guest', shared_minor: '10000' })
    // Every line of the table is being paid while the share gathers.
    expect((await lines()).every((line) => line.beingPaid)).toBe(true)
    const holds = []
    for (const part of [4_000, 3_000, 1_500] as const) holds.push(await holding(id, part))
    // Every phone of the table sees what is held and what is left.
    expect(await seen()).toMatchObject({
      state: 'awaiting_guest',
      sharedMinor: 10_000,
      heldMinor: 8_500,
      leftMinor: 1_500,
      holds: 3,
      mine: null,
    })
    holds.push(await holding(id, 'rest'))
    // Covered: the payment is held for the shared amount, and today's route takes it on.
    expect(await stored(id)).toMatchObject({ state: 'held', amount_minor: '10000' })

    const row = await drive(id)
    expect(row).toMatchObject({
      state: 'captured',
      settled: true,
      payment_table_id: null,
      captured_minor: '10000',
    })
    // One close, with one card payment per hold, named by the hold; one receipt.
    expect(calls('closeBill')).toBe(1)
    expect((await steps(id)).filter((step) => step === 'payAndClose:attempting')).toHaveLength(1)
    // (The table's own bill, its lines moved off, is closed empty.)
    const closed = sim.host.engine.state.bills.filter(
      (bill) => bill.state === 'closed' && bill.payments.length > 0,
    )
    expect(closed).toHaveLength(1)
    expect(closed[0]?.receipt?.number).toEqual(expect.any(String))
    expect(closed[0]?.payments.map((p) => [p.amountMinor, p.ref])).toEqual(
      holds.map((hold, index) => [[4_000, 3_000, 1_500, 1_500][index], hold.holdId]),
    )
    // Each hold captured once, for its own amount.
    expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
      ['captured', '4000'],
      ['captured', '3000'],
      ['captured', '1500'],
      ['captured', '1500'],
    ])
    expect(
      atProvider(id)
        .map((made) => [made.status, made.capturedMinor])
        .sort(),
    ).toEqual(
      [
        ['captured', 1_500],
        ['captured', 1_500],
        ['captured', 3_000],
        ['captured', 4_000],
      ].sort(),
    )
    expect((await steps(id)).filter((step) => step === 'capture:done')).toHaveLength(4)
    expect(rowsOn(POS_TABLE)).toEqual([])
    expect(PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)).toBe(true)
  })

  it('keeps a line ordered at the table after the share started out of the share’s lines and total (#539 story 23)', async () => {
    const id = await shared()
    const sharedLines = await query<{ pos_line_ref: string; quantity: string }>(
      'select pos_line_ref, quantity from restro.payment_lines where payment_id = $1 order by position',
      [id],
    )
    expect(sharedLines).toHaveLength(1)
    const before = await lines()
    expect(before).toHaveLength(1)

    // A guest orders one more at the table: it lands on the POS bill and is read.
    sim.host.engine.waiter.addRound(POS_TABLE, [{ article: '2005', quantity: '1' }])
    await read()
    const after = await lines()
    expect(after).toHaveLength(2)
    const later = after.filter((line) => !before.some((old) => old.id === line.id))
    expect(later).toHaveLength(1)
    // The new line is free to be paid afterwards; the shared one stays being paid.
    expect(later[0]?.beingPaid).toBe(false)
    expect(after.find((line) => line.id === before[0]?.id)?.beingPaid).toBe(true)

    // The share still names the lines it was started with, and its total did not move.
    expect(
      await query<{ pos_line_ref: string; quantity: string }>(
        'select pos_line_ref, quantity from restro.payment_lines where payment_id = $1 order by position',
        [id],
      ),
    ).toEqual(sharedLines)
    expect(await stored(id)).toMatchObject({ state: 'awaiting_guest', shared_minor: '10000' })
    expect(await seen()).toMatchObject({ state: 'awaiting_guest', sharedMinor: 10_000 })
    // The share is still checked against the bill (a part is held), and a later line is no
    // change to what it covers: it neither ends the share nor adds to what is left.
    await holding(id, 4_000)
    expect(await seen()).toMatchObject({
      state: 'awaiting_guest',
      sharedMinor: 10_000,
      heldMinor: 4_000,
    })
    expect(await askHold(id, 6_001)).toMatchObject({
      result: { status: 'rejected', code: 'above_share' },
    })
  })

  it('reads the lines of a group payment "Being paid" on a second phone at the table, and only those (#539 story 24)', async () => {
    // Two lines on the bill; the share takes the first one only.
    await reset(SEVERAL, 2)
    const shown = await lines()
    expect(shown).toHaveLength(2)
    const [first, second] = shown
    if (first === undefined || second === undefined) throw new Error('no lines')
    expect(shown.every((line) => !line.beingPaid)).toBe(true)
    const started = await guest({
      type: 'share.start',
      pick: { kind: 'lines', lines: [{ lineId: first.id, quantity: first.quantity }] },
      seen: shown.map((l) => ({ lineId: l.id, quantity: l.quantity, amountMinor: l.amountMinor })),
    })
    if (!started.ok || started.result.status !== 'accepted') {
      throw new Error(`sharing was refused: ${JSON.stringify(started)}`)
    }

    // A second phone of the table: it started nothing and holds no part, so it has no handle.
    const answer = await guestState(pool, { code, view: 'bill', limiter: LOOSE })
    if (!answer.ok || answer.answer.unchanged) throw new Error('no state')
    const seenLines = answer.answer.bill?.parts.flatMap((part) => part.lines) ?? []
    expect(seenLines.find((line) => line.id === first.id)?.beingPaid).toBe(true)
    expect(seenLines.find((line) => line.id === second.id)?.beingPaid).toBe(false)
    // The second phone cannot pay the shared line again.
    const again = await guest({
      type: 'pay.start',
      pick: { kind: 'lines', lines: [{ lineId: first.id, quantity: first.quantity }] },
      seen: [{ lineId: first.id, quantity: first.quantity, amountMinor: first.amountMinor }],
      tipPercent: null,
      tipMinor: null,
    })
    expect(again).toMatchObject({ ok: true, result: { status: 'rejected' } })
  })

  it('refuses a part above €100, one below €0.50, and one leaving a €0.30 rest', async () => {
    const id = await shared()
    for (const [part, problem] of [
      [10_001, 'above_share'],
      [49, 'below_minimum'],
      [9_970, 'rest_below_minimum'],
    ] as const) {
      expect(await askHold(id, part)).toMatchObject({
        result: { status: 'rejected', code: problem },
      })
    }
    expect(await holdsOf(id)).toEqual([])
    // Once €40 is held, a part above the €60 left is refused too, with the €60 the server read, so
    // the phone words what is left now and not its own figure from before (#987 item 7).
    await holding(id, 4_000)
    expect(await askHold(id, 6_001)).toMatchObject({
      result: { status: 'rejected', code: 'above_share', leftMinor: 6_000 },
    })
  })

  it('lets every hold go ten minutes after the first, with €60 held: nothing charged', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 4_000)
    await holding(id, 2_000)
    await overdue(id)
    await checkPayment(env(), target(id), deps())
    await drive(id)
    await nothingCharged(id, 'expired', before)
  })

  // Its end is its gathering's, which needs no account: the check of an unread form is not its.
  it('raises no alert about a card form that cannot be read (#1294)', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await carded(id, 4_000)
    engine.failReads()
    await query(
      `update restro.payments set session_ends_at = now() - interval '11 minutes' where id = $1`,
      [id],
    )
    await expect(checkPayment(env(), target(id), deps())).rejects.toThrow(PaymentStepRetry)
    const raised = () =>
      query('select kind from restro.alerts where subject_id = $1 and kind = $2', [
        id,
        'payment_stuck',
      ])
    expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
    expect(await raised()).toEqual([])

    // The gathering's end ends it with the provider still unread.
    await overdue(id)
    await checkPayment(env(), target(id), deps())
    expect(await stored(id)).toMatchObject({ state: 'cancelling' })
    expect(await raised()).toEqual([])
    engine.clearFaults()
    await drive(id)
    await nothingCharged(id, 'expired', before)
  })

  it("lets every hold go on staff's Cancel sharing", async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 6_000)
    const { result } = await applyService(
      pool,
      { type: 'share.cancel', tableId, paymentId: id } as ServiceCommand,
      staff(),
    )
    expect(result.status).toBe('accepted')
    await drive(id)
    await nothingCharged(id, 'cancelled', before)
  })

  it.each(['not_charged', 'outcome_unknown'])(
    'never calls a share let go or paid once one of its cards ended %s (D213)',
    async (ending) => {
      const id = await shared()
      const lost = await holding(id, 6_000)
      const other = await holding(id, 1_000)
      await query('update restro.payment_holds set state = $2, settled_at = now() where id = $1', [
        lost.holdId,
        ending,
      ])
      const { result } = await applyService(
        pool,
        { type: 'share.cancel', tableId, paymentId: id } as ServiceCommand,
        staff(),
      )
      expect(result.status).toBe('accepted')
      await drive(id, 5)
      const holds = await holdsOf(id)
      // The other card is let go; the lost one is neither asked nor counted as let go.
      expect(holds.find((hold) => hold.id === other.holdId)).toMatchObject({ state: 'released' })
      expect(holds.find((hold) => hold.id === lost.holdId)).toMatchObject({ state: ending })
      expect(
        atProvider(id)
          .map((made) => made.status)
          .sort(),
      ).toEqual(['held', 'released'])
      // The payment waits for its own ending, its lines still claimed: never `released`.
      expect(await stored(id)).toMatchObject({ state: 'cancelling', settled: false })
      expect((await lines()).every((line) => line.beingPaid)).toBe(true)
    },
  )

  it('lets everything go when the last hold is withdrawn', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    const first = await holding(id, 6_000)
    const second = await holding(id, 1_000)
    expect(await guest({ type: 'share.withdraw' }, second.handle)).toMatchObject({
      result: { status: 'accepted' },
    })
    await preparePayment(env(), target(id), deps())
    // One hold still stands: the share gathers on.
    expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
    expect((await holdsOf(id)).map((h) => h.state)).toEqual(['held', 'released'])
    expect(await guest({ type: 'share.withdraw' }, first.handle)).toMatchObject({
      result: { status: 'accepted' },
    })
    await drive(id)
    await nothingCharged(id, 'withdrawn', before)
  })

  it('lets everything go when a shared line is voided at the POS: "The bill changed"', async () => {
    await reset(SEVERAL, 2)
    const id = await shared()
    await holding(id, 4_000)
    const bill = sim.host.engine.state.bills.find(
      (b) => b.table === POS_TABLE && b.state === 'open',
    )
    sim.host.engine.waiter.voidLine(bill?.id as string, bill?.rows[0]?.id as string)
    const after = rowsOn(POS_TABLE)
    await read()
    await drive(id)
    await nothingCharged(id, 'bill_changed', after)
  })

  describe('races, each with one outcome', () => {
    it('two holds covering at once: the share is covered once, closed once', async () => {
      const id = await shared()
      await carded(id, 5_000)
      await carded(id, 'rest')
      await Promise.all([
        checkPayment(env(), target(id), deps()),
        checkPayment(env(), target(id), deps()),
      ])
      expect(await stored(id)).toMatchObject({ state: 'held', amount_minor: '10000' })
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
      expect(calls('closeBill')).toBe(1)
      expect((await holdsOf(id)).map((h) => h.state)).toEqual(['captured', 'captured'])
    })

    it('two phones taking the rest at once: one hold, the other refused', async () => {
      const id = await shared()
      await holding(id, 4_000)
      const answers = await Promise.all([askHold(id, 'rest'), askHold(id, 'rest')])
      const accepted = answers.filter((a) => a.ok && a.result.status === 'accepted')
      expect(accepted).toHaveLength(1)
      // The phone that lost is told the others have the whole amount, not about the smallest card
      // payment (#987 item 7).
      expect(answers.filter((a) => a.ok && a.result.status === 'rejected')).toMatchObject([
        { result: { status: 'rejected', code: 'share_covered', leftMinor: 0 } },
      ])
      expect((await holdsOf(id)).length).toBe(2)
    })

    it('the cover against the expiry: covered and closed, or everything let go', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 5_000)
      await carded(id, 'rest')
      await overdue(id)
      // One worker reads the last card (its clock not yet at the end); another expires the share.
      const behind = new Date(Date.now() - 60 * 60_000)
      await Promise.all([
        checkPayment(env(behind), target(id), deps()),
        preparePayment(env(new Date(Date.now() + 60_000)), target(id), deps()).catch(() => null),
      ])
      const row = await drive(id)
      await oneOutcome(id, row?.state, before, 'expired')
    })

    it('a withdrawal against the cover: withdrawn, or covered and closed', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      const first = await holding(id, 5_000)
      await carded(id, 'rest')
      const [withdrawn] = await Promise.all([
        guest({ type: 'share.withdraw' }, first.handle),
        checkPayment(env(), target(id), deps()),
      ])
      if (!withdrawn.ok) throw new Error('no answer')
      const row = await drive(id)
      if (withdrawn.result.status === 'accepted') {
        // The other hold still stands: the share gathers on, nothing closed.
        expect(row?.state).toBe('awaiting_guest')
        expect(calls('closeBill')).toBe(0)
        expect((await holdsOf(id))[0]?.state).toBe('released')
      } else {
        expect(withdrawn.result.code).toBe('too_late')
        await oneOutcome(id, row?.state, before, 'withdrawn')
      }
    })

    it("staff's cancel against the cover: let go, or covered and closed", async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 5_000)
      await carded(id, 'rest')
      const [cancel] = await Promise.all([
        applyService(
          pool,
          { type: 'share.cancel', tableId, paymentId: id } as ServiceCommand,
          staff(),
        ),
        checkPayment(env(), target(id), deps()),
      ])
      const row = await drive(id)
      await oneOutcome(id, row?.state, before, 'cancelled')
      expect(cancel.result.status === 'accepted').toBe(row?.state === 'released')
    })

    /** Either the share closed once with every hold captured, or nothing was charged. */
    async function oneOutcome(
      id: string,
      state: string | undefined,
      before: readonly string[],
      reason: string,
    ) {
      if (state === 'captured') {
        expect(calls('closeBill')).toBe(1)
        expect((await holdsOf(id)).every((h) => h.state === 'captured')).toBe(true)
      } else {
        await nothingCharged(id, reason, before)
      }
    }
  })

  it('releases a hold let go before the cover, and the share is done only once it is', async () => {
    const id = await shared()
    await holding(id, 5_000)
    const late = await holding(id, 2_000)
    // The guest takes their part back; the provider refuses the release and still holds the card.
    expect(await guest({ type: 'share.withdraw' }, late.handle)).toMatchObject({
      result: { status: 'accepted' },
    })
    engine.fault('release', { kind: 'refuse', code: 'not_supported' })
    // Two other guests take the €50 left between them, and cover the share.
    await holding(id, 2_000)
    await holding(id, 'rest')
    expect(await stored(id)).toMatchObject({ state: 'held' })
    expect((await holdsOf(id)).map((h) => h.state)).toEqual(['held', 'releasing', 'held', 'held'])

    // The three held holds are captured, then the bill closes (D202); the share waits for the fourth.
    const row = await drive(id, 12)
    expect(row?.state).toBe('closed')
    expect(calls('closeBill')).toBe(1)
    expect((await holdsOf(id)).map((h) => h.state)).toEqual([
      'captured',
      'releasing',
      'captured',
      'captured',
    ])
    // The provider drops the card it held (its hold ran out): it is released, and the share done.
    payClock.advance(8 * 24 * 60 * 60_000)
    expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    expect((await holdsOf(id)).map((h) => h.state)).toEqual([
      'captured',
      'released',
      'captured',
      'captured',
    ])
  })

  it('never settles a hold whose call may have reached the provider, even with paying paused', async () => {
    const id = await shared()
    const answer = await askHold(id, 4_000)
    if (!answer.ok || answer.result.status !== 'accepted') throw new Error('refused')
    const [hold] = await query<{ id: string }>(
      'select id from restro.payment_holds where action_id = $1',
      [answer.result.actionId],
    )
    // The worker dies right after it recorded the hold's call as attempting.
    const crash = {
      ...env(),
      onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
        if (step === 'createHold' && outcome === 'attempting') throw new Error('killed')
      },
    }
    await expect(preparePayment(crash, target(id), deps())).rejects.toThrow('killed')
    // Paying is paused at the venue meanwhile.
    await query('update restro.payment_accounts set paying_paused_at = now() where venue_id = $1', [
      demo.venueId,
    ])
    // The engine refuses to settle it as never made.
    const settle = await applyService(
      pool,
      { type: 'share.hold_settle', paymentId: id, holdId: hold?.id, reason: 'paying_paused' },
      {
        tenantId,
        venueId: demo.venueId,
        origin: 'worker',
        actor: { kind: 'system' },
        jobId: `settle-${randomUUID()}`,
      },
    )
    expect(settle.result).toMatchObject({ status: 'refused', code: 'hold_not_releasing' })
    // The worker lets it go through the provider: it looks for what the call made, then settles.
    await preparePayment(env(), target(id), deps())
    await preparePayment(env(), target(id), deps())
    expect(await holdsOf(id)).toEqual([
      expect.objectContaining({ id: hold?.id, state: 'released', reason: 'hold_refused' }),
    ])
    expect(await steps(id)).toContain('findByPaymentId:done')
  })

  class Killed extends Error {}
  /**
   * A group payment in flight when D202 shipped: D127's worker sent the close after the last check
   * and before any hold's capture, and the close never answered. It is `unconfirmed`
   * (`close_unknown`) with nothing taken, both holds kept and its lines on the payment table: the
   * route D127 gave it ("No receipt" lets every hold go and puts the lines back; "Receipt printed"
   * captures each hold, a refused one alerting the owners) still runs for it.
   */
  async function closedShareBeforeD202(
    cards: Awaited<ReturnType<typeof holding>>[] = [],
  ): Promise<string> {
    const id = await shared()
    cards.push(await holding(id, 6_000), await holding(id, 'rest'))
    // The run dies right after the check, its first hold's capture recorded but never sent.
    const killed = {
      ...env(),
      onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
        if (recorded.step === 'capture' && recorded.outcome === 'attempting') throw new Killed()
      },
    }
    let died = false
    for (let run = 0; run < 10 && !died; run += 1) {
      try {
        await preparePayment(killed, target(id), deps())
      } catch (error) {
        if (error instanceof Killed) died = true
        else if (!(error instanceof PaymentStepRetry)) throw error
      }
    }
    expect(died).toBe(true)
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
    let row = await stored(id)
    // Runs with time passing between them, until the close's read-back window is over.
    for (let run = 0; run < 60 && row?.state !== 'unconfirmed'; run += 1) {
      await pass(id, BETWEEN_RUNS_MS)
      row = await drive(id, 1)
    }
    expect(row).toMatchObject({
      state: 'unconfirmed',
      reason: 'close_unknown',
      captured_minor: null,
    })
    expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held', 'held'])
    return id
  }
  const answer = (id: string, value: string) =>
    applyService(
      pool,
      { type: 'payment.answer', paymentId: id, answering: 'close', answer: value },
      { ...staff(), via: 'tonight' },
    ).then(({ result }) => result)
  /** The refund job's run (D148): sends each refund of ours not sent yet. */
  const refunds = () =>
    runPaymentRefunds(
      { pool, log, jobId: `refund-${randomUUID()}` },
      { providers: new Map([[SIM_PAY_KIND, provider]]) },
    )
  const refundRows = (id: string) =>
    query<{
      origin: string
      hold_id: string | null
      amount_minor: string
      sent: boolean
      failed: boolean
    }>(
      `select origin, hold_id, amount_minor, provider_refund_ref is not null as sent,
              failed_at is not null as failed
         from restro.payment_refunds where payment_id = $1 order by seen_at, id`,
      [id],
    )
  /** The card payments on the one closed bill, each [amount, the hold it names]. */
  const closedWith = () =>
    sim.host.engine.state.bills
      .filter((bill) => bill.state === 'closed' && bill.payments.length > 0)
      .map((bill) => bill.payments.map((p) => [p.amountMinor, p.ref]))
  /** Every capture of the first hold is refused, three times: it is refused for good. */
  async function refusedForGood(id: string) {
    const row = await drive(id, 8, () => {
      engine.fault('capture', { kind: 'refuse' })
    })
    engine.clearFaults()
    expect((await steps(id)).filter((step) => step === 'capture:refused')).toHaveLength(3)
    return row
  }

  // D202 (#1068): every guest's card is captured before the close, so a close the POS never
  // confirmed asks a manager "Paid by card, not closed on the till", as for one card (#1033):
  // "No receipt" is not an answer, and nothing is let go or refunded on its own.
  it('a close not confirmed after every card was taken: "No receipt" not offered, "I’ll close it on the till" ends it captured', async () => {
    const id = await shared()
    await holding(id, 6_000)
    await holding(id, 'rest')
    sim.host.engine.faults.add({ on: 'closeBill', fault: { kind: 'hang' } })
    let row = await stored(id)
    for (let run = 0; run < 60 && row?.state !== 'unconfirmed'; run += 1) {
      await pass(id, BETWEEN_RUNS_MS)
      row = await drive(id, 1)
    }
    expect(row).toMatchObject({
      state: 'unconfirmed',
      reason: 'close_unknown',
      captured_minor: '10000',
    })
    expect((await holdsOf(id)).map((hold) => [hold.state, hold.captured_minor])).toEqual([
      ['captured', '6000'],
      ['captured', '4000'],
    ])
    for (const made of atProvider(id)) expect(made.status).toBe('captured')
    expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
    expect(await answer(id, 'close_on_till')).toMatchObject({ status: 'accepted' })
    expect(await stored(id)).toMatchObject({
      state: 'captured',
      reason: 'close_on_till',
      captured_minor: '10000',
    })
    await drive(id, 3)
    expect(calls('closeBill')).toBe(1)
    expect(await refundRows(id)).toEqual([])
    for (const made of atProvider(id)) expect(made.status).toBe('captured')
  })

  it('a share closed before its captures (in flight at D202), then "No receipt": every hold let go, the lines back', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await closedShareBeforeD202()
    expect(await steps(id)).not.toContain('capture:attempting')
    for (const made of atProvider(id)) expect(made.status).toBe('held')
    expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
    const end = await drive(id)
    expect(end).toMatchObject({
      state: 'released',
      reason: 'no_receipt',
      payment_table_id: null,
      settled: true,
    })
    expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['released', 'released'])
    for (const made of atProvider(id)) expect(made.status).toBe('released')
    expect(calls('closeBill')).toBe(0)
    expect(rowsOn(POS_TABLE)).toEqual(before)
    expect(PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)).toBe(true)
  })

  /** "No receipt" on a share whose first card is charged after all (#1290). */
  async function chargedAfterNoReceipt() {
    const cards: Awaited<ReturnType<typeof holding>>[] = []
    const id = await closedShareBeforeD202(cards)
    const [charged, other] = cards
    if (charged === undefined || other === undefined) throw new Error('no cards')
    expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'accepted' })
    const row = (await holdsOf(id)).find((hold) => hold.id === charged.holdId)
    expect(
      engine.capture({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef(row?.provider_payment_ref ?? ''),
        amountMinor: 6_000,
        idempotencyKey: `by-hand-${charged.holdId}`,
      }),
    ).toMatchObject({ kind: 'done' })
    await drive(id)
    expect(await ownCard(charged.handle)).toBe('releasing')
    return { id, charged, other }
  }

  it.each([
    ['its sending wasn’t answered', false],
    ['the provider had it, and Restro can no longer read it (#1412)', true],
  ])(
    '"No receipt", then a card charged after all whose refund nobody knows the end of: said on its own phone alone, until a person records it, %s (#1290)',
    async (_, had) => {
      const { id, charged, other } = await chargedAfterNoReceipt()
      const [live] = await query<{ id: string }>(
        `select id from restro.payment_refunds
        where payment_id = $1 and origin = 'share_ended' and failed_at is null`,
        [id],
      )
      const refundId = live?.id ?? ''
      await query(
        had
          ? `update restro.payment_refunds
              set unknown_at = now(), pending_at = now() - interval '1 day',
                  provider_refund_ref = 're_' || id
            where id = $1`
          : 'update restro.payment_refunds set unknown_at = now() where id = $1',
        [refundId],
      )
      expect(await ownReason(charged.handle)).toBe('refund_unknown')
      expect(await ownCard(charged.handle)).toBe('releasing')
      expect(await ownReason(other.handle)).not.toBe('refund_unknown')

      const record = async (answer: 'refunded' | 'not_refunded') =>
        (await applyService(pool, { type: 'payment.refund_answer', refundId, answer }, staff()))
          .result
      const yes = await record('refunded')
      expect(yes).toMatchObject({ status: 'accepted' })
      expect(await ownReason(charged.handle)).not.toMatch(/^refund_/)
      // Not being given back any more, exactly as once a refund was sent.
      expect(await ownCard(charged.handle)).toBe('outcome_unknown')
      const { result: back } = await applyService(
        pool,
        {
          type: 'payment.refund_answer_undo',
          refundId,
          undo: { entry: Number(yes.details?.undoEntry) },
        },
        staff(),
      )
      expect(back).toMatchObject({ status: 'accepted' })
      expect(await ownReason(charged.handle)).toBe('refund_unknown')
      expect(await ownCard(charged.handle)).toBe('releasing')

      expect(await record('not_refunded')).toMatchObject({ status: 'accepted' })
      expect(await ownReason(charged.handle)).toBe('refund_failed')
    },
  )

  it('"No receipt", then a card charged after all whose refund fails: said on its own phone alone, until the money is back (#1290)', async () => {
    const { id, charged, other } = await chargedAfterNoReceipt()
    for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
      await refuseRefund(id)
      await drive(id, 2)
      expect(await ownReason(charged.handle)).not.toBe('refund_failed')
    }
    await refuseRefund(id)
    await drive(id)
    expect(await ownCard(charged.handle)).toBe('releasing')
    expect(await ownReason(charged.handle)).toBe('refund_failed')
    expect(await ownReason(other.handle)).not.toBe('refund_failed')
    expect(await ownCard(other.handle)).toBe('released')
    await venueRefunds(id, charged.holdId, 6_000)
    expect(await ownReason(charged.handle)).not.toBe('refund_failed')
    // As for any card whose money went back here: the venue is checking, never "Nothing was charged".
    expect(await ownCard(charged.handle)).toBe('outcome_unknown')
    expect(await refundTold(id, charged.holdId)).toEqual({
      ...noStornoAsked,
      card: 6_000,
      payment: 0,
    })
  })

  it('"No receipt", then a card charged after all: once its money is back, only its own phone says the venue is checking (#1290)', async () => {
    const { id, charged, other } = await chargedAfterNoReceipt()
    await refunds()
    expect(await drive(id)).toMatchObject({ state: 'released', reason: 'no_receipt' })
    expect(await refundRows(id)).toMatchObject([{ hold_id: charged.holdId, sent: true }])
    // "Nothing was charged" is true of every phone but the one whose card was.
    expect(await ownCard(charged.handle)).toBe('outcome_unknown')
    expect(await ownCard(other.handle)).toBe('released')
    expect(await seen()).toMatchObject({ state: 'released', reason: 'no_receipt', mine: null })
  })

  it('a share closed before its captures (in flight at D202), "Receipt printed": a capture refused three times alerts the owners with that hold\'s amount', async () => {
    const id = await closedShareBeforeD202()
    const [first] = await holdsOf(id)
    expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
    const row = await drive(id, 60, () => {
      engine.fault('capture', { kind: 'refuse' })
    })
    engine.clearFaults()
    expect((await steps(id)).filter((step) => step === 'capture:refused')).toHaveLength(3)
    expect(row).toMatchObject({ state: 'capture_failed', settled: true })
    expect(calls('closeBill')).toBe(0)
    expect((await holdsOf(id)).map((h) => h.state)).toEqual(['capture_failed', 'captured'])
    const alerts = await query<{ subject_id: string; details: Record<string, unknown> }>(
      `select subject_id, details from restro.alerts where kind = 'payment_capture_failed' and venue_id = $1 and subject_id = $2`,
      [demo.venueId, first?.id],
    )
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.details).toMatchObject({ amountMinor: 6_000, holdId: first?.id })
  })

  it('a capture refused for good before the close: that card let go, the others kept, the guest pays again, then one close (D202, #1068)', async () => {
    const id = await shared()
    const first = await holding(id, 6_000)
    const second = await holding(id, 'rest')
    const row = await refusedForGood(id)
    // The second guest's card is taken and stays taken; the first guest's hold is let go, and
    // nothing is closed: the share waits for that guest's new card.
    expect(row).toMatchObject({
      state: 'checked',
      reason: 'share_short',
      captured_minor: null,
      settled: false,
    })
    expect(calls('closeBill')).toBe(0)
    expect((await holdsOf(id)).map((h) => [h.id, h.state, h.captured_minor])).toEqual([
      [first.holdId, 'released', null],
      [second.holdId, 'captured', '4000'],
    ])
    // No owners' alert: nothing is lost while the guest can pay again.
    expect(
      await query(
        `select 1 from restro.alerts where kind = 'payment_capture_failed' and venue_id = $1 and subject_id = $2`,
        [demo.venueId, first.holdId],
      ),
    ).toEqual([])
    // Every phone sees the share taking parts again, the first guest's €60 left.
    expect(await seen()).toMatchObject({
      state: 'awaiting_guest',
      sharedMinor: 10_000,
      leftMinor: 6_000,
    })
    const again = await holding(id, 'rest')
    const end = await drive(id)
    expect(end).toMatchObject({
      state: 'captured',
      settled: true,
      captured_minor: '10000',
      payment_table_id: null,
    })
    // One close, with the two cards that paid.
    expect(calls('closeBill')).toBe(1)
    expect(closedWith()).toEqual([
      [
        [4_000, second.holdId],
        [6_000, again.holdId],
      ],
    ])
    expect(await refundRows(id)).toEqual([])
  })

  /** What the venue gave back on the provider's page, on each card and on the payment. */
  const givenBack = async (id: string) => {
    const [payment] = await query<{ captured: string | null; refunded: string }>(
      'select captured_minor as captured, refunded_minor as refunded from restro.payments where id = $1',
      [id],
    )
    const cards = await query<{ refunded: string }>(
      'select refunded_minor as refunded from restro.payment_holds where payment_id = $1 order by created_at, id',
      [id],
    )
    return { ...payment, cards: cards.map((card) => card.refunded) }
  }

  it('the venue refunds a charged card while the share still waits for another: kept on that card, and on the payment once it has taken its money (#1290)', async () => {
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await venueRefunds(id, second.holdId, 4_000)
    expect(await givenBack(id)).toEqual({ captured: null, refunded: '0', cards: ['0', '4000'] })
    const page = [
      {
        origin: 'provider',
        hold_id: second.holdId,
        amount_minor: '4000',
        sent: true,
        failed: false,
      },
    ]
    expect(await refundRows(id)).toEqual(page)
    // A card let go, charged all the same and given back, written straight: no part of the bill.
    await query(
      `insert into restro.payment_holds
         (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor, tip_minor,
          captured_minor, refunded_minor, currency, provider_kind, provider_account_ref,
          provider_payment_ref, settled_at, created_at, source, actor, job_id)
       select $2::text, tenant_id, venue_id, payment_id, state, 'withdrawn',
              encode(sha256(convert_to($2::text, 'UTF8')), 'hex'), 2000, 0, 2000, 2000,
              currency, provider_kind, provider_account_ref, provider_payment_ref || '_let_go',
              settled_at, now(), source, actor, job_id
         from restro.payment_holds where id = $1`,
      [second.holdId, newId('ph')],
    )
    // Another guest's card pays the rest, and the bill closes: the money that went back counts once.
    await holding(id, 'rest')
    expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    expect(await givenBack(id)).toEqual({
      captured: '10000',
      refunded: '4000',
      cards: ['0', '4000', '2000', '0'],
    })
    expect(await refundRows(id)).toEqual(page)
    // The provider's list is read again: nothing is counted twice.
    await venueRefunds(id, second.holdId, 4_000)
    expect(await givenBack(id)).toMatchObject({
      refunded: '4000',
      cards: ['0', '4000', '2000', '0'],
    })
    expect(await refundRows(id)).toEqual(page)
  })

  const MINUTE = 60_000
  const teamAlerts = (id: string) =>
    query<{ kind: string; audience: string; details: Record<string, unknown> }>(
      `select kind, audience, details from restro.alerts
        where subject_id = $1 and audience = 'restro' order by id`,
      [id],
    )
  /** The alert that access has been refused for 30 minutes, at this step (#1290). */
  const waitingFor = (id: string, step: string) => ({
    kind: 'payment_access_waiting',
    audience: 'restro',
    details: expect.objectContaining({ paymentId: id, providerKind: SIM_PAY_KIND, step }),
  })

  describe('what waits is asked again, and somebody is told (#1290)', () => {
    /** `provider` with no reading of this card payment. */
    const unreadable = (ref: string | null | undefined): PaymentProvider => ({
      ...provider,
      readPayment: async (...args) =>
        args[1].provider === ref
          ? { complete: false, reason: 'the reading told nothing' }
          : provider.readPayment(...args),
    })
    const cardOf = async (id: string, holdId: string) =>
      (await holdsOf(id)).find((hold) => hold.id === holdId)
    const check = (id: string, paidWith: PaymentProvider) =>
      checkPayment(env(), target(id), deps(paidWith))

    it.each(['access_lost', 'account_restricted'] as const)(
      'a release refused with %s is asked again under a new key, and the team told after 30 minutes',
      async (code) => {
        const id = await shared()
        const { holdId } = await holding(id, 6_000)
        await overdue(id)
        for (const [wait, told] of [
          [0, 0],
          [29, 0],
          [2, 1],
          [2, 1],
        ] as const) {
          await pass(id, wait * MINUTE)
          engine.fault('release', { kind: 'refuse', code })
          await drive(id, 1)
          expect(await cardOf(id, holdId)).toMatchObject({ state: 'releasing' })
          expect(await teamAlerts(id)).toEqual(Array(told).fill(waitingFor(id, 'release')))
        }
        engine.clearFaults()
        await pass(id, MINUTE)
        await drive(id)
        expect(await cardOf(id, holdId)).toMatchObject({ state: 'released' })
        const keys = await query<{ key: string }>(
          `select idempotency_key as key from restro.payment_steps
          where hold_id = $1 and step = 'release' and outcome = 'attempting'`,
          [holdId],
        )
        expect(keys).toHaveLength(5)
        expect(new Set(keys.map((row) => row.key)).size).toBe(5)
      },
    )

    it('one card at the form can’t be read: the other is still taken as held', async () => {
      const id = await shared()
      const first = await atTheForm(id, 6_000)
      const second = await carded(id, 'rest')
      engine.guest.pay(first.ref)
      await expect(check(id, unreadable(first.ref.provider))).rejects.toBeInstanceOf(
        PaymentStepRetry,
      )
      expect(await cardOf(id, first.holdId)).toMatchObject({ state: 'awaiting_guest' })
      expect(await cardOf(id, second.holdId)).toMatchObject({ state: 'held' })
    })

    it('one card that waits can’t be read: the other’s hold is still seen to be gone', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      const second = await holding(id, 'rest')
      const ref = (await cardOf(id, first.holdId))?.provider_payment_ref
      await engine.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef((await cardOf(id, second.holdId))?.provider_payment_ref ?? ''),
        idempotencyKey: `gone-${second.holdId}`,
      })
      // The share is let go, so it waits for no card's reading any more.
      expect(await check(id, unreadable(ref))).toEqual({ kind: 'at', state: 'cancelling' })
      expect(await cardOf(id, second.holdId)).toMatchObject({ state: 'released' })
    })
  })

  /** One card's captures, oldest first: what was tried, and the provider's answer. */
  const captureSteps = (holdId: string) =>
    query<{ outcome: string; answer: string | null }>(
      `select outcome, answer from restro.payment_steps
        where hold_id = $1 and step = 'capture' order by seq`,
      [holdId],
    ).then((rows) => rows.map((row) => [row.outcome, row.answer]))

  // One guest's card of a group payment whose capture landed and never answered: refused afterwards,
  // that guest is not told to pay again until the provider's own reading says nothing was taken (#1290).
  describe('one card’s capture refused after one that went unanswered (#1290)', () => {
    const own = () => providerRef(accountRef)
    const closedOff = () => providerRef(`${accountRef}_other`)
    const venueAccountIs = (ref: string) => query(VENUE_ACCOUNT_IS, [ref, demo.venueId])
    const watching = (captures: WatchedCaptures = {}) => watchedProvider(provider, captures)
    /**
     * A covered share whose first card's capture went out and got no answer, the read after it lost
     * too. The loop goes on: the second guest's card is taken in the same run.
     */
    async function unanswered(kind: 'land_then_timeout' | 'timeout_before' = 'land_then_timeout') {
      const id = await shared()
      const first = await holding(id, 6_000)
      const second = await holding(id, 'rest')
      engine.fault('capture', { kind })
      await drive(id, 1, undefined, watching({ before: () => engine.failReads() }).provider)
      expect(await captureSteps(first.holdId)).toEqual([
        ['attempting', null],
        ['unknown', 'unknown'],
      ])
      await stillHeld(id)
      engine.clearFaults()
      return { id, first, second }
    }
    /** The first guest's card is neither given up nor taken, the second's is taken, nothing closes. */
    async function stillHeld(id: string) {
      expect(await stored(id)).toMatchObject({
        state: 'checked',
        reason: null,
        captured_minor: null,
        settled: false,
      })
      expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
        ['held', null],
        ['captured', '4000'],
      ])
      expect(calls('closeBill')).toBe(0)
    }
    async function endsPaidOnce(id: string, movedBefore: number) {
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
      expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
        ['captured', '6000'],
        ['captured', '4000'],
      ])
      expect(engine.movedMinor(own()) - movedBefore).toBe(10_000)
      expect(calls('closeBill')).toBe(1)
      expect(await refundRows(id)).toEqual([])
    }
    /** That card is given up, as after its tries with nothing before them: the share waits short. */
    async function givenUp(id: string, movedBefore: number) {
      expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
      expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
        ['released', null],
        ['captured', '4000'],
      ])
      expect(engine.movedMinor(own()) - movedBefore).toBe(4_000)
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
      'landed, then refused %s with no reading: not given up after its tries, then paid once it reads',
      async (code, account) => {
        const moved = engine.movedMinor(own())
        const { id, first } = await unanswered()
        await venueAccountIs(account().provider)
        try {
          for (let time = 0; time < 5; time += 1) {
            if (time > 0) await pass(id, CAPTURE_AGAIN_MS)
            await drive(id, 1, undefined, provider, CAPTURE_AGAIN_MS)
            // A refused access stops paying, and nothing is asked again until that lifts.
            await watch.fresh()
          }
          await stillHeld(id)
          expect(
            (await captureSteps(first.holdId)).filter(([outcome]) => outcome === 'refused'),
          ).toEqual(Array(5).fill(['refused', code]))
        } finally {
          await venueAccountIs(accountRef)
        }
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id)
        await endsPaidOnce(id, moved)
      },
    )

    it('the reading after the refusal says captured: paid, with what the provider took', async () => {
      const moved = engine.movedMinor(own())
      const { id, first } = await unanswered()
      const { provider: watched, calls: asked } = watching({ at: closedOff() })
      await drive(id, 1, undefined, watched)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      expect((await captureSteps(first.holdId)).at(-1)).toEqual(['refused', 'access_lost'])
      expect((await holdsOf(id))[0]).toMatchObject({ state: 'captured', captured_minor: '6000' })
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('the reading says still held: a refused access is not a try, and no card is given up', async () => {
      const moved = engine.movedMinor(own())
      const { id, first } = await unanswered('timeout_before')
      const { provider: watched, calls: asked } = watching({ at: closedOff() })
      await drive(id, 2, undefined, watched, CAPTURE_AGAIN_MS)
      await stillHeld(id)
      expect(asked).toEqual(['capture', 'readPayment', 'capture', 'readPayment'])
      await pass(id, CAPTURE_AGAIN_MS)
      await drive(id, 2, undefined, watched, CAPTURE_AGAIN_MS)
      expect(
        (await captureSteps(first.holdId)).filter(([outcome]) => outcome === 'refused'),
      ).toHaveLength(4)
      await stillHeld(id)
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('the reading says the hold is gone: nothing was taken from it, and no new card is asked for', async () => {
      const moved = engine.movedMinor(own())
      const { id, first } = await unanswered('timeout_before')
      const row = (await holdsOf(id)).find((hold) => hold.id === first.holdId)
      await engine.release({
        accountRef: own(),
        paymentRef: providerRef(row?.provider_payment_ref ?? ''),
        idempotencyKey: `gone-${first.holdId}`,
      })
      const { provider: watched, calls: asked } = watching({ at: closedOff() })
      await drive(id, 4, undefined, watched)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      // Its guest's new card would meet the same refusal: the payment is stopped (D214, number 3).
      expect(await stored(id)).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_refused',
        captured_minor: '4000',
      })
      expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
        ['released', null],
        ['captured', '4000'],
      ])
      expect(engine.movedMinor(own()) - moved).toBe(4_000)
    })

    it('a phone left open sends no capture every few seconds', async () => {
      const moved = engine.movedMinor(own())
      const { id } = await unanswered('timeout_before')
      const { provider: watched, calls: asked } = watching({ at: closedOff() })
      const captures = () => asked.filter((name) => name === 'capture')
      await drive(id, 6, undefined, watched)
      expect(captures()).toHaveLength(1)
      await stillHeld(id)
      await pass(id, MINUTE)
      await drive(id, 1, undefined, watched)
      expect(captures()).toHaveLength(2)
      await pass(id, MINUTE)
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('tells Restro’s team once when a card has waited 30 minutes for access', async () => {
      const { id } = await unanswered('timeout_before')
      const { provider: watched } = watching({ at: closedOff() })
      await drive(id, 1, undefined, watched)
      await pass(id, 29 * MINUTE)
      await drive(id, 1, undefined, watched)
      expect(await teamAlerts(id)).toEqual([])
      for (let runs = 0; runs < 2; runs += 1) {
        await pass(id, 2 * MINUTE)
        await drive(id, 1, undefined, watched)
      }
      expect(await teamAlerts(id)).toEqual([waitingFor(id, 'capture')])
      await stillHeld(id)
    })

    it('refused for good with every attempt before it answered: as before, with no reading', async () => {
      const moved = engine.movedMinor(own())
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      const { provider: watched, calls: asked } = watching()
      await drive(id, 3, () => engine.fault('capture', { kind: 'refuse' }), watched)
      expect(asked.filter((name) => name === 'readPayment')).toEqual([])
      expect(asked.filter((name) => name === 'capture')).toHaveLength(4)
      await drive(id, 1)
      await givenUp(id, moved)
    })

    // Its guest is asked for a new card only once the provider confirms the hold is let go: until
    // then the first attempt could still take the money, and that guest would pay twice.
    describe('refused by the card itself while the hold still stands', () => {
      const TRIES = 3
      const refuse = () => engine.fault('capture', { kind: 'refuse' })
      /** One run of the worker, `acting` after each step it records; true where it runs again. */
      async function run(id: string, acting: (step: string) => Promise<unknown> = async () => {}) {
        await pass(id, BETWEEN_RUNS_MS)
        const watched = {
          ...env(),
          onStep: ({ step, outcome }: { readonly step: string; readonly outcome: string }) =>
            acting(`${step}:${outcome}`).then(() => {}),
        }
        try {
          await preparePayment(watched, target(id), deps())
          return false
        } catch (error) {
          if (!(error instanceof PaymentStepRetry)) throw error
          return true
        }
      }
      /**
       * The first card's capture went out and got no answer. The hold still read as held, so each
       * try after it has a key of its own, and that first one can still land. The card itself was
       * then refused at every try but the last.
       */
      async function beforeTheLastTry() {
        const moved = engine.movedMinor(own())
        const id = await shared()
        const first = await holding(id, 6_000)
        await holding(id, 'rest')
        engine.fault('capture', { kind: 'timeout_before' })
        expect(await run(id)).toBe(true)
        expect(await captureSteps(first.holdId)).toEqual([
          ['attempting', null],
          ['unknown', 'not_landed'],
        ])
        await stillHeld(id)
        for (let tries = 1; tries < TRIES; tries += 1) {
          refuse()
          expect(await run(id)).toBe(true)
          await stillHeld(id)
        }
        return { id, first, moved }
      }
      const cardSteps = (holdId: string, step: 'capture' | 'release') =>
        query<{ outcome: string; answer: string | null }>(
          `select outcome, answer from restro.payment_steps
            where hold_id = $1 and step = $2 order by seq`,
          [holdId, step],
        ).then((rows) => rows.map((row) => [row.outcome, row.answer]))
      const refOf = async (id: string, holdId: string) =>
        providerRef(
          (await holdsOf(id)).find((hold) => hold.id === holdId)?.provider_payment_ref ?? '',
        )
      /** The first capture's own request reaches the provider only now, under the key it was sent with. */
      const theFirstLands = async (id: string, holdId: string) =>
        engine.capture({
          accountRef: own(),
          paymentRef: await refOf(id, holdId),
          amountMinor: 6_000,
          idempotencyKey: `${holdId}:capture`,
        })
      const holdGoes = async (id: string, holdId: string) =>
        engine.release({
          accountRef: own(),
          paymentRef: await refOf(id, holdId),
          idempotencyKey: `gone-${holdId}`,
        })
      const firstHold = async (id: string) => (await holdsOf(id))[0]
      /** Given up for the card's own reason, its hold let go, with what was asked of the provider. */
      async function givenUpAsRefused(id: string, moved: number) {
        await givenUp(id, moved)
        expect(await firstHold(id)).toMatchObject({ reason: 'capture_refused' })
        expect(atProvider(id).map((made) => made.status)).toEqual(['released', 'captured'])
      }
      /** The guest pays their part with another card, and the bill closes, paid once. */
      async function paidWithAnother(id: string, moved: number) {
        await holding(id, 'rest')
        await drive(id)
        await paidByTheOtherCard(id, moved)
      }
      async function paidByTheOtherCard(id: string, moved: number) {
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
        expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
          ['released', null],
          ['captured', '4000'],
          ['captured', '6000'],
        ])
        expect(engine.movedMinor(own()) - moved).toBe(10_000)
        expect(calls('closeBill')).toBe(1)
      }

      it('the first attempt lands once a new card is asked for: the guest is not charged twice', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        let landed: unknown
        const askedForACard = async () => (await stored(id))?.reason === 'share_short'
        const late = async () => {
          if (landed === undefined && (await askedForACard())) {
            landed = await theFirstLands(id, first.holdId)
          }
        }
        await run(id, late)
        await late()
        expect(landed).toBeDefined()
        await holding(id, 'rest')
        await drive(id)
        // The bill's €100, and not that guest's €60 a second time.
        expect(engine.movedMinor(own()) - moved).toBe(10_000)
        expect(landed).toMatchObject({ kind: 'refused' })
        await paidByTheOtherCard(id, moved)
      })

      it('let go at the provider first, then the refusal stands, and no second release is asked for', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        let atRelease: unknown
        await run(id, async (step) => {
          if (step !== 'release:done') return
          atRelease ??= {
            payment: await stored(id),
            hold: await firstHold(id),
            provider: atProvider(id).map((made) => made.status),
          }
        })
        expect(atRelease).toMatchObject({
          payment: { state: 'checked', reason: null },
          hold: { state: 'held' },
          provider: ['released', 'captured'],
        })
        await run(id)
        await givenUpAsRefused(id, moved)
        expect(await cardSteps(first.holdId, 'release')).toEqual([
          ['attempting', null],
          ['done', null],
        ])
        await paidWithAnother(id, moved)
      })

      it('the release lands and does not answer: read as released, the refusal stands', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        engine.fault('release', { kind: 'land_then_timeout' })
        await run(id)
        await givenUpAsRefused(id, moved)
        expect(await cardSteps(first.holdId, 'release')).toEqual([
          ['attempting', null],
          ['unknown', 'landed'],
        ])
        await paidWithAnother(id, moved)
      })

      it('the release does not land: no new card is asked for, and it runs again', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        engine.fault('release', { kind: 'timeout_before' })
        expect(await run(id)).toBe(true)
        await stillHeld(id)
        expect(await cardSteps(first.holdId, 'release')).toEqual([
          ['attempting', null],
          ['unknown', 'not_landed'],
        ])
        refuse()
        await run(id)
        await givenUpAsRefused(id, moved)
        await paidWithAnother(id, moved)
      })

      it('the release does not land and the next capture does: paid once', async () => {
        const { id, moved } = await beforeTheLastTry()
        refuse()
        engine.fault('release', { kind: 'timeout_before' })
        await run(id)
        await stillHeld(id)
        await drive(id)
        await endsPaidOnce(id, moved)
      })

      it('the release finds the money taken: recorded as charged, never as refused', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        await run(id, async (step) => {
          if (step === 'release:attempting') await theFirstLands(id, first.holdId)
        })
        expect(await firstHold(id)).toMatchObject({ state: 'captured', captured_minor: '6000' })
        expect((await stored(id))?.reason).toBeNull()
        await drive(id)
        await endsPaidOnce(id, moved)
      })

      it('the release is refused: it waits for the hold to go, and asks for no second release', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        for (let runs = 0; runs < 2; runs += 1) {
          refuse()
          expect(await run(id)).toBe(true)
          await stillHeld(id)
          await pass(id, CAPTURE_AGAIN_MS)
        }
        expect(await cardSteps(first.holdId, 'release')).toEqual([
          ['attempting', null],
          ['refused', 'not_supported'],
        ])
        await holdGoes(id, first.holdId)
        refuse()
        await run(id)
        await givenUpAsRefused(id, moved)
        expect((await cardSteps(first.holdId, 'capture')).at(-1)).toEqual(['unknown', 'gone'])
        expect((await cardSteps(first.holdId, 'release')).slice(2)).toEqual([['unknown', 'landed']])
        await paidWithAnother(id, moved)
      })

      it('the release is refused for access: asked again on the next run, and the card is let go', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        engine.fault('release', { kind: 'refuse', code: 'access_lost' })
        refuse()
        expect(await run(id)).toBe(true)
        await stillHeld(id)
        await pass(id, MINUTE)
        refuse()
        await run(id)
        await givenUpAsRefused(id, moved)
        expect(
          (await cardSteps(first.holdId, 'release')).filter(
            ([outcome]) => outcome === 'attempting',
          ),
        ).toHaveLength(2)
        await paidWithAnother(id, moved)
      })

      it('the hold is gone by itself: the refusal stands, with no release needed first', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        await holdGoes(id, first.holdId)
        refuse()
        let releasedFirst = false
        await run(id, async (step) => {
          if (step.startsWith('release:') && (await stored(id))?.reason !== 'share_short') {
            releasedFirst = true
          }
        })
        expect(releasedFirst).toBe(false)
        await givenUpAsRefused(id, moved)
        expect((await cardSteps(first.holdId, 'capture')).at(-1)).toEqual(['unknown', 'gone'])
      })

      it.each([
        ['release:done', null],
        ['release:unknown', 'land_then_timeout'],
      ] as const)(
        'killed right after %s: the next run ends the same, and captures nothing',
        async (at, fault) => {
          const { id, first, moved } = await beforeTheLastTry()
          refuse()
          if (fault !== null) engine.fault('release', { kind: fault })
          let killed = false
          await run(id, async (step) => {
            if (killed || step !== at) return
            killed = true
            throw new PaymentStepRetry('killed here')
          })
          expect(killed).toBe(true)
          await stillHeld(id)
          const captures = await cardSteps(first.holdId, 'capture')
          const releases = await cardSteps(first.holdId, 'release')
          await run(id)
          await givenUpAsRefused(id, moved)
          expect(await cardSteps(first.holdId, 'capture')).toEqual(captures)
          expect(await cardSteps(first.holdId, 'release')).toEqual(releases)
          await paidWithAnother(id, moved)
        },
      )

      it('one card not let go: the next one is still let go by itself, and only its guest is asked', async () => {
        const moved = engine.movedMinor(own())
        const id = await shared()
        const first = await holding(id, 6_000)
        const second = await holding(id, 'rest')
        /** One run in which every card's capture ends so. */
        const each = (kind: 'timeout_before' | 'refuse') =>
          run(id, async (step) => {
            if (step === 'capture:attempting') engine.fault('capture', { kind })
          })
        await each('timeout_before')
        for (let tries = 1; tries < TRIES; tries += 1) await each('refuse')
        expect((await holdsOf(id)).map((h) => h.state)).toEqual(['held', 'held'])
        engine.fault('release', { kind: 'refuse' })
        await each('refuse')
        engine.clearFaults()
        expect((await cardSteps(first.holdId, 'release')).at(-1)?.[0]).toBe('refused')
        expect((await cardSteps(second.holdId, 'release')).at(-1)?.[0]).toBe('done')
        expect((await holdsOf(id)).map((h) => h.state)).toEqual(['held', 'released'])
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
        await holding(id, 'rest')
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
        expect(engine.movedMinor(own()) - moved).toBe(10_000)
      })

      it('two runs at once: given up once, and the new card is the only other charge', async () => {
        const { id, first, moved } = await beforeTheLastTry()
        refuse()
        let other: Promise<boolean> | undefined
        await run(id, async (step) => {
          // The other run starts while this one is asking for the release, its card refused too.
          if (step === 'release:attempting' && other === undefined) {
            refuse()
            other = run(id)
            await other
          }
        })
        expect(other).toBeDefined()
        await drive(id, 2)
        await givenUpAsRefused(id, moved)
        expect(await theFirstLands(id, first.holdId)).toMatchObject({ kind: 'refused' })
        await paidWithAnother(id, moved)
      })

      it.each([
        ['after', ['card', 'card', 'access', 'card']],
        ['before', ['access', 'card', 'card', 'card']],
        ['between', ['card', 'access', 'card', 'card']],
      ] as const)(
        'refused access %s the card’s own refusals: only the card’s own count as tries',
        async (_, answers) => {
          const moved = engine.movedMinor(own())
          const { id, first } = await unanswered('timeout_before')
          const noAccess = watching({ at: closedOff() }).provider
          for (const [index, answer] of answers.entries()) {
            await stillHeld(id)
            await pass(id, CAPTURE_AGAIN_MS)
            if (answer === 'card') refuse()
            await drive(id, 1, undefined, answer === 'card' ? provider : noAccess)
            expect((await captureSteps(first.holdId)).at(-1)?.[0], `try ${index + 1}`).toBe(
              'refused',
            )
          }
          await givenUpAsRefused(id, moved)
          await paidWithAnother(id, moved)
        },
      )

      it('another run’s capture succeeds while this one lets the card go: paid by that card, once', async () => {
        const { id, moved } = await beforeTheLastTry()
        refuse()
        let other: Promise<boolean> | undefined
        await run(id, async (step) => {
          if (step === 'release:attempting' && other === undefined) {
            other = run(id)
            await other
          }
        })
        expect(other).toBeDefined()
        await drive(id)
        await endsPaidOnce(id, moved)
      })
    })

    // Another guest's card given up makes the share wait, and from there no card is read as
    // captured any more: letting it end would let go a card whose money was taken.
    describe('another guest’s card refused for good beside it', () => {
      // The card's own refusal: one of Restro's access is no try of any card's (D214, number 3).
      const refused = () => engine.fault('capture', { kind: 'refuse' })
      /** Every card refused by itself but the unanswered ones, whose next call finds no access. */
      const refusedBut = (...unanswered: readonly string[]): WatchedCaptures => ({
        before: (paymentRef) => {
          if (!unanswered.includes(paymentRef)) refused()
        },
        at: (paymentRef) => (unanswered.includes(paymentRef) ? closedOff() : undefined),
      })
      /**
       * A covered share of these cards, in this order, after one run: the captures of `unanswered`
       * got no answer and no reading (`read`: one that still showed the hold held, so the next try
       * has a key of its own), and every other card's was refused once.
       */
      async function beside(
        cards: readonly (readonly [name: string, part: Part])[],
        unanswered: readonly string[],
        kind: 'land_then_timeout' | 'timeout_before' = 'land_then_timeout',
        read = false,
      ) {
        const id = await shared()
        const made = new Map<string, Awaited<ReturnType<typeof holding>>>()
        for (const [name, part] of cards) made.set(name, await holding(id, part))
        const card = (name: string) => {
          const one = made.get(name)
          if (one === undefined) throw new Error(`no card ${name}`)
          return one
        }
        const rows = await holdsOf(id)
        const ref = (name: string) =>
          rows[cards.findIndex(([card]) => card === name)]?.provider_payment_ref ?? ''
        const isUnanswered = (paymentRef: string) =>
          unanswered.some((name) => ref(name) === paymentRef)
        const first = watching({
          before: (paymentRef) =>
            engine.fault('capture', { kind: isUnanswered(paymentRef) ? kind : 'refuse' }),
          unreadable: (paymentRef) => !read && isUnanswered(paymentRef),
        })
        await drive(id, 1, undefined, first.provider)
        expect(first.captured).toEqual(cards.map(([name]) => ref(name)))
        expect(await standing(id)).toEqual(['checked', null, ...cards.map(() => 'held null')])
        return { id, ref, card }
      }
      /** The payment's state and reason, then each card's state and what was taken from it. */
      async function standing(id: string) {
        const row = await stored(id)
        return [
          row?.state,
          row?.reason,
          ...(await holdsOf(id)).map((hold) => `${hold.state} ${hold.captured_minor}`),
        ]
      }
      /** The share's time runs out: that one card gets all of its money back, once. */
      async function endsGivenBack(id: string, holdId: string, minor: number) {
        await overdue(id)
        await drive(id, 3)
        await refunds()
        expect(await drive(id)).toMatchObject({ state: 'released', settled: true })
        expect(await refundRows(id)).toEqual([
          {
            origin: 'share_ended',
            hold_id: holdId,
            amount_minor: String(minor),
            sent: true,
            failed: false,
          },
        ])
        expect(
          atProvider(id)
            .filter((made) => made.status === 'captured')
            .map((made) => [made.capturedMinor, made.refundedMinor]),
        ).toEqual([[minor, minor]])
        expect(calls('closeBill')).toBe(0)
      }
      const A_THEN_B = [
        ['a', 6_000],
        ['b', 'rest'],
      ] as const
      const B_THEN_A = [
        ['b', 4_000],
        ['a', 'rest'],
      ] as const

      it('the first card can’t be read: the other is not given up, however often refused', async () => {
        const { id, ref } = await beside(A_THEN_B, ['a'])
        const { provider: watched } = watching({
          ...refusedBut(ref('a')),
          unreadable: (paymentRef) => paymentRef === ref('a'),
        })
        await drive(id, 4, undefined, watched)
        expect(await standing(id)).toEqual(['checked', null, 'held null', 'held null'])
        await pass(id, BETWEEN_RUNS_MS)
        await expect(preparePayment(env(), target(id), deps(watched))).rejects.toBeInstanceOf(
          PaymentStepRetry,
        )
      })

      it('once it reads as captured: recorded, then the share waits for the other card, and its time over gives it back whole', async () => {
        const { id, ref } = await beside(A_THEN_B, ['a'])
        await drive(
          id,
          4,
          undefined,
          watching({ ...refusedBut(ref('a')), unreadable: (paymentRef) => paymentRef === ref('a') })
            .provider,
        )
        await drive(id, 2, undefined, watching({ ...refusedBut(ref('a')) }).provider)
        expect(await standing(id)).toEqual([
          'checked',
          'share_short',
          'captured 6000',
          'released null',
        ])
        await endsGivenBack(id, (await holdsOf(id))[0]?.id ?? '', 6_000)
      })

      it('the other card first, its hold read as gone, access refused for the later one: not given up, and the later one, read as captured, is not captured again', async () => {
        const { id, ref } = await beside(B_THEN_A, ['a'])
        await engine.release({
          accountRef: own(),
          paymentRef: providerRef(ref('b')),
          idempotencyKey: `gone-${id}`,
        })
        // B's capture is never answered, so its reading is what says the hold is gone.
        const gone = {
          before: (paymentRef: string) => {
            if (paymentRef === ref('b')) engine.fault('capture', { kind: 'timeout_before' })
          },
          at: (paymentRef: string) => (paymentRef === ref('a') ? closedOff() : undefined),
        }
        await drive(
          id,
          3,
          undefined,
          watching({ ...gone, unreadable: (paymentRef) => paymentRef === ref('a') }).provider,
        )
        expect(await standing(id)).toEqual(['checked', null, 'held null', 'held null'])
        const { provider: watched, captured } = watching(gone)
        await drive(id, 1, undefined, watched)
        expect(captured).toEqual([ref('b')])
        // Access is refused, so B's guest is asked for no new card: stopped as charged in part.
        expect(await standing(id)).toEqual([
          'unconfirmed',
          'close_refused',
          'released null',
          'captured 6000',
        ])
        expect(await refundRows(id)).toEqual([])
        expect(calls('closeBill')).toBe(0)
      })

      it('two unanswered cards after it, one readable: that one recorded and not captured again, the refused one kept for the other', async () => {
        const { id, ref } = await beside(
          [
            ['b', 2_000],
            ['a', 3_000],
            ['c', 'rest'],
          ],
          ['a', 'c'],
        )
        await drive(
          id,
          1,
          undefined,
          watching({
            ...refusedBut(ref('a'), ref('c')),
            unreadable: (paymentRef) => paymentRef !== ref('b'),
          }).provider,
        )
        const { provider: watched, captured } = watching({
          ...refusedBut(ref('a'), ref('c')),
          unreadable: (paymentRef) => paymentRef === ref('c'),
        })
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id, 1, undefined, watched)
        expect(await standing(id)).toEqual([
          'checked',
          null,
          'held null',
          'captured 3000',
          'held null',
        ])
        expect(captured).toEqual([ref('b'), ref('c')])
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id, 1, undefined, watching({ ...refusedBut(ref('a'), ref('c')) }).provider)
        expect(await standing(id)).toEqual([
          'checked',
          'share_short',
          'released null',
          'captured 3000',
          'captured 5000',
        ])
      })

      it.each(['still held', 'gone'])(
        'the unanswered card reads %s: nothing was taken from it, and the other is given up as before',
        async (reads) => {
          const { id, ref } = await beside(B_THEN_A, ['a'], 'timeout_before')
          if (reads === 'gone') {
            await engine.release({
              accountRef: own(),
              paymentRef: providerRef(ref('a')),
              idempotencyKey: `gone-${id}`,
            })
          }
          await drive(id, 2, undefined, watching({ before: refused }).provider)
          expect(await standing(id)).toEqual([
            'checked',
            'share_short',
            'released null',
            'held null',
          ])
        },
      )

      // That card's own first capture reaches the provider only now: its guest is charged. Wherever
      // Restro reads that, it records it: the part is paid while the share goes on, and given back
      // whole, once, where the share ended or the card was let go.
      describe('the unanswered card is charged after all', () => {
        /** Short of `b`'s card, `a`'s capture unanswered and its hold still held. */
        async function waiting() {
          const before = rowsOn(POS_TABLE)
          const moved = engine.movedMinor(own())
          const { id, ref, card } = await beside(B_THEN_A, ['a'], 'timeout_before', true)
          await drive(id, 2, undefined, watching({ before: refused }).provider)
          engine.clearFaults()
          expect(await standing(id)).toEqual([
            'checked',
            'share_short',
            'released null',
            'held null',
          ])
          const late = card('a')
          const lands = () =>
            expect(
              engine.capture({
                accountRef: own(),
                paymentRef: providerRef(ref('a')),
                amountMinor: 6_000,
                idempotencyKey: `${late.holdId}:capture`,
              }),
            ).toMatchObject({ kind: 'done' })
          return { id, late, lands, moved, before }
        }
        /** What the guests of the payment paid in the end: every charge less every refund. */
        const paidInAll = (id: string) =>
          atProvider(id).reduce((sum, made) => sum + made.capturedMinor - made.refundedMinor, 0)
        const refundOf = (holdId: string, minor: number, sent: boolean) => ({
          origin: 'share_ended',
          hold_id: holdId,
          amount_minor: String(minor),
          sent,
          failed: false,
        })
        async function paidOnceByBoth(id: string, moved: number) {
          expect(await standing(id)).toEqual([
            'captured',
            null,
            'released null',
            'captured 6000',
            'captured 4000',
          ])
          expect(await stored(id)).toMatchObject({ captured_minor: '10000' })
          expect(engine.movedMinor(own()) - moved).toBe(10_000)
          expect(paidInAll(id)).toBe(10_000)
          expect(await refundRows(id)).toEqual([])
          expect(calls('closeBill')).toBe(1)
        }
        /** The card's money is back, once, nothing was closed, and the lines are the table's again. */
        async function givenBackOnce(id: string, holdId: string, before: readonly string[]) {
          expect(await stored(id)).toMatchObject({
            state: 'released',
            reason: 'share_refunded',
            settled: true,
            payment_table_id: null,
          })
          expect((await holdsOf(id)).map((h) => [h.state, h.captured_minor])).toEqual([
            ['released', null],
            ['captured', '6000'],
          ])
          expect(await refundRows(id)).toEqual([refundOf(holdId, 6_000, true)])
          expect(paidInAll(id)).toBe(0)
          expect(calls('closeBill')).toBe(0)
          expect(rowsOn(POS_TABLE)).toEqual(before)
          expect(PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)).toBe(true)
          // Never twice.
          await refunds()
          await drive(id, 2)
          expect(await refundRows(id)).toHaveLength(1)
          expect(paidInAll(id)).toBe(0)
        }
        /** How often the worker asked the provider to let a card of the payment go. */
        const releasesAsked = async (id: string) =>
          (await steps(id)).filter((step) => step === 'release:attempting').length
        const ends = {
          'the ten minutes run out': (id: string) => overdue(id),
          'staff cancel': async (id: string) => {
            const { result } = await applyService(
              pool,
              { type: 'share.cancel', tableId, paymentId: id },
              { ...staff(), via: 'tonight' },
            )
            expect(result).toMatchObject({ status: 'accepted' })
          },
        }

        it('its guest can’t take the part back meanwhile, and pays it once', async () => {
          const { id, late, lands, moved } = await waiting()
          const answer = await guest({ type: 'share.withdraw' }, late.handle)
          expect(answer).toMatchObject({ result: { status: 'rejected', code: 'too_late' } })
          expect((await holdsOf(id))[1]).toMatchObject({ state: 'held', reason: null })
          lands()
          await holding(id, 'rest')
          await drive(id)
          await paidOnceByBoth(id, moved)
        })

        it('a new card’s part can be taken back while the first one’s answer is awaited', async () => {
          const { id } = await waiting()
          const third = await holding(id, 2_000)
          expect(await guest({ type: 'share.withdraw' }, third.handle)).toMatchObject({
            result: { status: 'accepted' },
          })
          await drive(id, 1)
          expect(await standing(id)).toEqual([
            'checked',
            'share_short',
            'released null',
            'held null',
            'released null',
          ])
        })

        it.each(['before', 'after'])(
          'charged just %s a new card covers the bill: counted as paid, and the bill closes once',
          async (when) => {
            const { id, late, lands, moved } = await waiting()
            if (when === 'before') lands()
            await holding(id, 'rest')
            if (when === 'after') lands()
            const asked = await captureSteps(late.holdId)
            await drive(id)
            await paidOnceByBoth(id, moved)
            // The last check's reading said so: the card is not asked for its money again.
            expect(await captureSteps(late.holdId)).toEqual(asked)
          },
        )

        it('recorded by another run while the bill waits for a new card: counted once, and paid once', async () => {
          const { id, late, lands, moved } = await waiting()
          lands()
          for (const changed of [true, false]) {
            const { result } = await applyService(
              pool,
              {
                type: 'share.hold_captured',
                paymentId: id,
                holdId: late.holdId,
                outcome: 'captured',
                capturedMinor: 6_000,
                code: null,
              },
              {
                tenantId,
                venueId: demo.venueId,
                origin: 'worker',
                actor: { kind: 'system' },
                jobId: `late-${randomUUID()}`,
              },
            )
            expect(result).toMatchObject({ status: 'accepted', details: { changed } })
            expect(await standing(id)).toEqual([
              'checked',
              'share_short',
              'released null',
              'captured 6000',
            ])
          }
          expect(await seen()).toMatchObject({ heldMinor: 6_000, leftMinor: 4_000 })
          await holding(id, 'rest')
          await drive(id)
          await paidOnceByBoth(id, moved)
        })

        it('every card charged before the captures begin: the bill still closes, once', async () => {
          const { id, lands, moved } = await waiting()
          lands()
          const third = await holding(id, 'rest')
          // Someone at the club charges the new card from the provider's own page.
          const row = (await holdsOf(id)).find((hold) => hold.id === third.holdId)
          engine.capture({
            accountRef: own(),
            paymentRef: providerRef(row?.provider_payment_ref ?? ''),
            amountMinor: 4_000,
            idempotencyKey: `by-hand-${third.holdId}`,
          })
          await drive(id)
          await paidOnceByBoth(id, moved)
        })

        describe.each(['the ten minutes run out', 'staff cancel'] as const)('%s', (how) => {
          it.each([
            ['the provider refuses the release', null],
            ['the release gets no answer', 'timeout_before'],
          ] as const)('%s: recorded, and given back once', async (_, fault) => {
            const { id, late, lands, before } = await waiting()
            lands()
            await ends[how](id)
            if (fault !== null) engine.fault('release', { kind: fault })
            const asked = await releasesAsked(id)
            for (let run = 0; run < 4 && (await releasesAsked(id)) === asked; run += 1) {
              if (run > 0) await pass(id, BETWEEN_RUNS_MS)
              await drive(id, 1)
            }
            expect(await releasesAsked(id)).toBe(asked + 1)
            // Recorded by the reading after that very request, not by a later run.
            expect(await refundRows(id)).toEqual([refundOf(late.holdId, 6_000, false)])
            await refunds()
            await drive(id)
            await givenBackOnce(id, late.holdId, before)
          })

          it('the lines already back, after a release refused before: given back once', async () => {
            const { id, late, lands, before } = await waiting()
            const charges = await captureSteps(late.holdId)
            await ends[how](id)
            engine.fault('release', { kind: 'refuse', code: 'not_supported' })
            await drive(id, 6)
            expect(rowsOn(POS_TABLE)).toEqual(before)
            expect(await stored(id)).toMatchObject({ state: 'cancelling', settled: false })
            expect((await holdsOf(id))[1]).toMatchObject({ state: 'releasing' })
            lands()
            await drive(id, 2)
            expect(await refundRows(id)).toEqual([refundOf(late.holdId, 6_000, false)])
            // No phone reads "Nothing was charged" of it.
            expect(await seen()).toMatchObject({ reason: 'share_refunded' })
            await refunds()
            await drive(id)
            await givenBackOnce(id, late.holdId, before)
            // A card being let go is never charged again, its first charge unanswered or not (#1290).
            expect(await captureSteps(late.holdId)).toEqual(charges)
          })
        })

        it('found by the payment’s number alone: recorded with its reference, and given back once', async () => {
          const { id, late, lands, before } = await waiting()
          lands()
          await query('update restro.payment_holds set provider_payment_ref = null where id = $1', [
            late.holdId,
          ])
          const asked = await releasesAsked(id)
          await overdue(id)
          await drive(id, 4)
          expect(await releasesAsked(id)).toBe(asked)
          await refunds()
          await drive(id)
          await givenBackOnce(id, late.holdId, before)
        })

        it('two runs at once: one refund', async () => {
          const { id, late, lands, before } = await waiting()
          lands()
          await overdue(id)
          let other: Promise<unknown> | undefined
          const watched = {
            ...env(),
            onStep: async ({ step }: { readonly step: string }) => {
              if (step !== 'release' || other !== undefined) return
              other = preparePayment(env(), target(id), deps()).catch((error: unknown) => {
                if (!(error instanceof PaymentStepRetry)) throw error
              })
              await other
            },
          }
          for (let runs = 0; runs < 4 && other === undefined; runs += 1) {
            await pass(id, BETWEEN_RUNS_MS)
            await preparePayment(watched, target(id), deps()).catch((error: unknown) => {
              if (!(error instanceof PaymentStepRetry)) throw error
            })
          }
          expect(other).toBeDefined()
          await drive(id, 2)
          await refunds()
          await drive(id)
          await givenBackOnce(id, late.holdId, before)
        })

        it.each(['a part is asked for meanwhile', 'staff cancel'] as const)(
          'a release with no answer, %s: the other cards don’t wait for it',
          async (how) => {
            const id = await shared()
            const first = await holding(id, 3_000)
            const second = await holding(id, 2_000)
            await holding(id, 1_000)
            if (how === 'staff cancel') await ends[how](id)
            else {
              for (const { handle } of [first, second]) {
                expect(await guest({ type: 'share.withdraw' }, handle)).toMatchObject({
                  result: { status: 'accepted' },
                })
              }
              expect(await askHold(id, 1_000)).toMatchObject({ result: { status: 'accepted' } })
            }
            engine.fault('release', { kind: 'timeout_before' })
            await drive(id, 1)
            expect((await holdsOf(id)).map((h) => h.state)).toEqual([
              'releasing',
              'released',
              ...(how === 'staff cancel' ? ['released'] : ['held', 'awaiting_guest']),
            ])
          },
        )

        // A card let go and charged all the same: its guest was told that they get their part back,
        // and someone else may have paid it since.
        it('a part taken back, then charged: given back whole, while the others pay the bill', async () => {
          const id = await shared()
          await holding(id, 5_000)
          const back = await holding(id, 2_000)
          expect(await guest({ type: 'share.withdraw' }, back.handle)).toMatchObject({
            result: { status: 'accepted' },
          })
          engine.fault('release', { kind: 'refuse', code: 'not_supported' })
          await drive(id, 1)
          const row = (await holdsOf(id)).find((hold) => hold.id === back.holdId)
          expect(row).toMatchObject({ state: 'releasing', reason: 'withdrawn' })
          engine.capture({
            accountRef: own(),
            paymentRef: providerRef(row?.provider_payment_ref ?? ''),
            amountMinor: 2_000,
            idempotencyKey: `by-hand-${back.holdId}`,
          })
          await drive(id, 1)
          expect(await refundRows(id)).toEqual([refundOf(back.holdId, 2_000, false)])
          // It is no part of what the share holds, on the phones or on Tonight.
          expect(await seen()).toMatchObject({ heldMinor: 5_000, leftMinor: 5_000 })
          const listed = await withTenant(pool, tenantId, (tx) => gatheringShares(tx, demo.venueId))
          expect(listed.find((share) => share.paymentId === id)).toMatchObject({ heldMinor: 5_000 })
          const mine = async () => {
            const answer = await guestShare(pool, { code, handle: back.handle, limiter: LOOSE })
            return answer.ok ? answer.answer?.mine?.state : null
          }
          expect(await mine()).toBe('releasing')
          await refunds()
          expect(await mine()).toBe('released')
          await holding(id, 'rest')
          expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
          expect((await holdsOf(id)).map((h) => [h.state, h.reason, h.captured_minor])).toEqual([
            ['captured', null, '5000'],
            ['captured', 'withdrawn', '2000'],
            ['captured', null, '5000'],
          ])
          expect(await refundRows(id)).toEqual([refundOf(back.holdId, 2_000, true)])
          expect(paidInAll(id)).toBe(10_000)
          expect(closedWith()).toEqual([[expect.anything(), expect.anything()]])
        })

        it('a card given back never stands in for one gone at the last check', async () => {
          const id = await shared()
          const first = await holding(id, 5_000)
          const back = await holding(id, 4_000)
          expect(await guest({ type: 'share.withdraw' }, back.handle)).toMatchObject({
            result: { status: 'accepted' },
          })
          engine.fault('release', { kind: 'refuse', code: 'not_supported' })
          await drive(id, 1)
          const refOf = async (holdId: string) =>
            providerRef(
              (await holdsOf(id)).find((hold) => hold.id === holdId)?.provider_payment_ref ?? '',
            )
          engine.capture({
            accountRef: own(),
            paymentRef: await refOf(back.holdId),
            amountMinor: 4_000,
            idempotencyKey: `by-hand-${back.holdId}`,
          })
          await drive(id, 1)
          expect(await refundRows(id)).toEqual([refundOf(back.holdId, 4_000, false)])
          // The card that goes held less than the one given back was charged for.
          await holding(id, 2_000)
          const rest = await holding(id, 'rest')
          for (let run = 0; run < 4 && (await stored(id))?.state !== 'isolated'; run += 1) {
            engine.failReads()
            await drive(id, 1)
          }
          engine.clearFaults()
          // A run that passed the last check and died before it asked for any money.
          await query(
            `update restro.payments set state = 'checked' where id = $1 and state = 'isolated'`,
            [id],
          )
          expect((await standing(id)).slice(0, 2)).toEqual(['checked', null])
          await engine.release({
            accountRef: own(),
            paymentRef: await refOf(rest.holdId),
            idempotencyKey: `gone-${id}`,
          })
          await drive(id)
          await refunds()
          await drive(id)
          expect(await stored(id)).toMatchObject({ state: 'released', settled: true })
          expect(await captureSteps(first.holdId)).toEqual([])
          expect(await refundRows(id)).toEqual([refundOf(back.holdId, 4_000, true)])
          expect(paidInAll(id)).toBe(0)
          expect(calls('closeBill')).toBe(0)
        })

        it('a part taken back and charged, then the ten minutes run out: the share says it is refunded', async () => {
          const before = rowsOn(POS_TABLE)
          const id = await shared()
          await holding(id, 5_000)
          const back = await holding(id, 2_000)
          await guest({ type: 'share.withdraw' }, back.handle)
          engine.fault('release', { kind: 'refuse', code: 'not_supported' })
          await drive(id, 1)
          const row = (await holdsOf(id)).find((hold) => hold.id === back.holdId)
          engine.capture({
            accountRef: own(),
            paymentRef: providerRef(row?.provider_payment_ref ?? ''),
            amountMinor: 2_000,
            idempotencyKey: `by-hand-${back.holdId}`,
          })
          await drive(id, 1)
          await overdue(id)
          await drive(id)
          await refunds()
          await drive(id)
          // Never "nothing was charged": one card was, and it is given back.
          expect(await stored(id)).toMatchObject({
            state: 'released',
            reason: 'share_refunded',
            settled: true,
          })
          // Their own phone follows the share, which says so.
          expect(await ownCard(back.handle)).toBe('released')
          expect(await refundRows(id)).toEqual([refundOf(back.holdId, 2_000, true)])
          expect(paidInAll(id)).toBe(0)
          expect(rowsOn(POS_TABLE)).toEqual(before)
        })

        it('a card still held when the payment ends, charged as its release is asked: given back once', async () => {
          const id = await shared()
          const first = await holding(id, 6_000)
          await holding(id, 'rest')
          // The till refuses the move, so the payment ends with neither card let go yet.
          sim.host.engine.faults.add({
            on: 'moveRows',
            fault: { kind: 'refuse', code: 'bill_locked' },
          })
          const row = (await holdsOf(id)).find((hold) => hold.id === first.holdId)
          let charged = false
          const watched = {
            ...env(),
            onStep: async () => {
              if (charged || (await stored(id))?.state !== 'cancelling') return
              charged = true
              expect(await standing(id)).toEqual([
                'cancelling',
                'isolate_refused',
                'held null',
                'held null',
              ])
              engine.capture({
                accountRef: own(),
                paymentRef: providerRef(row?.provider_payment_ref ?? ''),
                amountMinor: 6_000,
                idempotencyKey: `by-hand-${first.holdId}`,
              })
            },
          }
          for (let run = 0; run < 6 && !charged; run += 1) {
            await pass(id, BETWEEN_RUNS_MS)
            await preparePayment(watched, target(id), deps()).catch((error: unknown) => {
              if (!(error instanceof PaymentStepRetry)) throw error
            })
          }
          expect(charged).toBe(true)
          await drive(id)
          await refunds()
          await drive(id)
          expect(await stored(id)).toMatchObject({
            state: 'released',
            reason: 'share_refunded',
            settled: true,
          })
          expect(await refundRows(id)).toEqual([refundOf(first.holdId, 6_000, true)])
          expect(paidInAll(id)).toBe(0)
        })

        // The service day turns at 07:00 on the venue's clock while the share stands: the refund is
        // the payment's own night's, so Restro's bound never holds it back.
        describe('read after 07:00, on the next service day', () => {
          let zone = ''
          const setZone = (east: number) =>
            query('update restro.venues set timezone = $2 where id = $1', [
              demo.venueId,
              // The sign of Etc/GMT is inverted.
              east === 0 ? 'Etc/UTC' : `Etc/GMT${east > 0 ? '-' : '+'}${Math.abs(east)}`,
            ])
          /** It is past five in the morning at the venue; the answer makes it past eight. */
          async function beforeSeven() {
            const shift = 5 - new Date().getUTCHours()
            const east = shift < -12 ? shift + 24 : shift
            await setZone(east)
            return () => setZone(east + 3)
          }
          const today = async () => {
            const read = await readTonight(pool, {
              tenantId,
              venueId: demo.venueId,
              actor: staff().actor,
            })
            if (!read.ok) throw new Error(read.code)
            return read.tonight
          }
          const days = async (id: string) => {
            const [row] = await query<{ paid: string; refunds: string[]; day: string }>(
              `select p.service_date::text as paid,
                      array(select r.service_date::text from restro.payment_refunds r
                             where r.payment_id = p.id) as refunds,
                      (select max(l.service_date)::text from restro.log_entries l
                        where l.payment_id = p.id) as day
                 from restro.payments p where p.id = $1`,
              [id],
            )
            if (row === undefined) throw new Error('no payment')
            return row
          }
          /** The provider asked for each refund, refusing it where `answers` says so. */
          function asking(answers: 'takes' | 'refuses' = 'takes') {
            const asked: number[] = []
            const refundLine: PaymentProvider['refundLine'] = async (request) => {
              asked.push(request.amountMinor)
              if (answers === 'takes') return provider.refundLine(request)
              return {
                kind: 'refused',
                refusal: { code: 'not_supported', scope: 'payment', detail: null },
              }
            }
            const run = () =>
              runPaymentRefunds(
                { pool, log, jobId: `refund-${randomUUID()}` },
                { providers: new Map([[SIM_PAY_KIND, { ...provider, refundLine }]]) },
              )
            return { asked, run }
          }
          beforeEach(async () => {
            const [row] = await query<{ timezone: string }>(
              'select timezone from restro.venues where id = $1',
              [demo.venueId],
            )
            zone = row?.timezone ?? ''
          })
          afterEach(() =>
            query('update restro.venues set timezone = $2 where id = $1', [demo.venueId, zone]),
          )
          async function onTheNextDay(id: string) {
            const { paid, refunds: refunded, day } = await days(id)
            expect(day > paid).toBe(true)
            expect(new Set(refunded)).toEqual(new Set([paid]))
          }

          it('a card let go with no answer: the provider is asked for its refund once', async () => {
            const afterSeven = await beforeSeven()
            const { id, late, lands, before } = await waiting()
            await overdue(id)
            engine.fault('release', { kind: 'refuse', code: 'not_supported' })
            await drive(id, 6)
            expect((await holdsOf(id))[1]).toMatchObject({ state: 'releasing' })
            await afterSeven()
            lands()
            await drive(id, 2)
            const { asked, run } = asking()
            await run()
            expect(asked).toEqual([6_000])
            await drive(id)
            await givenBackOnce(id, late.holdId, before)
            await run()
            expect(asked).toEqual([6_000])
            await onTheNextDay(id)
          })

          it('a share that runs out with one card charged: the provider is asked for its refund once', async () => {
            const before = rowsOn(POS_TABLE)
            const afterSeven = await beforeSeven()
            const id = await shared()
            await holding(id, 6_000)
            const second = await holding(id, 'rest')
            await refusedForGood(id)
            await afterSeven()
            await overdue(id)
            await drive(id, 2)
            const { asked, run } = asking()
            await run()
            expect(asked).toEqual([4_000])
            expect(await drive(id)).toMatchObject({
              state: 'released',
              reason: 'share_refunded',
              settled: true,
            })
            await run()
            expect(asked).toEqual([4_000])
            expect(await refundRows(id)).toEqual([refundOf(second.holdId, 4_000, true)])
            expect(paidInAll(id)).toBe(0)
            expect(rowsOn(POS_TABLE)).toEqual(before)
            await onTheNextDay(id)
          })

          it('a refund whose last try failed: still on Tonight’s list, the payment’s night being over', async () => {
            const afterSeven = await beforeSeven()
            const id = await shared()
            await holding(id, 6_000)
            await holding(id, 'rest')
            await refusedForGood(id)
            await afterSeven()
            await overdue(id)
            const { asked, run } = asking('refuses')
            for (let tries = 0; tries < REFUND_CARD_TRIES + 1; tries += 1) {
              await drive(id, 2)
              await run()
            }
            expect(asked).toEqual(Array.from({ length: REFUND_CARD_TRIES }, () => 4_000))
            const listed = (await today()).refunds?.failed ?? []
            expect(listed.filter((one) => one.paymentId === id)).toMatchObject([
              { wholeCard: true, amountMinor: 4_000 },
            ])
            await onTheNextDay(id)
          })
        })

        // Core refuses more than the card's part (`payment_mismatch`), and will each time.
        describe('the provider’s reading says more was taken than the card’s part', () => {
          /** Every reading of `ref` says its card was charged a cent above its part of €60. */
          const above = (ref: string): PaymentProvider => ({
            ...provider,
            readPayment: async (...args) => {
              const read = await provider.readPayment(...args)
              if (!read.complete || args[1].provider !== ref) return read
              return {
                ...read,
                value: { ...read.value, status: 'captured', heldMinor: 0, capturedMinor: 6_001 },
              }
            },
          })
          async function covered() {
            const before = rowsOn(POS_TABLE)
            const id = await shared()
            const first = await holding(id, 6_000)
            await holding(id, 'rest')
            const ref = (await holdsOf(id)).find((hold) => hold.id === first.holdId)
            return { id, first, before, provider: above(ref?.provider_payment_ref ?? '') }
          }

          it('while it is let go: the run is tried again, and the others don’t wait for it', async () => {
            const { id, provider: misread } = await covered()
            await overdue(id)
            await query(
              `update restro.payments set state = 'awaiting_guest' where id = $1 and state = 'held'`,
              [id],
            )
            engine.fault('release', { kind: 'refuse', code: 'not_supported' })
            await expect(preparePayment(env(), target(id), deps(misread))).rejects.toThrow(
              'share.hold_captured was refused: payment_mismatch',
            )
            expect(await standing(id)).toEqual([
              'cancelling',
              'expired',
              'releasing null',
              'released null',
            ])
          })

          it('Restro’s team is told once when that has lasted 30 minutes', async () => {
            const { id, provider: misread } = await covered()
            await overdue(id)
            await query(
              `update restro.payments set state = 'awaiting_guest' where id = $1 and state = 'held'`,
              [id],
            )
            engine.fault('release', { kind: 'refuse', code: 'not_supported' })
            for (const [wait, told] of [
              [0, 0],
              [29, 0],
              [2, 1],
              [2, 1],
            ] as const) {
              await pass(id, wait * MINUTE)
              await expect(preparePayment(env(), target(id), deps(misread))).rejects.toThrow(
                'share.hold_captured was refused: payment_mismatch',
              )
              expect((await teamAlerts(id)).map((alert) => alert.kind)).toEqual(
                Array(told).fill('payment_stuck'),
              )
            }
          })

          it('at the last check: it covers nothing, the items go back and the others are let go', async () => {
            const { id, before, provider: misread } = await covered()
            await drive(id, 8, undefined, misread)
            expect(rowsOn(POS_TABLE)).toEqual(before)
            expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['released', 'released'])
            expect(await stored(id)).toMatchObject({ state: 'released', settled: true })
            expect(calls('closeBill')).toBe(0)
            expect(await refundRows(id)).toEqual([])
            // Since when is kept, so Restro's team is told where it lasts (#1290).
            expect(
              await query(
                `select answer from restro.payment_steps
                  where payment_id = $1 and step = 'chargeRefused'`,
                [id],
              ),
            ).toEqual([{ answer: 'payment_mismatch' }])
          })
        })
      })
    })
  })

  it('a share short of one card past its ten minutes: each captured card refunded whole once, then the lines back (D202, #1068)', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await overdue(id)
    // The ten minutes are over: the captured card's refund is asked for, and the lines wait for it.
    expect(await drive(id, 3)).toMatchObject({ state: 'isolated', reason: 'share_refunded' })
    expect(await refundRows(id)).toEqual([
      {
        origin: 'share_ended',
        hold_id: second.holdId,
        amount_minor: '4000',
        sent: false,
        failed: false,
      },
    ])
    expect(PAYMENT_TABLES.some((table) => rowsOn(table).length > 0)).toBe(true)
    await refunds()
    expect(await refundRows(id)).toEqual([
      {
        origin: 'share_ended',
        hold_id: second.holdId,
        amount_minor: '4000',
        sent: true,
        failed: false,
      },
    ])
    const end = await drive(id)
    expect(end).toMatchObject({ state: 'released', settled: true, payment_table_id: null })
    expect(calls('closeBill')).toBe(0)
    expect(rowsOn(POS_TABLE)).toEqual(before)
    expect(PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)).toBe(true)
    const refundedAt = () =>
      atProvider(id)
        .filter((made) => made.status === 'captured')
        .map((made) => [made.capturedMinor, made.refundedMinor])
    expect(refundedAt()).toEqual([[4_000, 4_000]])
    // Never twice.
    await refunds()
    await drive(id, 2)
    expect(await refundRows(id)).toHaveLength(1)
    expect(refundedAt()).toEqual([[4_000, 4_000]])
  })

  it('a refund that ran out of tries: said only on the phone of the card still charged, until the money is back (#1290)', async () => {
    const id = await shared()
    const first = await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await overdue(id)
    await drive(id, 3)
    for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
      await refuseRefund(id)
      await drive(id, 2)
      expect(await ownReason(second.handle)).not.toBe('refund_failed')
    }
    await refuseRefund(id)
    for (const settled of [false, true]) {
      if (settled) expect(await drive(id)).toMatchObject({ state: 'released', settled: true })
      expect(await ownCard(second.handle)).toBe('captured')
      expect(await ownReason(second.handle)).toBe('refund_failed')
      expect(await ownReason(first.handle)).not.toBe('refund_failed')
      expect(await seen()).toMatchObject({ reason: 'share_refunded', mine: null })
    }
    await venueRefunds(id, second.holdId, 4_000)
    expect(await ownReason(second.handle)).not.toBe('refund_failed')
    // Recorded and counted on its card, and no storno is asked for: the share printed no receipt.
    expect(await refundTold(id, second.holdId)).toEqual({
      ...noStornoAsked,
      card: 4_000,
      payment: 0,
    })
  })

  it('a card’s whole refund, read back: on its own night once and ended, and on no later night (#1290)', async () => {
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await overdue(id)
    await drive(id, 3)
    await refunds()
    await refunds()
    const [own] = await query<{ id: string; day: string }>(
      'select id, service_date::text as day from restro.payment_refunds where payment_id = $1',
      [id],
    )
    if (own === undefined) throw new Error('no refund')
    const input = { tenantId, venueId: demo.venueId, actor: staff().actor }
    const listed = async (day?: string) => {
      const night = await readNightPayments(pool, day === undefined ? input : { ...input, day })
      if (!night.ok) throw new Error(night.code)
      return (night.payments.money?.refunds ?? []).filter((one) => one.refundId === own.id)
    }
    const ended = { sending: false, failed: false, noReceipt: true, amountMinor: 4_000 }
    expect(await listed()).toMatchObject([{ ...ended, earlier: false }])
    // Tomorrow it is still that night's, ended, and nothing of it is carried over.
    await refundMoved(own.id, -1)
    expect(await listed()).toEqual([])
    const before = new Date(`${own.day}T00:00:00Z`)
    before.setUTCDate(before.getUTCDate() - 1)
    expect(await listed(before.toISOString().slice(0, 10))).toMatchObject([ended])
    const sheet = await readPaymentDetail(pool, { ...input, paymentId: id })
    if (!sheet.ok) throw new Error(sheet.code)
    expect(sheet.detail?.refunds).toMatchObject([{ amountMinor: 4_000, confirmed: true }])
    expect(second.holdId).toBe((await refundRows(id))[0]?.hold_id)
  })

  it('the venue refunds a card while its share gives it back: no storno either (#1290)', async () => {
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await overdue(id)
    expect(await drive(id, 3)).toMatchObject({ state: 'isolated', reason: 'share_refunded' })
    // Restro's own refund, still to be sent, stays listed on a later night although it owes no storno.
    const [own] = await query<{ id: string }>(
      'select id from restro.payment_refunds where payment_id = $1',
      [id],
    )
    await refundMoved(own?.id ?? '', -1)
    const later = await readNightPayments(pool, {
      tenantId,
      venueId: demo.venueId,
      actor: staff().actor,
    })
    if (!later.ok) throw new Error(later.code)
    expect(later.payments.money?.refunds.filter((one) => one.refundId === own?.id)).toMatchObject([
      { earlier: true, noReceipt: true, sending: true },
    ])
    await refundMoved(own?.id ?? '', 1)
    await venueRefunds(id, second.holdId, 4_000)
    expect(await refundTold(id, second.holdId)).toEqual({
      ...noStornoAsked,
      card: 4_000,
      payment: 0,
    })
  })

  it('a refund on a closed share: the storno is asked for a card on the receipt, never for one charged after it was let go (#1290)', async () => {
    const id = await shared()
    const first = await holding(id, 6_000)
    const back = await holding(id, 2_000)
    expect(await guest({ type: 'share.withdraw' }, back.handle)).toMatchObject({
      result: { status: 'accepted' },
    })
    engine.fault('release', { kind: 'refuse', code: 'not_supported' })
    await drive(id, 1)
    const row = (await holdsOf(id)).find((hold) => hold.id === back.holdId)
    engine.capture({
      accountRef: providerRef(accountRef),
      paymentRef: providerRef(row?.provider_payment_ref ?? ''),
      amountMinor: 2_000,
      idempotencyKey: `by-hand-${back.holdId}`,
    })
    await drive(id, 1)
    engine.clearFaults()
    await holding(id, 'rest')
    expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    await venueRefunds(id, back.holdId, 2_000)
    expect(await refundTold(id, back.holdId)).toEqual({
      ...noStornoAsked,
      card: 2_000,
      payment: 0,
    })
    await venueRefunds(id, first.holdId, 6_000)
    expect(await refundTold(id, first.holdId)).toEqual({
      origin: 'provider',
      group: 'Table 12: a refund was made in the provider. Make the storno in the till.',
      ownersPushed: true,
      onTonight: true,
      nightToDo: true,
      onItsNight: { noReceipt: false },
      onALaterNight: true,
      onTheSheet: { noReceipt: false, evidence: false },
      logged: 1,
      card: 6_000,
      payment: 6_000,
      storno: 'accepted',
    })
  })

  it("staff's Cancel sharing on a share short of one card: the captured card refunded whole, then the lines back (D202, #1068)", async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    // Tonight lists it as sharing again, the taken card counted as covered.
    const listed = await withTenant(pool, tenantId, (tx) => gatheringShares(tx, demo.venueId))
    expect(listed.filter((share) => share.paymentId === id)).toEqual([
      expect.objectContaining({ sharedMinor: 10_000, heldMinor: 4_000 }),
    ])
    const { result } = await applyService(
      pool,
      { type: 'share.cancel', tableId, paymentId: id },
      { ...staff(), via: 'tonight' },
    )
    expect(result).toMatchObject({ status: 'accepted' })
    expect(await stored(id)).toMatchObject({ state: 'isolated', reason: 'share_refunded' })
    expect(await refundRows(id)).toEqual([
      {
        origin: 'share_ended',
        hold_id: second.holdId,
        amount_minor: '4000',
        sent: false,
        failed: false,
      },
    ])
    await refunds()
    const end = await drive(id)
    expect(end).toMatchObject({ state: 'released', settled: true, payment_table_id: null })
    expect(calls('closeBill')).toBe(0)
    expect(rowsOn(POS_TABLE)).toEqual(before)
    // Every phone reads that each card taken is being refunded, never Paid or nothing charged.
    expect(await seen()).toMatchObject({ state: 'released', reason: 'share_refunded' })
  })

  it('a card’s whole refund that runs out of tries: Tonight lists it for a manager, and the lines go back to the open bill (D202, #1068)', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 6_000)
    const second = await holding(id, 'rest')
    await refusedForGood(id)
    await applyService(
      pool,
      { type: 'share.cancel', tableId, paymentId: id },
      { ...staff(), via: 'tonight' },
    )
    /** The provider refuses the card's refund that is waiting: the refund job's answer. */
    const refuse = async () => {
      const [live] = await query<{ id: string }>(
        `select id from restro.payment_refunds
          where payment_id = $1 and origin = 'share_ended' and failed_at is null`,
        [id],
      )
      if (live === undefined) throw new Error('no refund waiting')
      const { result } = await applyService(
        pool,
        { type: 'payment.refund_sent', refundId: live.id, outcome: 'failed', code: 'declined' },
        {
          tenantId,
          venueId: demo.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `refund-${randomUUID()}`,
        },
      )
      expect(result).toMatchObject({ status: 'accepted' })
    }
    const failedOnTonight = async () => {
      const read = await readTonight(pool, {
        tenantId,
        venueId: demo.venueId,
        actor: staff().actor,
      })
      if (!read.ok) throw new Error(read.code)
      return (read.tonight.refunds?.failed ?? []).filter((one) => one.paymentId === id)
    }

    // Each refused try is followed by a new one, with its own key; nothing is listed meanwhile,
    // and the lines wait on the payment table.
    for (let tries = 1; tries < REFUND_CARD_TRIES; tries += 1) {
      await refuse()
      expect(await failedOnTonight()).toEqual([])
      expect(await drive(id, 2)).toMatchObject({ state: 'isolated', reason: 'share_refunded' })
      expect(PAYMENT_TABLES.some((table) => rowsOn(table).length > 0)).toBe(true)
    }
    await refuse()
    const rows = await refundRows(id)
    expect(rows).toHaveLength(REFUND_CARD_TRIES)
    expect(rows.every((row) => row.hold_id === second.holdId && row.failed)).toBe(true)

    // The tries ran out: the last one is a manager's, once, naming no storno.
    const [listed, ...others] = await failedOnTonight()
    expect(others).toEqual([])
    expect(listed).toMatchObject({ wholeCard: true, amountMinor: 4_000 })

    // The lines go back to the table's bill, still open; nothing was closed.
    const end = await drive(id)
    expect(end).toMatchObject({ state: 'released', settled: true, payment_table_id: null })
    expect(calls('closeBill')).toBe(0)
    expect(rowsOn(POS_TABLE)).toEqual(before)
    expect(await refundRows(id)).toHaveLength(REFUND_CARD_TRIES)

    // "Got it": a manager saw it, and Tonight stops listing it.
    const { result } = await applyService(
      pool,
      { type: 'payment.refund_failed_seen', refundId: listed?.refundId ?? '' },
      { ...staff(), via: 'tonight' },
    )
    expect(result).toMatchObject({ status: 'accepted', details: { changed: true } })
    expect(await failedOnTonight()).toEqual([])
  })

  it('a hold gone at the last check: the other kept, that guest pays again, then one close (D202, #1068)', async () => {
    const id = await shared()
    const first = await holding(id, 6_000)
    const second = await holding(id, 'rest')
    const ref = (await holdsOf(id)).find((h) => h.id === first.holdId)?.provider_payment_ref
    // The provider lets the first guest's hold go before the last check.
    expect(
      engine.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef(ref ?? ''),
        idempotencyKey: randomUUID(),
      }).kind,
    ).toBe('done')
    const row = await drive(id, 3)
    expect(row).toMatchObject({ state: 'isolated', reason: 'share_short', captured_minor: null })
    expect(await steps(id)).not.toContain('capture:attempting')
    expect((await holdsOf(id)).map((h) => [h.id, h.state])).toEqual([
      [first.holdId, 'released'],
      [second.holdId, 'held'],
    ])
    expect(calls('closeBill')).toBe(0)
    expect(await seen()).toMatchObject({ state: 'awaiting_guest', leftMinor: 6_000 })
    const again = await holding(id, 'rest')
    const end = await drive(id)
    expect(end).toMatchObject({ state: 'captured', settled: true, captured_minor: '10000' })
    expect(calls('closeBill')).toBe(1)
    expect(closedWith()).toEqual([
      [
        [4_000, second.holdId],
        [6_000, again.holdId],
      ],
    ])
  })

  it('keeps a part whose card was declined at the card form, until another card holds it (#597)', async () => {
    const id = await shared()
    const first = await holding(id, 4_000)
    // The bank declines the second guest's card: the part stays at the form, the first held.
    engine.declineNextCard()
    const second = await carded(id, 3_000)
    await checkPayment(env(), target(id), deps())
    const awaiting = () => holdsOf(id).then((holds) => holds.find((h) => h.id === second.holdId))
    expect(await awaiting()).toMatchObject({ state: 'awaiting_guest', reason: null })
    expect((await holdsOf(id)).find((h) => h.id === first.holdId)).toMatchObject({ state: 'held' })
    expect(await seen()).toMatchObject({ state: 'awaiting_guest', heldMinor: 4_000, holds: 2 })
    // Past its own deadline the declined part still waits for the guest: the bank answered, the
    // guest may try another card until the gathering ends.
    await query(
      `update restro.payment_holds set confirm_by = now() - interval '1 second' where id = $1`,
      [second.holdId],
    )
    await checkPayment(env(), target(id), deps())
    expect(await awaiting()).toMatchObject({ state: 'awaiting_guest' })
    // Another card at the same form: held.
    const ref = (await awaiting())?.provider_payment_ref ?? ''
    engine.guest.pay(providerRef(ref))
    await checkPayment(env(), target(id), deps())
    expect(await awaiting()).toMatchObject({ state: 'held' })
    expect(await seen()).toMatchObject({ heldMinor: 7_000, leftMinor: 3_000 })
  })

  it('lets a declined part go with the gathering, nothing charged (#597)', async () => {
    const before = rowsOn(POS_TABLE)
    const id = await shared()
    await holding(id, 4_000)
    engine.declineNextCard()
    await carded(id, 3_000)
    await checkPayment(env(), target(id), deps())
    await overdue(id)
    await checkPayment(env(), target(id), deps())
    await drive(id)
    await nothingCharged(id, 'expired', before)
  })

  /** A part of `minor` its guest took back, charged from the provider's own page all the same. */
  async function chargedAfterWithdrawal(id: string, minor: number, tipMinor = 0) {
    const back = await holding(id, minor)
    await query('update restro.payment_holds set tip_minor = $2 where id = $1', [
      back.holdId,
      tipMinor,
    ])
    expect(await guest({ type: 'share.withdraw' }, back.handle)).toMatchObject({
      result: { status: 'accepted' },
    })
    engine.fault('release', { kind: 'refuse', code: 'not_supported' })
    await drive(id, 1)
    const row = (await holdsOf(id)).find((hold) => hold.id === back.holdId)
    engine.capture({
      accountRef: providerRef(accountRef),
      paymentRef: providerRef(row?.provider_payment_ref ?? ''),
      amountMinor: minor,
      idempotencyKey: `by-hand-${back.holdId}`,
    })
    await drive(id, 1)
    await refunds()
    expect(await refundRows(id)).toMatchObject([{ hold_id: back.holdId, sent: true }])
    return back
  }

  describe('a group payment Restro will never charge on: its capture stopped (#1290)', () => {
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
    afterEach(() => engine.clearFaults())
    const accepted = { status: 'accepted', details: { changed: true } }
    const captures = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))
    /** A phone that asks for the rest now is told what it is told of any share that takes no card. */
    const noNewCard = async (id: string) => {
      expect(await askHold(id, 'rest')).toMatchObject({
        result: { status: 'rejected', code: 'share_over' },
      })
    }
    const alertKinds = async (id: string) =>
      (
        await query<{ kind: string }>(
          `select kind from restro.alerts where subject_id = $1 order by kind`,
          [id],
        )
      ).map((alert) => alert.kind)
    /** One run of the worker, with `then` right after it first records `step`. */
    async function runUntil(id: string, step: string, then: () => Promise<unknown>) {
      let done = false
      const acting = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (done || `${recorded.step}:${recorded.outcome}` !== step) return
          done = true
          await then()
        },
      }
      await preparePayment(acting, target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
      expect(done).toBe(true)
    }
    /**
     * Some cards were charged when it was stopped: those stay charged, the others are let go,
     * nothing closes on the till, and a manager closes it there.
     */
    async function chargedInPart(
      id: string,
      charged: string,
      cards: readonly (readonly [string, string | null])[],
      tipMinor = 0,
    ) {
      expect(await stored(id)).toMatchObject({
        state: 'unconfirmed',
        reason: 'close_refused',
        captured_minor: charged,
      })
      expect((await holdsOf(id)).map((hold) => [hold.state, hold.captured_minor])).toEqual(cards)
      expect(atProvider(id).map((made) => made.status)).toEqual(cards.map(([state]) => state))
      expect(calls('closeBill')).toBe(0)
      await refunds()
      expect(await refundRows(id)).toEqual([])
      expect(await alertKinds(id)).toContain('payment_unconfirmed')
      // Everywhere it says what was paid by card, never what the whole table owed.
      const amountMinor = Number(charged)
      const seen = await asked(id, staff().actor)
      expect(seen.tonight).toMatchObject({ question: 'paid', amountMinor, tipMinor })
      // What the table still owes, the tip being no part of the bill: €100 were shared.
      expect(seen.tonight).toMatchObject({ toCollectMinor: 10_000 - (amountMinor - tipMinor) })
      expect(seen.night.payment).toMatchObject({
        amountMinor,
        tipMinor,
        capturedMinor: amountMinor,
      })
      expect(
        await query('select amount_minor, tip_minor from restro.payments where id = $1', [id]),
      ).toEqual([{ amount_minor: charged, tip_minor: String(tipMinor) }])
    }
    /** What a reader is told of the payment's question: on Tonight, and at the end of the night. */
    async function asked(id: string, actor: ServiceContext['actor']) {
      const input = { tenantId, venueId: demo.venueId, actor }
      const tonight = await readTonight(pool, input)
      if (!tonight.ok) throw new Error(tonight.code)
      const alert = tonight.tonight.alerts.find(
        (one) => one.kind === 'payment_unconfirmed' && one.details.paymentId === id,
      )
      const payments = await readNightPayments(pool, input)
      if (!payments.ok) throw new Error(payments.code)
      const night = payments.payments.fix.find((one) => one.payment.id === id)
      if (alert === undefined || night === undefined) throw new Error('the question is not asked')
      return { tonight: alert.details, night }
    }

    it('its cards held, none charged: every hold let go, and no card asked for', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      expect(await stop(id)).toMatchObject(accepted)
      await drive(id)
      expect(await captures(id)).toEqual([])
      await nothingCharged(id, 'paying_paused', before)
    })

    it('its items on the payment table, none charged: they go back, then every hold is let go', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      await runUntil(id, 'isolateLines:done', () => stop(id))
      expect(await records(id)).toBe(1)
      await drive(id)
      expect(await captures(id)).toEqual([])
      await nothingCharged(id, 'paying_paused', before)
      expect(await alertKinds(id)).toEqual(['payment_check_failed'])
    })

    it('only a card its guest took back was charged: that is no part of the bill, so nothing was paid', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await chargedAfterWithdrawal(id, 2_000)
      await holding(id, 'rest')
      await runUntil(id, 'isolateLines:done', () => stop(id))
      await drive(id)
      expect(await captures(id)).toEqual([])
      expect(await stored(id)).toMatchObject({ state: 'released', settled: true })
      expect(rowsOn(POS_TABLE)).toEqual(before)
      expect(await alertKinds(id)).toEqual(['payment_check_failed'])
      expect(await refundRows(id)).toHaveLength(1)
    })

    it('one card charged, beside one its guest took back: only the first’s amount and tip are paid', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      await chargedAfterWithdrawal(id, 2_000, 300)
      await holding(id, 'rest')
      await runUntil(id, 'capture:done', async () => {
        await asWorker({
          type: 'share.hold_captured',
          paymentId: id,
          holdId: first.holdId,
          outcome: 'captured',
          capturedMinor: 6_000,
          code: null,
        })
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', captured_minor: '6000' })
      expect(
        await query('select amount_minor, tip_minor from restro.payments where id = $1', [id]),
      ).toEqual([{ amount_minor: '6000', tip_minor: '0' }])
      expect(await refundRows(id)).toHaveLength(1)
    })

    it('still gathering: the card held is let go, and no other guest is asked for one', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      expect(await stop(id)).toMatchObject(accepted)
      await drive(id, 8)
      await nothingCharged(id, 'paying_paused', before)
      await noNewCard(id)
    })

    it('between the last check and the first capture: the attempt is refused in that very run', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      let stops = 0
      const { provider: watched, captured } = watchedProvider(
        duringTheFirstRead(provider, async () => {
          expect(await steps(id)).toContain('isolateLines:done')
          expect(await stop(id)).toMatchObject(accepted)
          stops += 1
        }),
        {},
      )
      // A refused attempt is told apart from a step that was not recorded: this run never fails.
      for (let run = 0; run < 6 && stops === 0; run += 1)
        await preparePayment(env(), target(id), deps(watched))
      expect(stops).toBe(1)
      await drive(id, 8, undefined, watched)
      expect(captured).toEqual([])
      expect(await captures(id)).toEqual([])
      await nothingCharged(id, 'paying_paused', before)
    })

    it('between two cards’ captures: the second is never sent, and the first stays charged', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      await holding(id, 'rest')
      const { provider: watched, captured } = watchedProvider(provider, {})
      await runUntil(id, 'capture:done', async () => {
        // The answer alone is not the charge yet: the card is recorded charged first, as the run does.
        expect(await stop(id)).toMatchObject({ status: 'refused', code: 'capture_unanswered' })
        const charged = { outcome: 'captured', capturedMinor: 6_000, code: null }
        await asWorker({
          type: 'share.hold_captured',
          paymentId: id,
          holdId: first.holdId,
          ...charged,
        })
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id, 8, undefined, watched)
      expect(captured).toEqual([])
      expect(await captures(id)).toEqual(['capture:attempting', 'capture:done'])
      await chargedInPart(id, '6000', [
        ['captured', '6000'],
        ['released', null],
      ])
      expect(first.holdId).toBe((await holdsOf(id))[0]?.id)

      // Closed on the till by a manager, it is a payment like any other.
      expect(await answer(id, 'close_on_till')).toMatchObject({ status: 'accepted' })
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '6000' })
    })

    it('"Receipt printed" on a part-charged payment: nothing more is charged or asked for, and only what was charged is recorded', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      const { provider: watched, captured } = watchedProvider(provider, {})
      await runUntil(id, 'capture:done', async () => {
        const charged = { outcome: 'captured' as const, capturedMinor: 6_000, code: null }
        const holdId = (await holdsOf(id))[0]?.id ?? ''
        await asWorker({ type: 'share.hold_captured', paymentId: id, holdId, ...charged })
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id, 8)
      const before = await captures(id)

      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      await drive(id, 8, undefined, watched)
      await refunds()
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '6000' })
      expect(
        await query('select amount_minor, tip_minor from restro.payments where id = $1', [id]),
      ).toEqual([{ amount_minor: '6000', tip_minor: '0' }])
      expect(captured).toEqual([])
      expect(await captures(id)).toEqual(before)
      expect((await holdsOf(id)).map((hold) => [hold.state, hold.captured_minor])).toEqual([
        ['captured', '6000'],
        ['released', null],
      ])
      expect(await refundRows(id)).toEqual([])
      expect(calls('closeBill')).toBe(0)
      await noNewCard(id)
    })

    it('a card refunded by the venue before the payment ended with it: what went back is the payment’s too (#1290)', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      await holding(id, 'rest')
      await runUntil(id, 'capture:done', async () => {
        await asWorker({
          type: 'share.hold_captured',
          paymentId: id,
          holdId: first.holdId,
          outcome: 'captured',
          capturedMinor: 6_000,
          code: null,
        })
        await venueRefunds(id, first.holdId, 6_000)
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id, 8)
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', captured_minor: '6000' })
      expect(await givenBack(id)).toEqual({
        captured: '6000',
        refunded: '6000',
        cards: ['6000', '0'],
      })
    })

    it('a charged card with a tip: its own amount and tip, and the tip kept from who never sees tips', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      // €5 of the first card is its tip, so the rest is €45.
      await query('update restro.payment_holds set tip_minor = 500 where id = $1', [first.holdId])
      await holding(id, 'rest')
      expect(
        await query('select amount_minor, tip_minor from restro.payments where id = $1', [id]),
      ).toEqual([{ amount_minor: '10500', tip_minor: '500' }])
      await runUntil(id, 'capture:done', async () => {
        await asWorker({
          type: 'share.hold_captured',
          paymentId: id,
          holdId: first.holdId,
          outcome: 'captured',
          capturedMinor: 6_000,
          code: null,
        })
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id, 8)
      const cards = [
        ['captured', '6000'],
        ['released', null],
      ] as const
      await chargedInPart(id, '6000', cards, 500)

      // Who follows money up without reading the whole night: the amount without the tip, and what
      // the card was charged for the confirmation.
      const { tonight, night } = await asked(id, await followsMoneyUp())
      expect(tonight).toMatchObject({
        amountMinor: 5_500,
        chargeMinor: 6_000,
        toCollectMinor: 4_500,
      })
      expect(tonight).not.toHaveProperty('tipMinor')
      expect(night).toMatchObject({ chargeMinor: 6_000, payment: { amountMinor: 5_500 } })
    })
    /** A person whose role follows money up but does not read the whole night. */
    async function followsMoneyUp(...more: readonly string[]): Promise<ServiceContext['actor']> {
      const userId = `follow-up-${randomUUID()}`
      const held = ['night.view', 'alerts.answer', 'money.follow_up', ...more]
      await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Test person',
        `${userId}@example.test`,
      ])
      await query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${userId}`, tenantId, userId, 'member'],
      )
      const rows = roleRowsBy(query, tenantId)
      const roleId = await rows.venueRole({
        venueId: demo.venueId,
        name: `Role of ${userId}`,
        permissions: held,
      })
      await rows.holdAtVenue(await rows.personOf(userId), demo.venueId, roleId)
      return { kind: 'user', userId, sessionId: `sess-${randomUUID()}` }
    }

    // The provider refuses Restro's access, not the card (D214, numbers 2 and 3): another guest's
    // card can't help, so none is asked for.
    describe('a capture refused because the provider refuses Restro’s access', () => {
      const closedOff = () => providerRef(`${accountRef}_other`)
      /** Two cards that cover the share, each by its payment at the provider. */
      async function twoCards() {
        const id = await shared()
        await holding(id, 6_000)
        await holding(id, 'rest')
        const [first = '', second = ''] = (await holdsOf(id)).map(
          (hold) => hold.provider_payment_ref ?? '',
        )
        return { id, first, second }
      }
      /** Its hold is gone at the provider: cancelled there, or run out. */
      const gone = (id: string, ref: string) =>
        engine.release({
          accountRef: providerRef(accountRef),
          paymentRef: providerRef(ref),
          idempotencyKey: `gone-${id}`,
        })
      /** The Log's lines of a payment that asks a guest for a new card. */
      const askedForACard = (id: string) =>
        query('select 1 from restro.log_entries where payment_id = $1 and reason = $2', [
          id,
          'share_short',
        ])
      /** The record stands before any card is let go. */
      const recordedFirst = async (id: string) => {
        const all = await steps(id)
        const recorded = all.indexOf('stopCapture:done')
        expect(recorded).toBeGreaterThan(-1)
        expect(all.findIndex((step) => step.startsWith('release:'))).toBeGreaterThan(recorded)
      }

      /** The table's own alert: what was refused, and by whom. */
      const toldOfAccess = (id: string) =>
        query(
          `select kind, details->>'reason' as reason, details->>'providerKind' as provider
             from restro.alerts where subject_id = $1 order by kind`,
          [id],
        )

      /** What the Log keeps of the payment's end: why, and who refused. */
      const logOf = (id: string, toState: string) =>
        query(
          `select details->>'cause' as cause, details->>'why' as why,
                  details->>'providerKind' as provider
             from restro.log_entries
            where payment_id = $1 and kind = 'payment.state' and to_state = $2`,
          [id, toState],
        )

      it('none charged: stopped for good, the items back, every hold let go', async () => {
        const before = rowsOn(POS_TABLE)
        const { id } = await twoCards()
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
        const { provider: watched, captured } = watchedProvider(provider, {})
        // The access is back at once: still no card is ever charged.
        await drive(id, 12, undefined, watched)
        expect(captured).toHaveLength(1)
        expect(await captures(id)).toEqual(['capture:attempting', 'capture:refused'])
        expect(await records(id)).toBe(1)
        await nothingCharged(id, 'access_refused', before)
        expect(await logOf(id, 'isolated')).toContainEqual({
          cause: 'access_refused',
          why: null,
          provider: SIM_PAY_KIND,
        })
        expect(await toldOfAccess(id)).toEqual([
          { kind: 'payment_check_failed', reason: 'access_refused', provider: SIM_PAY_KIND },
        ])
        expect(await askedForACard(id)).toEqual([])
        await noNewCard(id)
      })

      it('one charged, one refused: stopped for the whole payment, and no missing part asked for', async () => {
        const { id, first, second } = await twoCards()
        const { provider: watched, captured } = watchedProvider(provider, {
          at: (ref) => (ref === second ? closedOff() : undefined),
        })
        await drive(id, 12, undefined, watched)
        // The access is back: still nothing more is charged.
        await drive(id, 12)
        expect(captured).toEqual([first, second])
        // Never as the line's cause: a card was charged.
        expect(await logOf(id, 'unconfirmed')).toEqual([
          { cause: null, why: 'access_refused', provider: null },
        ])
        expect(await captures(id)).toEqual([
          'capture:attempting',
          'capture:done',
          'capture:attempting',
          'capture:refused',
        ])
        expect(await records(id)).toBe(1)
        await chargedInPart(id, '6000', [
          ['captured', '6000'],
          ['released', null],
        ])
        await noNewCard(id)
      })

      it('another card’s answer missing: nothing is stopped and no try is counted, then it settles', async () => {
        const { id, first, second } = await twoCards()
        // The first card is charged and nobody hears it; every call after that one is refused.
        let lost = true
        let sent = 0
        const { provider: watched, captured } = watchedProvider(provider, {
          before: () => {
            sent += 1
            if (sent === 1) engine.fault('capture', { kind: 'land_then_timeout' })
          },
          at: () => (sent === 1 ? undefined : closedOff()),
          unreadable: (ref) => ref === first && lost,
        })
        // More refusals than a card's own tries.
        await drive(id, 5, undefined, watched, CAPTURE_AGAIN_MS)
        expect(captured.filter((ref) => ref === second)).toHaveLength(5)
        const waiting = await stored(id)
        expect(waiting).toMatchObject({ state: 'checked', captured_minor: null })
        expect(waiting?.reason).not.toBe('share_short')
        expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held', 'held'])
        expect(await records(id)).toBe(0)
        expect(await alertKinds(id)).toEqual([])

        // The provider can be read again: the first card's money is seen, the second is refused.
        lost = false
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id, 12, undefined, watched)
        expect(await records(id)).toBe(1)
        await chargedInPart(id, '6000', [
          ['captured', '6000'],
          ['released', null],
        ])
        await noNewCard(id)
      })

      it.each(['first', 'second'] as const)(
        'none charged, the %s card’s capture unanswered: it waits while that hold stands, and is stopped once it is gone',
        async (lost) => {
          const before = rowsOn(POS_TABLE)
          const cards = await twoCards()
          const { id } = cards
          // That card's capture times out once (a card asked before it is refused by its bank). From
          // then on access is refused, and never comes back.
          let timedOut = false
          const { provider: watched } = watchedProvider(provider, {
            before: (ref) => {
              if (timedOut) return
              engine.fault(
                'capture',
                ref === cards[lost]
                  ? { kind: 'timeout_before' }
                  : { kind: 'refuse', code: 'capture_refused' },
              )
            },
            at: (ref) => {
              if (timedOut) return closedOff()
              timedOut = ref === cards[lost]
              return undefined
            },
          })
          // More refusals than a card's own tries: the first attempt can still land.
          await drive(id, 5, undefined, watched)
          const waiting = await stored(id)
          expect(waiting).toMatchObject({ state: 'checked', captured_minor: null })
          expect(waiting?.reason).not.toBe('share_short')
          expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held', 'held'])
          expect(await records(id)).toBe(0)

          await gone(id, cards[lost])
          await drive(id, 12, undefined, watched)
          expect(await askedForACard(id)).toEqual([])
          expect(await records(id)).toBe(1)
          await recordedFirst(id)
          await nothingCharged(id, 'access_refused', before)
          expect(await toldOfAccess(id)).toEqual([
            { kind: 'payment_check_failed', reason: 'access_refused', provider: SIM_PAY_KIND },
          ])
          await noNewCard(id)
        },
      )

      it('one charged, the other’s capture unanswered: stopped for the whole payment once that hold is gone', async () => {
        const { id, second } = await twoCards()
        let timedOut = false
        const { provider: watched } = watchedProvider(provider, {
          before: (ref) => {
            if (ref === second && !timedOut) engine.fault('capture', { kind: 'timeout_before' })
          },
          at: (ref) => {
            if (ref !== second) return undefined
            const now = timedOut ? closedOff() : undefined
            timedOut = true
            return now
          },
        })
        await drive(id, 5, undefined, watched)
        expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['captured', 'held'])
        expect(await records(id)).toBe(0)

        await gone(id, second)
        await drive(id, 12, undefined, watched)
        expect(await askedForACard(id)).toEqual([])
        expect(await records(id)).toBe(1)
        await recordedFirst(id)
        expect(await logOf(id, 'unconfirmed')).toEqual([
          { cause: null, why: 'access_refused', provider: null },
        ])
        await chargedInPart(id, '6000', [
          ['captured', '6000'],
          ['released', null],
        ])
        await noNewCard(id)
      })

      it('a hold gone once access is back: that guest is asked for a new card at once, as before', async () => {
        const { id, second } = await twoCards()
        let phase: 'lost' | 'refused' | 'back' = 'lost'
        const { provider: watched } = watchedProvider(provider, {
          before: (ref) => {
            if (ref === second && phase === 'lost') {
              engine.fault('capture', { kind: 'timeout_before' })
            }
          },
          at: (ref) => (ref === second && phase === 'refused' ? closedOff() : undefined),
        })
        await drive(id, 1, undefined, watched)
        phase = 'refused'
        await drive(id, 3, undefined, watched, CAPTURE_AGAIN_MS)
        phase = 'back'
        await gone(id, second)
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id, 1, undefined, watched)
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
        expect(await records(id)).toBe(0)
      })

      describe('refused for one card that waits, while another card’s hold goes', () => {
        /**
         * The first card's capture never answered and is then refused for access, its hold still
         * standing; the second's never answers either, and its hold is gone.
         */
        async function theOtherGoes() {
          const { id, first, second } = await twoCards()
          engine.fault('capture', { kind: 'timeout_before' })
          const dying = {
            ...env(),
            onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
              if (step === 'capture' && outcome !== 'attempting') throw new Error('killed')
            },
          }
          await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
          engine.clearFaults()
          let dropped = false
          await drive(
            id,
            1,
            undefined,
            watchedProvider(provider, {
              before: (ref) => {
                if (ref !== second) return
                engine.fault('capture', { kind: 'timeout_before' })
                if (!dropped) void gone(id, second)
                dropped = true
              },
              at: (ref) => (ref === first ? closedOff() : undefined),
            }).provider,
          )
          const cards = await Promise.all((await holdsOf(id)).map((hold) => captureSteps(hold.id)))
          expect(cards.map((card) => card.at(-1))).toEqual([
            ['refused', 'access_lost'],
            ['unknown', 'gone'],
          ])
          return { id, first, second }
        }
        /** No guest is asked for a card that can't work: nothing is given up, and nothing is stopped. */
        async function waits(id: string) {
          expect(await stored(id)).toMatchObject({
            state: 'checked',
            reason: null,
            captured_minor: null,
          })
          expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held', 'held'])
          expect(await askedForACard(id)).toEqual([])
          expect(await records(id)).toBe(0)
        }
        const refusedForAll = () => watchedProvider(provider, { at: closedOff() }).provider

        it('it waits; the first hold goes too: stopped for good, and no card was asked for', async () => {
          const before = rowsOn(POS_TABLE)
          const { id, first } = await theOtherGoes()
          await waits(id)
          await drive(id, 5, undefined, refusedForAll())
          await waits(id)
          await gone(`${id}-first`, first)
          await drive(id, 12, undefined, refusedForAll())
          expect(await records(id)).toBe(1)
          await recordedFirst(id)
          await nothingCharged(id, 'access_refused', before)
          expect(await askedForACard(id)).toEqual([])
        })

        it('the first card’s charge landed late: stopped as charged in part, and no card was asked for', async () => {
          const { id, first } = await theOtherGoes()
          await waits(id)
          await engine.capture({
            accountRef: providerRef(accountRef),
            paymentRef: providerRef(first),
            amountMinor: 6_000,
            idempotencyKey: `late-${id}`,
          })
          await drive(id, 12, undefined, refusedForAll())
          expect(await records(id)).toBe(1)
          expect(await askedForACard(id)).toEqual([])
          await chargedInPart(id, '6000', [
            ['captured', '6000'],
            ['released', null],
          ])
        })

        it('access is back and the first card is charged: the other guest is asked for a new card, and the share is paid once', async () => {
          const moved = engine.movedMinor(providerRef(accountRef))
          const { id, second } = await theOtherGoes()
          await waits(id)
          await pass(id, CAPTURE_AGAIN_MS)
          await drive(
            id,
            2,
            undefined,
            watchedProvider(provider, {
              before: (ref) => {
                if (ref === second) engine.fault('capture', { kind: 'timeout_before' })
              },
            }).provider,
          )
          expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
          expect(await askedForACard(id)).toHaveLength(1)
          engine.clearFaults()
          await drive(id, 2)
          await holding(id, 'rest')
          await drive(id)
          expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
          expect(engine.movedMinor(providerRef(accountRef)) - moved).toBe(10_000)
        })
      })

      it('the last card with no answer is read as gone after another’s refusal for access: stopped by that same run', async () => {
        const before = rowsOn(POS_TABLE)
        const { id, first, second } = await twoCards()
        const lost = (ref?: string) => (asked: string) => {
          if (ref === undefined || asked === ref)
            engine.fault('capture', { kind: 'timeout_before' })
        }
        await drive(id, 1, undefined, watchedProvider(provider, { before: lost() }).provider)
        await gone(`${id}-first`, first)
        await gone(`${id}-second`, second)
        expect(await records(id)).toBe(0)
        await drive(
          id,
          1,
          undefined,
          watchedProvider(provider, {
            before: lost(second),
            at: (ref) => (ref === first ? closedOff() : undefined),
          }).provider,
        )
        expect(await records(id)).toBe(1)
        expect(await askedForACard(id)).toEqual([])
        await drive(id, 12)
        await nothingCharged(id, 'access_refused', before)
      })

      it('answered "captured already" while its hold is gone: that is on the record too', async () => {
        const { id, second } = await twoCards()
        const { provider: watched } = watchedProvider(provider, {
          before: (ref) => {
            if (ref !== second) return
            void gone(id, second)
            engine.fault('capture', { kind: 'refuse', code: 'already_captured' })
          },
        })
        await drive(id, 1, undefined, watched)
        const holdId = (await holdsOf(id))[1]?.id ?? ''
        expect((await captureSteps(holdId)).slice(-2)).toEqual([
          ['refused', 'already_captured'],
          ['unknown', 'gone'],
        ])
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
      })

      it('core gives no card up while the last thing known of a capture is a refusal for access', async () => {
        const { id } = await twoCards()
        await runUntil(id, 'capture:attempting', async () => {
          throw new PaymentStepRetry('stopped here')
        })
        const [one = '', two = ''] = (await holdsOf(id)).map((hold) => hold.id)
        const say = (holdId: string, outcome: string, answer: string | null) =>
          asWorker({
            type: 'payment.step',
            paymentId: id,
            holdId,
            step: 'capture',
            outcome,
            answer,
            idempotencyKey: `${id}-said`,
          } as Parameters<typeof asWorker>[0])
        const giveUp = () =>
          asWorker({
            type: 'share.hold_captured',
            paymentId: id,
            holdId: two,
            outcome: 'refused',
            capturedMinor: null,
            code: 'not_held',
          } as Parameters<typeof asWorker>[0])
        await say(one, 'refused', 'account_restricted')
        await say(two, 'unknown', 'gone')
        expect(await giveUp()).toMatchObject({ status: 'refused', code: 'access_refused' })
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: null })
        await say(one, 'done', null)
        expect(await giveUp()).toMatchObject({ status: 'accepted' })
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
      })

      it('a card given up for good with an attempt unanswered, then access refused: its released hold keeps nothing waiting', async () => {
        const before = rowsOn(POS_TABLE)
        const { id, first } = await twoCards()
        let phase: 'lost' | 'card' | 'access' = 'lost'
        const { provider: watched } = watchedProvider(provider, {
          before: (ref) => {
            if (phase === 'lost' && ref === first) {
              engine.fault('capture', { kind: 'timeout_before' })
            }
            if (phase === 'card')
              engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
          },
          at: (ref) =>
            phase === 'access' || (phase === 'lost' && ref !== first) ? closedOff() : undefined,
        })
        await drive(id, 1, undefined, watched)
        phase = 'card'
        await drive(id, 3, undefined, watched)
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
        phase = 'access'
        await drive(id, 2, undefined, watched)
        await holding(id, 'rest')
        await drive(id, 12, undefined, watched)
        expect(await records(id)).toBe(1)
        await nothingCharged(id, 'access_refused', before)
        await noNewCard(id)
      })

      it('the record is refused until that card’s own rows say its hold is gone', async () => {
        const { id } = await twoCards()
        const holdId = (await holdsOf(id))[0]?.id ?? ''
        const say = (answer: string) =>
          asWorker({
            type: 'payment.step',
            paymentId: id,
            holdId,
            step: 'capture',
            outcome: 'unknown',
            answer,
            idempotencyKey: `${id}-race`,
          })
        await runUntil(id, 'isolateLines:done', async () => {
          expect(await attempt(id, holdId)).toMatchObject({ status: 'accepted' })
          expect(await stop(id)).toMatchObject({ code: 'capture_unanswered' })
          await say('not_landed')
          expect(await stop(id)).toMatchObject({ code: 'capture_unanswered' })
          await say('gone')
          expect(await stop(id)).toMatchObject(accepted)
        })
      })

      it('the reason is the record’s own, whatever another card was answered last', async () => {
        const { id } = await twoCards()
        const [one = '', two = ''] = (await holdsOf(id)).map((hold) => hold.id)
        const refusal = async (holdId: string, answer: string) => {
          await attempt(id, holdId)
          await asWorker({
            type: 'payment.step',
            paymentId: id,
            holdId,
            step: 'capture',
            outcome: 'refused',
            answer,
            idempotencyKey: `${id}-race`,
          })
        }
        await runUntil(id, 'isolateLines:done', async () => {
          // Core takes this reason only from a payment that was refused so.
          expect(await stop(id, 'access_refused')).toMatchObject({
            status: 'refused',
            code: 'payment_mismatch',
          })
          await refusal(one, 'access_lost')
          await refusal(two, 'capture_refused')
          expect(await stop(id, 'access_refused')).toMatchObject(accepted)
          // Said again for another reason, the first one stands.
          expect(await stop(id, 'paying_paused')).toMatchObject({ details: { changed: false } })
        })
        await drive(id)
        expect(await stored(id)).toMatchObject({ reason: 'access_refused' })
      })

      it('stopped because paying is paused, after an earlier refusal of access: it says paused', async () => {
        const { id } = await twoCards()
        const holdId = (await holdsOf(id))[0]?.id ?? ''
        await runUntil(id, 'isolateLines:done', async () => {
          await attempt(id, holdId)
          await asWorker({
            type: 'payment.step',
            paymentId: id,
            holdId,
            step: 'capture',
            outcome: 'refused',
            answer: 'access_lost',
            idempotencyKey: `${id}-race`,
          })
          expect(await stop(id, 'paying_paused')).toMatchObject(accepted)
        })
        await drive(id)
        expect(await stored(id)).toMatchObject({ reason: 'paying_paused' })
      })

      it('refused for access before, then the card itself refused: its own tries, all of them', async () => {
        const { id, first, second } = await twoCards()
        let phase: 'access' | 'bank' | 'taken' = 'access'
        const { provider: watched } = watchedProvider(provider, {
          before: (ref) => {
            if (ref === first && phase === 'access')
              engine.fault('capture', { kind: 'timeout_before' })
            if (ref === second && phase === 'bank')
              engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
          },
          at: (ref) => (ref === second && phase === 'access' ? closedOff() : undefined),
          unreadable: (ref) => ref === first && phase === 'access',
        })
        await drive(id, 1, undefined, watched)
        phase = 'bank'
        await pass(id, CAPTURE_AGAIN_MS)
        await drive(id, 2, undefined, watched)
        const refusals = (await captureSteps((await holdsOf(id))[1]?.id ?? '')).flatMap(
          ([outcome, answer]) => (outcome === 'refused' ? [answer] : []),
        )
        expect(refusals).toEqual(['access_lost', 'capture_refused', 'capture_refused'])
        phase = 'taken'
        expect(await drive(id, 12, undefined, watched)).toMatchObject({
          state: 'captured',
          captured_minor: '10000',
        })
      })
    })

    it('the Log keeps what each line was about then, before a part of it was charged', async () => {
      const id = await shared()
      const first = await holding(id, 6_000)
      await query('update restro.payment_holds set tip_minor = 500 where id = $1', [first.holdId])
      await holding(id, 'rest')
      await runUntil(id, 'capture:done', async () => {
        await asWorker({
          type: 'share.hold_captured',
          paymentId: id,
          holdId: first.holdId,
          outcome: 'captured',
          capturedMinor: 6_000,
          code: null,
        })
        expect(await stop(id)).toMatchObject(accepted)
      })
      await drive(id, 8)
      const amounts = async (actor: ServiceContext['actor']) => {
        const read = await readLog(pool, { tenantId, venueId: demo.venueId, actor })
        if (!read.ok) throw new Error(read.code)
        const lines = read.page.rows.filter(
          (line) => line.kind === 'payment.state' && line.paymentId === id,
        )
        return new Map(lines.map((line) => [line.toState, line.amountMinor]))
      }
      const whole = await amounts(staff().actor)
      expect(whole.get('checked')).toBe(10_500)
      expect(whole.get('held')).toBe(10_500)
      expect(whole.get('unconfirmed')).toBe(6_000)
      const withoutTips = await amounts(await followsMoneyUp('log.view'))
      expect(withoutTips.get('checked')).toBe(10_000)
      expect(withoutTips.get('unconfirmed')).toBe(5_500)
    })

    it('a question open from before is asked again with what was charged, not the old amount', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      await runUntil(id, 'capture:done', async () => {
        await query(
          `insert into restro.alerts (id, tenant_id, venue_id, service_date, kind, audience, subject_id,
              permission, details, source, actor, job_id)
           select $2, tenant_id, venue_id, service_date, 'payment_unconfirmed', 'venue', id,
              'money.follow_up', jsonb_build_object('paymentId', id, 'tableId', table_id,
              'amountMinor', 10000, 'tipMinor', 0, 'currency', currency), 'restro', 'system', 'test-seed'
             from restro.payments where id = $1`,
          [id, newId('al')],
        )
        engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
      })
      await drive(id, 12)
      expect(await asked(id, staff().actor)).toMatchObject({
        tonight: { question: 'paid', amountMinor: 6_000, toCollectMinor: 4_000 },
      })
      expect(
        await query(
          `select 1 from restro.alerts
            where subject_id = $1 and kind = 'payment_unconfirmed' and done_at is null`,
          [id],
        ),
      ).toHaveLength(1)
    })

    it('one card refused for good and one charged: no guest is asked for the missing part', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      expect(await refusedForGood(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
      const already = await captures(id)
      expect(await stop(id)).toMatchObject(accepted)
      await drive(id, 8)
      expect(await captures(id)).toEqual(already)
      await chargedInPart(id, '4000', [
        ['released', null],
        ['captured', '4000'],
      ])
      await noNewCard(id)
    })

    it('is refused while one card’s capture has no answer, though another card was charged', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      engine.fault('capture', { kind: 'land_then_timeout' })
      const { provider: watched } = watchedProvider(provider, { before: () => engine.failReads() })
      await drive(id, 1, undefined, watched)
      expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held', 'captured'])
      expect(await stop(id)).toMatchObject({ status: 'refused', code: 'capture_unanswered' })
      expect(await records(id)).toBe(0)
      engine.clearFaults()
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    })

    it('is refused once every card is charged', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      await runUntil(id, 'payAndClose:attempting', async () => {
        expect(await stop(id)).toMatchObject({ status: 'refused', code: 'payment_captured' })
      })
      expect(await records(id)).toBe(0)
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
    })

    it.each(['the attempt first', 'the record first'])(
      'one card’s attempt and the record at the same moment, %s: one of them stands',
      async (order) => {
        const id = await shared()
        const card = await holding(id, 6_000)
        await holding(id, 'rest')
        const attemptFirst = order === 'the attempt first'
        const capture = (paymentId: string) => attempt(paymentId, card.holdId)
        const answers = await atTheSameMoment(
          id,
          attemptFirst ? capture : stop,
          attemptFirst ? stop : capture,
        )
        expect(answers.map((one) => one.status)).toEqual(['accepted', 'refused'])
        expect(answers[1]).toMatchObject({
          code: attemptFirst ? 'capture_unanswered' : 'capture_stopped',
        })
        expect(await records(id)).toBe(attemptFirst ? 0 : 1)
        expect(await captures(id)).toEqual(attemptFirst ? ['capture:attempting'] : [])
      },
    )

    describe('paying stops at the venue while the group pays', () => {
      afterEach(() =>
        query(
          `update restro.payment_accounts
              set state = 'connected', paying_paused_at = null, breaker = '{}'::jsonb,
                  checks = jsonb_set(checks - 'lostReason', '{cardPayments}', 'true'),
                  refund_route_off_at = null, refund_route_off_reason = null
            where venue_id = $1`,
          [demo.venueId],
        ),
      )

      it.each([
        ['an outage’s pause', pausePaying, liftPaying, STOPPED_BY.outage],
        [
          'the account restricted',
          () => readAccount(accountRef, false),
          () => readAccount(accountRef, true),
          STOPPED_BY.restriction,
        ],
      ] as const)(
        '%s, the items moved and no card charged: every hold let go, before it lifts or after',
        async (_, stopPaying, back, cause) => {
          const before = rowsOn(POS_TABLE)
          const id = await shared()
          await holding(id, 6_000)
          await holding(id, 'rest')
          await runUntil(id, 'isolateLines:done', stopPaying)
          expect(await records(id)).toBe(1)
          expect(await back()).toMatchObject({ status: 'accepted' })
          const { provider: watched, captured } = watchedProvider(provider, {})
          await drive(id, 60, undefined, watched)
          expect(captured).toEqual([])
          expect(await captures(id)).toEqual([])
          await nothingCharged(id, 'paying_paused', before)
          expect(await causesOf(id)).toEqual([
            `payment.hold > ${cause}`,
            `payment.state > ${cause}`,
          ])
        },
      )

      it('between two cards’ captures: the second is never sent, and the first stays charged', async () => {
        const id = await shared()
        const first = await holding(id, 6_000)
        await holding(id, 'rest')
        const { provider: watched, captured } = watchedProvider(provider, {})
        await runUntil(id, 'capture:done', async () => {
          await asWorker({
            type: 'share.hold_captured',
            paymentId: id,
            holdId: first.holdId,
            outcome: 'captured',
            capturedMinor: 6_000,
            code: null,
          })
          await pausePaying()
        })
        expect(await records(id)).toBe(1)
        await liftPaying()
        await drive(id, 8, undefined, watched)
        expect(captured).toEqual([])
        await chargedInPart(id, '6000', [
          ['captured', '6000'],
          ['released', null],
        ])
      })

      // Such a refund switches the refund route off on the account's row, under the payment's lock;
      // the pause locks the account, then the payment. Both hold the table's order first while its
      // sitting is open, so here the party has left. The refunded card was charged after it was let
      // go, so its refund is no part of what the bill took.
      it('a refund nobody made read at the moment paying stops: neither blocks the other', async () => {
        const id = await shared()
        const first = await holding(id, 6_000)
        await holding(id, 'rest')
        const answers: unknown[] = []
        await runUntil(id, 'capture:done', async () => {
          await asWorker({
            type: 'share.hold_captured',
            paymentId: id,
            holdId: first.holdId,
            outcome: 'captured',
            capturedMinor: 6_000,
            code: null,
          })
          const [card] = await query<{ ref: string }>(
            'select provider_payment_ref as ref from restro.payment_holds where id = $1',
            [first.holdId],
          )
          await query(`update restro.payment_holds set reason = 'withdrawn' where id = $1`, [
            first.holdId,
          ])
          await query(
            `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
              where venue_id = $1 and ended_at is null`,
            [demo.venueId],
          )
          const observe = (paymentId: string) =>
            asWorker({
              type: 'payment.observe',
              paymentId,
              providerKind: SIM_PAY_KIND,
              providerPaymentRef: card?.ref ?? '',
              capturedMinor: 6_000,
              refunds: [
                {
                  ref: 're_stray',
                  amountMinor: 700,
                  failed: false,
                  pending: false,
                  restroRefundId: newId('rf'),
                },
              ],
              dispute: null,
            })
          answers.push(...(await atTheSameMoment(id, observe, pausePaying)))
        })
        expect(answers).toEqual([
          expect.objectContaining({ status: 'accepted' }),
          expect.objectContaining({ status: 'accepted' }),
        ])
        expect(await records(id)).toBe(1)
        const [account] = await query<{ off: boolean; paused: boolean }>(
          `select refund_route_off_at is not null as off, paying_paused_at is not null as paused
             from restro.payment_accounts where venue_id = $1`,
          [demo.venueId],
        )
        expect(account).toEqual({ off: true, paused: true })
      })

      it('between two cards’ captures with nothing recorded: the second’s attempt is refused, and recorded instead', async () => {
        const id = await shared()
        await holding(id, 6_000)
        await holding(id, 'rest')
        const { provider: watched, captured } = watchedProvider(provider, {})
        // The first card's answer is not written yet, so the pause leaves this payment alone.
        await runUntil(id, 'capture:done', async () => {
          await pausePaying()
          expect(await records(id)).toBe(0)
        })
        await drive(id, 8, undefined, watched)
        expect(captured).toEqual([])
        expect(await records(id)).toBe(1)
        await chargedInPart(id, '6000', [
          ['captured', '6000'],
          ['released', null],
        ])
      })

      it('a card held after paying stopped: recorded with the hold, and let go', async () => {
        const before = rowsOn(POS_TABLE)
        const id = await shared()
        await carded(id, 6_000)
        await pausedAt(true)
        await checkPayment(env(), target(id), deps())
        expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['held'])
        expect(await records(id)).toBe(1)
        await pausedAt(false)
        await drive(id, 8)
        expect(await captures(id)).toEqual([])
        await nothingCharged(id, 'paying_paused', before)
      })

      it('between a hold’s call and its answer: no card form, and the hold is let go', async () => {
        const before = rowsOn(POS_TABLE)
        const id = await shared()
        expect(await askHold(id, 6_000)).toMatchObject({ result: { status: 'accepted' } })
        await preparePayment(env(), target(id), deps(duringTheHold(provider, pausePaying)))
        expect(await records(id)).toBe(1)
        const forms = () =>
          query(
            'select 1 from restro.payment_holds where payment_id = $1 and form_values is not null',
            [id],
          )
        expect(await forms()).toEqual([])
        await liftPaying()
        await drive(id, 8)
        expect(await forms()).toEqual([])
        await nothingCharged(id, 'paying_paused', before)
        await noNewCard(id)
      })

      it('recorded while one card’s hold is being made: no other card is asked for', async () => {
        const before = rowsOn(POS_TABLE)
        const id = await shared()
        for (const part of [6_000, 4_000] as const) {
          expect(await askHold(id, part)).toMatchObject({ result: { status: 'accepted' } })
        }
        // An outage as short as the call: paying is open again when the second card's turn comes.
        const during = duringTheHold(provider, async () => {
          await pausePaying()
          await liftPaying()
        })
        await preparePayment(env(), target(id), deps(during))
        expect(await records(id)).toBe(1)
        expect(atProvider(id)).toHaveLength(1)
        await drive(id, 8)
        expect(atProvider(id)).toHaveLength(1)
        await nothingCharged(id, 'paying_paused', before)
      })

      it('recorded before a hold’s form was made: nothing is asked of the provider', async () => {
        const before = rowsOn(POS_TABLE)
        const id = await shared()
        expect(await askHold(id, 6_000)).toMatchObject({ result: { status: 'accepted' } })
        await pausePaying()
        expect(await records(id)).toBe(1)
        await liftPaying()
        await drive(id, 8)
        expect(atProvider(id)).toEqual([])
        await nothingCharged(id, 'paying_paused', before)
      })

      it('the bill closed already: the pause leaves it alone, and every card is charged once after', async () => {
        const id = await closedShareBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        await pausePaying()
        await drive(id, 3)
        expect(await records(id)).toBe(0)
        expect(await captures(id)).toEqual([])
        await liftPaying()
        expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
        expect((await captures(id)).filter((step) => step === 'capture:done')).toHaveLength(2)
      })
    })

    /** One card charged, the other's release refused by the provider, and a manager asked. */
    async function releaseRefused() {
      const id = await shared()
      const first = await holding(id, 6_000)
      await holding(id, 'rest')
      // The provider refuses every release of the second card.
      const refusing = {
        ...env(),
        onStep: async (step: { readonly step: string; readonly outcome: string }) => {
          const what = `${step.step}:${step.outcome}`
          if (what === 'release:attempting') {
            engine.fault('release', { kind: 'refuse', code: 'not_supported' })
          }
          if (what !== 'capture:done') return
          await asWorker({
            type: 'share.hold_captured',
            paymentId: id,
            holdId: first.holdId,
            outcome: 'captured',
            capturedMinor: 6_000,
            code: null,
          })
          expect(await stop(id)).toMatchObject(accepted)
          sent.length = 0
        },
      }
      await preparePayment(refusing, target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed' })
      expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['captured', 'releasing'])
      return id
    }
    /** The payment's jobs queued since `sent` was last emptied. */
    const queued = () =>
      sent
        .filter((job) => job.name === 'payment-prepare')
        .map((job) => job.options as { startAfter?: number; singletonKey: string; group: unknown })

    it('a manager asked, and a card whose release is refused: looked at again as the recovery does, not each minute', async () => {
      await releaseRefused()
      expect(queued().map((job) => job.startAfter ?? 0)).toEqual([RELEASE_READ_BACK_SECONDS])
    })

    // The queue keeps one waiting job per key, and an answer's job goes in under the payment's own.
    it('a manager’s answer never waits behind the next look at a card whose release is refused', async () => {
      const id = await releaseRefused()
      const answers = prepareJob(JOB_NAMES.paymentPrepare, target(id))
      const [again] = queued()
      expect(again?.singletonKey).not.toBe(answers.singletonKey)
      expect(again?.group).toEqual(answers.group)
    })

    it('a manager answered, and a card’s release is still refused: it is looked at until it is let go', async () => {
      const id = await releaseRefused()
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      // The hold stands at the provider for days: every run leaves one more look to come.
      for (let run = 0; run < 3; run += 1) {
        await pass(id, RELEASE_READ_BACK_SECONDS * 1_000)
        sent.length = 0
        await preparePayment(env(), target(id), deps()).catch((error) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
        expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['captured', 'releasing'])
        expect(queued()).toHaveLength(1)
      }
      expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '6000' })
      // The provider lets the hold go by itself in the end, and the next look sees it.
      payClock.advance(8 * 24 * 60 * 60_000)
      sent.length = 0
      await preparePayment(env(), target(id), deps())
      expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['captured', 'released'])
      expect(queued()).toEqual([])
    })

    it('is refused once the bill is closed on the till', async () => {
      const id = await closedShareBeforeD202()
      expect(await stop(id)).toMatchObject({ status: 'refused', code: 'close_attempted' })
      expect(await records(id)).toBe(0)
    })

    const pausedAt = (paused: boolean) =>
      query(
        `update restro.payment_accounts set paying_paused_at = case when $2 then now() end
          where venue_id = $1`,
        [demo.venueId, paused],
      )

    it('a group payment with the bill closed already: waits while paying is stopped, then every card once', async () => {
      const id = await closedShareBeforeD202()
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      await pausedAt(true)
      await drive(id, 3)
      expect(await captures(id)).toEqual([])
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'receipt_printed' })
      await pausedAt(false)
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '10000' })
      expect((await captures(id)).filter((step) => step === 'capture:done')).toHaveLength(2)
    })

    it.each([
      ['first', 0],
      ['second', 1],
    ])(
      'the bill closed already: one card waits, and the %s card, refused, is still tried again',
      async (_, refused) => {
        const id = await closedShareBeforeD202()
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        // This card is at another account, which the venue's pause says nothing about.
        const other = (await holdsOf(id))[refused]?.id
        await query('update restro.payment_holds set provider_account_ref = $2 where id = $1', [
          other,
          `${accountRef}_other`,
        ])
        await pausedAt(true)
        try {
          await expect(preparePayment(env(), target(id), deps())).rejects.toBeInstanceOf(
            PaymentStepRetry,
          )
          expect(await captures(id)).toEqual(['capture:attempting', 'capture:refused'])
          expect(await stored(id)).toMatchObject({ state: 'unconfirmed' })
        } finally {
          await pausedAt(false)
        }
      },
    )
  })

  // A declined card's payment is still open for another card at the provider, as one no card was
  // tried on is: only the provider's own `released` proves its cancel landed (#1215).
  it('keeps the provider’s own id of each card’s calls, on the call’s own record (#1290)', async () => {
    const naming = namingCalls(provider)
    const id = await shared()
    await holding(id, 6_000)
    await holding(id, 'rest')
    engine.fault('capture', { kind: 'refuse' })
    await drive(id, 60, () => {}, naming.provider)
    expect(naming.named.map((call) => call.split(':').slice(0, 2).join(':'))).toEqual([
      'capture:refused',
      'capture:done',
      'capture:done',
    ])
    expect(await requestIds(id)).toEqual(naming.named)
  })

  it('keeps it of a card’s hold made and let go as well (#1290)', async () => {
    const naming = namingCalls(provider)
    const id = await shared()
    await askHold(id, 4_000)
    await preparePayment(env(), target(id), deps(naming.provider))
    const [hold] = await holdsOf(id)
    engine.guest.pay(providerRef(hold?.provider_payment_ref ?? ''))
    await checkPayment(env(), target(id), deps(naming.provider))
    await applyService(
      pool,
      { type: 'share.cancel', tableId, paymentId: id },
      { ...staff(), via: 'tonight' },
    )
    await drive(id, 60, () => {}, naming.provider)
    expect(naming.named).toEqual(['createHold:done:req_Call1', 'release:done:req_Call2'])
    expect(await requestIds(id)).toEqual(naming.named)
  })

  describe('the venue removed Restro at the provider (D213, #1290)', () => {
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    const worker = access.asWorker
    const removed = () => access.remove(accountRef)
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
    const claimed = async (id: string) => [
      ...new Set(
        (
          await query<{ open: boolean }>(
            'select open from restro.payment_lines where payment_id = $1',
            [id],
          )
        ).map((row) => row.open),
      ),
    ]
    const cardStates = async (id: string) => (await holdsOf(id)).map((hold) => hold.state)
    const cardAccounts = async (id: string) =>
      (
        await query<{ account: string | null }>(
          `select provider_account_ref as account from restro.payment_holds
            where payment_id = $1 order by created_at, id`,
          [id],
        )
      ).map((row) => row.account)
    const alertsOf = async (id: string) =>
      (
        await query<{ kind: string }>(
          'select kind from restro.alerts where subject_id = $1 order by kind',
          [id],
        )
      ).map((row) => row.kind)
    /** The bill closed before its captures (in flight at D202), and a person said it was. */
    async function closedOnTheTill() {
      const id = await closedShareBeforeD202()
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      return id
    }
    const failedCards = async (id: string) =>
      (
        await query<{ details: Record<string, unknown> }>(
          `select a.details from restro.alerts a join restro.payment_holds h on h.id = a.subject_id
            where a.kind = 'payment_capture_failed' and h.payment_id = $1`,
          [id],
        )
      ).map((alert) => alert.details)

    it('the bill closed already, one card charged and one not: the refusals end it, and an owner is told', async () => {
      const id = await closedOnTheTill()
      const [first] = await holdsOf(id)
      engine.fault('capture', { kind: 'refuse' })
      await drive(id, 1)
      expect(await cardStates(id)).toEqual(['held', 'captured'])
      await removed()
      expect(await drive(id)).toMatchObject({
        state: 'capture_failed',
        captured_minor: '4000',
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['capture_failed', 'captured'])
      expect(await failedCards(id)).toEqual([
        expect.objectContaining({ amountMinor: 6_000, holdId: first?.id }),
      ])
      expect(calls('closeBill')).toBe(0)
    })

    it('the bill closed already, the charged card refunded by the venue, the other refused: what went back is the payment’s too', async () => {
      const id = await closedOnTheTill()
      const [, second] = await holdsOf(id)
      engine.fault('capture', { kind: 'refuse' })
      await drive(id, 1)
      expect(await cardStates(id)).toEqual(['held', 'captured'])
      await venueRefunds(id, second?.id ?? '', 4_000)
      expect(await givenBack(id)).toEqual({ captured: null, refunded: '0', cards: ['0', '4000'] })
      await removed()
      expect(await drive(id)).toMatchObject({ state: 'capture_failed', captured_minor: '4000' })
      expect(await givenBack(id)).toEqual({
        captured: '4000',
        refunded: '4000',
        cards: ['0', '4000'],
      })
    })

    // The bill is closed, so no new card is asked for. Its first attempt could still land, so the
    // hold goes before an owner is told that the card was not charged.
    it('the bill closed already, a card refused by itself after an attempt with no answer: let go, then its refusals end it', async () => {
      const id = await closedOnTheTill()
      const [first] = await holdsOf(id)
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      expect(await cardStates(id)).toEqual(['held', 'captured'])
      await drive(id, 3, () => engine.fault('capture', { kind: 'refuse' }))
      expect(await stored(id)).toMatchObject({ state: 'capture_failed', captured_minor: '4000' })
      expect(await cardStates(id)).toEqual(['capture_failed', 'captured'])
      expect(await failedCards(id)).toEqual([
        expect.objectContaining({ amountMinor: 6_000, holdId: first?.id }),
      ])
      expect((await steps(id)).filter((step) => step.startsWith('release'))).toEqual([
        'release:attempting',
        'release:done',
      ])
      expect(atProvider(id).map((made) => made.status)).toEqual(['released', 'captured'])
    })

    it('the bill closed already, a card’s hold gone after an attempt with no answer: the reading is not recorded', async () => {
      const id = await closedOnTheTill()
      const [first] = await holdsOf(id)
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      await engine.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef(first?.provider_payment_ref ?? ''),
        idempotencyKey: `gone-${first?.id}`,
      })
      await drive(id, 3)
      expect(await cardStates(id)).toEqual(['capture_failed', 'captured'])
      const rows = await query<{ outcome: string; answer: string | null }>(
        `select outcome, answer from restro.payment_steps
          where hold_id = $1 and step = 'capture' and answer = 'gone'`,
        [first?.id],
      )
      expect(rows).toEqual([])
    })

    it('the bill closed already and a card’s attempt nobody knows the outcome of: not known if charged, a person told', async () => {
      const id = await closedOnTheTill()
      engine.failReads()
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      expect(await steps(id)).toContain('capture:unknown')
      await removed()
      const before = await steps(id)
      expect(await drive(id, 6)).toMatchObject({ state: 'outcome_unknown', captured_minor: '4000' })
      // Asked no more, and the card that was charged keeps its money: its bill is closed.
      expect(await steps(id)).toEqual(before)
      expect(await cardStates(id)).toEqual(['outcome_unknown', 'captured'])
      expect(await refundRows(id)).toEqual([])
      const told = await query<{ kind: string; permission: string | null }>(
        `select kind, permission from restro.alerts
          where subject_id = $1 and kind <> 'payment_unconfirmed' order by kind`,
        [id],
      )
      expect(told).toEqual([
        { kind: 'payment_capture_failed', permission: 'payments.todo_see' },
        { kind: 'payment_outcome_unknown', permission: null },
      ])
    })

    it('the bill closed already, one card unanswered: a card charged after its guest took it back is no part of what was taken', async () => {
      const id = await closedOnTheTill()
      engine.failReads()
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      // A third card, let go and charged all the same, written straight.
      await query(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, reason, handle_hash, amount_minor, tip_minor,
            captured_minor, refunded_minor, currency, provider_kind, provider_account_ref,
            provider_payment_ref, settled_at, created_at, source, actor, job_id)
         select $2::text, tenant_id, venue_id, payment_id, state, 'withdrawn',
                encode(sha256(convert_to($2::text, 'UTF8')), 'hex'), 2000, 0, 2000, 0,
                currency, provider_kind, provider_account_ref, provider_payment_ref || '_let_go',
                settled_at, now(), source, actor, job_id
           from restro.payment_holds where payment_id = $1 and state = 'captured'`,
        [id, newId('ph')],
      )
      await removed()
      expect(await drive(id, 6)).toMatchObject({
        state: 'outcome_unknown',
        captured_minor: '4000',
      })
      expect(await cardStates(id)).toEqual(['outcome_unknown', 'captured', 'captured'])
    })

    /** Two cards held; the first one's capture went out with no answer, the worker died there. */
    async function oneUnanswered() {
      const id = await shared()
      const first = await holding(id, 6_000)
      const second = await holding(id, 'rest')
      engine.fault('capture', { kind: 'timeout_before' })
      const dying = {
        ...env(),
        onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
          if (step === 'capture' && outcome !== 'attempting') throw new Error('killed')
        },
      }
      await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
      engine.clearFaults()
      expect(await cardStates(id)).toEqual(['held', 'held'])
      return { id, first, second }
    }
    async function movedBackByHand() {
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
      await read()
    }
    const refusal = async () => {
      const again = await startShare()
      return again.ok ? again.result : null
    }

    it('nothing asked for: every card and the payment not charged, the items free, shared again and paid at the new account', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      expect(await cardAccounts(id)).toEqual([accountRef, accountRef])
      expect((await ended(id))?.account).toBe(accountRef)
      await removed()
      await drive(id)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
        payment_table_id: null,
      })
      expect(await cardStates(id)).toEqual(['not_charged', 'not_charged'])
      expect(await causesOf(id)).toEqual([
        `payment.hold > ${STOPPED_BY.removal}`,
        `payment.state > ${STOPPED_BY.removal}`,
      ])
      expect(await ended(id)).toMatchObject({ back: true, form: false, kept: true })
      expect(await claimed(id)).toEqual([false])
      expect(rowsOn(POS_TABLE)).toEqual(before)
      expect((await lines()).every((line) => !line.beingPaid)).toBe(true)
      expect(await alertsOf(id)).not.toContain('payment_outcome_unknown')

      await reconnected()
      await read()
      const next = await shared()
      await holding(next, 'rest')
      await drive(next)
      expect(await stored(next)).toMatchObject({ state: 'captured', captured_minor: '10000' })
      expect(await cardAccounts(next)).toEqual([accountRef])
    })

    it('only a card its guest took back was charged: the items go back, as with nothing charged', async () => {
      const before = rowsOn(POS_TABLE)
      const id = await shared()
      await holding(id, 6_000)
      await chargedAfterWithdrawal(id, 2_000)
      await holding(id, 'rest')
      const dying = {
        ...env(),
        onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
          if (step === 'isolateLines' && outcome === 'done') throw new Error('killed')
        },
      }
      await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
      expect(rowsOn(POS_TABLE)).not.toEqual(before)
      await removed()
      await drive(id)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['not_charged', 'captured', 'not_charged'])
      expect(rowsOn(POS_TABLE)).toEqual(before)
      expect(await claimed(id)).toEqual([false])
      expect(await refundRows(id)).toHaveLength(1)
    })

    it('a card given back before the account was gone: its own phone never says it wasn’t charged', async () => {
      const id = await shared()
      const kept = await holding(id, 6_000)
      const back = await chargedAfterWithdrawal(id, 2_000)
      expect(await ownCard(back.handle)).toBe('released')
      await removed()
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'not_charged', settled: true })
      expect(await ownCard(back.handle)).toBe('outcome_unknown')
      expect(await ownCard(kept.handle)).toBe('not_charged')
      expect(await seen()).toMatchObject({ state: 'not_charged', mine: null })
    })

    /** The provider lets the card's hold go by itself: a later reading shows it gone. */
    const goneAtProvider = async (holdId: string) => {
      const [hold] = await query<{ ref: string }>(
        'select provider_payment_ref as ref from restro.payment_holds where id = $1',
        [holdId],
      )
      await engine.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef(hold?.ref ?? ''),
        idempotencyKey: `gone-${holdId}`,
      })
    }
    /** One run in which `onStep` hears every step; it ends as `end` says. */
    async function runHearing(
      id: string,
      hear: (said: string) => void,
      end: 'killed' | typeof PaymentStepRetry,
    ) {
      const hearing = {
        ...env(),
        onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
          hear(`${step}:${outcome}`)
        },
      }
      await expect(preparePayment(hearing, target(id), deps())).rejects.toThrow(end)
    }
    const refuseNext = () => engine.fault('capture', { kind: 'refuse' })
    /** The captures and releases of a card with a reading or an answer of its own, in order. */
    const answersOf = async (holdId: string) =>
      (
        await query<{ said: string }>(
          `select step || ':' || outcome || coalesce(':' || answer, '') as said
             from restro.payment_steps where hold_id = $1 and step in ('capture', 'release')
            order by seq`,
          [holdId],
        )
      ).map((row) => row.said)

    it('one card unanswered, then read as gone: neither card charged, the items back (#1523)', async () => {
      const before = rowsOn(POS_TABLE)
      const { id, first, second } = await oneUnanswered()
      await goneAtProvider(first.holdId)
      // Both cards are refused once, and the first one's hold is read after its refusal.
      refuseNext()
      await runHearing(id, (said) => said === 'capture:refused' && refuseNext(), PaymentStepRetry)
      engine.clearFaults()
      expect(await answersOf(first.holdId)).toContain('capture:unknown:gone')
      expect(await answersOf(second.holdId)).not.toContain('capture:unknown:gone')
      expect(await cardStates(id)).toEqual(['held', 'held'])

      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        captured_minor: null,
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['not_charged', 'not_charged'])
      expect(await moneyOf(id)).toEqual({
        counted: ONE_NOT_CHARGED,
        listedUnknown: false,
        looks: [],
      })
      expect(await alertsOf(id)).toEqual(['payment_check_failed'])
      expect(await ended(id)).toMatchObject({ back: true })
      expect(await claimed(id)).toEqual([false])
      expect(rowsOn(POS_TABLE)).toEqual(before)
      expect(calls('closeBill')).toBe(0)
    })

    it.each([
      ['let go', 'release:done', 'release:done'],
      ['read as let go', 'release:unknown', 'release:unknown:landed'],
    ])(
      'one card unanswered, then %s after its refusals: neither card charged, the items back (#1523)',
      async (_, last, recorded) => {
        const before = rowsOn(POS_TABLE)
        const { id, first } = await oneUnanswered()
        const hear = (said: string) => {
          if (said === 'capture:refused') refuseNext()
          if (said === last) throw new Error('killed')
        }
        for (let run = 1; run < 3; run += 1) {
          refuseNext()
          await runHearing(id, hear, PaymentStepRetry)
        }
        refuseNext()
        if (last === 'release:unknown') engine.fault('release', { kind: 'land_then_timeout' })
        await runHearing(id, hear, 'killed')
        engine.clearFaults()
        expect((await answersOf(first.holdId)).at(-1)).toBe(recorded)
        expect(await cardStates(id)).toEqual(['held', 'held'])

        await removed()
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({ state: 'not_charged', settled: true })
        expect(await cardStates(id)).toEqual(['not_charged', 'not_charged'])
        expect(await moneyOf(id)).toEqual({
          counted: ONE_NOT_CHARGED,
          listedUnknown: false,
          looks: [],
        })
        expect(await ended(id)).toMatchObject({ back: true })
        expect(rowsOn(POS_TABLE)).toEqual(before)
      },
    )

    it('two cards unanswered, one then read as gone: it is not charged, the other and the payment stay unknown (#1523)', async () => {
      const { id, first, second } = await oneUnanswered()
      await goneAtProvider(first.holdId)
      refuseNext()
      // The first card's hold is read as gone; the second one's capture then gets no answer.
      const hear = (said: string) => {
        if (said !== 'capture:unknown') return
        engine.failReads()
        engine.fault('capture', { kind: 'timeout_before' })
      }
      await runHearing(id, hear, PaymentStepRetry)
      engine.clearFaults()
      expect((await answersOf(first.holdId)).at(-1)).toBe('capture:unknown:gone')
      expect((await answersOf(second.holdId)).at(-1)).toBe('capture:unknown:unknown')

      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'outcome_unknown',
        reason: 'access_removed',
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['not_charged', 'outcome_unknown'])
      expect(await moneyOf(id)).toEqual({
        counted: ONE_UNKNOWN,
        listedUnknown: true,
        looks: ['unknown'],
      })
      expect(await alertsOf(id)).toEqual(['payment_outcome_unknown', 'payment_stranded'])
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await claimed(id)).toEqual([true])
    })

    it('one card charged, the other unanswered and then read as gone: not charged, the charged card’s refund asked, the items kept (#1523)', async () => {
      const { id, first, second } = await oneUnanswered()
      await goneAtProvider(first.holdId)
      refuseNext()
      await runHearing(id, () => {}, PaymentStepRetry)
      engine.clearFaults()
      expect((await answersOf(first.holdId)).at(-1)).toBe('capture:unknown:gone')
      expect(await cardStates(id)).toEqual(['held', 'captured'])

      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['not_charged', 'captured'])
      expect(await moneyOf(id)).toEqual({
        counted: ONE_CHARGED,
        listedUnknown: false,
        looks: ['locked_charged'],
      })
      expect(await refundRows(id)).toMatchObject([
        { origin: 'share_ended', hold_id: second.holdId },
      ])
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await claimed(id)).toEqual([true])
      expect(await alertsOf(id)).not.toContain('payment_outcome_unknown')
      expect(calls('closeBill')).toBe(0)
    })

    it.each([
      ['while the share waits for another card', false],
      ['while its charged card is refunded and the items go back', true],
    ])(
      'one card charged, the other unanswered and then let go, removed %s: not charged, one refund, the items kept (#1523)',
      async (_, refunding) => {
        const { id, first, second } = await oneUnanswered()
        for (let run = 0; run < 3; run += 1) {
          refuseNext()
          await drive(id, 1)
        }
        engine.clearFaults()
        expect((await answersOf(first.holdId)).at(-1)).toBe('release:done')
        expect(await cardStates(id)).toEqual(['released', 'captured'])
        expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
        if (refunding) {
          await overdue(id)
          expect(await drive(id, 3)).toMatchObject({ state: 'isolated', reason: 'share_refunded' })
        }

        await removed()
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({
          state: 'not_charged',
          reason: 'access_removed',
          settled: true,
        })
        expect(await cardStates(id)).toEqual(['released', 'captured'])
        expect(await moneyOf(id)).toMatchObject({ counted: ONE_CHARGED, listedUnknown: false })
        expect(await refundRows(id)).toMatchObject([
          { origin: 'share_ended', hold_id: second.holdId },
        ])
        expect(await ended(id)).toMatchObject({ back: false })
        expect(await claimed(id)).toEqual([true])
      },
    )

    it.each([
      ['back', { state: 'released', reason: 'share_refunded' }, []],
      [
        'left on the payment table',
        { state: 'stranded', reason: 'stranded' },
        ['payment_stranded'],
      ],
    ] as const)(
      'the charged card refunded and the items %s, removed just before the payment closes: it closes as it would have, one refund, and nothing says it could not (#1523)',
      async (left, last, alerts) => {
        const before = rowsOn(POS_TABLE)
        const { id, first, second } = await oneUnanswered()
        for (let run = 0; run < 3; run += 1) {
          refuseNext()
          await drive(id, 1)
        }
        engine.clearFaults()
        expect((await answersOf(first.holdId)).at(-1)).toBe('release:done')
        expect(await cardStates(id)).toEqual(['released', 'captured'])
        await overdue(id)
        if (left !== 'back') {
          const fault = { kind: 'refuse', code: 'bill_locked' } as const
          sim.host.engine.faults.add({ on: 'moveRows', fault, times: 20 })
        }
        // The worker stops once the undo is settled, before its next step.
        for (let run = 0; run < 60 && (await stored(id))?.state !== 'cancelling'; run += 1) {
          await pass(id, BETWEEN_RUNS_MS)
          await refunds()
          let reads = 0
          const began = clock.getTime()
          const oneStep = {
            ...env(),
            now: () => new Date(began + (reads++ > 1 ? PAYMENT_RUN_MS : 0)),
          }
          await preparePayment(oneStep, target(id), deps()).catch((error) => {
            if (!(error instanceof PaymentStepRetry)) throw error
          })
        }
        expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: last.reason })

        await removed()
        // The provider's notice comes again, and the payment is looked at from both roads.
        await access.noticeOfRemoval(accountRef)
        await checkPayment(env(), target(id), deps())
        await drive(id, 1)
        expect(await stored(id)).toMatchObject({ ...last, captured_minor: null, settled: true })
        await checkPayment(env(), target(id), deps())
        await drive(id, 2)
        expect(await stored(id)).toMatchObject({ ...last, settled: true })
        expect(await cardStates(id)).toEqual(['released', 'captured'])
        expect(await refundRows(id)).toMatchObject([
          { origin: 'share_ended', hold_id: second.holdId },
        ])
        expect(await claimed(id)).toEqual([false])
        expect(await alertsOf(id)).toEqual(alerts)
        if (left === 'back') expect(rowsOn(POS_TABLE)).toEqual(before)
        expect(await notEnded(id)).toEqual([])
        // It was ending before the removal, so it is not one that the removal's entry counts.
        expect((await causesOf(id)).filter((link) => link.endsWith(STOPPED_BY.removal))).toEqual([])
      },
    )

    it('every card charged, the bill not closed yet, then removed: not ended, the Log says why, and the bill closes', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      let charged = 0
      const dying = {
        ...env(),
        onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
          // The next step after the last charge: that charge is recorded by then.
          if (charged === 2) throw new Error('killed')
          if (step === 'capture' && outcome === 'done') charged += 1
        },
      }
      await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
      expect(await cardStates(id)).toEqual(['captured', 'captured'])
      // The payment's own total is recorded with the last charge, and the close is asked for next:
      // neither is there yet, so that only the cards say what was charged.
      const total = (minor: number | null) =>
        query('update restro.payments set captured_minor = $2 where id = $1', [id, minor])
      await query(
        "delete from restro.payment_steps where payment_id = $1 and step = 'payAndClose'",
        [id],
      )
      await total(null)
      await removed()
      const { result } = await access.asWorker({ type: 'payment.account_gone', paymentId: id })
      expect(result).toMatchObject({
        status: 'accepted',
        details: { changed: false, notEnded: 'payment_captured' },
      })
      expect(await stored(id)).toMatchObject({ state: 'checked', settled: false })
      await total(10_000)
      await drive(id, 3)
      expect(await notEnded(id)).toEqual(['payment_captured'])
      expect(await stored(id)).toMatchObject({ captured_minor: '10000', settled: true })
      expect(await cardStates(id)).toEqual(['captured', 'captured'])
      expect(await refundRows(id)).toEqual([])
    })

    it('the bill closed already, a card’s attempt unanswered and its hold let go just before the removal: it ends, and is not asked for ever (#1523)', async () => {
      const id = await closedOnTheTill()
      const [first] = await holdsOf(id)
      engine.failReads()
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1)
      engine.clearFaults()
      const hear = (said: string) => {
        if (said === 'release:done') throw new Error('killed')
      }
      for (let run = 1; run < 3; run += 1) {
        refuseNext()
        await runHearing(id, hear, PaymentStepRetry)
      }
      refuseNext()
      await runHearing(id, hear, 'killed')
      engine.clearFaults()
      expect((await answersOf(first?.id ?? '')).at(-1)).toBe('release:done')
      expect(await cardStates(id)).toEqual(['held', 'captured'])

      await removed()
      const before = await steps(id)
      expect(await drive(id, 6)).toMatchObject({ state: 'outcome_unknown', captured_minor: '4000' })
      expect(await steps(id)).toEqual(before)
      expect(await cardStates(id)).toEqual(['outcome_unknown', 'captured'])
      expect(await refundRows(id)).toEqual([])
    })

    it('one card unanswered: that card and the payment unknown, the other not charged, all items claimed', async () => {
      const { id } = await oneUnanswered()
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({
        state: 'outcome_unknown',
        reason: 'access_removed',
        settled: true,
      })
      expect(await cardStates(id)).toEqual(['outcome_unknown', 'not_charged'])
      expect(await ended(id)).toMatchObject({ back: false, form: false, kept: true })
      expect(await alertsOf(id)).toEqual(['payment_outcome_unknown', 'payment_stranded'])
      expect(await refundRows(id)).toEqual([])
      expect(calls('closeBill')).toBe(0)

      await movedBackByHand()
      await reconnected()
      expect(await refusal()).toMatchObject({ code: 'being_paid' })
      await drive(id, 2)
      expect(await claimed(id)).toEqual([true])
    })

    it('one card taken, the other never charged: not charged, the items kept, and the taken card’s refund a manager’s once it can’t be sent', async () => {
      const id = await shared()
      await holding(id, 6_000)
      const second = await holding(id, 'rest')
      await refusedForGood(id)
      expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
      await holding(id, 'rest')
      await removed()
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'not_charged', settled: true })
      expect(await cardStates(id)).toEqual(['released', 'captured', 'not_charged'])
      // What the charged card's phone is answered, from which it draws "checking", never "Paid"
      // (the shell's `shareScreen`).
      const own = await guestShare(pool, { code, handle: second.handle, limiter: LOOSE })
      expect(own.ok && own.answer).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed',
        mine: { state: 'captured' },
      })
      expect(await ended(id)).toMatchObject({ back: false })
      expect(await claimed(id)).toEqual([true])

      // The venue connects again: the refund still goes to the account that took the card, where
      // Restro has no access, so it fails there and is never sent to the new one.
      await reconnected()
      for (let tries = 0; tries < REFUND_CARD_TRIES + 1; tries += 1) await refunds()
      const rows = await refundRows(id)
      expect(rows).toHaveLength(REFUND_CARD_TRIES)
      expect(
        rows.every((row) => row.origin === 'share_ended' && row.hold_id === second.holdId),
      ).toBe(true)
      expect(rows.every((row) => row.failed && !row.sent)).toBe(true)
      const night = await readTonight(pool, {
        tenantId,
        venueId: demo.venueId,
        actor: staff().actor,
      })
      if (!night.ok) throw new Error(night.code)
      expect(
        (night.tonight.refunds?.failed ?? []).filter((one) => one.paymentId === id),
      ).toMatchObject([{ wholeCard: true, amountMinor: 4_000 }])
      await movedBackByHand()
      expect(await refusal()).toMatchObject({ code: 'being_paid' })
      // The manager gives it back on the provider's page: no receipt was printed, so no storno.
      await venueRefunds(id, second.holdId, 4_000)
      expect(await refundTold(id, second.holdId)).toEqual({
        ...noStornoAsked,
        card: 4_000,
        payment: 0,
      })
    })

    it.each([
      ['a card charged', false],
      ['only a card charged after its guest took it back', true],
    ])(
      'items left on the payment table with %s: back by hand, never free (#1290)',
      async (_, letGo) => {
        const id = await shared()
        await holding(id, 6_000)
        if (letGo) await chargedAfterWithdrawal(id, 2_000)
        await holding(id, 'rest')
        if (letGo) {
          const dying = {
            ...env(),
            onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
              if (step === 'isolateLines' && outcome === 'done') throw new Error('killed')
            },
          }
          await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
        } else {
          await refusedForGood(id)
          expect(await stored(id)).toMatchObject({ state: 'checked', reason: 'share_short' })
          await holding(id, 'rest')
        }
        await removed()
        sim.host.engine.faults.add({
          on: 'moveRows',
          times: 100,
          fault: { kind: 'refuse', code: 'bill_locked' },
        })
        // Refused for the whole read-back window.
        for (let run = 0; run < 40; run += 1) {
          await drive(id, 1)
          if ((await stored(id))?.state === 'not_charged') break
          await pass(id, BETWEEN_RUNS_MS)
        }
        sim.host.engine.faults.clear()
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        expect(await cardStates(id)).toContain('captured')
        expect(await claimed(id)).toEqual([true])

        await movedBackByHand()
        await reconnected()
        await drive(id, 2)
        expect(await ended(id)).toMatchObject({ back: false })
        expect(await claimed(id)).toEqual([true])
        expect(await refusal()).toMatchObject({ code: 'being_paid' })
        const [logged] = await query<{ count: number }>(
          `select count(*)::int as count from restro.log_entries
          where payment_id = $1 and kind = 'payment.lines_checked' and reason = 'back'`,
          [id],
        )
        expect(logged?.count).toBe(0)
      },
    )

    it('a new card is never asked for at the new account while the others stand at the old one', async () => {
      const id = await shared()
      await holding(id, 6_000)
      const old = accountRef
      await removed()
      await reconnected()
      const asked = await askHold(id, 'rest')
      if (asked.ok && asked.result.status === 'accepted') {
        await preparePayment(env(), target(id), deps())
      }
      await drive(id, 3)
      expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([])
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect((await cardAccounts(id)).filter((ref) => ref !== null && ref !== old)).toEqual([])
    })

    it('the lost access with no removal notice, and no recorded account: the payment stays open', async () => {
      const { id } = await oneUnanswered()
      engine.revokeAccess(providerRef(accountRef))
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'checked', settled: false })
      const asked = () => worker({ type: 'payment.account_gone', paymentId: id })
      expect((await asked()).result).toMatchObject({
        status: 'accepted',
        details: { state: 'checked', changed: false, notEnded: 'account_not_removed' },
      })
      await query('update restro.payments set provider_account_ref = null where id = $1', [id])
      await access.noticeOfRemoval(accountRef)
      await drive(id, 3)
      // The job itself said so, and once.
      expect(await notEnded(id)).toEqual(['account_not_removed', 'account_unrecorded'])
      expect((await asked()).result).toMatchObject({
        status: 'accepted',
        details: { changed: false, notEnded: 'account_unrecorded' },
      })
      expect(await notEnded(id)).toHaveLength(2)
      expect(await stored(id)).toMatchObject({ state: 'checked', settled: false })
      expect(await claimed(id)).toEqual([true])
    })

    it('two jobs at once: each card and the payment ended once, told once', async () => {
      const { id } = await oneUnanswered()
      await removed()
      const both = await Promise.all([
        worker({ type: 'payment.account_gone', paymentId: id }),
        worker({ type: 'payment.account_gone', paymentId: id }),
      ])
      expect(both.map(({ result }) => result.details?.changed).sort()).toEqual([false, true])
      expect(await cardStates(id)).toEqual(['outcome_unknown', 'not_charged'])
      expect(await alertsOf(id)).toEqual(['payment_outcome_unknown', 'payment_stranded'])
    })
  })

  // What Tonight and the venue's Telegram group say of a group payment that stopped before its
  // close: whether a card of it was charged, for whichever reason it stopped (#1516).
  describe('what staff are told when a group payment stops before its close (#1516)', () => {
    const told = checkFailedTold({
      pool: () => pool,
      query,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      staff: () => staff().actor,
    })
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
    const own = () => providerRef(accountRef)
    // Every test starts at an account that works.
    afterEach(async () => {
      engine.clearFaults()
      const [account] = await query(
        'select state from restro.payment_accounts where account_ref = $1',
        [accountRef],
      )
      if (account?.state !== 'connected') accountRef = await access.reconnect()
    })

    /** One run of the worker, with `then` right after it first records `step` `outcome`. */
    async function runActing(id: string, step: string, then: () => Promise<unknown>) {
      let done = false
      const acting = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (done || `${recorded.step}:${recorded.outcome}` !== step) return
          done = true
          await then()
        },
      }
      await preparePayment(acting, target(id), deps()).catch((error) => {
        if (!(error instanceof PaymentStepRetry)) throw error
      })
    }
    /** A waiter adds an item to the bill on the payment's table. */
    const itemAdded = async () => {
      const bill = sim.host.engine.state.bills.find(
        (one) => PAYMENT_TABLES.includes(one.table) && one.state === 'open',
      )
      if (bill === undefined) throw new Error('nothing on a payment table')
      sim.host.engine.waiter.addRound(bill.table, [{ article: '2001' }])
    }

    const alertKinds = async (id: string) =>
      (
        await query<{ kind: string }>(
          `select kind from restro.alerts where subject_id = $1 order by kind`,
          [id],
        )
      ).map((alert) => alert.kind)
    /** Stopped with its items on the payment table, by each cause; `told` with no card charged. */
    const causes = [
      [
        'the bill changed',
        'not_charged',
        (id: string) => runActing(id, 'isolateLines:done', itemAdded),
      ],
      [
        'paying was stopped',
        'not_charged',
        (id: string) => runActing(id, 'isolateLines:done', () => stop(id)),
      ],
      [
        'the provider refused Restro’s access',
        'access_refused',
        async () => engine.fault('capture', { kind: 'refuse', code: 'access_lost' }),
      ],
      [
        'the venue removed Restro at the provider',
        'access_removed',
        (id: string) =>
          runActing(id, 'isolateLines:done', async () => {
            await access.remove(accountRef)
            throw new PaymentStepRetry('the worker died here')
          }),
      ],
    ] as const
    it.each(causes)('%s, no card charged: says so', async (_name, expected, happens) => {
      const moved = engine.movedMinor(own())
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      await happens(id)
      await drive(id)
      expect(engine.movedMinor(own())).toBe(moved)
      expect(await told(id)).toEqual(toldEverywhere(expected))
    })

    it.each(causes)(
      '%s, and a card its guest took back was charged: that card is refunded, and told of first',
      async (_name, expected, happens) => {
        const id = await shared()
        await holding(id, 6_000)
        await chargedAfterWithdrawal(id, 2_000)
        await holding(id, 'rest')
        await happens(id)
        await drive(id)
        const charged = (await holdsOf(id)).filter((hold) => hold.state === 'captured')
        expect(charged).toHaveLength(1)
        // Every charged card, in full, and the provider took the refund.
        expect(await refundRows(id)).toMatchObject([{ hold_id: charged[0]?.id, sent: true }])
        // Where paying in the app no longer works, the guests pay at the till.
        expect(await told(id)).toEqual(
          toldEverywhere(expected === 'not_charged' ? 'charged' : 'charged_pos'),
        )
      },
    )

    it('the venue removes Restro after such a stop: staff are sent to the POS, also once it connects another account', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await chargedAfterWithdrawal(id, 2_000)
      await holding(id, 'rest')
      await runActing(id, 'isolateLines:done', itemAdded)
      await drive(id)
      expect(await told(id)).toEqual(toldEverywhere('charged'))
      await access.remove(accountRef)
      expect(await told(id)).toEqual(toldEverywhere('charged_pos'))
      accountRef = await access.reconnect()
      expect(await told(id)).toEqual(toldEverywhere('charged_pos'))
    })

    it('a card charged by hand after the alert: refunded as the others, and the alert says charged', async () => {
      const id = await shared()
      await holding(id, 6_000)
      await holding(id, 'rest')
      // The provider keeps one hold, so its card can still be charged on the provider's page.
      engine.fault('release', { kind: 'refuse', code: 'not_supported' })
      await runActing(id, 'isolateLines:done', itemAdded)
      expect(await told(id)).toEqual(toldEverywhere('not_charged'))
      await drive(id, 1)
      const kept = (await holdsOf(id)).find((hold) => hold.state !== 'released')
      const holdId = kept?.id
      engine.capture({
        accountRef: own(),
        paymentRef: providerRef(kept?.provider_payment_ref ?? ''),
        amountMinor: Number(kept?.amount_minor),
        idempotencyKey: `by-hand-${holdId}`,
      })
      await drive(id)
      await refunds()
      expect(await refundRows(id)).toMatchObject([{ hold_id: holdId, sent: true }])
      expect(await alertKinds(id)).toEqual(['payment_check_failed'])
      expect(await told(id)).toEqual(toldEverywhere('charged'))
    })
  })

  describe('one card’s cancel that fails while its form is still open (#1215)', () => {
    const CARDS = ['declined', 'untouched'] as const
    type Card = (typeof CARDS)[number]
    const cardAt = async (ref: ReturnType<typeof providerRef>) => {
      const reading = await provider.readPayment(providerRef(accountRef), ref)
      if (!reading.complete) throw new Error(reading.reason)
      return reading.value
    }
    const run = (id: string) => preparePayment(env(), target(id), deps())
    const holdOf = async (id: string, holdId: string) =>
      (await holdsOf(id)).find((hold) => hold.id === holdId)
    const releases = async (holdId: string) =>
      (
        await query<{ outcome: string; answer: string | null; key: string }>(
          `select outcome, answer, idempotency_key as key from restro.payment_steps
            where hold_id = $1 and step = 'release' order by seq`,
          [holdId],
        )
      ).map((row) => [row.outcome, row.answer, row.key])
    /** A second part at its card form, beside a first one held. */
    async function openForm(card: Card) {
      const id = await shared()
      const first = await holding(id, 4_000)
      const answer = await askHold(id, 3_000)
      if (!answer.ok || answer.result.status !== 'accepted' || answer.handle === null) {
        throw new Error(`the hold was refused: ${JSON.stringify(answer)}`)
      }
      await run(id)
      const row = (await holdsOf(id)).find((hold) => hold.id !== first.holdId)
      if (row === undefined) throw new Error('no second hold')
      expect(row).toMatchObject({ state: 'awaiting_guest' })
      const ref = providerRef(row.provider_payment_ref ?? '')
      if (card === 'declined') engine.guest.decline(ref)
      const status = card === 'declined' ? 'failed' : 'awaiting_guest'
      expect(await cardAt(ref)).toMatchObject({ status })
      return { id, first, second: { holdId: row.id, handle: answer.handle, ref, status } }
    }
    /** The second guest takes their part back while its form is still open. */
    async function withdrawn(card: Card) {
      const open = await openForm(card)
      expect(await guest({ type: 'share.withdraw' }, open.second.handle)).toMatchObject({
        result: { status: 'accepted' },
      })
      expect(await holdOf(open.id, open.second.holdId)).toMatchObject({ state: 'releasing' })
      return open
    }
    /** The second card let go at the provider with nothing taken; the first guest's still held. */
    async function onlyTheFirstHeld({ id, first, second }: Awaited<ReturnType<typeof openForm>>) {
      expect(await cardAt(second.ref)).toMatchObject({
        status: 'released',
        heldMinor: 0,
        capturedMinor: 0,
      })
      expect(await holdOf(id, second.holdId)).toMatchObject({
        state: 'released',
        reason: 'withdrawn',
      })
      expect(await holdOf(id, first.holdId)).toMatchObject({ state: 'held' })
      expect((await steps(id)).some((step) => step.startsWith('capture'))).toBe(false)
    }

    it.each(CARDS)('refused, the card %s: not released, asked again', async (card) => {
      const open = await withdrawn(card)
      const { id, second } = open
      engine.fault('release', { kind: 'refuse', code: 'not_supported' })
      await run(id)
      expect(await holdOf(id, second.holdId)).toMatchObject({ state: 'releasing' })
      expect(await cardAt(second.ref)).toMatchObject({ status: second.status })

      await run(id)
      await onlyTheFirstHeld(open)
      expect(await releases(second.holdId)).toEqual([
        ['attempting', null, `${second.holdId}:release`],
        ['refused', 'not_supported', `${second.holdId}:release`],
        ['refused', 'not_landed', `${second.holdId}:release`],
        ['attempting', null, `${second.holdId}:release:2`],
        ['done', null, `${second.holdId}:release:2`],
      ])
    })

    it.each(
      CARDS.flatMap((card) => [[card, 'timeout_before'] as const, [card, 'server_error'] as const]),
    )('unanswered and never landed, the card %s (%s): asked again', async (card, kind) => {
      const open = await withdrawn(card)
      const { id, second } = open
      engine.fault('release', { kind })
      await expect(run(id)).rejects.toThrow(/unknown outcome/)
      expect(await holdOf(id, second.holdId)).toMatchObject({ state: 'releasing' })
      expect(await cardAt(second.ref)).toMatchObject({ status: second.status })

      await run(id)
      await onlyTheFirstHeld(open)
    })

    it.each(CARDS)('unanswered but landed, the card %s: released at once', async (card) => {
      const open = await withdrawn(card)
      engine.fault('release', { kind: 'land_then_timeout' })
      await run(open.id)
      await onlyTheFirstHeld(open)
    })

    it.each([
      ['declined', 'refuse'],
      ['untouched', 'refuse'],
      ['declined', 'timeout_before'],
      ['untouched', 'timeout_before'],
    ] as const)(
      'the card %s, the cancel failed (%s), then another card held: that hold is let go',
      async (card, kind) => {
        const open = await withdrawn(card)
        const { id, second } = open
        engine.fault('release', { kind })
        await run(id).catch((error: unknown) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
        engine.guest.pay(second.ref)
        expect(await cardAt(second.ref)).toMatchObject({ status: 'held' })

        await run(id)
        await onlyTheFirstHeld(open)
      },
    )

    // Refused because the provider was still processing the second card: nothing was held yet.
    it('refused because nothing was held yet, the second card held a moment later: let go', async () => {
      const open = await withdrawn('declined')
      const { id, second } = open
      engine.guest.pay(second.ref)
      engine.fault('release', { kind: 'refuse', code: 'not_held' })
      await run(id)
      expect(await holdOf(id, second.holdId)).toMatchObject({ state: 'releasing' })
      await run(id)
      await onlyTheFirstHeld(open)
    })

    it('a hold whose own release is refused after that is read back, never sent again', async () => {
      const { id, second } = await withdrawn('declined')
      engine.fault('release', { kind: 'refuse', code: 'not_supported' })
      await run(id)
      engine.guest.pay(second.ref)
      engine.fault('release', { kind: 'refuse', code: 'not_supported' })
      await run(id)
      const asked = await releases(second.holdId)
      await run(id)
      expect(await releases(second.holdId)).toEqual(asked)
      expect(await cardAt(second.ref)).toMatchObject({ status: 'held' })
      expect(await holdOf(id, second.holdId)).toMatchObject({ state: 'releasing' })
    })

    it('a share cancelled over a declined card: the recovery brings it to released', async () => {
      const before = rowsOn(POS_TABLE)
      const { id, second } = await openForm('declined')
      await overdue(id)
      await checkPayment(env(), target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'cancelling' })
      // The first card's release lands; the declined one's is refused.
      let asked = 0
      const refusing = {
        ...env(),
        onStep: async (step: { readonly step: string; readonly outcome: string }) => {
          if (step.step !== 'release' || step.outcome !== 'attempting') return
          asked += 1
          if (asked === 2) engine.fault('release', { kind: 'refuse', code: 'not_supported' })
        },
      }
      expect(await preparePayment(refusing, target(id), deps())).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['released', 'releasing'])
      expect(await cardAt(second.ref)).toMatchObject({ status: 'failed' })

      sent.length = 0
      await recoverPayments({ pool, log, now: () => clock, queue }, deps())
      expect(sent).toContainEqual(
        expect.objectContaining({
          name: 'payment-prepare',
          options: expect.objectContaining({
            singletonKey: id,
            startAfter: RELEASE_READ_BACK_SECONDS,
          }),
        }),
      )
      const alerts = () =>
        query<{ kind: string; audience: string }>(
          'select kind, audience from restro.alerts where subject_id = $1',
          [id],
        )
      expect(await alerts()).toEqual([])
      // Still refused past the bound: the table's lines wait on it, so Restro's team is told, once.
      for (let pass = 0; pass < 2; pass += 1) {
        // As the clock would leave it, past the `updated_at` trigger.
        await withOwnerClient(db.ownerUrl, async (client) => {
          await client.query('begin')
          await client.query('set local session_replication_role = replica')
          await client.query(
            "update restro.payments set updated_at = now() - interval '11 minutes' where id = $1",
            [id],
          )
          await client.query('commit')
        })
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        expect(await alerts()).toEqual([{ kind: 'payment_stuck', audience: 'restro' }])
      }
      expect(await run(id)).toEqual({ kind: 'at', state: 'released' })
      await nothingCharged(id, 'expired', before)
    })
  })

  it('the worker dies right after the refusal of a card’s hold: the next run settles it with the same answer', async () => {
    const id = await shared()
    engine.fault('createHold', { kind: 'refuse', code: 'not_supported' })
    const answer = await askHold(id, 3_000)
    if (!answer.ok || answer.result.status !== 'accepted') throw new Error('refused')
    const dying = {
      ...env(),
      onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
        if (step === 'createHold' && outcome === 'refused') throw new Error('killed')
      },
    }
    await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
    expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(['requested'])
    await preparePayment(env(), target(id), deps())
    expect(await holdsOf(id)).toEqual([
      expect.objectContaining({ state: 'released', reason: 'hold_refused' }),
    ])
    expect(
      await query(
        `select details->>'code' as code from restro.log_entries
          where payment_id = $1 and kind = 'payment.hold' and to_state = 'released'`,
        [id],
      ),
    ).toEqual([{ code: 'not_supported' }])
  })

  it('leaves the other parts held when the provider refuses one part’s hold (#597)', async () => {
    const id = await shared()
    const first = await holding(id, 4_000)
    engine.fault('createHold', { kind: 'refuse', code: 'not_supported' })
    const answer = await askHold(id, 3_000)
    if (!answer.ok || answer.result.status !== 'accepted') throw new Error('refused')
    await preparePayment(env(), target(id), deps())
    await preparePayment(env(), target(id), deps())
    const holds = await holdsOf(id)
    expect(holds.find((h) => h.id === first.holdId)).toMatchObject({ state: 'held' })
    expect(holds.filter((h) => h.id !== first.holdId)).toEqual([
      expect.objectContaining({ state: 'released', reason: 'hold_refused' }),
    ])
    // The provider's own answer stays on the part's line in the Log (#1290).
    expect(
      await query(
        `select details->>'code' as code from restro.log_entries
          where payment_id = $1 and kind = 'payment.hold' and to_state = 'released'`,
        [id],
      ),
    ).toEqual([{ code: 'not_supported' }])
    // The share still gathers: what was refused is left to pay, and another part can be asked.
    expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
    expect(await seen()).toMatchObject({
      state: 'awaiting_guest',
      heldMinor: 4_000,
      leftMinor: 6_000,
    })
    await holding(id, 'rest')
    expect(await stored(id)).toMatchObject({ state: 'held', amount_minor: '10000' })
  })

  it('carries the share in the state answer, whole and unchanged (#596)', async () => {
    // Earlier tests' shares ended long ago.
    await query(
      `update restro.payments set settled_at = now() - interval '11 minutes' where venue_id = $1`,
      [demo.venueId],
    )
    // No share: neither answer says anything of one, and the menu polls slowly.
    const before = await stateOf()
    expect(before.next).toBe(10_000)
    expect(before).not.toHaveProperty('share')
    expect(await stateOf({ since: before.version })).not.toHaveProperty('share')

    const id = await shared()
    const { handle } = await holding(id, 4_000)
    const own = await seen()
    if (own === null) throw new Error('no share')
    const { next: _, ...share } = own
    const whole = await stateOf()
    expect(whole).toMatchObject({ unchanged: false, next: 2_000 })
    expect(whole.share).toEqual(share)
    const unchanged = await stateOf({ since: whole.version })
    expect(unchanged).toMatchObject({ unchanged: true, next: 2_000 })
    expect(unchanged.share).toEqual(share)

    // The phone with the part's handle sees its part; an unknown or misshapen handle names none.
    for (const asked of [{}, { since: whole.version }]) {
      expect((await stateOf({ ...asked, handle })).share?.mine).toMatchObject({
        state: 'held',
        amountMinor: 4_000,
      })
      for (const other of ['aaaaaaaaaaaaaaaaaaaaaA', 'short']) {
        expect((await stateOf({ ...asked, handle: other })).share?.mine).toBeNull()
      }
    }

    // An ended share is still shown, at the screen's own pace.
    await overdue(id)
    await drive(id)
    const ended = await stateOf()
    expect(ended).toMatchObject({ next: 10_000, share: { state: 'released' } })
  })

  it("gives no part for a handle of another table's share, as for an unknown one (#596)", async () => {
    const { handle } = await holding(await shared(), 4_000)
    const own = { tableId, code }
    const [two] = await query<{ id: `tb_${string}` }>(
      `select id from restro.tables where venue_id = $1 and number = '2'`,
      [demo.venueId],
    )
    if (two === undefined) throw new Error('no table 2')
    tableId = two.id
    code = `code${randomUUID().replaceAll('-', '')}`
    try {
      await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
        tableId,
        code,
        await hashTableCode(code),
      ])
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
      sim.host.engine.waiter.addRound('30002', [{ article: '2005', quantity: '2' }])
      await read()
      const other = await shared()
      const answer = await stateOf({ handle })
      expect(answer.share).toMatchObject({ id: other, mine: null })
      expect((await stateOf({ since: answer.version, handle })).share?.mine).toBeNull()
      expect(await guestShare(pool, { code, handle, limiter: LOOSE })).toEqual({
        ok: false,
        code: 'unknown_payment',
      })
    } finally {
      tableId = own.tableId
      code = own.code
    }
  })

  it('reads no share where paying or sharing is off, but to a phone holding a part (#596)', async () => {
    const id = await shared()
    // A part asked for and not yet made: a read of the share queues the worker's step again.
    const asked = await askHold(id, 4_000)
    if (!asked.ok || asked.handle === null) throw new Error('no hold')
    const handle = asked.handle
    const { version } = await stateOf()
    const queued: string[] = []
    const queuePayment = async (_: unknown, job: string) => {
      queued.push(job)
    }
    const both = (own: { handle?: string } = {}) =>
      Promise.all([
        stateOf({ ...own, queuePayment }),
        stateOf({ ...own, since: version, queuePayment }),
      ])
    /** Off for the table, the phone holding a part still sees it, and its step is queued again. */
    const onlyTheHolder = async () => {
      for (const own of [{}, { handle: 'aaaaaaaaaaaaaaaaaaaaaA' }]) {
        const [whole, unchanged] = await both(own)
        expect(unchanged).toMatchObject({ unchanged: true })
        expect(whole).not.toHaveProperty('share')
        expect(unchanged).not.toHaveProperty('share')
      }
      expect(queued).toEqual([])
      const [whole, unchanged] = await both({ handle })
      expect(unchanged).toMatchObject({ unchanged: true, next: 2_000 })
      for (const answer of [whole, unchanged]) {
        expect(answer.share).toMatchObject({ id, mine: { state: 'requested' } })
      }
      expect(queued).toEqual(['prepare', 'prepare'])
      queued.length = 0
    }

    // Paused counts as on: a share may still be running.
    await query('update restro.payment_accounts set paying_paused_at = now() where venue_id = $1', [
      demo.venueId,
    ])
    for (const answer of await both()) expect(answer.share).toMatchObject({ id })
    expect(queued).toEqual(['prepare', 'prepare'])
    queued.length = 0

    // The account no longer takes cards: paying is off.
    const cards = (on: boolean) =>
      query(
        `update restro.payment_accounts set checks = jsonb_set(checks, '{cardPayments}', $2::jsonb)
         where venue_id = $1`,
        [demo.venueId, JSON.stringify(on)],
      )
    await cards(false)
    try {
      await onlyTheHolder()
    } finally {
      await cards(true)
    }

    // Guests here now pay before they order: sharing is off.
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{payFirst}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ...DEFAULT_PAY_FIRST_SETTINGS, itemMode: 'pay_first' })],
    )
    try {
      await onlyTheHolder()
    } finally {
      await query(`update restro.venues set settings = settings - 'payFirst' where id = $1`, [
        demo.venueId,
      ])
    }
  })

  it('is not offered where the POS closes a bill with one card payment only', async () => {
    await reset({})
    await readFloor()
    try {
      expect(await startShare()).toMatchObject({
        result: { status: 'rejected', code: 'share_not_offered' },
      })
    } finally {
      await reset()
      await readFloor()
    }
  })
})
