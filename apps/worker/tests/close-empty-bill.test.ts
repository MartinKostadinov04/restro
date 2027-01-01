// An empty, paid bill on the guests' own table (#1465, part 2) on Postgres through the worker's
// real code, against a real simulator server over HTTP and the simulated card provider. At a POS
// whose emptied bill stays open, the last payment leaves an empty bill behind on the table; Restro
// closes it before the table's visit ends, or asks staff to. Only the simulator is ever called
// (rule 7).

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ORDERING_SETTINGS,
  hashTableCode,
  type IntegrationId,
  JOB_NAMES,
  newId,
  type PaymentJob,
  providerRef,
  SERVICE_TIMINGS,
  type ServiceConnector,
  serviceDate,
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
  applyService,
  BUDGET_WAIT_MS,
  forgetGuestCodes,
  GUEST_LIMITS,
  type GuestLimit,
  GuestLimiter,
  type GuestLimitName,
  guestAct,
  guestState,
  readTonight,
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
import {
  buildEngine,
  createSimPosConnector,
  createSimServer,
  type FaultRule,
  fetchTransport,
  loadScenarioFile,
  readingLogin,
  ManualClock as SimPosClock,
  type SimServer,
  type SimSwitches,
} from '@restro/sim-pos'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConnectionBreakers } from '../src/jobs/breaker'
import { readFloorOf } from '../src/jobs/floor'
import { createSendJobs, type SendJobDeps, sendTableOrders } from '../src/jobs/order-send'
import {
  checkPayment,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
} from '../src/jobs/payments'
import {
  ReadingBudgets,
  type ReadingJobDeps,
  readTableOf,
  TABLE_READ_MIN_GAP_MS,
} from '../src/jobs/readings'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { serviceConnectorFor } from '../src/service-connectors'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  roleRowsBy,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'

allowSlowSetup()

const KEY = 'close-empty-bill-test-key-'.padEnd(48, 'x')
/** Demo Bar's tables 1 and 2 on the simulator, both of the main hall's bar. */
const NUMBERS = ['1', '2'] as const
type TableNumber = (typeof NUMBERS)[number]
const POS_TABLES: Record<TableNumber, string> = {
  '1': '30001',
  '2': '30002',
}
/** The main hall's payment tables. */
const PAYMENT_TABLES = ['39001', 'pay main 2']
const CALL_MS = 500
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
const BETWEEN_RUNS_MS = 5_000
const SETTLED = ['captured', 'released', 'stranded', 'capture_failed']

const LOOSE = new GuestLimiter(
  Object.fromEntries(
    Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
  ) as Record<GuestLimitName, GuestLimit>,
)

describe.skipIf(!hasDatabase)("an empty, paid bill on the guests' own table", () => {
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
  const tables = new Map<TableNumber, `tb_${string}`>()
  const codes = new Map<TableNumber, string>()
  let beforeCall: (method: string, args: unknown[]) => void | Promise<void> = () => {}
  /** What was queued since the last `reset`, as "<job> <table number>". */
  let queued: string[] = []
  const queue: JobQueue = {
    async send(name, data) {
      const table = NUMBERS.find(
        (number) => tableId(number) === (data as { tableId?: string }).tableId,
      )
      queued.push(`${name} ${table ?? '-'}`)
      return randomUUID()
    },
  }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const policy = { env: 'test', allowHosts: [] } as const
  const env = () => ({ pool, log, now: () => clock, queue, jobId: `payment-${randomUUID()}` })
  // The till's switches beyond Demo Bar's (`reset`): the connector declares from the same ones.
  let switched: Partial<SimSwitches> = {}
  /** What the connector says of itself against the till's own switches (a POS that does not do as it says). */
  let claims: Partial<ServiceConnector['capabilities']> = {}
  const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
    const scenario = loadScenarioFile('demo-bar')
    const connector =
      Object.keys(switched).length === 0
        ? serviceConnectorFor(integration, simPolicy)
        : createSimPosConnector({
            transport: fetchTransport(`http://${integration.host}`, simPolicy),
            login: readingLogin(scenario),
            switches: { ...scenario.switches, ...switched },
          })
    return new Proxy(connector, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver)
        if (name === 'capabilities') return { ...value, ...claims }
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          simClock.advance(CALL_MS)
          const before = beforeCall(String(name), args)
          if (before instanceof Promise) return before.then(() => value.apply(target, args))
          return value.apply(target, args)
        }
      },
    }) as ServiceConnector
  }
  const deps = (): PaymentJobDeps => ({
    sim: policy,
    billIdKey: KEY,
    providers: new Map([[SIM_PAY_KIND, provider]]),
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
  async function accept(command: ServiceCommand): Promise<Record<string, unknown>> {
    const { result } = await applyService(pool, command, staff())
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }
  const tableId = (number: TableNumber) => tables.get(number) as `tb_${string}`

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
    pool = createPool(db.appUrl, {
      applicationName: 'restro-worker-close-empty-bill-tests',
      max: 4,
    })
    await prepareTenant(pool, { tenantId, name: 'Close club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Close club', $2)`,
      [tenantId, `closeempty-${newId('tn').slice(3, 11)}`],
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
      slug: testSlug('closeempty'),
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
    await readFloor()
    for (const number of NUMBERS) {
      const [table] = await query<{ id: `tb_${string}` }>(
        'select id from restro.tables where venue_id = $1 and number = $2',
        [demo.venueId, number],
      )
      if (table === undefined) throw new Error(`no table ${number}`)
      tables.set(number, table.id)
      const code = `code${randomUUID().replaceAll('-', '')}`
      await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
        table.id,
        code,
        await hashTableCode(code),
      ])
      codes.set(number, code)
    }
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

  /** A fresh till with an order on each table, nothing in flight, in fresh sittings, each table read. */
  async function reset(switches: Partial<SimSwitches> = {}) {
    switched = switches
    claims = {}
    queued = []
    forgetGuestCodes()
    LOOSE.clear()
    beforeCall = () => {}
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
    await query('update restro.provider_notices set handled_at = now() where handled_at is null')
    // A fresh till numbers its bills from the start again: their alerts and pauses go with them.
    await query("delete from restro.alerts where venue_id = $1 and kind = 'bill_to_close'", [
      demo.venueId,
    ])
    await query('update restro.pauses set lifted_at = now() where lifted_at is null')
    await query(`update restro.sent_orders set state = 'not_sent' where venue_id = $1`, [
      demo.venueId,
    ])
    const ids = NUMBERS.map(tableId)
    await query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
       where table_id = any($1) and ended_at is null`,
      [ids],
    )
    for (const id of ids) {
      await query(
        `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'one', 'staff', 'system', 'test')`,
        [newId('st'), tenantId, demo.venueId, id, new Date().toISOString().slice(0, 10)],
      )
    }
    const waiter = sim.host.engine.waiter
    waiter.addRound(POS_TABLES['1'], [{ article: '2001' }, { article: '2002' }])
    waiter.addRound(POS_TABLES['2'], [{ article: '2002', quantity: '2' }])
    for (const number of NUMBERS) expect(await read(number)).toMatchObject({ complete: true })
  }

  function read(number: TableNumber, on: DbPool = pool, more: Partial<ReadingJobDeps> = {}) {
    simClock.advance(1100)
    clock = new Date(clock.getTime() + TABLE_READ_MIN_GAP_MS + 1)
    return readTableOf(
      { pool: on, log, now: () => clock, queue },
      { tenantId, venueId: demo.venueId, tableId: tableId(number) },
      {
        sim: policy,
        billIdKey: KEY,
        budgets: simBudgets(simClock),
        readingBudgets: new ReadingBudgets(),
        connectorFor,
        timings: TIMINGS,
        ...more,
      },
    )
  }

  async function stateAt(number: TableNumber) {
    const answer = await guestState(pool, {
      code: codes.get(number) as string,
      view: 'bill',
      limiter: LOOSE,
    })
    if (!answer.ok || answer.answer.unchanged) throw new Error('no state')
    return answer.answer
  }

  /** A table's lines as a phone there sees them on its own bill. */
  async function linesOf(number: TableNumber) {
    return (await stateAt(number)).bill?.parts.flatMap((part) => part.lines) ?? []
  }

  type Line = Awaited<ReturnType<typeof linesOf>>[number]

  /** A phone at `from` pays `picked` (`whole`: the whole bill, as the server reads it). */
  function payStart(from: TableNumber, picked: readonly Line[], whole = false) {
    return guestAct(pool, {
      code: codes.get(from) as string,
      command: {
        type: 'pay.start',
        actionId: randomUUID(),
        pick: whole
          ? { kind: 'whole' }
          : { kind: 'lines', lines: picked.map((l) => ({ lineId: l.id, quantity: l.quantity })) },
        seen: picked.map((l) => ({
          lineId: l.id,
          quantity: l.quantity,
          amountMinor: l.amountMinor,
        })),
        tipMinor: null,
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

  /** Every member table's lines, table by table. */
  async function everyLine(): Promise<Line[]> {
    const all: Line[] = []
    for (const number of NUMBERS) all.push(...(await linesOf(number)))
    return all
  }

  /** The Pay, held at the provider. */
  async function held(from: TableNumber, picked: readonly Line[], whole = false) {
    simClock.advance(1100)
    const answer = await payStart(from, picked, whole)
    if (!answer.ok || answer.result.status !== 'accepted') {
      throw new Error(`the Pay was refused: ${JSON.stringify(answer)}`)
    }
    const id = answer.result.subjectId as string
    expect(await preparePayment(env(), target(id), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    engine.guest.pay(providerRef((await stored(id))?.provider_payment_ref ?? ''))
    expect(await checkPayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'held' })
    return id
  }

  async function drive(id: string, runs = 60) {
    for (let run = 0; run < runs; run += 1) {
      if (run > 0) await pass(id, BETWEEN_RUNS_MS)
      try {
        await preparePayment(env(), target(id), deps())
      } catch (error) {
        if (!(error instanceof PaymentStepRetry)) throw error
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
    return stored(id)
  }

  async function pass(id: string, ms: number) {
    simClock.advance(ms)
    await query(
      `update restro.payment_steps set at = at - make_interval(secs => $2) where payment_id = $1`,
      [id, ms / 1_000],
    )
  }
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
        settled: boolean
      }>(
        `select state, reason, amount_minor, captured_minor, provider_payment_ref, payment_table_id,
                settled_at is not null as settled
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const steps = async (id: string) =>
    (
      await query<{ step: string; outcome: string }>(
        `select step, outcome from restro.payment_steps where payment_id = $1 order by seq`,
        [id],
      )
    ).map((row) => `${row.step}:${row.outcome}`)
  /** The open rows on a POS table, by article. */
  const rowsOn = (posTable: string) =>
    sim.host.engine.state.bills
      .filter((bill) => bill.table === posTable && bill.state === 'open')
      .flatMap((bill) => bill.rows.map((row) => row.article))
      .sort()
  const fault = (...rules: FaultRule[]) => sim.host.engine.faults.add(...rules)

  /** The bills open on a POS table, with how many lines each holds. */
  const openBills = (posTable: string) =>
    sim.host.engine.state.bills
      .filter((bill) => bill.table === posTable && bill.state === 'open')
      .map((bill) => ({ id: bill.id, lines: bill.rows.length }))
  const sitting = async (number: TableNumber) =>
    (
      await query<{ ended: boolean; end_reason: string | null }>(
        `select ended_at is not null as ended, end_reason from restro.sittings
          where table_id = $1 order by opened_at desc limit 1`,
        [tableId(number)],
      )
    )[0]

  /** Each line of table 1 paid by its own phone, one after the other. */
  async function payEachLine() {
    for (;;) {
      const [line] = await linesOf('1')
      if (line === undefined) return
      const row = await drive(await held('1', [line]))
      expect(row).toMatchObject({ state: 'captured', payment_table_id: null })
      if (openBills(POS_TABLES['1']).every((bill) => bill.lines === 0)) return
      expect(await read('1')).toMatchObject({ complete: true, ended: false })
    }
  }

  const STAYS = { emptiedBill: 'staysOpen', closeEmptyBill: true } as const
  /** Pays every line of table 1; the bill then stands empty and open, not read since. */
  async function emptied(switches: Partial<SimSwitches> = STAYS): Promise<string> {
    await reset(switches)
    await payEachLine()
    const [bill, more] = openBills(POS_TABLES['1'])
    expect([bill?.lines, more]).toEqual([0, undefined])
    return bill?.id as string
  }
  /** Another bill beside the one on a POS table, opened there by a waiter. */
  function secondBill(posTable: string, articles: readonly string[] = []): string {
    const i = sim.host.engine.internals
    const login = sim.host.engine.state.bills[0]?.openedBy
    const bill = i.openBill(i.table(posTable), login as never, simClock.now().toISOString())
    sim.host.engine.waiter.addRound(
      posTable,
      articles.map((article) => ({ article })),
      {
        bill: bill.id,
      },
    )
    return bill.id
  }
  /** What a table's current visit has in the Log of its bills. */
  const billLog = async (number: TableNumber) =>
    (
      await query<{ kind: string }>(
        `select kind from restro.log_entries where kind like 'bill.%' and table_id = $1
            and sitting_id = (select id from restro.sittings where table_id = $1
                               order by opened_at desc limit 1)
          order by seq`,
        [tableId(number)],
      )
    ).map((row) => row.kind)
  const askedStaff = () =>
    query<{ subject_id: string; details: Record<string, unknown>; done: boolean; id: string }>(
      `select id, subject_id, details, done_at is not null as done from restro.alerts
        where venue_id = $1 and kind = 'bill_to_close' order by raised_at`,
      [demo.venueId],
    )
  const slot = async (number: TableNumber) =>
    (
      await query<{ holder: string | null }>(
        `select holder from restro.locks where scope = 'order_slot' and key = $1`,
        [tableId(number)],
      )
    )[0]?.holder ?? null
  const closing = async (number: TableNumber) =>
    (
      await query<{ bills: { closing?: { taken: string[]; tries: number } }[] }>(
        'select bills from restro.bill_readings where table_id = $1',
        [tableId(number)],
      )
    )[0]?.bills.map((bill) => bill.closing?.tries ?? null)
  /** The next guests sit down at table 1. */
  const nextVisit = () =>
    query(
      `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', 'staff', 'system', 'test')`,
      [newId('st'), tenantId, demo.venueId, tableId('1'), new Date().toISOString().slice(0, 10)],
    )
  let references = 0
  /** An order of table 1's open visit, in the given state. */
  async function order(state: string): Promise<string> {
    const id = newId('so')
    references += 1
    await query(
      `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
          lines, total_minor, action_id, source, actor, job_id)
       select $1, tenant_id, venue_id, table_id, id, service_date, 'on_bill', $2, $3, $4::jsonb, 100,
              gen_random_uuid(), 'guest', 'guest', 'test-seed'
         from restro.sittings where table_id = $5 and ended_at is null`,
      [
        id,
        `CLO${references}`,
        state,
        JSON.stringify([
          {
            id: newId('ol'),
            itemId: newId('nd'),
            optionIds: [],
            qty: 1,
            unitMinor: 100,
            name: 'Item',
            optionNames: [],
          },
        ]),
        tableId('1'),
      ],
    )
    return id
  }
  const orderIs = (id: string, state: string) =>
    query('update restro.sent_orders set state = $2 where id = $1', [id, state])

  it('Restro closes the emptied, paid bill, holding the table, and then the visit ends', async () => {
    const bill = await emptied()
    const during: unknown[] = []
    beforeCall = async (method, args) => {
      if (method !== 'closeEmptyBill') return
      during.push((args[1] as { bill: { pos: string } }).bill.pos)
      during.push((await sitting('1'))?.ended, (await slot('1'))?.slice(0, 3))
    }
    expect(await read('1')).toMatchObject({ kind: 'recorded', complete: true, ended: true })
    expect(during).toEqual([bill, false, 'py_'])
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(calls('closeEmptyBill')).toBe(1)
    expect(await billLog('1')).toEqual(['bill.closed'])
    expect(await slot('1')).toBeNull()
    expect(await askedStaff()).toEqual([])
    // An order waits for the slot: the job that sends it is queued as the slot is freed.
    expect(queued).toContain(`${JOB_NAMES.orderSend} 1`)
  })

  it('at a POS that closes an emptied bill by itself nothing changes', async () => {
    await reset()
    await payEachLine()
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(await read('1')).toMatchObject({ ended: true })
    expect([calls('closeEmptyBill'), await billLog('1'), await askedStaff()]).toEqual([0, [], []])
  })

  it('at a POS with neither, staff are asked once and the visit ends as before', async () => {
    const bill = await emptied({ emptiedBill: 'staysOpen' })
    expect(await read('1')).toMatchObject({ ended: true })
    const asked = await askedStaff()
    expect(asked).toMatchObject([{ details: { tableId: tableId('1') }, done: false }])
    expect(asked[0]?.details).not.toHaveProperty('stopped')
    expect(asked[0]?.subject_id).not.toContain(bill)
    expect(await billLog('1')).toEqual(['bill.left_open'])
    // The bill still stands there: nobody is asked about it again, also after the first is Done.
    await read('1')
    await accept({ type: 'alert.done', alertId: asked[0]?.id as string } as ServiceCommand)
    await read('1')
    expect((await askedStaff()).map((alert) => alert.done)).toEqual([true])
    expect(calls('closeEmptyBill')).toBe(0)
  })

  it('a POS that says it closes the bill and does not: three readings, then staff', async () => {
    await reset({ emptiedBill: 'staysOpen' })
    claims = { emptiedBillClosesItself: true }
    await payEachLine()
    for (const tries of [1, 2, 3]) {
      expect(await read('1')).toMatchObject({ ended: false })
      expect(await closing('1')).toEqual([tries])
      expect(await askedStaff()).toEqual([])
    }
    expect(await read('1')).toMatchObject({ ended: true })
    expect(await askedStaff()).toHaveLength(1)
  })

  it.each(['waiting', 'sending', 'checking'])(
    'an order that is %s keeps the bill and the visit; the next reading closes it',
    async (state) => {
      await emptied()
      const id = await order(state)
      expect(await read('1')).toMatchObject({ ended: false })
      expect(calls('closeEmptyBill')).toBe(0)
      await orderIs(id, 'not_sent')
      expect(await read('1')).toMatchObject({ ended: true })
      expect(calls('closeEmptyBill')).toBe(1)
    },
  )

  /** An unconfirmed order of table 1 with the pause it put on the table. */
  async function unconfirmed(): Promise<{ order: string; pause: string }> {
    const id = await order('unconfirmed')
    const pause = newId('pa')
    await query(
      `insert into restro.pauses (id, tenant_id, venue_id, service_date, scope, target_id, cause,
                                  restro_started, details, source, actor, job_id)
       values ($1, $2, $3, $4, 'table', $5, 'order_unconfirmed', true, '{}'::jsonb, 'restro', 'system', 'test-seed')`,
      [pause, tenantId, demo.venueId, new Date().toISOString().slice(0, 10), tableId('1')],
    )
    return { order: id, pause }
  }
  const lifted = async (pause: string) =>
    (
      await query<{ lifted: boolean }>(
        'select lifted_at is not null as lifted from restro.pauses where id = $1',
        [pause],
      )
    )[0]?.lifted

  it('an unconfirmed order keeps the bill until somebody has dealt with it', async () => {
    await emptied()
    const { pause } = await unconfirmed()
    for (const _reading of [1, 2]) {
      expect(await read('1')).toMatchObject({ ended: false })
      // The empty bill does not answer for the order: ordering stays paused while the visit waits.
      expect(await lifted(pause)).toBe(false)
    }
    expect(calls('closeEmptyBill')).toBe(0)
    await query('update restro.pauses set lifted_at = now() where id = $1', [pause])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('an unconfirmed order a reading has already found on a bill keeps nothing', async () => {
    await emptied()
    const { order: id } = await unconfirmed()
    await query(`update restro.sent_orders set matched_lines = '[]'::jsonb where id = $1`, [id])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('where only staff can close the bill, an unconfirmed order does not keep the visit', async () => {
    await emptied({ emptiedBill: 'staysOpen' })
    const { pause } = await unconfirmed()
    // An order that is still on its way does.
    const id = await order('waiting')
    expect(await read('1')).toMatchObject({ ended: false })
    expect([await askedStaff(), await lifted(pause)]).toEqual([[], false])
    await orderIs(id, 'not_sent')
    expect(await read('1')).toMatchObject({ ended: true })
    expect(await askedStaff()).toMatchObject([{ details: { tableId: tableId('1') }, done: false }])
    expect(await lifted(pause)).toBe(true)
  })

  it('an order sent while the close is in the air waits, and opens a new bill in the same visit', async () => {
    await emptied()
    let id = ''
    let sends: unknown
    beforeCall = async (method) => {
      if (method !== 'closeEmptyBill') return
      id = await order('waiting')
      sends = await sendTableOrders(
        env(),
        { tenantId, venueId: demo.venueId, tableId: tableId('1') },
        {
          sim: policy,
          budgets: simBudgets(simClock),
          connectorFor,
          timings: TIMINGS,
        },
      )
      const seen = await stateAt('1')
      expect(seen.sentOrders.map((one) => [one.id, one.state])).toEqual([[id, 'sending']])
    }
    expect(await read('1')).toMatchObject({ ended: false })
    beforeCall = () => {}
    expect(sends).toEqual([])
    expect(calls('addItems') + calls('openBill')).toBe(0)
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(await billLog('1')).toEqual(['bill.closed'])
    // Still no bill and still an order on its way: the same visit.
    expect(await read('1')).toMatchObject({ ended: false })
    sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2001' }])
    await orderIs(id, 'added')
    expect(await read('1')).toMatchObject({ ended: false })
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: expect.anything(), lines: 1 }])
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('an order that waited through the close and was never sent: the next reading ends the visit', async () => {
    await emptied()
    let id = ''
    beforeCall = async (method) => {
      if (method === 'closeEmptyBill') id = await order('waiting')
    }
    expect(await read('1')).toMatchObject({ ended: false })
    await orderIs(id, 'not_sent')
    expect(await read('1')).toMatchObject({ ended: true })
  })

  it('a payment still on its way keeps the bill, whatever the readings say meanwhile', async () => {
    await reset(STAYS)
    const [first, second] = await linesOf('1')
    await drive(await held('1', [first as Line]))
    await read('1')
    const seen: unknown[] = []
    beforeCall = async (method) => {
      if (method !== 'closeBill' && method !== 'payAndClose') return
      beforeCall = () => {}
      seen.push(openBills(POS_TABLES['1'])[0]?.lines, await read('1'), calls('closeEmptyBill'))
    }
    const last = (await linesOf('1')).find((line) => line.id === (second as Line).id) as Line
    expect(await drive(await held('1', [last]))).toMatchObject({ state: 'captured' })
    expect(seen).toMatchObject([0, { complete: true, ended: false }, 0])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('a payment that ended without its money and without its items back closes nothing', async () => {
    await emptied()
    const [paid] = await query<{ id: string }>(
      `select payment_id as id from restro.payment_lines pl join restro.payments p on p.id = pl.payment_id
        where pl.table_id = $1 order by p.created_at desc limit 1`,
      [tableId('1')],
    )
    await query(
      `update restro.payments set state = 'stranded', captured_minor = null, lines_back_at = null,
              receipt_to_bring_at = null where id = $1`,
      [paid?.id],
    )
    expect(await read('1')).toMatchObject({ ended: true })
    expect([calls('closeEmptyBill'), await askedStaff()]).toEqual([0, []])
  })

  it('a waiter adds a line between the reading and the close: nothing is closed, the table goes on', async () => {
    const bill = await emptied()
    beforeCall = (method) => {
      if (method !== 'closeEmptyBill') return
      sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2001' }])
    }
    expect(await read('1')).toMatchObject({ ended: false })
    beforeCall = () => {}
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: bill, lines: 1 }])
    expect(await linesOf('1')).toHaveLength(1)
    expect([await billLog('1'), await askedStaff(), await slot('1')]).toEqual([[], [], null])
    // Paid as well, it is another emptying: the tries start over, and Restro closes it.
    expect(await closing('1')).toEqual([0])
    await payEachLine()
    expect(await read('1')).toMatchObject({ ended: true })
    expect(openBills(POS_TABLES['1'])).toEqual([])
  })

  it('no answer, and the POS had closed it: the reading says so', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'landsThenHangs' } })
    expect(await read('1')).toMatchObject({ ended: true })
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(await billLog('1')).toEqual(['bill.closed'])
    expect(await askedStaff()).toEqual([])
  })

  it('no answer, and it is still open: the next reading tries again', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'hang' } })
    expect(await read('1')).toMatchObject({ ended: false })
    expect(await billLog('1')).toEqual([])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(calls('closeEmptyBill')).toBe(2)
  })

  it('a close without an answer: a probe that fails keeps Restro from asking again', async () => {
    await emptied()
    const breakers = new ConnectionBreakers()
    const connection = { tenantId, integrationId: demo.integrationId }
    fault({ on: 'closeEmptyBill', fault: { kind: 'hang' } })
    expect(await read('1', pool, { breakers })).toMatchObject({ ended: false })
    expect(await breakers.gate(env(), connection)).toBe('hold')
    sim.host.engine.faults.clear()
    fault({ on: 'ping', fault: { kind: 'fail' } })
    expect(await read('1', pool, { breakers })).toMatchObject({ ended: false })
    expect([calls('ping'), calls('closeEmptyBill')]).toEqual([1, 1])
    sim.host.engine.faults.clear()
    expect(await read('1', pool, { breakers })).toMatchObject({ ended: true })
    expect([calls('ping'), calls('closeEmptyBill')]).toEqual([2, 2])
    expect(await breakers.gate(env(), connection)).toBe('open')
  })

  it.each([
    ['an answer that says nothing', () => fault({ on: 'closeEmptyBill', fault: { kind: 'fail' } })],
    [
      'a call that broke off',
      () => {
        beforeCall = (method) => {
          if (method === 'closeEmptyBill') throw new Error('broke off')
        }
      },
    ],
  ])('%s holds the connection back, as no answer does', async (_name, arrange) => {
    await emptied()
    const breakers = new ConnectionBreakers()
    arrange()
    expect(await read('1', pool, { breakers })).toMatchObject({ ended: false })
    expect(await breakers.gate(env(), { tenantId, integrationId: demo.integrationId })).toBe('hold')
  })

  it('a close refused for the login itself pauses the connection', async () => {
    await emptied()
    const breakers = new ConnectionBreakers()
    fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code: 'credentials' } })
    await read('1', pool, { breakers })
    const paused = await query<{ cause: string }>(
      `select cause from restro.pauses
        where scope = 'connection' and target_id = $1 and lifted_at is null`,
      [demo.integrationId],
    )
    expect(paused).toEqual([{ cause: 'credentials' }])
    await query(
      `update restro.pauses set lifted_at = now(), lift_reason = 'probe_ok'
        where scope = 'connection' and target_id = $1`,
      [demo.integrationId],
    )
  })

  it('an answer that is recorded twice is written once', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code: 'bill_locked' } })
    await read('1')
    const written = () =>
      query<{ payment_id: string; outcome: string }>(
        `select s.payment_id, s.outcome from restro.payment_steps s
           join restro.payments p on p.id = s.payment_id
          where p.venue_id = $1 and s.step = 'closeEmptyBill' order by s.seq`,
        [demo.venueId],
      )
    const before = await written()
    const tried = before.slice(-2)
    expect(tried.map((step) => step.outcome)).toEqual(['attempting', 'refused'])
    const again = await applyService(
      pool,
      {
        type: 'bill.close_ended',
        tableId: tableId('1'),
        paymentId: tried[0]?.payment_id,
        fence: 1,
        outcome: 'refused',
        answer: 'busy',
      } as ServiceCommand,
      {
        tenantId,
        venueId: demo.venueId,
        origin: 'worker',
        actor: { kind: 'integration', integrationId: demo.integrationId },
        jobId: 'close-again',
      },
    )
    expect(again.result.status).toBe('accepted')
    expect(await written()).toEqual(before)
    expect(await closing('1')).toEqual([1])
  })

  it('a close that lands after an order joined the bill closes nothing', async () => {
    const bill = await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'landsLate' } })
    expect(await read('1')).toMatchObject({ ended: false })
    sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2001' }])
    expect(sim.host.engine.pendingLateWrites()).toBe(1)
    simClock.advance(10 * 60_000)
    expect(await read('1')).toMatchObject({ ended: false })
    expect(sim.host.engine.pendingLateWrites()).toBe(0)
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: bill, lines: 1 }])
  })

  it('refused every time: three tries, also over an incomplete reading, then staff once', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', times: 9, fault: { kind: 'refuse', code: 'bill_locked' } })
    expect(await read('1')).toMatchObject({ ended: false })
    expect(await closing('1')).toEqual([1])
    fault({ on: 'read', times: 3, fault: { kind: 'fail' } })
    expect(await read('1')).toMatchObject({ complete: false, ended: false })
    expect(await closing('1')).toEqual([1])
    sim.host.engine.faults.clear()
    fault({ on: 'closeEmptyBill', times: 9, fault: { kind: 'refuse', code: 'bill_locked' } })
    expect(await read('1')).toMatchObject({ ended: false })
    expect(await askedStaff()).toEqual([])
    // The third try is the last: the reading right after it asks staff.
    expect(await read('1')).toMatchObject({ ended: true })
    await read('1')
    expect(calls('closeEmptyBill')).toBe(3)
    expect(await askedStaff()).toHaveLength(1)
    expect(await billLog('1')).toEqual(['bill.left_open'])
  })

  /** Table 1 with a second bill, which keeps the visit open; the first bill's lines are paid. */
  async function besideAnother(switches: Partial<SimSwitches>) {
    await reset(switches)
    const other = secondBill(POS_TABLES['1'], ['2001'])
    await read('1')
    const parts = (await stateAt('1')).bill?.parts ?? []
    const mine = parts.find((part) => part.lines.length === 2)?.lines ?? []
    const theirs = parts.find((part) => part.lines.length === 1)?.lines[0]?.id
    expect(await drive(await held('1', mine))).toMatchObject({ state: 'captured' })
    const bill = openBills(POS_TABLES['1']).find((one) => one.lines === 0)?.id as string
    /** A waiter adds an item to the emptied bill and a phone pays it: it is emptied again. */
    const again = async () => {
      sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2002' }], { bill })
      expect(await read('1')).toMatchObject({ ended: false })
      const line = (await linesOf('1')).find((one) => one.id !== theirs) as Line
      expect(await drive(await held('1', [line]))).toMatchObject({ state: 'captured' })
    }
    return { bill, other, again }
  }

  it('asked about once, then emptied again: Restro tries again, and the open task stays the one', async () => {
    const { other, again } = await besideAnother(STAYS)
    fault({ on: 'closeEmptyBill', times: 9, fault: { kind: 'refuse', code: 'bill_locked' } })
    for (const _reading of [1, 2, 3, 4, 5]) expect(await read('1')).toMatchObject({ ended: false })
    expect([calls('closeEmptyBill'), (await askedStaff()).length]).toEqual([3, 1])
    await again()
    // Refused again three times: staff still have their task, so there is no second one.
    for (const _reading of [1, 2, 3, 4, 5]) expect(await read('1')).toMatchObject({ ended: false })
    expect(calls('closeEmptyBill')).toBe(6)
    expect((await askedStaff()).map((alert) => alert.done)).toEqual([false])
    await again()
    sim.host.engine.faults.clear()
    await read('1')
    expect(calls('closeEmptyBill')).toBe(7)
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: other, lines: 1 }])
  })

  it('asked about, Done, then emptied again: staff are asked again, never twice for one emptying', async () => {
    const { again } = await besideAnother({ emptiedBill: 'staysOpen' })
    const done = async () => (await askedStaff()).map((alert) => alert.done)
    await read('1')
    const [first] = await askedStaff()
    await accept({ type: 'alert.done', alertId: first?.id as string } as ServiceCommand)
    await read('1')
    expect(await done()).toEqual([true])
    await again()
    await read('1')
    await read('1')
    expect(await done()).toEqual([true, false])
    await again()
    await read('1')
    expect(await done()).toEqual([true, false])
  })

  it('a bill nobody closed, used and emptied again by the next guests: staff are asked again', async () => {
    const bill = await emptied({ emptiedBill: 'staysOpen' })
    expect(await read('1')).toMatchObject({ ended: true })
    const [first] = await askedStaff()
    await accept({ type: 'alert.done', alertId: first?.id as string } as ServiceCommand)
    await nextVisit()
    sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2001' }], { bill })
    expect(await read('1')).toMatchObject({ ended: false })
    await payEachLine()
    expect(await read('1')).toMatchObject({ ended: true })
    const asked = await askedStaff()
    expect(asked.map((alert) => alert.done)).toEqual([true, false])
    expect(asked[1]?.subject_id).toBe(first?.subject_id)
  })

  it('a busy POS has refused nothing: it is no try, and each reading asks once', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', times: 5, fault: { kind: 'refuse', code: 'busy' } })
    for (const asked of [1, 2, 3, 4, 5]) {
      expect(await read('1')).toMatchObject({ ended: false })
      expect([calls('closeEmptyBill'), await closing('1')]).toEqual([asked, [0]])
    }
    expect(await askedStaff()).toEqual([])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(await billLog('1')).toEqual(['bill.closed'])
  })

  it('a POS that is busy for ever: staff are asked after ten answers, and the visit ends', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', times: 99, fault: { kind: 'refuse', code: 'busy' } })
    for (let asked = 1; asked <= 9; asked += 1) {
      expect(await read('1')).toMatchObject({ ended: false })
      expect([calls('closeEmptyBill'), (await askedStaff()).length]).toEqual([asked, 0])
    }
    expect(await read('1')).toMatchObject({ ended: true })
    expect([calls('closeEmptyBill'), (await askedStaff()).length]).toEqual([10, 1])
    expect(await billLog('1')).toEqual(['bill.left_open'])
  })

  it.each([
    ['busy', 0],
    ['bill_locked', 1],
  ] as const)('the breaker after a close refused as %s: %i answers told', async (code, told) => {
    await emptied()
    const breakers = new ConnectionBreakers()
    const record = vi.spyOn(breakers, 'record')
    fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code } })
    // How many answers the breaker was told at each call; the next reading tells it its own.
    const toldAt: [string, number][] = []
    beforeCall = (method) => {
      toldAt.push([method, record.mock.calls.length])
    }
    await read('1', pool, { breakers })
    const close = toldAt.findIndex(([method]) => method === 'closeEmptyBill')
    expect(toldAt[close + 1]?.[0]).toBe('readTable')
    expect((toldAt[close + 1]?.[1] ?? 0) - (toldAt[close]?.[1] ?? 0)).toBe(told)
  })

  it('a busy answer takes back its own try only', async () => {
    await emptied()
    for (const [code, tries] of [
      ['bill_locked', 1],
      ['busy', 1],
      ['bill_locked', 2],
    ] as const) {
      fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code } })
      await read('1')
      expect(await closing('1')).toEqual([tries])
    }
  })

  it('a busy answer that comes after the slot was lost leaves the count alone', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code: 'busy' } })
    beforeCall = async (method) => {
      if (method !== 'closeEmptyBill') return
      await query(`update restro.locks set fence = fence + 1 where key = $1`, [tableId('1')])
    }
    expect(await read('1')).toMatchObject({ ended: false })
    expect(await closing('1')).toEqual([1])
  })

  it('a call that never got its turn is no try, and the next reading decides again', async () => {
    await emptied()
    const answers = async () =>
      (
        await query<{ n: number }>(
          `select count(*)::int as n from restro.payment_steps s join restro.payments p on p.id = s.payment_id
            where p.venue_id = $1 and s.step = 'closeEmptyBill' and s.answer = 'no_turn'`,
          [demo.venueId],
        )
      )[0]?.n ?? 0
    const real = globalThis.setTimeout
    const quick = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((run: () => void, ms?: number, ...rest: []) =>
        real(run, ms === BUDGET_WAIT_MS ? 50 : ms, ...rest)) as typeof setTimeout)
    try {
      for (let reading = 1; reading <= 4; reading += 1) {
        const budgets = simBudgets(simClock)
        const before = await answers()
        // Another table's work takes the connection right after the reading and holds it past the wait.
        let busy = false
        beforeCall = (method) => {
          if (method !== 'readTable' || busy) return
          busy = true
          void budgets.forInstance(demo.integrationId).run(async () => {
            while ((await answers()) === before) await new Promise((next) => real(next, 20))
          })
        }
        expect(await read('1', pool, { budgets })).toMatchObject({ ended: false })
        expect([await answers(), await closing('1')]).toEqual([before + 1, [0]])
      }
    } finally {
      quick.mockRestore()
      beforeCall = () => {}
    }
    expect([calls('closeEmptyBill'), await askedStaff()]).toEqual([0, []])
    expect(await read('1')).toMatchObject({ ended: true })
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('refused, and then a waiter closes it: the Log does not say Restro closed it', async () => {
    const bill = await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'refuse', code: 'bill_locked' } })
    expect(await read('1')).toMatchObject({ ended: false })
    const row = sim.host.engine.state.bills.find((one) => one.id === bill)
    if (row !== undefined) row.state = 'closed'
    expect(await read('1')).toMatchObject({ ended: true })
    expect([await billLog('1'), await askedStaff()]).toEqual([[], []])
  })

  it('a reading that took too long closes nothing; the next one does', async () => {
    await emptied()
    beforeCall = (method) => {
      if (method === 'readTable') clock = new Date(clock.getTime() + 60_000)
    }
    expect(await read('1')).toMatchObject({ complete: true, ended: false })
    expect([calls('closeEmptyBill'), await closing('1')]).toEqual([0, [0]])
    beforeCall = () => {}
    expect(await read('1')).toMatchObject({ ended: true })
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('a worker that dies with the call in the air leaves nothing stuck', async () => {
    await emptied()
    const dying = createPool(db.appUrl, { applicationName: 'restro-worker-dying', max: 2 })
    beforeCall = async (method) => {
      if (method !== 'closeEmptyBill') return
      beforeCall = () => {}
      await dying.end()
      throw new Error('the worker died')
    }
    await expect(read('1', dying)).rejects.toThrow()
    expect(await slot('1')).toMatch(/^py_/)
    // The next worker waits while the slot may still be in use.
    expect(await read('1')).toMatchObject({ ended: false })
    expect(calls('closeEmptyBill')).toBe(0)
    await query(
      `update restro.locks set deadline = now() - interval '1 second' where scope = 'order_slot' and key = $1`,
      [tableId('1')],
    )
    const sweep = createSendJobs({ sim: policy, connectorFor } satisfies SendJobDeps).find(
      (job) => job.name === JOB_NAMES.orderSlotSweep,
    )
    await sweep?.handler([], { pool, log, now: () => clock, queue } as never)
    expect(await slot('1')).toBeNull()
    expect(await read('1')).toMatchObject({ ended: true })
    expect(openBills(POS_TABLES['1'])).toEqual([])
    expect(calls('closeEmptyBill')).toBe(1)
  })

  it('a bill a waiter emptied is theirs, as before', async () => {
    await reset(STAYS)
    const bill = sim.host.engine.state.bills.find(
      (one) => one.table === POS_TABLES['1'] && one.state === 'open',
    )
    sim.host.engine.waiter.moveLines(
      bill?.id as string,
      (bill?.rows ?? []).map((row) => ({ row: row.id })),
      '30003',
    )
    expect(openBills(POS_TABLES['1'])).toMatchObject([{ lines: 0 }])
    expect(await read('1')).toMatchObject({ ended: true })
    expect([calls('closeEmptyBill'), await askedStaff()]).toEqual([0, []])
  })

  it('a bill the guests before emptied and paid is not closed in the next visit', async () => {
    await emptied()
    // Staff end the visit before a reading could close the bill, and the next guests sit down.
    await query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
       where table_id = $1 and ended_at is null`,
      [tableId('1')],
    )
    await nextVisit()
    expect(await read('1')).toMatchObject({ ended: false })
    expect(openBills(POS_TABLES['1'])).toHaveLength(1)
    expect([calls('closeEmptyBill'), await askedStaff()]).toEqual([0, []])
  })

  it('a bill opened empty for the next guests is never closed', async () => {
    await emptied()
    // The order keeps the visit open past Restro's close; a waiter then opens a bill at the table.
    let id = ''
    beforeCall = async (method) => {
      if (method === 'closeEmptyBill') id = await order('waiting')
    }
    await read('1')
    beforeCall = () => {}
    await orderIs(id, 'not_sent')
    const next = sim.host.engine.waiter.addRound(POS_TABLES['1'], []).bill
    await read('1')
    await read('1')
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: next, lines: 0 }])
    expect([calls('closeEmptyBill'), await askedStaff()]).toEqual([1, []])
  })

  it('of two bills on one table only the emptied one is closed, and the lease is nobody else’s', async () => {
    await reset(STAYS)
    const other = secondBill(POS_TABLES['1'], ['2001'])
    await read('1')
    const parts = (await stateAt('1')).bill?.parts ?? []
    const mine = parts.find((part) => part.lines.length === 2)?.lines ?? []
    const paid = await held('1', mine)
    expect(await drive(paid)).toMatchObject({ state: 'captured' })
    // A second guest pays the other bill while the close is in the air: they wait for the table.
    let next = ''
    const during: unknown[] = []
    beforeCall = async (method) => {
      if (method !== 'closeEmptyBill') return
      beforeCall = () => {}
      next = await held('1', [
        (await linesOf('1')).find((line) => !mine.some((one) => one.id === line.id)) as Line,
      ])
      const holder = await slot('1')
      for (const id of [next, paid]) {
        try {
          await preparePayment(env(), target(id), deps())
        } catch (error) {
          if (!(error instanceof PaymentStepRetry)) throw error
        }
      }
      during.push(
        holder,
        await slot('1'),
        (await stored(next))?.state,
        rowsOn(POS_TABLES['1']).length,
      )
    }
    // Two payments run inside this one call, which on a busy machine can outlast the tests' limit.
    const patient = { timings: { ...TIMINGS, writeTimeoutMs: 20_000 } }
    expect(await read('1', pool, patient)).toMatchObject({ ended: false })
    expect(during).toEqual([paid, paid, 'queued', 1])
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: other, lines: 1 }])
    expect(await drive(next)).toMatchObject({ state: 'captured' })
    expect(await read('1')).toMatchObject({ ended: true })
    expect(openBills(POS_TABLES['1'])).toEqual([])
  })

  it('the table is read as soon as its payment is over', async () => {
    await reset(STAYS)
    const id = await held('1', [(await linesOf('1'))[0] as Line])
    queued = []
    await drive(id)
    expect(queued.filter((one) => one.startsWith(JOB_NAMES.tableRead))).toEqual([
      `${JOB_NAMES.tableRead} 1`,
    ])
  })

  it('what Restro keeps about the bill reaches no guest and no staff screen', async () => {
    await emptied()
    fault({ on: 'closeEmptyBill', fault: { kind: 'hang' } })
    await read('1')
    const [row] = await query<{ bills: { closing: { taken: string[] } }[] }>(
      'select bills from restro.bill_readings where table_id = $1',
      [tableId('1')],
    )
    const taken = row?.bills[0]?.closing.taken ?? []
    expect(taken).toHaveLength(2)
    const { tenantId: _t, venueId: _v, ...who } = staff()
    const answers = JSON.stringify([
      await stateAt('1'),
      await readTonight(pool, { tenantId, venueId: demo.venueId, actor: who.actor } as never),
    ])
    for (const secret of ['"closing"', '"taken"', ...taken.map((ref) => JSON.stringify(ref))]) {
      expect(answers).not.toContain(secret)
    }
  })

  /** The payment table's own bill, after a payment was refused its money and its items moved back. */
  async function undone(): Promise<string> {
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
    const id = await held('1', [(await linesOf('1'))[0] as Line])
    return id
  }
  const stopped = async () =>
    (await askedStaff()).filter((alert) => alert.details.stopped === true).length

  it('an undone payment’s empty bill is closed on its payment table, which is then free', async () => {
    await reset(STAYS)
    const id = await undone()
    expect(await drive(id)).toMatchObject({ state: 'released', payment_table_id: null })
    expect(PAYMENT_TABLES.flatMap(openBills)).toEqual([])
    expect(calls('closeEmptyBill')).toBe(1)
    expect((await steps(id)).filter((one) => one.startsWith('closePaymentBill'))).toEqual([
      'closePaymentBill:attempting',
      'closePaymentBill:done',
    ])
    expect(await stopped()).toBe(0)
  })

  it('refused every time there, staff are asked once, and the table is free once they closed it', async () => {
    await reset(STAYS)
    const id = await undone()
    fault({ on: 'closeEmptyBill', times: 99, fault: { kind: 'refuse', code: 'bill_locked' } })
    await drive(id, 30)
    expect(calls('closeEmptyBill')).toBe(3)
    expect(await stopped()).toBe(1)
    expect((await stored(id))?.payment_table_id).not.toBeNull()
    // Done pressed while the bill still stands there: nobody is asked about it a second time.
    const [asked] = await askedStaff()
    await accept({ type: 'alert.done', alertId: asked?.id as string } as ServiceCommand)
    await drive(id, 3)
    expect(await stopped()).toBe(1)
    for (const table of PAYMENT_TABLES) {
      for (const bill of openBills(table)) {
        const row = sim.host.engine.state.bills.find((one) => one.id === bill.id)
        if (row !== undefined) row.state = 'closed'
      }
    }
    await drive(id, 5)
    expect((await stored(id))?.payment_table_id).toBeNull()
    expect(await stopped()).toBe(1)
  })

  it('a busy POS is no try there either: nobody is asked, and the bill is closed after it', async () => {
    await reset(STAYS)
    const id = await undone()
    fault({ on: 'closeEmptyBill', times: 5, fault: { kind: 'refuse', code: 'busy' } })
    const refs: string[] = []
    beforeCall = (method, args) => {
      if (method === 'closeEmptyBill') refs.push((args[1] as { ref: string }).ref)
    }
    await drive(id, 20)
    expect([calls('closeEmptyBill'), new Set(refs).size, await stopped()]).toEqual([6, 6, 0])
    expect((await stored(id))?.payment_table_id).toBeNull()
  })

  it('a POS busy for ever there: staff are asked once, after ten answers', async () => {
    await reset(STAYS)
    const id = await undone()
    fault({ on: 'closeEmptyBill', times: 99, fault: { kind: 'refuse', code: 'busy' } })
    await drive(id, 40)
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([10, 1])
  })

  it('where this POS offers no such close, staff are asked for the payment table’s bill', async () => {
    await reset({ emptiedBill: 'staysOpen' })
    const id = await undone()
    await drive(id, 8)
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([0, 1])
  })

  it('a POS that says it closes that bill itself is given time to, before staff are asked', async () => {
    await reset({ emptiedBill: 'staysOpen' })
    claims = { emptiedBillClosesItself: true }
    const id = await undone()
    const leftEmpty = () => PAYMENT_TABLES.flatMap(openBills).some((bill) => bill.lines === 0)
    for (let run = 0; run < 40 && !leftEmpty(); run += 1) {
      await pass(id, 1_000)
      await drive(id, 1)
    }
    expect(leftEmpty()).toBe(true)
    for (let run = 0; run < 5; run += 1) {
      await pass(id, 1_000)
      await drive(id, 1)
    }
    expect([(await stored(id))?.state, await stopped()]).toEqual(['released', 0])
    await pass(id, TIMINGS.readBackWindowMs)
    await drive(id, 1)
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([0, 1])
  })

  it('a bill on the payment table that Restro did not open for the payment is left alone', async () => {
    await reset(STAYS)
    const id = await undone()
    // A waiter opens their own empty bill on the payment table while the items move back.
    let theirs = ''
    beforeCall = async (method) => {
      if (method !== 'closeEmptyBill') return
      const table = PAYMENT_TABLES.find((one) => openBills(one).length > 0) as string
      theirs = secondBill(table)
    }
    await drive(id, 8)
    expect(theirs).not.toBe('')
    expect(PAYMENT_TABLES.flatMap(openBills)).toEqual([{ id: theirs, lines: 0 }])
    expect(calls('closeEmptyBill')).toBe(1)
  })

  /** An undone payment's bill, whose first close is refused; `meanwhile` runs as that call goes out. */
  async function refusedOnce(meanwhile: (paymentTable: string) => void): Promise<string> {
    await reset(STAYS)
    const id = await undone()
    fault({ on: 'closeEmptyBill', times: 1, fault: { kind: 'refuse', code: 'bill_locked' } })
    beforeCall = (method) => {
      if (method !== 'closeEmptyBill') return
      beforeCall = () => {}
      meanwhile(PAYMENT_TABLES.find((one) => openBills(one).length > 0) as string)
    }
    await drive(id, 10)
    return id
  }

  it('refused once on the payment table, the next try closes it', async () => {
    const id = await refusedOnce(() => {})
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([2, 0])
    expect((await stored(id))?.payment_table_id).toBeNull()
  })

  it('a second bill on the payment table: neither is closed', async () => {
    await refusedOnce((table) => {
      secondBill(table)
    })
    expect(PAYMENT_TABLES.flatMap(openBills)).toHaveLength(2)
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([1, 0])
  })

  it('a waiter puts something on the payment table’s bill: it is not closed', async () => {
    await refusedOnce((table) => {
      sim.host.engine.waiter.addRound(table, [{ article: '2001' }])
    })
    expect(PAYMENT_TABLES.flatMap(openBills).map((bill) => bill.lines)).toEqual([1])
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([1, 0])
  })

  it('the items are no longer on the guests’ table: the bill stays, and no task says they are back', async () => {
    await refusedOnce(() => {
      const [bill] = sim.host.engine.state.bills.filter(
        (one) => one.table === POS_TABLES['1'] && one.state === 'open',
      )
      for (const row of (bill?.rows ?? []).slice(1)) {
        sim.host.engine.waiter.voidLine(bill?.id as string, row.id)
      }
      // The one row left is not the payment's.
      sim.host.engine.waiter.addRound(POS_TABLES['1'], [{ article: '2001' }])
      sim.host.engine.waiter.voidLine(bill?.id as string, bill?.rows[0]?.id as string)
    })
    expect(PAYMENT_TABLES.flatMap(openBills)).toHaveLength(1)
    expect([calls('closeEmptyBill'), await stopped()]).toEqual([1, 0])
  })

  /** Tables 1 and 2 as one linked group: a party booked on both and marked present, in their visits. */
  async function linked(): Promise<void> {
    await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
    const planId = (
      await accept({ type: 'plan.save', name: 'Floor', makeCurrent: true } as ServiceCommand)
    ).planId as string
    await accept({
      type: 'spot_kind.save',
      key: 'table',
      label: 'Table',
      defaultSeats: 4,
    } as ServiceCommand)
    const spotIds: string[] = []
    for (const [index, number] of NUMBERS.entries()) {
      const details = await accept({
        type: 'spot.save',
        planId,
        name: `T${number}`,
        kind: 'table',
        shape: 'rect',
        x: index * 100,
        y: 0,
        width: 80,
        height: 80,
        tableId: tableId(number),
      } as ServiceCommand)
      spotIds.push(details.spotId as string)
    }
    const [venueRow] = await query<{ timezone: string; ends_at: string }>(
      'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
      [demo.venueId],
    )
    const today = serviceDate(
      new Date(),
      venueRow?.timezone ?? 'UTC',
      venueRow?.ends_at ?? '07:00:00',
    )
    const partyId = (
      await accept({
        type: 'reservation.create',
        serviceDate: today,
        startsAt: new Date().toISOString(),
        kind: 'booking',
        status: 'reserved',
        partySize: 12,
        partyLabel: 'Group',
        phone: '+359888123456',
        spotIds,
      } as ServiceCommand)
    ).reservationId as string
    await accept({ type: 'reservation.arrive', reservationId: partyId } as ServiceCommand)
    // The party holds its spots in these visits (a hold taken at or after the visit opened).
    await query("update restro.reservations set status = 'seated' where id = $1", [partyId])
    await query(
      `update restro.reservation_spots set released_at = null, updated_at = clock_timestamp()
       where reservation_id = $1`,
      [partyId],
    )
    for (const number of NUMBERS) expect(await read(number)).toMatchObject({ complete: true })
  }

  it('a whole bill is paid and closed on the guests’ own table (D221)', async () => {
    await reset({ closeRefusesChangedBill: true })
    const [bill] = openBills(POS_TABLES['1'])
    const closedOn: string[] = []
    beforeCall = async (method, args) => {
      if (method !== 'payAndClose') return
      closedOn.push((args[1] as { isolated: { table: { pos: string } } }).isolated.table.pos)
    }
    const id = await held('1', await linesOf('1'), true)
    expect(await drive(id)).toMatchObject({ state: 'captured', payment_table_id: null })
    expect({
      closedOn,
      moved: (await steps(id)).filter((step) => step.startsWith('isolateLines')),
      bill: sim.host.engine.state.bills.find((one) => one.id === bill?.id)?.state,
    }).toEqual({ closedOn: [POS_TABLES['1']], moved: [], bill: 'closed' })
    expect(await read('1')).toMatchObject({ ended: true })
  })

  it('linked tables paid together: each table closes its own emptied bill', async () => {
    await reset(STAYS)
    await linked()
    const lines = await everyLine()
    expect(lines).toHaveLength(3)
    // One phone at table 1 pays both tables: the payment hangs on table 1's visit.
    queued = []
    expect(await drive(await held('1', lines, true))).toMatchObject({ state: 'captured' })
    expect(NUMBERS.map((number) => openBills(POS_TABLES[number])[0]?.lines)).toEqual([0, 0])
    expect(queued.filter((one) => one.startsWith(JOB_NAMES.tableRead)).sort()).toEqual([
      `${JOB_NAMES.tableRead} 1`,
      `${JOB_NAMES.tableRead} 2`,
    ])
    for (const number of ['2', '1'] as const) {
      expect(await read(number)).toMatchObject({ ended: true })
      expect(openBills(POS_TABLES[number])).toEqual([])
      expect(await billLog(number)).toEqual(['bill.closed'])
    }
    expect(calls('closeEmptyBill')).toBe(2)
  })

  it('the visit does not end while the emptied, paid bill is still open in the POS', async () => {
    await reset({ emptiedBill: 'staysOpen', closeEmptyBill: true })
    await payEachLine()
    expect(openBills(POS_TABLES['1'])).toEqual([{ id: expect.anything(), lines: 0 }])
    await read('1')
    expect({
      visitEnded: (await sitting('1'))?.ended,
      openInPos: openBills(POS_TABLES['1']).length,
    }).not.toEqual({ visitEnded: true, openInPos: 1 })
  })

  // An undone payment empties the bill on its payment table the same way.
  it.each(['closes', 'staysOpen'] as const)(
    'two undone payments leave both payment tables free for the next payment (emptied bill: %s)',
    async (emptiedBill) => {
      await reset(emptiedBill === 'closes' ? {} : { emptiedBill, closeEmptyBill: true })
      const rows: Awaited<ReturnType<typeof stored>>[] = []
      for (const refused of [true, true, false]) {
        engine.clearFaults()
        if (refused) engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
        rows.push(await drive(await held('1', [(await linesOf('1'))[0] as Line])))
        await read('1')
      }
      expect(
        rows.map((row) => ({ state: row?.state, holdsTable: row?.payment_table_id !== null })),
      ).toEqual([
        { state: 'released', holdsTable: false },
        { state: 'released', holdsTable: false },
        { state: 'captured', holdsTable: false },
      ])
    },
  )
})
