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
  provisionTenant,
  provisionVenue,
  setFloorSource,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  DEFAULT_ROLE_PERMISSIONS,
  forgetGuestCodes,
  GUEST_LIMITS,
  type GuestLimit,
  GuestLimiter,
  type GuestLimitName,
  guestAct,
  guestState,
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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { readFloorOf } from '../src/jobs/floor'
import {
  checkPayment,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
} from '../src/jobs/payments'
import { ReadingBudgets, readTableOf, TABLE_READ_MIN_GAP_MS } from '../src/jobs/readings'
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
import { removedAccess } from './removed-access'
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
  let managerId: string
  let partyId: string
  const tables = new Map<TableNumber, `tb_${string}`>()
  const codes = new Map<TableNumber, string>()
  let beforeCall: (method: string, args: unknown[]) => void | Promise<void> = () => {}
  const queue: JobQueue = {
    async send() {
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
    await provisionTenant(pool, { tenantId, name: 'Close club' })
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

    const integrationId = (await createIntegration(pool, tenantId, { kind: 'sim', host })).id
    const venue = await provisionVenue(pool, tenantId, {
      name: 'Demo Bar',
      slug: testSlug('closeempty'),
    })
    await upsertBarsyVenues(pool, tenantId, integrationId, [{ bid: 1, name: 'Demo Bar' }])
    expect((await mapBarsyVenue(pool, tenantId, integrationId, 1, venue.id)).ok).toBe(true)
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

  function read(number: TableNumber) {
    simClock.advance(1100)
    clock = new Date(clock.getTime() + TABLE_READ_MIN_GAP_MS + 1)
    return readTableOf(
      { pool, log, now: () => clock },
      { tenantId, venueId: demo.venueId, tableId: tableId(number) },
      {
        sim: policy,
        billIdKey: KEY,
        budgets: simBudgets(simClock),
        readingBudgets: new ReadingBudgets(),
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
  const everyTableRows = () => NUMBERS.map((number) => rowsOn(POS_TABLES[number]))
  const paymentTablesEmpty = () => PAYMENT_TABLES.every((table) => rowsOn(table).length === 0)
  const fault = (...rules: FaultRule[]) => sim.host.engine.faults.add(...rules)
  const sum = (lines: readonly Line[]) => lines.reduce((total, line) => total + line.amountMinor, 0)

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
