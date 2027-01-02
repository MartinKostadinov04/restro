// One payment over several tables of a linked group (#542, D160 §2) on Postgres through the
// worker's real code, against a real simulator server over HTTP and the simulated card provider.
// A party is seated on tables 1 to 4, one linked group; the paying phone is at table 2. "The whole
// bill" moves every member table's lines onto one payment table of table 2's bar, under each
// table's own turn, and closes it once: one close, one capture. A pick mixing tables pays those
// lines alone. Two phones paying one line at once: one holds it, the other is told it is being
// paid. A move the POS refuses after some tables' lines moved, a failed last check, and "No
// receipt" after a close the POS did not confirm each put every line back on its own table. A
// member table whose bill did not read well holds back its lines and the whole bill. At a POS that
// splits a bill off instead of moving lines, each table pays its own. Only the simulator is ever
// called (rule 7).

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
  setFloorSource,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { DEFAULT_ROLE_PERMISSIONS } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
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
import { removedAccess } from './removed-access'
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'

allowSlowSetup()

const KEY = 'group-pay-test-key-'.padEnd(48, 'x')
/** Demo Bar's tables 1 to 4 on the simulator, all of the main hall's bar. */
const NUMBERS = ['1', '2', '3', '4'] as const
type TableNumber = (typeof NUMBERS)[number]
const POS_TABLES: Record<TableNumber, string> = {
  '1': '30001',
  '2': '30002',
  '3': '30003',
  '4': '30004',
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

describe.skipIf(!hasDatabase)("one payment over a linked group's tables", () => {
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
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-group-pay-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Group pay club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Group pay club', $2)`,
      [tenantId, `grouppay-${newId('tn').slice(3, 11)}`],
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
      slug: testSlug('grouppay'),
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

    // A manager, who answers a close the POS did not confirm.
    managerId = `group-manager-${randomUUID()}`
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

    // A floor plan with a spot on each table, and a party booked on all four and marked present:
    // its tables open, and they are one linked group.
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
    partyId = (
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
  })

  afterAll(async () => {
    await sim?.close()
    await pool?.end()
    await db?.drop()
  })

  beforeEach(() => reset())

  /**
   * A fresh till with a sent order on each member table, nothing in flight, every table read, and the
   * party seated again on its four tables in fresh sittings (a whole bill paid ends them all).
   * Earlier tests' payments are over, their payment tables free.
   */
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
    // The party holds its spots in these sittings (a hold taken at or after the sitting opened).
    await query(`update restro.reservations set status = 'seated' where id = $1`, [partyId])
    await query(
      `update restro.reservation_spots set released_at = null, updated_at = clock_timestamp()
       where reservation_id = $1`,
      [partyId],
    )
    const waiter = sim.host.engine.waiter
    waiter.addRound(POS_TABLES['1'], [{ article: '2001' }, { article: '2002' }])
    waiter.addRound(POS_TABLES['2'], [{ article: '2002', quantity: '2' }])
    waiter.addRound(POS_TABLES['3'], [{ article: '2001' }, { article: '2002' }])
    waiter.addRound(POS_TABLES['4'], [
      { article: '2001' },
      { article: '2001' },
      { article: '2002' },
      { article: '2002' },
    ])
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

  it("pays the whole group's bill from table 2: one payment table, one close, one capture", async () => {
    const group = (await stateAt('2')).group
    expect(group?.paysAcross).toBe(true)
    expect(group?.tables).toHaveLength(4)
    const all = await everyLine()
    const before = everyTableRows()
    const id = await held('2', all, true)
    // Each covered table shows the payment's lines as being paid.
    for (const number of NUMBERS) {
      expect((await linesOf(number)).every((line) => line.beingPaid)).toBe(true)
    }

    const row = await drive(id)
    expect(row).toMatchObject({
      state: 'captured',
      settled: true,
      payment_table_id: null,
      captured_minor: String(sum(all)),
    })
    // Each source table's lines moved under its own call; the bill was closed once.
    expect(calls('moveRows')).toBe(4)
    expect(calls('closeBill')).toBe(1)
    expect((await steps(id)).filter((step) => step === 'isolateLines:done')).toHaveLength(4)
    expect((await steps(id)).filter((step) => step === 'payAndClose:attempting')).toHaveLength(1)
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'captured', capturedMinor: sum(all) }),
    ])
    expect(before.every((rows) => rows.length > 0)).toBe(true)
    expect(everyTableRows()).toEqual([[], [], [], []])
    expect(paymentTablesEmpty()).toBe(true)
    // The lines show as paid on their own tables, until a reading finds each table empty and ends
    // its sitting.
    const after = (await stateAt('2')).group
    expect(after?.tables.every((table) => table.paidLines.length > 0)).toBe(true)
    for (const number of NUMBERS) {
      expect(await read(number)).toMatchObject({ complete: true, ended: true })
    }
  })

  it("pays table 3's lines with single lines of tables 1 and 4 together, and leaves the rest", async () => {
    const one = await linesOf('1')
    const three = await linesOf('3')
    const four = await linesOf('4')
    const picked = [...three, one[0] as Line, four[2] as Line]
    const id = await held('3', picked)
    const row = await drive(id)
    expect(row).toMatchObject({ state: 'captured', captured_minor: String(sum(picked)) })
    expect(calls('moveRows')).toBe(3)
    expect(calls('closeBill')).toBe(1)
    expect(rowsOn(POS_TABLES['3'])).toEqual([])
    expect(rowsOn(POS_TABLES['1'])).toHaveLength(1)
    expect(rowsOn(POS_TABLES['4'])).toHaveLength(3)
    expect(rowsOn(POS_TABLES['2'])).toEqual(['2002'])
    expect(paymentTablesEmpty()).toBe(true)
  })

  it('two phones paying one line at once: one holds it, the other is told it is being paid', async () => {
    const line = (await linesOf('1'))[0] as Line
    const answers = await Promise.all([payStart('2', [line]), payStart('3', [line])])
    const accepted = answers.filter((a) => a.ok && a.result.status === 'accepted')
    const refused = answers.filter((a) => a.ok && a.result.status === 'rejected')
    expect(accepted).toHaveLength(1)
    expect(refused).toHaveLength(1)
    expect(refused[0]?.ok === true && refused[0].result.status === 'rejected').toBe(true)
    if (refused[0]?.ok && refused[0].result.status === 'rejected') {
      expect(refused[0].result.code).toBe('being_paid')
    }
    // And a pick over the whole group from table 4 meets the same line: refused too.
    expect(await payStart('4', await everyLine(), true)).toMatchObject({
      result: { status: 'rejected', code: 'being_paid' },
    })
  })

  it('a move the POS refuses after other tables moved: every line goes back to its own table', async () => {
    const before = everyTableRows()
    const all = await everyLine()
    const id = await held('2', all, true)
    // The first two tables' lines move; the till refuses the third table's move.
    fault({ on: 'moveRows', from: 3, fault: { kind: 'refuse', code: 'bill_locked' } })
    const row = await drive(id)
    expect(row).toMatchObject({ state: 'released', settled: true, payment_table_id: null })
    expect(await steps(id)).not.toContain('payAndClose:attempting')
    expect(everyTableRows()).toEqual(before)
    expect(paymentTablesEmpty()).toBe(true)
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
  })

  it('items of two tables left on the payment table (#1290): free only once both are back', async () => {
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    const till = sim.host.engine
    const openRows = (tables: readonly string[]) =>
      till.state.bills
        .filter((bill) => tables.includes(bill.table) && bill.state === 'open')
        .flatMap((bill) => bill.rows.map((row) => ({ bill: bill.id, row: row.id })))
    const ofTable3 = openRows([POS_TABLES['3']]).map((one) => one.row)
    const id = await held('3', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
    // The worker dies once both tables' items are on the payment table.
    let moves = 0
    const dying = {
      ...env(),
      onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
        if (step === 'isolateLines' && outcome === 'done') moves += 1
        if (moves === 2) throw new Error('killed')
      },
    }
    await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
    expect(openRows(PAYMENT_TABLES)).toHaveLength(2)

    try {
      await access.remove(accountRef)
      fault({ on: 'moveRows', times: 100, fault: { kind: 'refuse', code: 'bill_locked' } })
      // Refused for the whole read-back window.
      for (let run = 0; run < 40; run += 1) {
        await drive(id, 1)
        if ((await stored(id))?.state === 'not_charged') break
        await pass(id, BETWEEN_RUNS_MS)
      }
      till.faults.clear()
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      const back = async () =>
        (
          await query<{ back: boolean; open: boolean[]; checked: string[] }>(
            `select p.lines_back_at is not null as back,
                    (select array_agg(l.open) from restro.payment_lines l
                      where l.payment_id = p.id) as open,
                    (select array_agg(e.reason order by e.seq) from restro.log_entries e
                      where e.payment_id = p.id and e.kind = 'payment.lines_checked') as checked
               from restro.payments p where p.id = $1`,
            [id],
          )
        )[0]
      const moveBack = (table: TableNumber, own: boolean, from: readonly string[]) => {
        for (const one of openRows(from)) {
          if (ofTable3.includes(one.row) !== own) continue
          till.waiter.moveLines(one.bill, [{ row: one.row }], POS_TABLES[table])
        }
      }

      // Table 4's line leaves the payment table too, for a table of nobody's.
      moveBack('3', true, PAYMENT_TABLES)
      moveBack('2', false, PAYMENT_TABLES)
      expect(openRows(PAYMENT_TABLES)).toEqual([])
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await back()).toEqual({ back: false, open: [true, true], checked: ['not_found'] })

      moveBack('4', false, [POS_TABLES['2']])
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await back()).toEqual({
        back: true,
        open: [false, false],
        checked: ['not_found', 'back'],
      })
    } finally {
      till.faults.clear()
      accountRef = await access.reconnect()
    }
  })

  describe('the POS answers "busy" before the charge, over two tables (#1521)', () => {
    afterEach(() => sim.host.engine.faults.clear())
    const BUSY = { kind: 'refuse', code: 'busy' } as const
    /** What is left of the payment's wait, on the clock its runs read. */
    const waits = (id: string, ms: number) =>
      query('update restro.payments set queue_ends_at = $2 where id = $1', [
        id,
        new Date(clock.getTime() + ms),
      ])
    const moves = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('isolateLines'))
    /** One line of table 3 and one of table 4; the move numbered `from` is answered "busy". */
    async function busyAt(from: number, times: number) {
      const id = await held('3', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      await waits(id, 60_000)
      fault({ on: 'moveRows', from, times, fault: BUSY })
      return id
    }
    /** One run that leaves the payment waiting. */
    async function waiting(id: string) {
      await pass(id, 2_000)
      await preparePayment(env(), target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'queued', captured_minor: null })
    }

    /** Ordering paused at the payment's own table. */
    const pauseOrdering = (pauseId: string, id: string) =>
      query(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started,
            details, source, actor, job_id)
         select $1, $2, $3, current_date, 'table', p.table_id, 'order_unconfirmed', true,
                '{}'::jsonb, 'restro', 'system', 'test-seed'
           from restro.payments p where p.id = $4`,
        [pauseId, tenantId, demo.venueId, id],
      )

    it('on the second of two moves, then yes: the first table’s lines are not moved again', async () => {
      const id = await busyAt(2, 1)
      await waiting(id)
      expect(await moves(id)).toEqual([
        'isolateLines:attempting',
        'isolateLines:done',
        'isolateLines:attempting',
        'isolateLines:refused',
      ])
      expect(await drive(id)).toMatchObject({ state: 'captured' })
      expect(await moves(id)).toHaveLength(6)
      expect((await moves(id)).filter((step) => step === 'isolateLines:done')).toHaveLength(2)
      expect(calls('moveRows')).toBe(3)
      expect(paymentTablesEmpty()).toBe(true)
    })

    it('on the second of two moves until the wait is used up: the first goes back, no charge', async () => {
      const before = everyTableRows()
      const id = await busyAt(2, Number.POSITIVE_INFINITY)
      await waiting(id)
      await waiting(id)
      expect(calls('moveRows')).toBe(3)
      sim.host.engine.faults.clear()
      await waits(id, -1)
      expect(await drive(id)).toMatchObject({ state: 'released', captured_minor: null })
      expect(everyTableRows()).toEqual(before)
      expect(paymentTablesEmpty()).toBe(true)
      // Table 3's move and its undo: table 4's was not asked for again.
      expect((await steps(id)).filter((step) => step === 'isolateLines:attempting')).toHaveLength(3)
      expect(await steps(id)).not.toContain('capture:attempting')
    })

    it('on the second of two moves, the account then removed: nothing more is asked', async () => {
      const before = everyTableRows()
      const access = removedAccess({
        pool: () => pool,
        query,
        engine,
        providerKind: SIM_PAY_KIND,
        venue: () => ({ tenantId, venueId: demo.venueId }),
      })
      const id = await busyAt(2, 1)
      await waiting(id)
      await access.remove(accountRef)
      try {
        await drive(id)
        expect((await steps(id)).filter((one) => one === 'isolateLines:attempting')).toHaveLength(2)
        expect(await stored(id)).toMatchObject({
          state: 'not_charged',
          reason: 'access_removed',
          captured_minor: null,
        })
        expect(everyTableRows()).toEqual(before)
        // The Log's line of the undo names the removal as its cause, never a check that failed alone.
        expect(
          await query(
            `select reason, details->>'cause' as cause, details->>'why' as why
               from restro.log_entries
              where payment_id = $1 and kind = 'payment.state' and reason = 'check_failed'
                and to_state = 'isolated'`,
            [id],
          ),
        ).toEqual([{ reason: 'check_failed', cause: 'access_removed', why: null }])
      } finally {
        accountRef = await access.reconnect()
      }
    })

    describe('on the second of two moves, then stopped: the first goes back, as the stop says', () => {
      const { stop, pausePaying, liftPaying } = captureStops({
        pool: () => pool,
        venue: () => ({ tenantId, venueId: demo.venueId }),
        ownerUrl: () => db.ownerUrl,
      })
      /** Nothing more was asked, every line is back, and the hold was let go for `reason`. */
      async function firstGoesBack(reason: string, act: (id: string) => Promise<unknown>) {
        const before = everyTableRows()
        const id = await busyAt(2, 1)
        await waiting(id)
        await act(id)
        expect(await drive(id)).toMatchObject({ state: 'released', captured_minor: null })
        expect(await stored(id)).toMatchObject({ reason })
        expect((await moves(id)).filter((one) => one === 'isolateLines:attempting')).toHaveLength(2)
        expect(await steps(id)).not.toContain('capture:attempting')
        expect(everyTableRows()).toEqual(before)
        expect(paymentTablesEmpty()).toBe(true)
        return id
      }
      /** Whether a manager was told, and with which words' reason. */
      const told = (id: string) =>
        query<{ kind: string; reason: string | null }>(
          `select kind, details->>'reason' as reason from restro.alerts where subject_id = $1`,
          [id],
        )
      const pausesLogged = (id: string) =>
        query<{ to: string; by: string | null; pause: string | null }>(
          `select to_state as to, details->>'pausedBy' as by, details->>'pauseId' as pause
             from restro.log_entries
            where payment_id = $1 and kind = 'payment.state'
              and to_state in ('isolated', 'cancelling', 'released')
                and from_state <> to_state order by seq`,
          [id],
        )

      it('its capture stopped', async () => {
        const id = await firstGoesBack('paying_paused', (one) => stop(one))
        expect(await told(id)).toEqual([{ kind: 'payment_check_failed', reason: null }])
      })

      it('paying paused for the venue', async () => {
        try {
          await firstGoesBack('paying_paused', () => pausePaying())
        } finally {
          await liftPaying()
        }
      })

      it('the provider refusing Restro’s access', async () => {
        const id = await firstGoesBack('access_refused', async (one) => {
          await stop(one)
          await query(
            `update restro.payment_steps set answer = 'access_refused'
              where payment_id = $1 and step = 'stopCapture'`,
            [one],
          )
        })
        expect(await told(id)).toEqual([{ kind: 'payment_check_failed', reason: 'access_refused' }])
      })

      it('ordering still paused when the wait is used up', async () => {
        const pauseId = newId('pa')
        try {
          const id = await firstGoesBack('paying_paused', async (one) => {
            await pauseOrdering(pauseId, one)
            await waits(one, -1)
          })
          const logged = { by: 'ordering', pause: pauseId }
          expect(await pausesLogged(id)).toEqual([
            { to: 'isolated', ...logged },
            { to: 'cancelling', ...logged },
            { to: 'released', ...logged },
          ])
          expect(await told(id)).toEqual([])
        } finally {
          await query('update restro.pauses set lifted_at = now() where id = $1', [pauseId])
        }
      })
    })

    it('a group payment of two cards, ordering paused until the wait is used up: both let go', async () => {
      // A till that closes one bill with several card payments.
      await reset({ severalPaymentsPerClose: true })
      await readFloor()
      const pauseId = newId('pa')
      try {
        const before = everyTableRows()
        const picked = [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line]
        const act = async (command: Record<string, unknown> & { type: string }) => {
          const answer = await guestAct(pool, {
            code: codes.get('3') as string,
            command: { actionId: randomUUID(), ...command },
            ageMs: 10,
            view: 'bill',
            phone: randomUUID(),
            limiter: LOOSE,
            check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
            humanCheck: async () => 'passed',
          })
          if (!answer.ok || answer.result.status !== 'accepted') {
            throw new Error(`${command.type} was refused: ${JSON.stringify(answer)}`)
          }
          return answer.result.subjectId as string
        }
        const id = await act({
          type: 'share.start',
          pick: {
            kind: 'lines',
            lines: picked.map((l) => ({ lineId: l.id, quantity: l.quantity })),
          },
          seen: picked.map((l) => ({
            lineId: l.id,
            quantity: l.quantity,
            amountMinor: l.amountMinor,
          })),
        })
        await preparePayment(env(), target(id), deps())
        const cards = () =>
          query<{ state: string; ref: string | null }>(
            `select state, provider_payment_ref as ref from restro.payment_holds
              where payment_id = $1 order by created_at`,
            [id],
          )
        for (const part of [{ kind: 'amount', minor: 500 }, { kind: 'rest' }]) {
          await act({ type: 'share.hold', paymentId: id, part, tipMinor: null, tipPercent: null })
          // The time to gather, on the clock its runs read: earlier tests moved it on.
          await query('update restro.payments set gathering_ends_at = $2 where id = $1', [
            id,
            new Date(clock.getTime() + 600_000),
          ])
          await preparePayment(env(), target(id), deps())
          engine.guest.pay(providerRef((await cards()).at(-1)?.ref ?? ''))
          await checkPayment(env(), target(id), deps())
        }
        expect((await cards()).map((card) => card.state)).toEqual(['held', 'held'])

        await waits(id, 60_000)
        fault({ on: 'moveRows', from: 2, times: Number.POSITIVE_INFINITY, fault: BUSY })
        await waiting(id)
        await pauseOrdering(pauseId, id)
        await waiting(id)
        // Table 3's line moved, table 4's was refused; the pause asks for nothing more.
        expect(calls('moveRows')).toBe(2)
        sim.host.engine.faults.clear()
        await waits(id, -1)
        expect(await drive(id)).toMatchObject({
          state: 'released',
          reason: 'paying_paused',
          captured_minor: null,
        })
        expect((await cards()).map((card) => card.state)).toEqual(['released', 'released'])
        expect(await steps(id)).not.toContain('capture:attempting')
        expect(calls('closeBill')).toBe(0)
        expect(everyTableRows()).toEqual(before)
        expect(paymentTablesEmpty()).toBe(true)
      } finally {
        await query('update restro.pauses set lifted_at = now() where id = $1', [pauseId])
        await reset()
        await readFloor()
      }
    })

    it('on a move sent again after no answer, then yes: each table’s lines moved once', async () => {
      const id = await held('3', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      await waits(id, 60_000)
      fault({ on: 'moveRows', fault: { kind: 'hang' } })
      fault({ on: 'moveRows', from: 2, fault: BUSY })
      await waiting(id)
      expect(await moves(id)).toEqual(['isolateLines:attempting', 'isolateLines:unknown'])
      await pass(id, 61_000)
      await waiting(id)
      expect((await moves(id)).slice(2)).toEqual([
        'isolateLines:attempting',
        'isolateLines:refused',
      ])
      expect(await drive(id)).toMatchObject({ state: 'captured' })
      expect((await moves(id)).filter((step) => step === 'isolateLines:done')).toHaveLength(2)
      expect(calls('moveRows')).toBe(4)
      expect(paymentTablesEmpty()).toBe(true)
    })
  })

  describe('a cancel over two tables frees only what it saw back (#1429)', () => {
    const access = removedAccess({
      pool: () => pool,
      query,
      engine,
      providerKind: SIM_PAY_KIND,
      venue: () => ({ tenantId, venueId: demo.venueId }),
    })
    /** A table no line of the payment came from. */
    const ELSEWHERE = POS_TABLES['2']
    const openRows = (tables: readonly string[]) =>
      sim.host.engine.state.bills
        .filter((bill) => tables.includes(bill.table) && bill.state === 'open')
        .flatMap((bill) => bill.rows.map((row) => ({ bill: bill.id, row: row.id })))
    const undone = async (id: string, outcome: string) =>
      (await steps(id)).filter((one) => one === `undoIsolate:${outcome}`).length

    afterEach(async () => {
      sim.host.engine.faults.clear()
      if (cut) accountRef = await access.reconnect()
      cut = false
    })
    let cut = false
    async function removed() {
      cut = true
      await access.remove(accountRef)
    }

    /** Table 3's first line and table 4's, both on the payment table when the worker dies. */
    async function onPaymentTable() {
      const id = await held('3', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      const at = (table: TableNumber) => openRows([POS_TABLES[table]]).map((one) => one.row)
      const all = [...at('3'), ...at('4')]
      const ofTable3 = at('3')
      await diesAfter(id, 'isolateLines', 2)
      await pass(id, BETWEEN_RUNS_MS)
      const gone = all.filter((row) => ![...at('3'), ...at('4')].includes(row))
      const own = {
        '3': gone.filter((row) => ofTable3.includes(row)),
        '4': gone.filter((row) => !ofTable3.includes(row)),
      }
      expect([own['3'].length, own['4'].length]).toEqual([1, 1])
      /** A waiter moves the payment's line of one table to another POS table. */
      const move = (table: '3' | '4', to: string) => {
        const every = [...PAYMENT_TABLES, ...Object.values(POS_TABLES)]
        const one = openRows(every).find((row) => own[table].includes(row.row))
        if (one === undefined) throw new Error('the line is nowhere')
        sim.host.engine.waiter.moveLines(one.bill, [{ row: one.row }], to)
      }
      return { id, move }
    }

    /** The worker dies once `step` was answered `times` times. */
    async function diesAfter(id: string, name: string, times: number, answer = 'done') {
      let seen = 0
      const dying = {
        ...env(),
        onStep: async ({ step, outcome }: { step: string; outcome: string }) => {
          if (step === name && outcome === answer) seen += 1
          if (seen === times) throw new Error('killed')
        },
      }
      await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('killed')
    }

    const back = async (id: string) =>
      (
        await query<{ back: boolean; open: boolean[]; stranded: boolean }>(
          `select p.lines_back_at is not null as back,
                  (select array_agg(l.open) from restro.payment_lines l
                    where l.payment_id = p.id) as open,
                  exists (select 1 from restro.alerts a
                    where a.subject_id = p.id and a.kind = 'payment_stranded'
                      and a.done_at is null) as stranded
             from restro.payments p where p.id = $1`,
          [id],
        )
      )[0]
    const LOCKED = { back: false, open: [true, true], stranded: true }
    const FREE = { back: true, open: [false, false], stranded: false }

    it.each([
      ['another bill on the payment table', true],
      ['the payment table empty', false],
    ] as const)(
      'its bill gone before any move back, %s: locked, the team told',
      async (_, beside) => {
        const { id, move } = await onPaymentTable()
        const table = PAYMENT_TABLES.find((one) => rowsOn(one).length > 0) ?? ''
        move('3', ELSEWHERE)
        move('4', ELSEWHERE)
        if (beside) sim.host.engine.waiter.addRound(table, [{ article: '2003' }])
        await removed()
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({ state: 'not_charged' })
        expect(await steps(id)).not.toContain('undoIsolate:attempting')
        expect(await back(id)).toEqual(LOCKED)
      },
    )

    it('one table’s line moved back, the other’s refused and then gone: locked until it is back', async () => {
      const { id, move } = await onPaymentTable()
      await removed()
      // Table 4's line goes back first; the till refuses table 3's.
      fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
      await drive(id, 1)
      expect(await undone(id, 'done')).toBe(1)
      expect(await undone(id, 'refused')).toBe(1)
      move('3', ELSEWHERE)
      expect(paymentTablesEmpty()).toBe(true)
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(LOCKED)
      move('3', POS_TABLES['3'])
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await back(id)).toEqual(FREE)
    })

    it('one table’s line moved back by an earlier run and then moved on: this run’s move proves only its own', async () => {
      const { id, move } = await onPaymentTable()
      await removed()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
      await drive(id, 1)
      expect(await undone(id, 'done')).toBe(1)
      move('4', ELSEWHERE)
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await undone(id, 'done')).toBe(2)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(LOCKED)
      move('4', POS_TABLES['4'])
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await back(id)).toEqual(FREE)
    })

    it('one table’s line gone before the move back, the other’s moved back: locked, the team told (#1442)', async () => {
      const { id, move } = await onPaymentTable()
      move('3', ELSEWHERE)
      await removed()
      await drive(id, 3)
      expect(await undone(id, 'done')).toBe(1)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(LOCKED)
    })

    it('one table’s line already back on its table, the other’s moved back: free, no alert (#1442)', async () => {
      const { id, move } = await onPaymentTable()
      await removed()
      // The till refuses the first move back; a waiter then moves table 3's line back by hand.
      fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
      await drive(id, 1)
      expect(await undone(id, 'refused')).toBe(1)
      move('3', POS_TABLES['3'])
      await pass(id, BETWEEN_RUNS_MS)
      const seen: string[] = []
      beforeCall = (method, args) => {
        const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
        if (method === 'undoIsolate') seen.push(method)
        if (method === 'readTable') seen.push(PAYMENT_TABLES.includes(table) ? 'payment' : 'guests')
      }
      await drive(id, 1)
      expect(await undone(id, 'done')).toBe(1)
      // Each of the two guests' tables was looked at, once.
      expect(seen.slice(seen.lastIndexOf('undoIsolate') + 1).slice(0, 2)).toEqual([
        'guests',
        'guests',
      ])
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(FREE)
    })

    it('the worker stopped right after both moves back landed: free at the next run, no alert', async () => {
      const { id } = await onPaymentTable()
      await removed()
      await diesAfter(id, 'undoIsolate', 2)
      expect(paymentTablesEmpty()).toBe(true)
      await drive(id, 1)
      expect(await stored(id)).toMatchObject({ state: 'not_charged', payment_table_id: null })
      expect(await back(id)).toEqual(FREE)
    })

    it('the last table’s move back closed under it: not proven, locked', async () => {
      const { id } = await onPaymentTable()
      await removed()
      fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_closed' } })
      await drive(id, 3)
      expect(await undone(id, 'refused')).toBe(1)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(LOCKED)
    })

    it('an ordinary cancel in one run: no reading of the guests’ tables after the last move back', async () => {
      const id = await held('3', [...(await linesOf('3')), ...(await linesOf('4'))])
      let slipped = false
      const seen: string[] = []
      beforeCall = (method, args) => {
        if (method === 'readIsolated' && !slipped) {
          slipped = true
          const isolated = args[1] as { table: { pos: string } }
          sim.host.engine.waiter.addRound(isolated.table.pos, [{ article: '2003' }])
        }
        const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
        if (method === 'undoIsolate') seen.push(method)
        if (method === 'readTable') seen.push(PAYMENT_TABLES.includes(table) ? 'payment' : 'guests')
      }
      expect(await drive(id)).toMatchObject({ state: 'released', reason: 'check_failed' })
      expect(await undone(id, 'done')).toBe(2)
      expect(seen.slice(seen.lastIndexOf('undoIsolate') + 1)).not.toContain('guests')
      expect((await back(id))?.stranded).toBe(false)
    })

    it('one table moved, its bill taken elsewhere, the other table refused: stranded, the team told', async () => {
      const id = await held('3', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
      let taken = false
      beforeCall = (method) => {
        const [there] = openRows(PAYMENT_TABLES)
        if (method !== 'readTable' || taken || there === undefined) return
        taken = true
        sim.host.engine.waiter.moveLines(there.bill, [{ row: there.row }], ELSEWHERE)
      }
      const row = await drive(id)
      expect(taken).toBe(true)
      expect((await steps(id)).filter((one) => one.startsWith('isolateLines:'))).toEqual([
        'isolateLines:attempting',
        'isolateLines:done',
        'isolateLines:attempting',
        'isolateLines:refused',
      ])
      expect(row).toMatchObject({ state: 'stranded' })
      expect((await back(id))?.stranded).toBe(true)
    })

    /** Table 3's first line and table 4's, their first move sent with no answer to it. */
    async function movedWithNoAnswer(kind: 'landsLate' | 'hang') {
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', fault: { kind } })
      await drive(id, 1)
      expect(await steps(id)).toEqual(
        expect.arrayContaining(['isolateLines:attempting', 'isolateLines:unknown']),
      )
      expect(paymentTablesEmpty()).toBe(true)
      await pass(id, sim.host.engine.switches.lateLandingMs + 1_000)
      sim.host.engine.settle()
      expect(paymentTablesEmpty()).toBe(kind === 'hang')
      return id
    }
    const takenElsewhere = () => {
      for (const one of openRows(PAYMENT_TABLES))
        sim.host.engine.waiter.moveLines(one.bill, [{ row: one.row }], ELSEWHERE)
    }
    const waitersBills = () => {
      for (const table of PAYMENT_TABLES)
        sim.host.engine.waiter.addRound(table, [{ article: '2003' }])
    }

    it.each([
      ['the account removed', true, false],
      ['the account removed, another bill there', true, true],
      ['an ordinary cancel', false, false],
      ['an ordinary cancel, another bill there', false, true],
    ] as const)(
      'its first move landed late with no answer, its bill then on a third table, %s: the team told',
      async (_, cutOff, beside) => {
        const id = await movedWithNoAnswer('landsLate')
        takenElsewhere()
        if (beside) waitersBills()
        if (cutOff) await removed()
        await drive(id)
        expect(calls('moveRows')).toBe(1)
        expect(await stored(id)).toMatchObject({ state: cutOff ? 'not_charged' : 'stranded' })
        if (cutOff) expect(await back(id)).toEqual(LOCKED)
        else expect((await back(id))?.stranded).toBe(true)
      },
    )

    it('its first move still without an answer when a waiter’s bill comes to the payment table: waited for, then moved back (#1452)', async () => {
      const before = everyTableRows()
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', fault: { kind: 'landsLate' } })
      await drive(id, 1)
      expect(await steps(id)).toContain('isolateLines:unknown')
      expect(paymentTablesEmpty()).toBe(true)
      waitersBills()
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 1)
      // It may still land: nothing is said yet, and nothing is sent again.
      expect(await stored(id)).toMatchObject({ state: 'queued' })
      expect(calls('moveRows')).toBe(1)
      await pass(id, sim.host.engine.switches.lateLandingMs + 1_000)
      sim.host.engine.settle()
      await drive(id)
      expect((await steps(id)).filter((one) => one === 'isolateLines:attempting')).toHaveLength(1)
      expect(await undone(id, 'done')).toBe(1)
      expect(await stored(id)).toMatchObject({ state: 'released' })
      // This POS puts the late item on the waiter's own bill, which goes back whole to its table:
      // the first of the two by table id.
      const withTheirs = (number: TableNumber) =>
        before.map((rows, index) => (NUMBERS[index] === number ? [...rows, '2003'].sort() : rows))
      expect([withTheirs('3'), withTheirs('4')]).toContainEqual(everyTableRows())
      expect((await back(id))?.stranded).toBe(false)
    })

    /** The late moves land at the POS, with hardly any time gone by for the worker. */
    const landNow = () => {
      simClock.advance(sim.host.engine.switches.lateLandingMs + 1_000)
      sim.host.engine.settle()
    }
    /** Another bill, a waiter's, beside the payment's own on its payment table. */
    const billBeside = () => {
      const { bills } = sim.host.engine.state
      const own = bills.find((bill) => PAYMENT_TABLES.includes(bill.table) && bill.state === 'open')
      const row = own?.rows[0]
      if (own === undefined || row === undefined) throw new Error('nothing was moved')
      bills.push({
        ...own,
        id: 'waiters-bill',
        rows: [{ ...row, id: 'waiters-row', article: '2003', amountMinor: 777 }],
      })
    }
    /** The first table's move landed, the second's has no answer yet, a waiter's bill beside them. */
    async function secondMovePending(alike: boolean) {
      const ofTable4 = await linesOf('4')
      const first = (await linesOf('3'))[0] as Line
      const second = ofTable4.find(
        (line) => (line.amountMinor === first.amountMinor) === alike,
      ) as Line
      const id = await held('2', [first, second])
      fault({ on: 'moveRows', times: 2, fault: { kind: 'landsLate' } })
      await drive(id, 1)
      landNow()
      await drive(id, 1)
      expect((await steps(id)).filter((one) => one === 'isolateLines:unknown')).toHaveLength(2)
      expect(openRows(PAYMENT_TABLES)).toHaveLength(1)
      billBeside()
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 1)
      // The second may still land: nothing is said yet, and nothing is sent again.
      expect(await stored(id)).toMatchObject({ state: 'queued' })
      expect(calls('moveRows')).toBe(2)
      return id
    }

    it.each([
      ['two different items', false],
      ['two like items', true],
    ] as const)(
      'its first move landed, its second still without an answer, a waiter’s bill beside them, %s: waited for, then moved back (#1452)',
      async (_, alike) => {
        const before = everyTableRows()
        const id = await secondMovePending(alike)
        landNow()
        expect(openRows(PAYMENT_TABLES)).toHaveLength(3)
        await drive(id)
        expect(await stored(id)).toMatchObject({ state: 'released' })
        expect(everyTableRows()).toEqual(before)
        expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(['2003'])
        expect((await steps(id)).filter((one) => one === 'isolateLines:attempting')).toHaveLength(2)
        expect((await back(id))?.stranded).toBe(false)
      },
    )

    it('the same, and the second never lands: the wait ends with the read-back window (#1452)', async () => {
      const before = everyTableRows()
      const id = await secondMovePending(false)
      await pass(id, TIMINGS.readBackWindowMs)
      await drive(id, 1)
      expect(await stored(id)).toMatchObject({ state: 'released' })
      expect(everyTableRows()).toEqual(before)
      expect((await back(id))?.stranded).toBe(false)
    })

    it('its first move landed with no answer, a waiter’s bill beside it: not waited for (#1452)', async () => {
      const before = everyTableRows()
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', fault: { kind: 'landsLate' } })
      await drive(id, 1)
      landNow()
      billBeside()
      await drive(id, 1)
      expect(await stored(id)).toMatchObject({ state: 'released' })
      expect(everyTableRows()).toEqual(before)
      expect((await back(id))?.stranded).toBe(false)
    })

    it('its bill taken elsewhere after a failed last check, a waiter’s with one like line in its place: it stays, the team told (#1452)', async () => {
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      let there: { table: string; articles: string[] } | null = null
      let failed = false
      beforeCall = (method, args) => {
        if (method === 'readIsolated' && !failed) {
          failed = true
          const isolated = args[1] as { table: { pos: string } }
          sim.host.engine.waiter.addRound(isolated.table.pos, [{ article: '2003' }])
          return
        }
        if (!failed || there !== null) return
        const own = sim.host.engine.state.bills.find(
          (bill) => PAYMENT_TABLES.includes(bill.table) && bill.state === 'open',
        )
        const like = own?.rows[0]
        if (own === undefined || like === undefined) throw new Error('nothing was moved')
        there = { table: own.table, articles: [like.article, '2003'].sort() }
        takenElsewhere()
        sim.host.engine.waiter.addRound(there.table, [
          { article: like.article },
          { article: '2003' },
        ])
      }
      await drive(id)
      expect(PAYMENT_TABLES.flatMap((table) => rowsOn(table))).toEqual(
        (there as { articles: string[] } | null)?.articles,
      )
      expect(await undone(id, 'attempting')).toBe(0)
      expect(await stored(id)).toMatchObject({ state: 'stranded' })
      expect((await back(id))?.stranded).toBe(true)
    })

    it('its move back with no answer yet when a waiter adds an item to its bill: waited for, then released (#1452)', async () => {
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      const paymentRef = providerRef((await stored(id))?.provider_payment_ref ?? '')
      const onTable = () =>
        sim.host.engine.state.bills.find(
          (bill) => PAYMENT_TABLES.includes(bill.table) && bill.state === 'open',
        )
      let done = false
      beforeCall = (method) => {
        if (method !== 'readIsolated' || done) return
        done = true
        // New references at the move, and the hold gone at the provider: the check fails.
        for (const [index, row] of (onTable()?.rows ?? []).entries())
          Object.assign(row, { id: `given-at-the-move-${index}` })
        engine.release({
          accountRef: providerRef(accountRef),
          paymentRef,
          idempotencyKey: `${id}:outside`,
        })
      }
      fault({ on: 'moveRows', from: 3, fault: { kind: 'landsLate' } })
      for (let run = 0; run < 10 && (await undone(id, 'unknown')) === 0; run += 1) {
        await drive(id, 1)
      }
      expect(await undone(id, 'unknown')).toBe(1)
      sim.host.engine.waiter.addRound(onTable()?.table ?? '', [{ article: '2003' }])
      await drive(id, 1)
      expect(await stored(id)).toMatchObject({ state: 'isolated' })
      expect(calls('moveRows')).toBe(3)
      await pass(id, sim.host.engine.switches.lateLandingMs + 1_000)
      sim.host.engine.settle()
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'released' })
      expect((await back(id))?.stranded).toBe(false)
    })

    it('its first move never landed, a waiter’s bill on the payment table: free, no alert about items', async () => {
      const id = await movedWithNoAnswer('hang')
      waitersBills()
      await removed()
      await drive(id)
      expect(calls('moveRows')).toBe(1)
      expect(await stored(id)).toMatchObject({ state: 'not_charged' })
      expect(await back(id)).toEqual(FREE)
    })

    it('its first move never landed, then refused, the items still there: free, no alert about items', async () => {
      const id = await movedWithNoAnswer('hang')
      fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
      expect(await drive(id)).toMatchObject({ state: 'released' })
      expect(await steps(id)).toContain('isolateLines:refused')
      expect((await back(id))?.stranded).toBe(false)
    })

    it('its first move refused plainly: free, with no reading of the guests’ tables after it', async () => {
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
      const seen: string[] = []
      beforeCall = (method, args) => {
        const table = (args[1] as { pos?: string } | undefined)?.pos ?? ''
        if (method === 'isolateLines') seen.push(method)
        if (method === 'readTable') seen.push(PAYMENT_TABLES.includes(table) ? 'payment' : 'guests')
      }
      expect(await drive(id)).toMatchObject({ state: 'released' })
      expect(seen.slice(seen.lastIndexOf('isolateLines') + 1)).not.toContain('guests')
      expect((await back(id))?.stranded).toBe(false)
    })

    it('one table moved with no answer, its bill taken elsewhere, the other refused: the team told', async () => {
      const id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
      fault({ on: 'moveRows', fault: { kind: 'landsThenHangs' } })
      let moves = 0
      beforeCall = (method) => {
        if (method !== 'isolateLines') return
        moves += 1
        if (moves !== 2) return
        takenElsewhere()
        fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
      }
      const row = await drive(id)
      expect((await steps(id)).filter((one) => one.startsWith('isolateLines:'))).toEqual([
        'isolateLines:attempting',
        'isolateLines:unknown',
        'isolateLines:attempting',
        'isolateLines:refused',
      ])
      expect(row).toMatchObject({ state: 'stranded' })
      expect((await back(id))?.stranded).toBe(true)
    })

    it.each([
      ['no answer to it', 'hang'],
      ['the POS said no to it', 'refuse'],
    ] as const)(
      'its first table gone from the floor after a move, %s: ends, free only on a no',
      async (_, said) => {
        const first = [tableId('3'), tableId('4')].sort()[0]
        let id: string
        if (said === 'hang') id = await movedWithNoAnswer('hang')
        else {
          id = await held('2', [(await linesOf('3'))[0] as Line, (await linesOf('4'))[0] as Line])
          fault({ on: 'moveRows', fault: { kind: 'refuse', code: 'bill_locked' } })
          await diesAfter(id, 'isolateLines', 1, 'refused')
        }
        const [place] = await query<{ id: string; state: string }>(
          'select id, state from restro.places where table_id = $1',
          [first],
        )
        await query(`update restro.places set state = 'deleted' where id = $1`, [place?.id])
        try {
          const row = await drive(id, 5)
          expect(calls('moveRows')).toBe(1)
          expect(row).toMatchObject({ state: said === 'hang' ? 'stranded' : 'released' })
          expect((await back(id))?.stranded).toBe(said === 'hang')
        } finally {
          await query('update restro.places set state = $2 where id = $1', [
            place?.id,
            place?.state,
          ])
        }
      },
    )

    it('an ordinary cancel, one table’s move back held up once: all back, and no alert about items', async () => {
      const before = everyTableRows()
      const id = await held('3', [...(await linesOf('3')), ...(await linesOf('4'))])
      let slipped = false
      beforeCall = (method, args) => {
        if (method !== 'readIsolated' || slipped) return
        slipped = true
        const isolated = args[1] as { table: { pos: string } }
        sim.host.engine.waiter.addRound(isolated.table.pos, [{ article: '2003' }])
        fault({ on: 'moveRows', from: 2, fault: { kind: 'refuse', code: 'bill_locked' } })
      }
      const row = await drive(id)
      expect(slipped).toBe(true)
      expect(await undone(id, 'refused')).toBe(1)
      expect(row).toMatchObject({ state: 'released', reason: 'check_failed' })
      expect(everyTableRows()[3]).toEqual(before[3])
      expect(everyTableRows()[2]).toEqual([...(before[2] ?? []), '2003'].sort())
      expect((await back(id))?.stranded).toBe(false)
    })
  })

  it("a waiter's bill like the picked lines on the payment table before any move: nothing moves onto it", async () => {
    const before = everyTableRows()
    // Tables 1 and 3 have the same sent order: a waiter's bill of it matches table 1's lines.
    const picked = [...(await linesOf('1')), ...(await linesOf('3'))]
    const id = await held('3', picked)
    // Once the payment holds its payment table, a waiter rings the same sent order there.
    let rung: string | null = null
    beforeCall = async (method, args) => {
      if (method !== 'readTable' || rung !== null) return
      const table = (args[1] as { pos: string }).pos
      if (!PAYMENT_TABLES.includes(table)) return
      if ((await stored(id))?.payment_table_id == null) return
      rung = table
      sim.host.engine.waiter.addRound(table, [{ article: '2001' }, { article: '2002' }])
    }
    const row = await drive(id, 10)
    expect(rung).not.toBeNull()
    expect(row).toMatchObject({ state: 'released', settled: true })
    // Nothing was moved or closed: the waiter's bill is the waiter's, every table as it was.
    expect(calls('moveRows')).toBe(0)
    expect(calls('closeBill')).toBe(0)
    expect(everyTableRows()).toEqual(before)
    expect(rowsOn(rung as unknown as string)).toEqual(['2001', '2002'])
    expect(engine.paymentsOf(providerRef(accountRef), id as never)).toEqual([
      expect.objectContaining({ status: 'released' }),
    ])
  })

  it('a failed last check: every line goes back to its own table, nothing closed', async () => {
    const before = everyTableRows()
    const id = await held('2', await everyLine(), true)
    // A waiter puts a sent order on the payment's bill on its payment table, after the moves.
    let done = false
    beforeCall = (method, args) => {
      if (method !== 'readIsolated' || done) return
      done = true
      const isolated = args[1] as { table: { pos: string } }
      sim.host.engine.waiter.addRound(isolated.table.pos, [{ article: '2001' }])
    }
    const row = await drive(id)
    expect(row).toMatchObject({ state: 'released', reason: 'check_failed', payment_table_id: null })
    expect(calls('closeBill')).toBe(0)
    // The waiter's sent order goes back with the payment's bill, to the table that is put back last.
    const after = everyTableRows()
    expect(after.slice(0, 1)).toEqual(before.slice(0, 1))
    expect(after.slice(2)).toEqual(before.slice(2))
    expect(after[1]).toEqual([...(before[1] ?? []), '2001'].sort())
    expect(paymentTablesEmpty()).toBe(true)
  })

  it("a covered table that can't be read at the last check: nothing closes for less (rule 6)", async () => {
    const picked = [...(await linesOf('1')), ...(await linesOf('2'))]
    const id = await held('2', picked)
    // At the check, a waiter voids a line on the payment's bill, so the check reads the tables
    // the lines came from; table 1 has lost its POS place meanwhile.
    const [place] = await query<{ id: string; state: string }>(
      'select id, state from restro.places where table_id = $1',
      [tableId('1')],
    )
    let voided = false
    beforeCall = async (method, args) => {
      if (method !== 'readIsolated' || voided) return
      voided = true
      const isolated = args[1] as { ref: { pos: string } }
      const bill = sim.host.engine.state.bills.find((b) => b.id === isolated.ref.pos)
      sim.host.engine.waiter.voidLine(isolated.ref.pos, bill?.rows[0]?.id as string)
      await query(`update restro.places set state = 'deleted' where id = $1`, [place?.id])
    }
    try {
      const row = await drive(id, 6)
      expect(voided).toBe(true)
      // Table 1's lines are not taken as voided: nothing closed, nothing captured.
      expect(calls('closeBill')).toBe(0)
      expect(row?.state).not.toBe('captured')
      expect(row?.captured_minor).toBeNull()
    } finally {
      await query('update restro.places set state = $2 where id = $1', [place?.id, place?.state])
    }
  })

  // D202: the money is taken before the close, so a capture refused puts every line back unpaid.
  it('a capture refused before the close: nothing charged, every line back on its own table', async () => {
    const before = everyTableRows()
    const id = await held('2', await everyLine(), true)
    engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
    const row = await drive(id)
    expect(row).toMatchObject({
      state: 'released',
      reason: 'capture_refused',
      payment_table_id: null,
      captured_minor: null,
    })
    expect(calls('closeBill')).toBe(0)
    expect(everyTableRows()).toEqual(before)
    expect(paymentTablesEmpty()).toBe(true)
  })

  it("a member table that didn't read well holds back its lines and the whole bill", async () => {
    const all = await everyLine()
    const four = await linesOf('4')
    fault({ on: 'read', from: 1, times: Infinity, fault: { kind: 'fail' } })
    expect(await read('4')).toMatchObject({ complete: false })
    sim.host.engine.faults.clear()
    expect((await stateAt('2')).group?.complete).toBe(false)

    expect(await payStart('2', all, true)).toMatchObject({
      result: { status: 'rejected', code: 'table_not_read' },
    })
    expect(await payStart('2', [four[0] as Line])).toMatchObject({
      result: { status: 'rejected', code: 'table_not_read' },
    })
    // A line of a table that read well still pays.
    const one = (await linesOf('1'))[0] as Line
    expect(await payStart('2', [one])).toMatchObject({ result: { status: 'accepted' } })
  })

  it('counts three open payments on each table a payment covers, not on the group', async () => {
    const four = await linesOf('4')
    // Phones at tables 1, 2 and 3 each pay a line of table 4: three payments cover table 4.
    for (const [index, from] of (['1', '2', '3'] as const).entries()) {
      expect(await payStart(from, [four[index] as Line])).toMatchObject({
        result: { status: 'accepted' },
      })
    }
    // A fourth on table 4 waits, from its own phone too.
    expect(await payStart('4', [four[3] as Line])).toMatchObject({
      result: { status: 'rejected', code: 'table_busy' },
    })
    // Table 1 has one payment of its own: another of its lines still pays.
    const one = await linesOf('1')
    expect(await payStart('1', [one[0] as Line])).toMatchObject({
      result: { status: 'accepted' },
    })
  })

  it('at a POS that splits a bill off, each table pays its own', async () => {
    await reset({ billsPerTable: 'several' })
    await readFloor()
    try {
      expect((await stateAt('2')).group?.paysAcross).toBe(false)
      const one = (await linesOf('1'))[0] as Line
      expect(await payStart('2', [one])).toMatchObject({
        result: { status: 'rejected', code: 'bill_changed' },
      })
      const own = await linesOf('2')
      expect(await payStart('2', own)).toMatchObject({ result: { status: 'accepted' } })
    } finally {
      await reset()
      await readFloor()
    }
  })
})
