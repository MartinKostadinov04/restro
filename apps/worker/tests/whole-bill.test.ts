// A payment of a whole bill, paid and closed on the guests' own table (D221, #1465) on Postgres
// through the worker's real code, against a real simulator server over HTTP and the simulated card
// provider. Staff and other guests change the same bill at every step. Only the simulator is ever
// called (rule 7).

import { randomUUID } from 'node:crypto'
import {
  DEFAULT_ORDERING_SETTINGS,
  hashTableCode,
  type IntegrationId,
  JOB_NAMES,
  newId,
  type PayAndCloseRequest,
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
  forgetGuestCodes,
  GUEST_LIMITS,
  type GuestLimit,
  GuestLimiter,
  type GuestLimitName,
  guestAct,
  guestState,
  readLog,
  readPaymentDetail,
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
import { PosTurn, readFloorOf } from '../src/jobs/floor'
import { sendTableOrders } from '../src/jobs/order-send'
import { recoverPayments } from '../src/jobs/payment-recovery'
import { runPaymentRefunds } from '../src/jobs/payment-refunds'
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
import type { serviceConnectorFor } from '../src/service-connectors'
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
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'

allowSlowSetup()

const KEY = 'whole-bill-test-key-'.padEnd(48, 'x')
/** Demo Bar's tables 1 and 2 on the simulator, both of the main hall's bar. */
const NUMBERS = ['1', '2'] as const
type TableNumber = (typeof NUMBERS)[number]
const POS_TABLES: Record<TableNumber, string> = {
  '1': '30001',
  '2': '30002',
}
/** The main hall's payment tables. */
const PAYMENT_TABLES = ['39001', 'pay main 2']
/** Demo Bar's tip item, and its part-payment article (the simulator's). */
const TIP_ITEM = '2999'
const PART_PAYMENT = '1098'
const CALL_MS = 500
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
const BETWEEN_RUNS_MS = 5_000
const SETTLED = ['captured', 'released', 'stranded', 'capture_failed']

const LOOSE = new GuestLimiter(
  Object.fromEntries(
    Object.entries(GUEST_LIMITS).map(([name, limit]) => [name, { ...limit, max: 10_000 }]),
  ) as Record<GuestLimitName, GuestLimit>,
)

describe.skipIf(!hasDatabase)(
  "a whole bill paid and closed on the guests' own table (D221)",
  () => {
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
    /** The POS table of each close sent since the last `reset`, in order. */
    let closeSent: string[] = []
    let beforeCall: (method: string, args: unknown[]) => void | Promise<void> = () => {}
    /** An answer the POS gives in place of its own, for one the simulated POS never gives. */
    let insteadOf: (method: string) => unknown = () => undefined
    const ALREADY_DONE = {
      kind: 'refused',
      refusal: { code: 'already_done', scope: 'bill', line: null, detail: null },
    } as const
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
      withOwnerClient(
        db.ownerUrl,
        async (client) => (await client.query(sql, values)).rows as Row[],
      )

    const policy = { env: 'test', allowHosts: [] } as const
    const env = () => ({ pool, log, now: () => clock, queue, jobId: `payment-${randomUUID()}` })
    // The till's switches beyond Demo Bar's (`reset`): the connector declares from the same ones.
    let switched: Partial<SimSwitches> = {}
    /** What the connector says of itself against the till's own switches (a POS that does not do as it says). */
    let claims: Partial<ServiceConnector['capabilities']> = {}
    const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
      const scenario = loadScenarioFile('demo-bar')
      const connector = createSimPosConnector({
        transport: fetchTransport(`http://${integration.host}`, simPolicy),
        login: readingLogin(scenario),
        switches: { ...scenario.switches, ...switched },
        tipItem: TIP_ITEM,
        partPaymentItem: PART_PAYMENT,
      })
      return new Proxy(connector, {
        get(target, name, receiver) {
          const value = Reflect.get(target, name, receiver)
          if (name === 'capabilities') return { ...value, ...claims }
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            simClock.advance(CALL_MS)
            if (name === 'payAndClose') {
              closeSent.push((args[1] as PayAndCloseRequest).isolated.table.pos)
            }
            const before = beforeCall(String(name), args)
            const call = () => insteadOf(String(name)) ?? value.apply(target, args)
            return before instanceof Promise ? before.then(call) : call()
          }
        },
      }) as ServiceConnector
    }
    /** Runs right before the card's money is taken. */
    let beforeCapture: () => void | Promise<void> = () => {}
    const watched = new Proxy(provider, {
      get(target, name) {
        const value = Reflect.get(target, name, target)
        if (typeof value !== 'function') return value
        if (name !== 'capture') return value.bind(target)
        return async (...args: Parameters<typeof provider.capture>) => {
          await beforeCapture()
          return provider.capture(...args)
        }
      },
    })
    /**
     * The login's budget, one for every run, as the worker's `SHARED_BUDGETS`. With one each, two
     * runs at once called the till more often than its login may, and it answered a move "busy".
     */
    const loginBudgets = simBudgets(simClock)
    const deps = (): PaymentJobDeps => ({
      sim: policy,
      billIdKey: KEY,
      providers: new Map([[SIM_PAY_KIND, watched]]),
      budgets: loginBudgets,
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
    /** The worker setting out to move the payment's lines, as a run that was late to it would. */
    const setsOut = async (paymentId: string) => {
      const command = {
        type: 'payment.step',
        paymentId,
        step: 'isolateLines',
        outcome: 'attempting',
        answer: null,
        idempotencyKey: `${paymentId}-isolate`,
      } as ServiceCommand
      const { actor: _staff, signedInAt: _at, ...venue } = staff()
      const worker = { ...venue, origin: 'worker', actor: { kind: 'system' } } as ServiceContext
      return (await applyService(pool, command, worker)).result
    }
    /** The payment's steps as its sheet tells them to the venue's people. */
    async function shownSteps(paymentId: string): Promise<readonly (string | null)[]> {
      const { tenantId, venueId, actor } = staff()
      const read = await readPaymentDetail(pool, { tenantId, venueId, actor, paymentId } as never)
      if (!read.ok) throw new Error(`the payment was not read: ${read.code}`)
      return read.detail?.steps.map((step) => step.toState) ?? []
    }
    /** The same steps as the Log tells them. */
    async function loggedSteps(paymentId: string): Promise<readonly (string | null)[]> {
      const { tenantId, venueId, actor } = staff()
      const read = await readLog(pool, { tenantId, venueId, actor } as never)
      if (!read.ok) throw new Error(`the Log was not read: ${read.code}`)
      const lines = read.page.rows.filter(
        (line) => line.kind === 'payment.state' && line.paymentId === paymentId,
      )
      return lines.map((line) => line.toState).reverse()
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
        applicationName: 'restro-worker-whole-bill-tests',
        max: 4,
      })
      await prepareTenant(pool, { tenantId, name: 'Whole club' })
      await query(
        `insert into restro.auth_organization (id, name, slug) values ($1, 'Whole club', $2)`,
        [tenantId, `wholebill-${newId('tn').slice(3, 11)}`],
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
        slug: testSlug('wholebill'),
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
      await query(
        `update restro.tables set tag = 'payment' where venue_id = $1 and number = 'PU1'`,
        [demo.venueId],
      )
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
      closeSent = []
      forgetGuestCodes()
      LOOSE.clear()
      beforeCall = () => {}
      insteadOf = () => undefined
      beforeCapture = () => {}
      engine.clearFaults()
      engine.allowAccess(providerRef(accountRef))
      await query(
        `update restro.payment_accounts set paying_paused_at = null, breaker = null
          where venue_id = $1`,
        [demo.venueId],
      )
      const scenario = loadScenarioFile('demo-bar')
      sim.host.engine = buildEngine(
        {
          ...scenario,
          scenario: {
            ...scenario.scenario,
            articles: [
              ...scenario.scenario.articles,
              {
                id: PART_PAYMENT,
                name: 'Part payments',
                priceMinor: 0,
                tip: false,
                partPayment: true,
              },
            ],
          },
          switches: { ...scenario.switches, ...switches },
        },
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
    function payStart(
      from: TableNumber,
      picked: readonly Line[],
      whole = false,
      tip: number | null = null,
    ) {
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
          tipMinor: tip,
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

    /** The Pay, held at the provider. */
    async function held(
      from: TableNumber,
      picked: readonly Line[],
      whole = false,
      tip: number | null = null,
      started: (id: string) => Promise<unknown> = async () => {},
    ) {
      simClock.advance(1100)
      const answer = await payStart(from, picked, whole, tip)
      if (!answer.ok || answer.result.status !== 'accepted') {
        throw new Error(`the Pay was refused: ${JSON.stringify(answer)}`)
      }
      const id = answer.result.subjectId as string
      await started(id)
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
      await query(
        `update restro.payments set queue_ends_at = queue_ends_at - make_interval(secs => $2) where id = $1`,
        [id, ms / 1_000],
      )
      await query(
        `update restro.locks set deadline = deadline - make_interval(secs => $2)
        where venue_id = $1 and deadline is not null`,
        [demo.venueId, ms / 1_000],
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
    /** The open rows on a POS table, by article. */
    const rowsOn = (posTable: string) =>
      sim.host.engine.state.bills
        .filter((bill) => bill.table === posTable && bill.state === 'open')
        .flatMap((bill) => bill.rows.map((row) => row.article))
        .sort()
    /** Who holds table 1’s write turn; null gives it back. */
    const turnOf = (holder: string | null) =>
      query(
        `update restro.locks
            set holder = $2, fence = fence + 1,
                deadline = case when $2::text is null then null else now() + interval '1 hour' end
          where scope = 'order_slot' and key = $1`,
        [tableId('1'), holder],
      )

    const fault = (...rules: FaultRule[]) => sim.host.engine.faults.add(...rules)

    /** The bills open on a POS table, with how many lines each holds. */
    const openBills = (posTable: string) =>
      sim.host.engine.state.bills
        .filter((bill) => bill.table === posTable && bill.state === 'open')
        .map((bill) => ({ id: bill.id, lines: bill.rows.length }))
    const slot = async (number: TableNumber) =>
      (
        await query<{ holder: string | null }>(
          `select holder from restro.locks where scope = 'order_slot' and key = $1`,
          [tableId(number)],
        )
      )[0]?.holder ?? null
    let references = 0
    /** An order of table 1's open visit, in the given state; `of` is the item, at the price seen. */
    async function order(
      state: string,
      of: { readonly itemId: string; readonly unitMinor: number } = {
        itemId: newId('nd'),
        unitMinor: 100,
      },
    ): Promise<string> {
      const id = newId('so')
      references += 1
      await query(
        `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
          lines, total_minor, action_id, source, actor, job_id)
       select $1, tenant_id, venue_id, table_id, id, service_date, 'on_bill', $2, $3, $4::jsonb, $6,
              gen_random_uuid(), 'guest', 'guest', 'test-seed'
         from restro.sittings where table_id = $5 and ended_at is null`,
        [
          id,
          `CLO${references}`,
          state,
          JSON.stringify([
            {
              id: newId('ol'),
              itemId: of.itemId,
              optionIds: [],
              qty: 1,
              unitMinor: of.unitMinor,
              name: 'Item',
              optionNames: [],
            },
          ]),
          tableId('1'),
          of.unitMinor,
        ],
      )
      return id
    }
    /** The pause an unconfirmed order puts on its table: nobody has dealt with it yet. */
    const unconfirmedPause = () =>
      query(
        `insert into restro.pauses (id, tenant_id, venue_id, service_date, scope, target_id, cause,
                                    restro_started, details, source, actor, job_id)
         values ($1, $2, $3, current_date, 'table', $4, 'order_unconfirmed', true, '{}'::jsonb,
                 'restro', 'system', 'test-seed')`,
        [newId('pa'), tenantId, demo.venueId, tableId('1')],
      )
    const orderIs = (id: string, state: string) =>
      query('update restro.sent_orders set state = $2 where id = $1', [id, state])

    /** What a POS must do for a whole bill to be closed where it stands (D221). */
    const OWN = { closeRefusesChangedBill: true } as const
    /** The same, on a POS whose closed bill can be read and shows each payment's reference. */
    const PROVES = { ...OWN, severalPaymentsPerClose: true, readClosedBills: true } as const
    const STAYS = { emptiedBill: 'staysOpen', closeEmptyBill: true } as const
    const TABLE = POS_TABLES['1']
    const waiter = () => sim.host.engine.waiter
    const billNow = () => openBills(TABLE)[0]?.id as string
    const alertsOf = async (id: string) =>
      (
        await query<{ kind: string }>(
          'select kind from restro.alerts where subject_id = $1 and done_at is null order by kind',
          [id],
        )
      ).map((row) => row.kind)
    const card = (id: string) => engine.paymentsOf(providerRef(accountRef), id as never)[0]
    const closes = () => closeSent
    /** What the till took: the table each paid bill stands on, what was paid and what its lines cost. */
    const tillTook = () =>
      sim.host.engine.state.bills
        .filter((bill) => bill.payments.length > 0)
        .map((bill) => ({
          table: bill.table,
          paid: bill.payments.reduce((sum, payment) => sum + payment.amountMinor, 0),
          lines: bill.rows.map((row) => row.article).sort(),
        }))

    /** Tables 1 and 2 as one linked group: a party booked on both and marked present, in their visits. */
    async function linked(): Promise<void> {
      references += 1
      await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
      const planId = (
        await accept({
          type: 'plan.save',
          name: `Floor ${references}`,
          makeCurrent: true,
        } as ServiceCommand)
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
          name: `T${number}-${references}`,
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

    /** Pays the whole of table 1. */
    const wholeHeld = async (tip: number | null = null) => held('1', await linesOf('1'), true, tip)

    /**
     * Where somebody changes the bill while a payment of it is under way:
     * `turn` before the payment's turn; `check` on the route, before the last reading; `money`
     * between that reading and the money; `close` after the money, before the reading the close is
     * sent on; `sent` between that reading and the close; `after` once it is closed.
     */
    type Step = 'turn' | 'check' | 'money' | 'close' | 'sent' | 'after'
    const STEPS: readonly Step[] = ['turn', 'check', 'money', 'close', 'sent', 'after']
    /** Runs a whole payment with `change` done once at `step`. */
    async function changedAt(id: string, step: Step, change: () => void) {
      let done = false
      const once = () => {
        if (!done) change()
        done = true
      }
      let reads = 0
      let taken = false
      if (step === 'turn') once()
      beforeCapture = () => {
        taken = true
        if (step === 'money') once()
      }
      beforeCall = (method) => {
        if (method === 'readTable') {
          reads += 1
          if (step === 'check' && reads === 2) once()
          if (step === 'close' && taken) once()
        }
        if (method === 'payAndClose' && step === 'sent') once()
      }
      const row = await drive(id)
      if (step === 'after') once()
      beforeCall = () => {}
      beforeCapture = () => {}
      expect(done).toBe(true)
      return row
    }

    for (const empties of [{}, STAYS] as const) {
      const name = 'emptiedBill' in empties ? 'stays open' : 'closes'
      describe(`an emptied bill that ${name}`, () => {
        it('one card pays the whole bill: closed where it stands, nothing moved', async () => {
          await reset({ ...OWN, ...empties })
          const bill = billNow()
          const id = await wholeHeld()
          expect(await drive(id)).toMatchObject({ state: 'captured', payment_table_id: null })
          expect(closes()).toEqual([TABLE])
          expect(calls('moveRows')).toBe(0)
          expect(sim.host.engine.state.bills.find((one) => one.id === bill)?.state).toBe('closed')
          expect(await alertsOf(id)).toEqual([])
          expect(await slot('1')).toBeNull()
          expect(await read('1')).toMatchObject({ ended: true })
        })

        it('the last split payment closes the bill where it stands', async () => {
          await reset({ ...OWN, ...empties })
          const [first] = await linesOf('1')
          expect(await drive(await held('1', [first as Line]))).toMatchObject({ state: 'captured' })
          expect(await read('1')).toMatchObject({ ended: false })
          const [last, more] = await linesOf('1')
          expect(more).toBeUndefined()
          expect(await drive(await held('1', [last as Line]))).toMatchObject({ state: 'captured' })
          expect(closes()).toEqual([expect.stringMatching(/^(39001|pay main 2)$/), TABLE])
          expect(openBills(TABLE)).toEqual([])
          expect(await read('1')).toMatchObject({ ended: true })
        })

        it('two split payments at once: each line is closed once, and the bill is gone', async () => {
          await reset({ ...OWN, ...empties })
          const [one, two] = await linesOf('1')
          const ids = [await held('1', [one as Line]), await held('1', [two as Line])]
          const rows = await Promise.all(ids.map((id) => drive(id)))
          const captured = { state: 'captured', reason: null }
          expect(rows.map((row) => ({ state: row?.state, reason: row?.reason }))).toEqual([
            captured,
            captured,
          ])
          expect(calls('closeBill')).toBe(2)
          expect(rowsOn(TABLE)).toEqual([])
          for (const id of ids) expect(await alertsOf(id)).toEqual([])
          await read('1')
          expect(openBills(TABLE)).toEqual([])
        })

        describe('an item added', () => {
          it.each(STEPS)(
            'at %s: paid once, or nothing charged, and the item stays',
            async (step) => {
              await reset({ ...OWN, ...empties })
              const id = await wholeHeld()
              const row = await changedAt(id, step, () =>
                waiter().addRound(
                  TABLE,
                  [{ article: '2001' }],
                  step === 'after' ? {} : { bill: billNow() },
                ),
              )
              expect(rowsOn(TABLE)).toEqual(
                ['2001'].concat(step === 'check' ? ['2001', '2002'] : []).sort(),
              )
              expect(await alertsOf(id)).toEqual([])
              expect(await slot('1')).toBeNull()
              if (step === 'check') {
                expect(row).toMatchObject({
                  state: 'released',
                  reason: 'bill_changed',
                  captured_minor: null,
                })
                expect(card(id)).toMatchObject({ status: 'released' })
                expect(calls('closeBill')).toBe(0)
                await read('1')
                expect((await linesOf('1')).length).toBe(3)
                return
              }
              expect(row).toMatchObject({ state: 'captured', payment_table_id: null })
              expect(row?.captured_minor).toBe(row?.amount_minor)
              // Before its turn it is a part payment; changed after the money, it leaves the table.
              const own = step === 'after'
              const last = closes().at(-1)
              expect(last === TABLE).toBe(own)
              expect(closes()).toHaveLength(step === 'sent' ? 2 : 1)
              expect(await read('1')).toMatchObject({ ended: false })
              expect(await linesOf('1')).toHaveLength(1)
            },
          )
        })
      })
    }

    describe('a line cancelled by a waiter', () => {
      it.each(['turn', 'check'] as const)('at %s: nothing is charged', async (step) => {
        await reset(OWN)
        const id = await wholeHeld()
        const row = await changedAt(id, step, () => {
          const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
          waiter().voidLine(bill?.id as string, bill?.rows[1]?.id as string)
        })
        expect(row).toMatchObject({ state: 'released', captured_minor: null })
        expect(card(id)).toMatchObject({ status: 'released' })
        expect(rowsOn(TABLE)).toEqual(['2001'])
        expect(calls('closeBill')).toBe(0)
      })

      it.each(['money', 'close', 'sent'] as const)(
        'at %s: the money is taken, so a manager is asked, and nothing is closed for it',
        async (step) => {
          await reset(OWN)
          const id = await wholeHeld()
          const row = await changedAt(id, step, () => {
            const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
            waiter().voidLine(bill?.id as string, bill?.rows[1]?.id as string)
          })
          expect(row).toMatchObject({ state: 'unconfirmed' })
          expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
          expect(sim.host.engine.state.bills.flatMap((bill) => bill.payments)).toEqual([])
          expect(await slot('1')).toBeNull()
          // The line left on the guests' bill is paid for: nobody may pay it again.
          await read('1')
          const left = await linesOf('1')
          const again = await payStart('1', left)
          expect(again.ok && again.result.status).not.toBe('accepted')
        },
      )
    })

    describe('a price changed by a waiter', () => {
      const cheaper = () => {
        const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
        if (bill?.rows[0] !== undefined) bill.rows[0].amountMinor -= 100
      }
      it.each(['turn', 'check'] as const)('at %s: nothing is charged', async (step) => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await changedAt(id, step, cheaper)).toMatchObject({ state: 'released' })
        expect(card(id)).toMatchObject({ status: 'released' })
        expect(calls('closeBill')).toBe(0)
      })
      it.each(['money', 'close', 'sent'] as const)('at %s: a manager is asked', async (step) => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await changedAt(id, step, cheaper)).toMatchObject({ state: 'unconfirmed' })
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
        expect(sim.host.engine.state.bills.flatMap((bill) => bill.payments)).toEqual([])
      })
    })

    // On the guests' own table a waiter can take cash for the same bill: a closed bill, its receipt
    // and its total say nothing about our payment.
    describe('a waiter closes the same bill for cash', () => {
      const SHOWS = { ...PROVES, receiptNumberOnClose: true } as const
      it.each(['turn', 'check'] as const)('at %s: nothing is charged', async (step) => {
        await reset(SHOWS)
        const id = await wholeHeld()
        const row = await changedAt(id, step, () => waiter().closeBill(billNow()))
        expect(row).toMatchObject({ state: 'released', captured_minor: null })
        expect(card(id)).toMatchObject({ status: 'released' })
      })
      it.each(['money', 'close', 'sent'] as const)(
        'at %s: never recorded as closed by this payment',
        async (step) => {
          await reset(SHOWS)
          const id = await wholeHeld()
          const row = await changedAt(id, step, () => waiter().closeBill(billNow()))
          expect(row).toMatchObject({ state: 'unconfirmed' })
          expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
        },
      )
      it('and our own close gets no answer', async () => {
        await reset(SHOWS)
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        const row = await changedAt(id, 'sent', () => waiter().closeBill(billNow()))
        expect(row).toMatchObject({ state: 'unconfirmed' })
        expect(calls('closeBill')).toBe(1)
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
      })
    })

    describe('the POS answers our close with "already done"', () => {
      const answering = () => {
        insteadOf = (method) =>
          method === 'payAndClose' ? Promise.resolve(ALREADY_DONE) : undefined
      }
      it('a waiter closed the bill for cash: a manager is asked', async () => {
        await reset({ ...PROVES, receiptNumberOnClose: true })
        const id = await wholeHeld()
        answering()
        const row = await changedAt(id, 'sent', () => waiter().closeBill(billNow()))
        expect(row).toMatchObject({ state: 'unconfirmed' })
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
      })
      it('on a payment table, where only Restro closes a bill, it is proof as before', async () => {
        await reset({})
        const id = await wholeHeld()
        answering()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(await alertsOf(id)).toEqual([])
      })
    })

    describe('the close gets no answer', () => {
      it("it landed, and the closed bill shows the payment's own reference: captured", async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(calls('closeBill')).toBe(1)
        expect(await alertsOf(id)).toEqual([])
      })
      it('it landed, and the closed bill shows a receipt number only: a manager is asked', async () => {
        await reset({ ...OWN, readClosedBills: true, receiptNumberOnClose: true })
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(calls('closeBill')).toBe(1)
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
      })
      it('it never landed: a manager is asked, no second close, and nobody pays the lines again', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(calls('closeBill')).toBe(1)
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
        expect(await read('1')).toMatchObject({ ended: false })
        const again = await payStart('1', await linesOf('1'), true)
        expect(again.ok && again.result.status).not.toBe('accepted')
      })
    })

    describe('the paid lines while they stand on the guests’ own bill', () => {
      const refused = async () => {
        const lines = await linesOf('1')
        expect(lines).toHaveLength(2)
        expect(lines.every((line) => line.beingPaid)).toBe(true)
        for (const again of [await payStart('1', lines), await payStart('1', lines, true)]) {
          expect(again.ok && again.result).toMatchObject({ status: 'rejected' })
        }
      }
      it('paid and closed: nobody pays them again before the next reading', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        await refused()
      })
      /**
       * Table 1's visit ends and a new one opens, and a reading that shows the bill just as it was
       * before the close, with the same row ids, is saved into the new visit.
       */
      const sameLinesInANewVisit = async (before: Record<string, unknown>) => {
        const bill = sim.host.engine.state.bills.find(({ id }) => id === before.id)
        if (bill === undefined) throw new Error('the bill is gone')
        await query(
          `update restro.sittings set ended_at = now(), end_reason = 'new_guests'
            where table_id = $1 and ended_at is null`,
          [tableId('1')],
        )
        await query(
          `insert into restro.sittings
             (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
           values ($1, $2, $3, $4, (now() at time zone 'utc')::date, 'one', 'staff', 'system', 'test')`,
          [newId('st'), tenantId, demo.venueId, tableId('1')],
        )
        Object.assign(bill, before)
        await read('1')
      }
      const billBefore = () =>
        structuredClone(
          sim.host.engine.state.bills.find(({ id }) => id === billNow()),
        ) as unknown as Record<string, unknown>
      const minutesPass = (id: string, minutes: number) =>
        query(
          `update restro.payment_steps set at = at - make_interval(mins => $2) where payment_id = $1`,
          [id, minutes],
        )

      it('a reading from before the close is saved into a new visit: nobody pays the lines again', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        const before = billBefore()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        await minutesPass(id, 4)
        await sameLinesInANewVisit(before)
        await refused()
        expect(await payStart('1', await linesOf('1'), true)).toMatchObject({
          result: { code: 'being_paid' },
        })
      })
      it('the same row ids come back minutes after a proven close: the new guests can pay', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        const before = billBefore()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        await minutesPass(id, 6)
        await sameLinesInANewVisit(before)
        const lines = await linesOf('1')
        expect(lines).toMatchObject([{ beingPaid: false }, { beingPaid: false }])
        expect(await payStart('1', lines, true)).toMatchObject({ result: { status: 'accepted' } })
      })
      it('the close was never proven: the same row ids are still not paid again minutes later', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        const before = billBefore()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'close_on_till',
        } as ServiceCommand)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        await minutesPass(id, 6)
        await sameLinesInANewVisit(before)
        await refused()
      })
      it('the staff close it on the till: nobody pays them again until that is read', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'close_on_till',
        } as ServiceCommand)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        await read('1')
        await refused()
        waiter().closeBill(billNow())
        expect(await read('1')).toMatchObject({ ended: true })
      })
      it('a waiter moves the paid bill to another table: nobody pays it again there, until it is given back', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'close_on_till',
        } as ServiceCommand)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        waiter().closeBill(openBills(POS_TABLES['2'])[0]?.id as string)
        const moved = sim.host.engine.state.bills.find((bill) => bill.id === billNow())
        if (moved === undefined) throw new Error('table 1 has no bill')
        Object.assign(moved, { table: POS_TABLES['2'] })
        // The visit it was paid in ends; the lines stand in another visit at the other table.
        expect(await read('1')).toMatchObject({ ended: true })
        await read('2')
        await read('2')
        const lines = await linesOf('2')
        expect(lines).toMatchObject([{ beingPaid: true }, { beingPaid: true }])
        for (const again of [await payStart('2', lines), await payStart('2', lines, true)]) {
          expect(again.ok && again.result).toMatchObject({ status: 'rejected' })
        }
        await query('update restro.payments set refunded_minor = captured_minor where id = $1', [
          id,
        ])
        expect(await linesOf('2')).toMatchObject([{ beingPaid: false }, { beingPaid: false }])
        expect((await payStart('2', await linesOf('2'), true)).ok).toBe(true)
      })
    })

    describe('a paid line whose quantity a waiter raises after the money', () => {
      /** Table 2's one line goes from 2 to 3, on the same row of the POS. */
      const raised = () => {
        const row = sim.host.engine.state.bills
          .find((bill) => bill.table === POS_TABLES['2'] && bill.state === 'open')
          ?.rows.at(0)
        if (row === undefined) throw new Error('table 2 has no line')
        row.amountMinor = (row.amountMinor / 2) * 3
        row.quantity = (row.quantity / 2) * 3
      }
      it.each([
        ['alone', false],
        ['as the whole bill', true],
      ] as const)(
        'the one left on the guests’ bill can be paid by phone, %s',
        async (_name, whole) => {
          await reset({ ...OWN, movePartialQuantity: true })
          const id = await held('2', await linesOf('2'), true)
          beforeCapture = () => {
            beforeCapture = () => {}
            raised()
          }
          expect(await drive(id)).toMatchObject({ state: 'captured', payment_table_id: null })
          // What was paid for closed on a payment table: it is no longer on the guests' bill.
          expect(closes()).toHaveLength(1)
          expect(closes()[0]).not.toBe(POS_TABLES['2'])
          expect(rowsOn(POS_TABLES['2'])).toEqual(['2002'])
          expect(await read('2')).toMatchObject({ ended: false })
          const left = await linesOf('2')
          expect(left).toMatchObject([{ quantity: '1', beingPaid: false }])
          const more = await held('2', left, whole)
          expect(await drive(more)).toMatchObject({ state: 'captured' })
          expect(closes()).toEqual([expect.not.stringMatching(/^30002$/), POS_TABLES['2']])
          expect(openBills(POS_TABLES['2'])).toEqual([])
        },
      )

      it('with no payment table free and the staff closing it on the till: nobody pays the paid ones again', async () => {
        await reset(OWN)
        const id = await held('2', await linesOf('2'), true)
        beforeCapture = () => {
          beforeCapture = () => {}
          for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
          raised()
        }
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'close_on_till',
        } as ServiceCommand)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([])
        await read('2')
        const lines = await linesOf('2')
        expect(lines).toMatchObject([{ quantity: '3', beingPaid: true }])
        const again = await payStart('2', lines, true)
        expect(again.ok && again.result).toMatchObject({ status: 'rejected' })
      })
    })

    describe('a payment table', () => {
      const takePaymentTables = () => {
        for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
      }
      const freePaymentTables = () => {
        for (const table of PAYMENT_TABLES) {
          for (const bill of openBills(table)) waiter().closeBill(bill.id)
        }
      }
      const added = () => waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() })

      it('is never needed: with every one taken, the whole bill is still paid at once', async () => {
        await reset(OWN)
        takePaymentTables()
        const id = await wholeHeld()
        expect(await drive(id, 4)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([TABLE])
        const names = await query<{ name: string }>(
          "select name from restro.events where subject_id = $1 and name = 'payment.queued'",
          [id],
        ).catch(() => [])
        expect(names).toEqual([])
      })

      it('none is free after the money: it waits for one, then closes there for what was taken', async () => {
        await reset(OWN)
        takePaymentTables()
        const id = await wholeHeld()
        let runs = 0
        beforeCapture = () => {
          added()
        }
        for (; runs < 5; runs += 1) {
          await preparePayment(env(), target(id), deps()).catch((error) => {
            if (!(error instanceof PaymentStepRetry)) throw error
          })
          await pass(id, BETWEEN_RUNS_MS)
        }
        expect(await stored(id)).toMatchObject({ state: 'checked', payment_table_id: null })
        expect(closes()).toEqual([])
        // It does not hold the table's write turn while it waits for somebody else.
        freePaymentTables()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toHaveLength(1)
        expect(closes()[0]).not.toBe(TABLE)
        expect(rowsOn(TABLE)).toEqual(['2001'])
      })

      it('the change comes long after the hold: the wait for a payment table starts at the change', async () => {
        await reset(OWN)
        takePaymentTables()
        const id = await wholeHeld()
        await pass(id, 90_000)
        beforeCapture = () => {
          added()
        }
        expect(await drive(id, 3)).toMatchObject({
          state: 'checked',
          payment_table_id: null,
          captured_minor: '2150',
        })
        freePaymentTables()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(await alertsOf(id)).toEqual([])
      })

      it('none gets free within a minute of the change: the wait ends, and a manager is asked', async () => {
        await reset(OWN)
        takePaymentTables()
        const id = await wholeHeld()
        beforeCapture = () => {
          added()
        }
        expect(await drive(id)).toMatchObject({
          state: 'unconfirmed',
          reason: 'close_refused',
          payment_table_id: null,
          captured_minor: '2150',
        })
        expect(closes()).toEqual([])
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
      })

      it('another run has the guests’ table’s turn: the lines do not move until it is back', async () => {
        await reset(OWN)
        takePaymentTables()
        const id = await wholeHeld()
        beforeCapture = () => {
          added()
        }
        expect(await drive(id, 3)).toMatchObject({ state: 'checked', payment_table_id: null })
        let moves = 0
        beforeCall = (method) => {
          if (method === 'isolateLines') moves += 1
        }
        await turnOf(newId('so'))
        freePaymentTables()
        const waiting = await drive(id, 4)
        expect(waiting).toMatchObject({ state: 'checked', captured_minor: '2150' })
        expect(waiting?.payment_table_id).not.toBeNull()
        expect(moves).toBe(0)
        expect(rowsOn(TABLE)).toEqual(['2001', '2001', '2002'])
        await turnOf(null)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(moves).toBe(1)
        expect(rowsOn(TABLE)).toEqual(['2001'])
      })

      it.each([
        ['for a few runs: the move is asked again, and it closes there', 3, 'captured', null],
        [
          'for longer than a minute: a manager is asked',
          1_000,
          'unconfirmed',
          'payment_unconfirmed',
        ],
      ] as const)('somebody has the bill open at the till %s', async (_, times, state, alert) => {
        await reset(OWN)
        // The worker's clock runs ahead after other tests, and the database gives a minute here.
        clock = new Date()
        const id = await wholeHeld()
        beforeCapture = () => {
          added()
        }
        let asked = 0
        insteadOf = (method) => {
          if (method !== 'isolateLines') return undefined
          asked += 1
          if (asked > times) return undefined
          return Promise.resolve({
            kind: 'refused',
            refusal: { code: 'busy', scope: 'bill', line: null, detail: null },
          })
        }
        expect(await drive(id)).toMatchObject({ state, captured_minor: '2150' })
        expect(asked).toBeGreaterThan(3)
        expect(closes()).toHaveLength(state === 'captured' ? 1 : 0)
        expect(await alertsOf(id)).toEqual(alert === null ? [] : [alert])
      })

      it('goes to the payment whose money is taken before one that is not charged yet', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        beforeCapture = () => {
          takePaymentTables()
          added()
        }
        for (let run = 0; run < 3; run += 1) {
          await preparePayment(env(), target(id), deps()).catch(() => {})
          await pass(id, BETWEEN_RUNS_MS)
        }
        beforeCapture = () => {}
        expect(await stored(id)).toMatchObject({ state: 'checked', payment_table_id: null })
        // Another table's split payment: it always needs a payment table.
        waiter().addRound(POS_TABLES['2'], [{ article: '2001' }])
        await read('2')
        const [line] = await linesOf('2')
        const other = await held('2', [line as Line])
        // One payment table only is freed, and the payment that is not charged asks first.
        for (const bill of openBills(PAYMENT_TABLES[0] as string)) waiter().closeBill(bill.id)
        await preparePayment(env(), target(other), deps()).catch(() => {})
        expect(await stored(other)).toMatchObject({ payment_table_id: null, captured_minor: null })
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(await drive(other)).toMatchObject({ state: 'captured' })
      })

      it('none is ever free: a manager is asked, and nobody can pay the lines again', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        beforeCapture = () => {
          takePaymentTables()
          added()
        }
        const row = await drive(id)
        expect(row).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
        expect(row?.captured_minor).toBe(row?.amount_minor)
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
        expect(closes()).toEqual([])
        // The paid lines still stand on the guests' own bill, and only what was added can be paid.
        await read('1')
        expect(rowsOn(TABLE)).toEqual(['2001', '2001', '2002'])
        const lines = await linesOf('1')
        const claimed = await query<{ pos_line_ref: string }>(
          'select pos_line_ref from restro.payment_lines where payment_id = $1 and open',
          [id],
        )
        expect(claimed).toHaveLength(2)
        expect(lines).toHaveLength(3)
        const verdicts = []
        for (const line of lines) {
          const answer = await payStart('1', [line])
          verdicts.push(answer.ok && answer.result.status === 'accepted')
        }
        expect(verdicts.sort()).toEqual([false, false, true])
      })
    })

    const TIPS = { ...OWN, tipAsLine: true } as const
    async function tipsAllowed() {
      await query(
        `update restro.integrations
          set config = jsonb_set(config, '{service_capabilities,record_tip_on_close}', 'true')
        where venue_id = $1 or id in (select integration_id from restro.venues where id = $1)`,
        [demo.venueId],
      ).catch(async () => {
        await query(
          `update restro.integrations
            set config = jsonb_set(config, '{service_capabilities,record_tip_on_close}', 'true')`,
        )
      })
    }

    const PREPAID = {
      ...PROVES,
      prepaymentSale: true,
      prepaymentDiscountOnClose: true,
      receiptNumberOnClose: true,
      approvalAtBar: false,
    } as const
    /** A party's prepayment of 10.00, taken off this payment as its advance (D181). */
    async function prepaid(id: string) {
      const reservationId = newId('rv')
      await query(
        `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          source, actor, job_id)
       values ($1, $2, $3, current_date, now(), 'booking', 'reserved', 4, 'Party', 'restro',
               'system', 'test-seed')`,
        [reservationId, tenantId, demo.venueId],
      )
      await query(
        'update restro.payments set advance_minor = 1000, advance_reservation_id = $2 where id = $1',
        [id, reservationId],
      )
    }

    describe('the amount', () => {
      it('a tip is closed on the same bill', async () => {
        await reset(TIPS)
        await tipsAllowed()
        const id = await wholeHeld(300)
        const row = await drive(id)
        expect(row).toMatchObject({ state: 'captured', captured_minor: '2450' })
        expect(tillTook()).toEqual([
          { table: TABLE, paid: 2_450, lines: ['2001', '2002', TIP_ITEM] },
        ])
      })

      it.each(['money', 'sent'] as const)(
        'a tip, and an item added at %s: the payment table is closed for exactly what was taken',
        async (step) => {
          await reset(TIPS)
          await tipsAllowed()
          const id = await wholeHeld(300)
          const row = await changedAt(id, step, () =>
            waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() }),
          )
          expect(row).toMatchObject({ state: 'captured', captured_minor: '2450' })
          expect(tillTook()).toEqual([
            {
              table: expect.stringMatching(/^(39001|pay main 2)$/),
              paid: 2_450,
              lines: ['2001', '2002', TIP_ITEM],
            },
          ])
          // The refused close left no tip on the guests' own bill.
          expect(rowsOn(TABLE)).toEqual(['2001'])
        },
      )

      it('a prepayment comes off the bill, closed where it stands', async () => {
        await reset(PREPAID)
        const id = await held('1', await linesOf('1'), true, null, prepaid)
        expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '1150' })
        expect(tillTook()).toMatchObject([{ table: TABLE, paid: 1_150 }])
        expect(await alertsOf(id)).toEqual([])
      })

      it.each(['money', 'sent'] as const)(
        'a prepayment, and an item added at %s: closed on a payment table with the same discount',
        async (step) => {
          await reset(PREPAID)
          const id = await held('1', await linesOf('1'), true, null, prepaid)
          const row = await changedAt(id, step, () =>
            waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() }),
          )
          expect(row).toMatchObject({ state: 'captured', captured_minor: '1150' })
          expect(tillTook()).toMatchObject([
            { table: expect.stringMatching(/^(39001|pay main 2)$/), paid: 1_150 },
          ])
          expect(await alertsOf(id)).toEqual([])
        },
      )
    })

    describe('a POS that cannot do it', () => {
      it.each([
        ['declares nothing', {}],
        ['clears an empty bill but does not refuse a changed one', STAYS],
      ] as const)("%s: today's route, through a payment table", async (_name, switches) => {
        await reset({ closeRefusesChangedBill: false, ...switches })
        const id = await wholeHeld()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toHaveLength(1)
        expect(closes()[0]).not.toBe(TABLE)
      })
    })

    class Killed extends Error {}
    /** Runs the route until the worker dies right after it records `step` `outcome`. */
    async function killAfter(id: string, step: string, outcome: string) {
      const killed = {
        ...env(),
        onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
          if (recorded.step === step && recorded.outcome === outcome) throw new Killed(step)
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
    }
    /** The recovery's pass two minutes later: it queues the payment's next step itself. */
    async function recovered(id: string) {
      await pass(id, 120_000)
      await withOwnerClient(db.ownerUrl, async (client) => {
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(
          `update restro.payments set updated_at = updated_at - interval '2 minutes' where id = $1`,
          [id],
        )
        await client.query('commit')
      })
      queued = []
      await recoverPayments({ pool, log, now: () => clock, queue }, deps())
      expect(queued.some((job) => job.startsWith(JOB_NAMES.paymentPrepare))).toBe(true)
    }

    describe('several cards on one whole bill', () => {
      const SEVERAL = { ...OWN, severalPaymentsPerClose: true } as const
      // Sharing is offered from the capabilities the floor reading recorded.
      const several = async (switches: Parameters<typeof reset>[0] = {}) => {
        // The worker's clock runs ahead after other tests, and the database gives the guests ten minutes.
        clock = new Date()
        captures = 0
        await reset({ ...SEVERAL, ...switches })
        await readFloor()
        movedBefore = engine.movedMinor(providerRef(accountRef))
      }
      const PAYMENT_TABLE = expect.stringMatching(/^(39001|pay main 2)$/)
      const WHOLE = 2_150
      let captures = 0
      let movedBefore = 0
      /** What the cards were charged since the reset, in total. */
      const charged = () => engine.movedMinor(providerRef(accountRef)) - movedBefore
      const added = () => {
        waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() })
      }
      /** `change` once, right before the card number `nth` is charged. */
      const beforeCard = (nth: number, change: () => void | Promise<void>) => {
        beforeCapture = async () => {
          captures += 1
          if (captures === nth) await change()
        }
      }
      const runs = async (id: string, times: number) => {
        for (let run = 0; run < times; run += 1) {
          await preparePayment(env(), target(id), deps()).catch((error) => {
            if (!(error instanceof PaymentStepRetry)) throw error
          })
          await pass(id, BETWEEN_RUNS_MS)
        }
      }
      /** The share's own ten minutes, passed. */
      const clockOut = (id: string) =>
        query(
          `update restro.payments set gathering_ends_at = now() - interval '1 second',
                  queue_ends_at = least(queue_ends_at, now() - interval '1 second') where id = $1`,
          [id],
        )
      const refundsOf = (id: string) =>
        query<{ amount_minor: string; origin: string }>(
          'select amount_minor, origin from restro.payment_refunds where payment_id = $1',
          [id],
        )
      const sendRefunds = () =>
        runPaymentRefunds(
          { pool, log, jobId: `refund-${randomUUID()}` },
          { providers: new Map([[SIM_PAY_KIND, provider]]) },
        )
      const accepted = (answer: Awaited<ReturnType<typeof payStart>> | null) =>
        answer?.ok === true && answer.result.status === 'accepted'
      const payingAgain = async (lines: Line[]) =>
        accepted(await payStart('1', lines, true).catch(() => null))
      /** Every card's money went back, nothing closed, and the lines can be paid again. */
      async function endedRefunded(id: string, minor: number) {
        expect(await refundsOf(id)).toMatchObject([
          { amount_minor: String(minor), origin: 'share_ended' },
        ])
        await sendRefunds()
        expect(await drive(id)).toMatchObject({ state: 'released', captured_minor: null })
        expect(closes()).toEqual([])
        expect(await slot('1')).toBeNull()
        await read('1')
        expect(await payingAgain(await linesOf('1'))).toBe(true)
      }
      afterAll(async () => {
        await reset()
        await readFloor()
      })
      const guest = async (command: Record<string, unknown> & { type: string }) => {
        const answer = await guestAct(pool, {
          code: codes.get('1') as string,
          command: { actionId: randomUUID(), ...command },
          ageMs: 10,
          view: 'bill',
          phone: randomUUID(),
          limiter: LOOSE,
          check: { humanToken: 'XXXX.DUMMY.TOKEN.XXXX' },
          humanCheck: async () => 'passed',
        })
        if (!answer.ok || answer.result.status !== 'accepted') {
          throw new Error(`refused: ${JSON.stringify(answer)}`)
        }
        return answer.result
      }
      const holdsOf = (id: string) =>
        query<{ id: string; state: string; ref: string | null }>(
          `select id, state, provider_payment_ref as ref from restro.payment_holds
            where payment_id = $1 order by created_at, id`,
          [id],
        )
      /** A phone's card, held for its part of the share; its hold. */
      async function part(
        id: string,
        minor: number | 'rest',
        tipMinor: number | null = null,
      ): Promise<string> {
        simClock.advance(1100)
        const { actionId } = await guest({
          type: 'share.hold',
          paymentId: id,
          part: minor === 'rest' ? { kind: 'rest' } : { kind: 'amount', minor },
          tipMinor,
          tipPercent: null,
        })
        const [hold] = await query<{ id: string }>(
          'select id from restro.payment_holds where action_id = $1',
          [actionId],
        )
        await preparePayment(env(), target(id), deps())
        const made = (await holdsOf(id)).find((one) => one.id === hold?.id)
        engine.guest.pay(providerRef(made?.ref ?? ''))
        await checkPayment(env(), target(id), deps())
        return made?.id ?? ''
      }
      /** What is left on table 1's bill shared by cards, all held. */
      async function shared(
        parts: readonly (number | 'rest')[] = [100, 'rest'],
        tip = false,
        started: (id: string) => Promise<void> = async () => {},
        of?: Line[],
      ) {
        simClock.advance(1100)
        const lines = of ?? (await linesOf('1'))
        const { subjectId } = await guest({
          type: 'share.start',
          pick: { kind: 'whole' },
          seen: lines.map((l) => ({
            lineId: l.id,
            quantity: l.quantity,
            amountMinor: l.amountMinor,
          })),
        })
        const id = subjectId as string
        await preparePayment(env(), target(id), deps())
        await started(id)
        const cards: string[] = []
        for (const one of parts) cards.push(await part(id, one, tip ? 50 : null))
        expect((await holdsOf(id)).map((hold) => hold.state)).toEqual(parts.map(() => 'held'))
        const [first = '', second = ''] = cards
        return { id, first, second, cards, lines }
      }

      for (const empties of [{}, STAYS] as const) {
        const name = 'emptiedBill' in empties ? 'stays open' : 'closes'
        describe(`an emptied bill that ${name}`, () => {
          it.each([
            ['two cards', [100, 'rest']],
            ['three cards', [100, 200, 'rest']],
          ] as const)('%s, all charged: one close where it stands', async (_name, parts) => {
            await several(empties)
            const bill = billNow()
            const { id, cards } = await shared(parts)
            expect(await drive(id)).toMatchObject({ state: 'captured', payment_table_id: null })
            expect(calls('moveRows')).toBe(0)
            expect(closes()).toEqual([TABLE])
            const closed = sim.host.engine.state.bills.find((one) => one.id === bill)
            expect(closed?.state).toBe('closed')
            expect(closed?.payments).toHaveLength(cards.length)
            expect(charged()).toBe(WHOLE)
            expect(await alertsOf(id)).toEqual([])
            expect(await slot('1')).toBeNull()
            expect(await read('1')).toMatchObject({ ended: true })
          })

          it('the last of several split payments, by two cards: the bill closes where it stands', async () => {
            await several(empties)
            const [line] = await linesOf('1')
            expect(await drive(await held('1', [line as Line]))).toMatchObject({
              state: 'captured',
            })
            expect(await read('1')).toMatchObject({ ended: false })
            const { id } = await shared()
            expect(await drive(id)).toMatchObject({ state: 'captured' })
            expect(closes()).toEqual([PAYMENT_TABLE, TABLE])
            expect(openBills(TABLE)).toEqual([])
            expect(await read('1')).toMatchObject({ ended: true })
          })

          it.each([
            ['the first card', 1],
            ['the second card', 2],
          ] as const)(
            'an item added at the money of %s: charged once, closed on a payment table',
            async (_name, nth) => {
              await several(empties)
              const { id } = await shared()
              beforeCard(nth, added)
              expect(await drive(id)).toMatchObject({ state: 'captured' })
              expect(charged()).toBe(WHOLE)
              expect(tillTook()).toEqual([
                { table: PAYMENT_TABLE, paid: WHOLE, lines: ['2001', '2002'] },
              ])
              expect(rowsOn(TABLE)).toEqual(['2001'])
              expect(await alertsOf(id)).toEqual([])
              expect(await slot('1')).toBeNull()
              expect(await read('1')).toMatchObject({ ended: false })
            },
          )

          it('an item added before the first card: nothing is charged', async () => {
            await several(empties)
            const { id } = await shared()
            const row = await changedAt(id, 'check', added)
            expect(row).toMatchObject({ state: 'released', captured_minor: null })
            expect(charged()).toBe(0)
            expect(closes()).toEqual([])
            expect(await slot('1')).toBeNull()
          })

          it.each(['close', 'sent', 'after'] as const)(
            'an item added at %s: each card once, and the item stays',
            async (step) => {
              await several(empties)
              const { id } = await shared()
              const row = await changedAt(id, step, () =>
                waiter().addRound(
                  TABLE,
                  [{ article: '2001' }],
                  step === 'after' ? {} : { bill: billNow() },
                ),
              )
              expect(row).toMatchObject({ state: 'captured', payment_table_id: null })
              expect(charged()).toBe(WHOLE)
              // Only a close the POS refused as changed is sent again, on the payment table.
              expect(closes()).toHaveLength(step === 'sent' ? 2 : 1)
              expect(tillTook()).toEqual([
                {
                  table: step === 'after' ? TABLE : PAYMENT_TABLE,
                  paid: WHOLE,
                  lines: ['2001', '2002'],
                },
              ])
              expect(rowsOn(TABLE)).toEqual(['2001'])
              expect(await alertsOf(id)).toEqual([])
              expect(await slot('1')).toBeNull()
            },
          )

          it('one card refused after the other was charged: nothing closes until the rest is paid, then once', async () => {
            await several(empties)
            const { id, first, second, lines } = await shared()
            for (let run = 0; run < 8; run += 1) {
              engine.fault('capture', { kind: 'refuse' })
              await runs(id, 1)
            }
            engine.clearFaults()
            expect(await stored(id)).toMatchObject({ reason: 'share_short', captured_minor: null })
            expect((await holdsOf(id)).map((hold) => [hold.id, hold.state])).toEqual([
              [first, 'released'],
              [second, 'captured'],
            ])
            expect(closes()).toEqual([])
            // The lines left for a payment table, and nobody can pay them a second time meanwhile.
            expect(rowsOn(TABLE)).toEqual([])
            expect(await payingAgain(lines)).toBe(false)
            await part(id, 'rest')
            expect(await drive(id)).toMatchObject({ state: 'captured' })
            expect(tillTook()).toEqual([
              { table: PAYMENT_TABLE, paid: WHOLE, lines: ['2001', '2002'] },
            ])
            expect(charged()).toBe(WHOLE)
          })

          it('nobody pays the short card: every charged card goes back, and the lines can be paid again', async () => {
            await several(empties)
            const { id } = await shared()
            for (let run = 0; run < 8; run += 1) {
              engine.fault('capture', { kind: 'refuse' })
              await runs(id, 1)
            }
            engine.clearFaults()
            await clockOut(id)
            await runs(id, 1)
            await endedRefunded(id, WHOLE - 100)
            expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
          })
        })
      }

      it('one card gone before any is charged: nothing is charged, and the rest closes where it stands', async () => {
        await several()
        const { id, first } = await shared()
        const gone = (await holdsOf(id)).find((hold) => hold.id === first)
        await provider.release({
          accountRef: providerRef(accountRef),
          paymentRef: providerRef(gone?.ref ?? ''),
          idempotencyKey: randomUUID(),
        } as never)
        await runs(id, 4)
        expect(charged()).toBe(0)
        expect(closes()).toEqual([])
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
      })

      it.each([
        ['it was charged', 'land_then_timeout'],
        ['it was not', 'timeout_before'],
      ] as const)(
        'one card gives no answer, and later %s: closed once it is known, never charged twice',
        async (_name, kind) => {
          await several()
          const { id } = await shared()
          // The provider answers neither the charge nor the question about it.
          beforeCard(2, () => {
            engine.fault('capture', { kind })
            engine.failReads()
          })
          await preparePayment(env(), target(id), deps()).catch((error) => {
            if (!(error instanceof PaymentStepRetry)) throw error
          })
          expect(captures).toBe(2)
          expect(closes()).toEqual([])
          expect(calls('moveRows')).toBe(0)
          expect(await stored(id)).toMatchObject({ captured_minor: null })
          engine.clearFaults()
          expect(await drive(id)).toMatchObject({ state: 'captured' })
          expect(closes()).toEqual([TABLE])
          expect(charged()).toBe(WHOLE)
        },
      )

      it('one card with no answer and an item added meanwhile: that card is asked first, then it leaves', async () => {
        await several()
        const { id } = await shared()
        beforeCard(1, () => {
          engine.fault('capture', { kind: 'land_then_timeout' })
          engine.failReads()
        })
        await preparePayment(env(), target(id), deps()).catch((error) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
        added()
        expect(closes()).toEqual([])
        expect(calls('moveRows')).toBe(0)
        engine.clearFaults()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(charged()).toBe(WHOLE)
        expect(tillTook()).toEqual([{ table: PAYMENT_TABLE, paid: WHOLE, lines: ['2001', '2002'] }])
        expect(rowsOn(TABLE)).toEqual(['2001'])
      })

      /** The worker dies with one card charged and the other not yet. */
      const betweenCards = async (id: string) => {
        beforeCard(2, () => {
          throw new Killed('between')
        })
        // The thrown call is a capture with no answer: it is asked again with its own key.
        await runs(id, 1)
        beforeCapture = () => {}
      }

      it('the worker stops between two cards and the bill stays as it was: closed where it stands', async () => {
        await several()
        const { id } = await shared()
        await betweenCards(id)
        expect(charged()).toBe(100)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([TABLE])
        expect(charged()).toBe(WHOLE)
      })

      describe('the worker dies right after one card of two is charged', () => {
        const told = checkFailedTold({
          pool: () => pool,
          query,
          venue: () => ({ tenantId, venueId: demo.venueId }),
          staff: () => staff().actor,
        })
        /** One card charged, the other never asked for; the turn and the run are gone. */
        async function oneCharged(switches: Parameters<typeof reset>[0] = {}) {
          await several(switches)
          const made = await shared()
          await killAfter(made.id, 'capture', 'done')
          expect([100, WHOLE - 100]).toContain(charged())
          return made
        }

        it('the bill is as it was: the other card is charged and it closes where it stands', async () => {
          const { id } = await oneCharged()
          await recovered(id)
          expect(await drive(id)).toMatchObject({ state: 'captured' })
          expect(closes()).toEqual([TABLE])
          expect(charged()).toBe(WHOLE)
        })

        /** The prepare jobs that one run queues for itself. */
        const queuedByOneRun = async (id: string) => {
          queued = []
          await runs(id, 1)
          return queued.filter((job) => job.startsWith(JOB_NAMES.paymentPrepare)).length
        }

        it('the run that learns of the charge queues the next one at once, for the other card', async () => {
          const { id } = await oneCharged()
          const already = charged()
          await recovered(id)
          expect(await queuedByOneRun(id)).toBe(1)
          expect(charged()).toBe(already)
          expect(await queuedByOneRun(id)).toBe(0)
          expect(charged()).toBe(WHOLE)
        })

        it('while the charge still has no answer, no run queues another at once', async () => {
          const { id } = await oneCharged()
          const already = charged()
          await recovered(id)
          // The provider answers neither the charge nor the question about it.
          beforeCapture = () => {
            throw new Error('no answer')
          }
          engine.failReads()
          for (let run = 0; run < 3; run += 1) expect(await queuedByOneRun(id)).toBe(0)
          expect(charged()).toBe(already)
          beforeCapture = () => {}
          engine.clearFaults()
          expect(await queuedByOneRun(id)).toBe(1)
        })

        describe('two charges have no answer, and paying stops at the venue', () => {
          /** Both cards asked for in one run, and the provider answered neither charge nor question. */
          async function bothUnanswered(kind: 'land_then_timeout' | 'timeout_before') {
            await several()
            const { id } = await shared()
            beforeCapture = () => {
              engine.fault('capture', { kind })
              engine.failReads()
            }
            await runs(id, 1)
            expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
            expect(charged()).toBe(kind === 'timeout_before' ? 0 : WHOLE)
            await query(
              'update restro.payment_accounts set paying_paused_at = now() where venue_id = $1',
              [demo.venueId],
            )
            beforeCapture = () => {}
            engine.clearFaults()
            await recovered(id)
            return id
          }

          it('both were taken: no run queues another at once, neither before the last answer nor after', async () => {
            const id = await bothUnanswered('land_then_timeout')
            const heldCards = async () =>
              (await holdsOf(id)).filter((hold) => hold.state === 'held').length
            expect(await queuedByOneRun(id)).toBe(0)
            expect(await heldCards()).toBe(1)
            expect(await queuedByOneRun(id)).toBe(0)
            expect(await heldCards()).toBe(0)
            expect(await stored(id)).toMatchObject({ captured_minor: String(WHOLE) })
          })

          it('neither was taken: the payment ends there, and no run is queued for a card', async () => {
            const id = await bothUnanswered('timeout_before')
            expect(await queuedByOneRun(id)).toBe(0)
            expect((await stored(id))?.state).not.toBe('checked')
            expect(charged()).toBe(0)
          })
        })

        it('an item was added meanwhile: the lines leave first, and the other card is charged there', async () => {
          const { id } = await oneCharged()
          const already = charged()
          added()
          let movedFirst: unknown = null
          // The charge with no answer is asked again first; the second call is the other card.
          beforeCard(2, () => {
            movedFirst = rowsOn(TABLE)
          })
          await recovered(id)
          expect(charged()).toBe(already)
          expect(await drive(id)).toMatchObject({ state: 'captured' })
          expect(movedFirst).toEqual(['2001'])
          expect(charged()).toBe(WHOLE)
          expect(tillTook()).toEqual([
            { table: PAYMENT_TABLE, paid: WHOLE, lines: ['2001', '2002'] },
          ])
          expect(rowsOn(TABLE)).toEqual(['2001'])
          expect(await alertsOf(id)).toEqual([])
        })

        it('an item was added and no payment table is free: it waits with its lines claimed, then refunds', async () => {
          const { id, lines } = await oneCharged()
          const already = charged()
          added()
          for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
          await runs(id, 4)
          expect(await stored(id)).toMatchObject({ state: 'isolated', captured_minor: null })
          expect(closes()).toEqual([])
          expect(charged()).toBe(already)
          expect(await alertsOf(id)).toEqual([])
          expect(await slot('1')).toBeNull()
          expect(await payingAgain(lines)).toBe(false)
          await clockOut(id)
          await runs(id, 2)
          await endedRefunded(id, already)
        })

        // The payment table is claimed and nothing can be moved to it (#1510).
        it.each([
          ['closed in cash', () => waiter().closeBill(billNow())],
          [
            'one item short',
            () => {
              const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
              waiter().voidLine(bill?.id as string, bill?.rows[1]?.id as string)
            },
          ],
        ] as const)(
          'the bill is %s meanwhile: refunded once, and no alert about items that never moved',
          async (_name, change) => {
            const { id } = await oneCharged()
            const already = charged()
            change()
            await runs(id, 6)
            expect(await refundsOf(id)).toMatchObject([
              { amount_minor: String(already), origin: 'share_ended' },
            ])
            // It is being undone, so a run that was late to the move sends none.
            expect(await setsOut(id)).toMatchObject({ status: 'refused', code: 'payment_moved_on' })
            await sendRefunds()
            await runs(id, 4)
            expect(await stored(id)).toMatchObject({
              state: 'released',
              reason: 'share_refunded',
              captured_minor: null,
              payment_table_id: null,
            })
            // The alert of every payment stopped before its close, and none about items.
            expect(await alertsOf(id)).toEqual(['payment_check_failed'])
            expect(charged()).toBe(already)
            expect(await refundsOf(id)).toHaveLength(1)
            expect([closes().length, calls('moveRows')]).toEqual([0, 0])
            // Neither the sheet nor the Log says that the bill was moved to a payment table.
            expect(await shownSteps(id)).not.toContain('isolated')
            expect(await loggedSteps(id)).toEqual(await shownSteps(id))
          },
        )

        it('one of three cards charged and the bill changed: both places say so, before and after the refund (#1516)', async () => {
          await several()
          const { id } = await shared([100, 200, 'rest'])
          await killAfter(id, 'capture', 'done')
          const already = charged()
          const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
          waiter().voidLine(bill?.id as string, bill?.rows[1]?.id as string)
          await runs(id, 6)
          expect((await holdsOf(id)).filter((hold) => hold.state === 'captured')).toHaveLength(1)
          const refund = { amount_minor: String(already), origin: 'share_ended' }
          expect(await refundsOf(id)).toMatchObject([refund])
          expect(await told(id)).toEqual(toldEverywhere('charged'))
          await sendRefunds()
          await runs(id, 4)
          expect(await stored(id)).toMatchObject({ state: 'released', reason: 'share_refunded' })
          expect(await refundsOf(id)).toMatchObject([refund])
          expect(await told(id)).toEqual(toldEverywhere('charged'))
        })

        it('a waiter closed the bill meanwhile: nothing more is charged, and the charged card goes back', async () => {
          const { id } = await oneCharged()
          const already = charged()
          waiter().closeBill(billNow())
          await runs(id, 6)
          expect(charged()).toBe(already)
          expect(await refundsOf(id)).toMatchObject([
            { amount_minor: String(already), origin: 'share_ended' },
          ])
          expect(closes()).toEqual([])
        })
      })

      it('a card is short and no payment table is free: it waits with its lines claimed, then refunds', async () => {
        await several()
        const { id, lines } = await shared()
        for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
        for (let run = 0; run < 8; run += 1) {
          engine.fault('capture', { kind: 'refuse' })
          await runs(id, 1)
        }
        engine.clearFaults()
        expect(await stored(id)).toMatchObject({ state: 'isolated', reason: 'share_short' })
        // Its sheet says that it waits for a payment table, not that the bill stays where it was.
        expect((await shownSteps(id)).at(-1)).toBe('queued')
        expect(await alertsOf(id)).toEqual([])
        expect(await payingAgain(lines)).toBe(false)
        await clockOut(id)
        await runs(id, 2)
        await endedRefunded(id, WHOLE - 100)
      })

      it('every card charged and no payment table free: a manager is asked, and nothing is refunded', async () => {
        await several()
        const { id } = await shared()
        beforeCard(2, () => {
          for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
          added()
        })
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
        expect(closes()).toEqual([])
        expect(await refundsOf(id)).toEqual([])
      })

      it.each([
        ['closed', { kind: 'landsThenHangs' }, 'captured'],
        ['still open', { kind: 'hang' }, 'unconfirmed'],
      ] as const)(
        'no answer to the close, and the bill is %s: read back, never guessed',
        async (_name, how, state) => {
          await several(PROVES)
          const { id } = await shared()
          fault({ on: 'closeBill', fault: how } as never)
          expect(await drive(id)).toMatchObject({ state })
          expect(closes()).toHaveLength(1)
          expect(charged()).toBe(WHOLE)
          expect(await alertsOf(id)).toEqual(state === 'captured' ? [] : ['payment_unconfirmed'])
        },
      )

      it('no answer to the close, and a waiter closed the bill for cash: a manager is asked', async () => {
        await several(PROVES)
        const { id } = await shared()
        fault({ on: 'closeBill', fault: { kind: 'hang' } })
        beforeCall = (method) => {
          if (method === 'readClosedBill' && openBills(TABLE).length > 0) {
            waiter().closeBill(billNow())
          }
        }
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        expect(closes()).toHaveLength(1)
      })

      it.each([
        ['capture', 'attempting'],
        ['payAndClose', 'attempting'],
        ['payAndClose', 'done'],
      ] as const)(
        'the worker dies after %s %s: each card once, one close at most',
        async (step, outcome) => {
          await several(PROVES)
          const { id } = await shared()
          await killAfter(id, step, outcome)
          await recovered(id)
          const row = await drive(id)
          expect(charged()).toBe(WHOLE)
          expect(closes().length).toBeLessThanOrEqual(1)
          // A close that may have been sent is never sent again.
          const asked = step === 'payAndClose' && outcome === 'attempting'
          expect(row).toMatchObject({ state: asked ? 'unconfirmed' : 'captured' })
        },
      )

      it.each(['attempting', 'done'] as const)(
        'the worker dies as the lines leave after the first card, %s: each card once, one close',
        async (outcome) => {
          await several()
          const { id } = await shared()
          beforeCard(2, added)
          await killAfter(id, 'isolateLines', outcome)
          await recovered(id)
          expect(await drive(id)).toMatchObject({ state: 'captured' })
          expect(charged()).toBe(WHOLE)
          expect(tillTook()).toEqual([
            { table: PAYMENT_TABLE, paid: WHOLE, lines: ['2001', '2002'] },
          ])
          expect(rowsOn(TABLE)).toEqual(['2001'])
          expect(await alertsOf(id)).toEqual([])
        },
      )

      it("linked tables, two cards for both tables' bills: a payment table, and both visits end", async () => {
        await several()
        await linked()
        await readFloor()
        const { id } = await shared([100, 'rest'], false, undefined, [
          ...(await linesOf('1')),
          ...(await linesOf('2')),
        ])
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([PAYMENT_TABLE])
        expect(await read('1')).toMatchObject({ ended: true })
        expect(await read('2')).toMatchObject({ ended: true })
      })

      it('tips: each card with its own, closed on the same bill for the whole', async () => {
        await several(TIPS)
        await tipsAllowed()
        const { id } = await shared([100, 'rest'], true)
        expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2250' })
        expect(charged()).toBe(WHOLE + 100)
        expect(closes()).toEqual([TABLE])
        expect(tillTook()).toEqual([
          { table: TABLE, paid: 2_250, lines: ['2001', '2002', TIP_ITEM] },
        ])
      })

      it('tips, and an item added at the second card: the payment table closes for what was taken', async () => {
        await several(TIPS)
        await tipsAllowed()
        const { id } = await shared([100, 'rest'], true)
        beforeCard(2, added)
        expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2250' })
        expect(tillTook()).toEqual([
          { table: PAYMENT_TABLE, paid: 2_250, lines: ['2001', '2002', TIP_ITEM] },
        ])
        expect(rowsOn(TABLE)).toEqual(['2001'])
      })

      it.each(['stays', 'changes'] as const)(
        'a prepayment comes off the bill, which %s: closed once for what the cards paid',
        async (bill) => {
          await several(PREPAID)
          const { id } = await shared([100, 'rest'], false, async (made) => {
            await prepaid(made)
            await query(
              'update restro.payments set shared_minor = shared_minor - 1000 where id = $1',
              [made],
            )
          })
          if (bill === 'changes') beforeCard(2, added)
          expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '1150' })
          expect(charged()).toBe(1_150)
          expect(tillTook()).toMatchObject([
            { table: bill === 'stays' ? TABLE : PAYMENT_TABLE, paid: 1_150 },
          ])
          expect(await alertsOf(id)).toEqual([])
        },
      )

      it('a POS that takes several payments per close but does not refuse a changed bill: a payment table', async () => {
        await several({ closeRefusesChangedBill: false })
        const { id } = await shared()
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([PAYMENT_TABLE])
        expect(charged()).toBe(WHOLE)
      })

      it('a POS that refuses a changed bill but takes one payment per close: the bill is not shared', async () => {
        await several({ severalPaymentsPerClose: false })
        await expect(shared()).rejects.toThrow('refused')
      })
    })

    describe('linked tables', () => {
      it("one payment for both tables' bills takes today's route", async () => {
        await reset(OWN)
        await linked()
        const lines = [...(await linesOf('1')), ...(await linesOf('2'))]
        expect(lines).toHaveLength(3)
        expect(await drive(await held('1', lines, true))).toMatchObject({ state: 'captured' })
        expect(closes()).toHaveLength(1)
        expect(closes()[0]).not.toBe(TABLE)
      })

      it.each(['before the money', 'after the money'] as const)(
        'a linked table the POS emptied keeps its visit while their one payment is still going, read %s',
        async (when) => {
          await reset(OWN)
          await linked()
          const lines = [...(await linesOf('1')), ...(await linesOf('2'))]
          const id = await held('1', lines, true)
          const ended: unknown[] = []
          const readBoth = async () => {
            // The POS closed the emptied bill of each table: its items are on the payment table.
            ended.push(openBills(TABLE).length, openBills(POS_TABLES['2']).length)
            for (const number of NUMBERS)
              ended.push(((await read(number)) as { ended?: boolean }).ended)
          }
          if (when === 'before the money') {
            beforeCapture = async () => {
              beforeCapture = () => {}
              await readBoth()
            }
          } else {
            beforeCall = async (method) => {
              if (method !== 'payAndClose') return
              beforeCall = () => {}
              await readBoth()
            }
          }
          expect(await drive(id)).toMatchObject({ state: 'captured' })
          expect(ended).toEqual([0, 0, false, false])
          expect(await read('1')).toMatchObject({ ended: true })
          expect(await read('2')).toMatchObject({ ended: true })
        },
      )

      it("the whole of one table's bill is closed where it stands, and the other table's stays", async () => {
        await reset(OWN)
        await linked()
        const id = await held('1', await linesOf('1'))
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toEqual([TABLE])
        expect(rowsOn(POS_TABLES['2'])).toEqual(['2002'])
        expect(await read('2')).toMatchObject({ ended: false })
      })
    })

    describe('an order of the table', () => {
      it.each(['waiting', 'unconfirmed'])(
        "%s: a line may still land on the bill, so today's route",
        async (state) => {
          await reset(OWN)
          const id = await wholeHeld()
          const sent = await order(state)
          if (state === 'unconfirmed') await unconfirmedPause()
          for (let run = 0; run < 3; run += 1) {
            await preparePayment(env(), target(id), deps()).catch((error) => {
              if (!(error instanceof PaymentStepRetry)) throw error
            })
            await pass(id, BETWEEN_RUNS_MS)
          }
          expect(closes()).not.toContain(TABLE)
          await orderIs(sent, 'not_sent')
          // Somebody dealt with it: the table's pause, which also holds paying back, is lifted.
          await query('update restro.pauses set lifted_at = now() where lifted_at is null')
          expect(await drive(id)).toMatchObject({ state: 'captured' })
        },
      )

      describe('on a POS that is asked for its prices right before an order (D222)', () => {
        const ARTICLE = '2003'
        const itemId = newId('nd')
        const ASKS = { ...OWN, readsCurrentPrices: true } as const
        const price = () =>
          sim.host.engine.state.articles.find((one) => one.id === ARTICLE)?.priceMinor as number
        const sendOrders = (budgets = simBudgets(simClock)) =>
          sendTableOrders(
            env(),
            { tenantId, venueId: demo.venueId, tableId: tableId('1') },
            {
              sim: policy,
              budgets,
              connectorFor,
              timings: TIMINGS,
              readBackEveryMs: 1_000,
              sleep: async (ms) => {
                simClock.advance(ms)
              },
            },
          )
        const orderNow = async (id: string) =>
          (
            await query<{ state: string; reason: string | null }>(
              'select state, reason from restro.sent_orders where id = $1',
              [id],
            )
          )[0]

        beforeAll(async () => {
          await query(
            `insert into restro.nodes (id, tenant_id, node_type) values ($1, $2, 'item')`,
            [itemId, tenantId],
          )
          await query(
            `insert into restro.source_links
               (tenant_id, integration_id, external_type, external_id, node_id)
             values ($1, $2, 'article', $3, $4)`,
            [tenantId, demo.integrationId, ARTICLE, itemId],
          )
        })

        it.each([
          ['the price stayed', 0, { state: 'added', reason: null }],
          ['the price went up meanwhile', 150, { state: 'not_sent', reason: 'price_changed' }],
        ] as const)(
          'sent while the bill is being closed, %s: it waits, and its prices are asked after the close',
          async (_name, more, settled) => {
            await reset(ASKS)
            const id = await wholeHeld()
            let sent = ''
            beforeCapture = async () => {
              sent = await order('waiting', { itemId, unitMinor: price() })
              expect(await sendOrders()).toEqual([])
            }
            beforeCall = async (method) => {
              if (method !== 'payAndClose') return
              beforeCall = () => {}
              expect(await sendOrders()).toEqual([])
              expect(calls('listPrices')).toBe(0)
              sim.host.engine.waiter.setPrice(ARTICLE, price() + more)
            }
            expect(await drive(id)).toMatchObject({ state: 'captured' })
            expect(closes()).toEqual([TABLE])
            expect(await orderNow(sent)).toMatchObject({ state: 'waiting' })
            expect(calls('listPrices')).toBe(0)

            // A waiter opens the next bill, as this till asks for before a guest's order.
            waiter().addRound(TABLE, [{ article: '2002' }])
            expect(await sendOrders()).toMatchObject([{ sentOrderId: sent, ...settled }])
            expect(calls('listPrices')).toBe(1)
            expect(rowsOn(TABLE)).toEqual(more === 0 ? ['2002', ARTICLE] : ['2002'])
            expect(tillTook()).toEqual([{ table: TABLE, paid: 2_150, lines: ['2001', '2002'] }])
            expect(await slot('1')).toBeNull()
          },
        )

        it('whose prices are being asked: the payment waits for it, and never closes the bill it lands on', async () => {
          await reset(ASKS)
          const id = await wholeHeld()
          const sent = await order('waiting', { itemId, unitMinor: price() })
          let asked = false
          beforeCall = async (method) => {
            if (method !== 'readCurrentPrices') return
            beforeCall = () => {}
            asked = true
            expect(await slot('1')).toBe(sent)
            expect(await orderNow(sent)).toMatchObject({ state: 'waiting' })
            await preparePayment(env(), target(id), deps())
            expect(await slot('1')).toBe(sent)
            expect(await stored(id)).toMatchObject({ captured_minor: null })
            expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
          }
          expect(await sendOrders()).toMatchObject([{ sentOrderId: sent, state: 'added' }])
          expect(asked).toBe(true)
          expect(queued.some((job) => job.startsWith(JOB_NAMES.paymentPrepare))).toBe(true)

          expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2150' })
          expect(closes()).toHaveLength(1)
          expect(closes()).not.toContain(TABLE)
          expect(rowsOn(TABLE)).toEqual([ARTICLE])
          expect(await slot('1')).toBeNull()
        })

        it('has the table while the payment has the POS: neither waits for the other for good', async () => {
          await reset(ASKS)
          const id = await wholeHeld()
          const sent = await order('waiting', { itemId, unitMinor: price() })
          // One worker: its jobs share the one chain of calls to this POS, which is busy at first.
          const budgets = simBudgets(simClock)
          const other = new PosTurn(budgets)
          expect(await other.take(demo.integrationId)).toBe(true)
          const asked = vi.spyOn(budgets, 'chainOf')
          const paying = preparePayment(env(), target(id), { ...deps(), budgets }).catch(
            (error) => {
              if (!(error instanceof PaymentStepRetry)) throw error
            },
          )
          await expect.poll(() => asked.mock.calls.length).toBe(1)
          const sending = sendOrders(budgets)
          await expect.poll(() => slot('1')).toBe(sent)
          // The payment is next on the POS, and the order, which has the table, is behind it.
          other.release()
          await paying
          expect(await sending).toMatchObject([{ sentOrderId: sent, state: 'added' }])
          expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2150' })
          expect(closes()).not.toContain(TABLE)
          expect(rowsOn(TABLE)).toEqual([ARTICLE])
          expect(await slot('1')).toBeNull()
        })
      })
    })

    describe('the card provider', () => {
      it('refuses the money: nothing is closed, and the bill is as it was', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        engine.fault('capture', { kind: 'refuse', code: 'capture_refused' })
        expect(await drive(id)).toMatchObject({ state: 'released', reason: 'capture_refused' })
        expect(closes()).toEqual([])
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
        expect(await slot('1')).toBeNull()
        expect(await read('1')).toMatchObject({ ended: false })
        expect((await payStart('1', await linesOf('1'), true)).ok).toBe(true)
      })

      it('no longer knows Restro at the club: no money, no close, and the turn is given back', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        beforeCapture = () => {
          engine.refuseAccess(providerRef(accountRef), 'access')
        }
        const row = await drive(id, 6)
        expect(row?.captured_minor).toBeNull()
        expect(closes()).toEqual([])
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
        expect(await slot('1')).toBeNull()
      })

      it.each([
        ['its turn', 1],
        ['the last check', 2],
      ])('paying is stopped at the club at %s: nothing charged or closed', async (_at, nth) => {
        await reset(OWN)
        const id = await wholeHeld()
        let reads = 0
        beforeCall = async (method) => {
          if (method !== 'readTable') return
          reads += 1
          if (reads !== nth) return
          await query(
            'update restro.payment_accounts set paying_paused_at = now() where venue_id = $1',
            [demo.venueId],
          )
        }
        const row = await drive(id)
        expect(reads).toBeGreaterThanOrEqual(nth)
        expect(row).toMatchObject({ state: 'released', captured_minor: null })
        expect(closes()).toEqual([])
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
        expect(await slot('1')).toBeNull()
        expect(await read('1')).toMatchObject({ ended: false })
      })
    })

    describe('the worker dies', () => {
      it.each([
        ['capture', 'attempting', 1],
        ['capture', 'done', 1],
        ['payAndClose', 'done', 1],
      ] as const)('after %s %s: one charge, one close', async (step, outcome, sends) => {
        await reset(PROVES)
        const id = await wholeHeld()
        await killAfter(id, step, outcome)
        await recovered(id)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toHaveLength(sends)
        expect(tillTook()).toEqual([{ table: TABLE, paid: 2_150, lines: ['2001', '2002'] }])
        expect(await alertsOf(id)).toEqual([])
        expect(await slot('1')).toBeNull()
      })

      it('after the POS answered "already done" and a waiter had closed the bill: a manager is asked', async () => {
        await reset({ ...PROVES, receiptNumberOnClose: true })
        const id = await wholeHeld()
        await killAfter(id, 'payAndClose', 'attempting')
        waiter().closeBill(billNow())
        await query(
          `insert into restro.payment_steps
             (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
              source, actor, job_id)
           select tenant_id, venue_id, id, 'payAndClose', 'refused', 'already_done', id || '-close',
                  'worker', 'system', 'test-seed'
             from restro.payments where id = $1`,
          [id],
        )
        await recovered(id)
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        expect(closes()).toEqual([])
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
      })

      it('the bill closes before this payment is settled: the visit ends only after it', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        await killAfter(id, 'payAndClose', 'attempting')
        waiter().closeBill(billNow())
        for (const _ of [1, 2, 3]) expect(await read('1')).toMatchObject({ ended: false })
        await recovered(id)
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        expect(await read('1')).toMatchObject({ ended: true })
      })

      it('another run has the table’s turn after the money: the close waits for it', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        beforeCapture = async () => {
          await turnOf(newId('so'))
        }
        expect(await drive(id, 4)).toMatchObject({ state: 'checked', captured_minor: '2150' })
        expect(closes()).toEqual([])
        beforeCapture = () => {}
        await turnOf(null)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(closes()).toHaveLength(1)
      })

      it('after the close is recorded as sent: never sent twice, and a manager is asked', async () => {
        await reset(PROVES)
        const id = await wholeHeld()
        await killAfter(id, 'payAndClose', 'attempting')
        await recovered(id)
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(closes()).toEqual([])
        expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
        expect(await slot('1')).toBeNull()
      })

      it.each([
        ['payAndClose', 'refused'],
        ['isolateLines', 'attempting'],
        ['isolateLines', 'done'],
      ] as const)('after it left the table, at %s %s: still one charge', async (step, outcome) => {
        await reset(PROVES)
        const id = await wholeHeld()
        let changed = false
        beforeCall = (method) => {
          if (method !== 'payAndClose' || changed) return
          changed = true
          waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() })
        }
        await killAfter(id, step, outcome)
        await recovered(id)
        expect(await drive(id)).toMatchObject({ state: 'captured' })
        expect(tillTook()).toEqual([
          {
            table: expect.stringMatching(/^(39001|pay main 2)$/),
            paid: 2_150,
            lines: ['2001', '2002'],
          },
        ])
        expect(rowsOn(TABLE)).toEqual(['2001'])
      })
    })

    it('the close is refused for another reason: a manager is asked, and it is not sent again', async () => {
      await reset(OWN)
      const id = await wholeHeld()
      fault({ on: 'closeBill', times: 20, fault: { kind: 'refuse', code: 'busy' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_refused' })
      expect(closes()).toHaveLength(1)
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
    })

    it('answered "Paid twice": nothing more is sent to the POS, and its refund ends it', async () => {
      await reset(OWN)
      const id = await wholeHeld()
      fault({ on: 'closeBill', times: 20, fault: { kind: 'refuse', code: 'busy' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
      waiter().closeBill(billNow())
      await accept({
        type: 'payment.answer',
        paymentId: id,
        answering: 'close',
        answer: 'paid_twice',
      } as ServiceCommand)
      const sent = closes().length
      queued = []
      await pass(id, 30 * 60_000)
      await recoverPayments({ pool, log, now: () => clock, queue }, deps())
      expect(queued.filter((job) => job.includes(id))).toEqual([])
      expect(await drive(id, 2)).toMatchObject({ state: 'unconfirmed', reason: 'paid_twice' })
      expect([closes().length, calls('moveRows')]).toEqual([sent, 0])
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed'])
    })

    // A payment table that was claimed but never used (#1510): the money is taken, the bill loses an
    // item, and nothing can be moved, so the guests' own table is still where the bill stands.
    describe('a payment table claimed with nothing moved to it', () => {
      const voided = () => {
        const bill = sim.host.engine.state.bills.find((one) => one.id === billNow())
        waiter().voidLine(bill?.id as string, bill?.rows[1]?.id as string)
      }
      const askedOf = async (id: string) =>
        (
          await query<{ details: Record<string, unknown> }>(
            `select details from restro.alerts
              where subject_id = $1 and kind = 'payment_unconfirmed' and done_at is null`,
            [id],
          )
        )[0]?.details
      const sentMoves = (id: string) =>
        query(
          `select outcome from restro.payment_steps
            where payment_id = $1 and step = 'isolateLines' order by seq`,
          [id],
        )

      it.each(['money', 'close', 'sent'] as const)(
        'an item cancelled at %s: staff are pointed to the guests’ own table',
        async (step) => {
          await reset(OWN)
          const id = await wholeHeld()
          expect(await changedAt(id, step, voided)).toMatchObject({ state: 'unconfirmed' })
          expect((await stored(id))?.payment_table_id).not.toBeNull()
          expect(await sentMoves(id)).toEqual([])
          expect(calls('moveRows')).toBe(0)
          expect(await askedOf(id)).toMatchObject({ ownTable: true })
        },
      )

      it('and the bill closed in cash after: "Paid twice" is offered, and the server takes it', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await changedAt(id, 'close', voided)).toMatchObject({ state: 'unconfirmed' })
        waiter().closeBill(billNow())
        expect(await askedOf(id)).toMatchObject({ ownTable: true })
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'paid_twice',
        } as ServiceCommand)
        expect(await drive(id, 3)).toMatchObject({ state: 'unconfirmed', reason: 'paid_twice' })
        expect([closes().length, calls('moveRows')]).toEqual([0, 0])
      })

      const added = () => waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() })

      const moves = (...outcomes: string[]) => outcomes.map((outcome) => ({ outcome }))

      it('a move with no answer counts as made: staff are pointed to the payment table', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        fault({ on: 'moveRows', times: 20, fault: { kind: 'hang' } })
        let lacks = true
        beforeCall = (method) => {
          if (method === 'payAndClose' && lacks) {
            added()
            lacks = false
          }
        }
        for (let run = 0; run < 20 && (await sentMoves(id)).length < 2; run += 1) await drive(id, 1)
        expect(await sentMoves(id)).toEqual(moves('attempting', 'unknown'))
        // One of the payment's own items is cancelled, so no later move can settle it.
        voided()
        expect(await drive(id)).toMatchObject({ state: 'unconfirmed' })
        expect(new Set((await sentMoves(id)).map((step) => step.outcome))).toEqual(
          new Set(['attempting', 'unknown']),
        )
        expect(await askedOf(id)).toBeDefined()
        expect(await askedOf(id)).not.toHaveProperty('ownTable')
        const told = ['queued', 'isolated', 'unconfirmed']
        expect((await shownSteps(id)).slice(-3)).toEqual(told)
        expect((await loggedSteps(id)).slice(-3)).toEqual(told)
      })

      it('a refusal after a move with no answer proves nothing about the first one', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        fault({ on: 'moveRows', times: 1, fault: { kind: 'hang' } })
        fault({ on: 'moveRows', times: 20, fault: { kind: 'refuse', code: 'busy' } })
        expect(await changedAt(id, 'close', added)).toMatchObject({ state: 'unconfirmed' })
        expect(await sentMoves(id)).toEqual(moves('attempting', 'unknown', 'attempting', 'refused'))
        expect(await askedOf(id)).toBeDefined()
        expect(await askedOf(id)).not.toHaveProperty('ownTable')
      })

      it('a move the POS refused moved nothing: staff are pointed to the guests’ own table', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        fault({ on: 'moveRows', times: 20, fault: { kind: 'refuse', code: 'busy' } })
        expect(await changedAt(id, 'close', added)).toMatchObject({ state: 'unconfirmed' })
        expect(await sentMoves(id)).toEqual(moves('attempting', 'refused'))
        expect(rowsOn(TABLE)).toEqual(['2001', '2001', '2002'])
        expect(await askedOf(id)).toMatchObject({ ownTable: true })
      })

      it('the payment’s steps say that it waited for a payment table, not that it moved there', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        await changedAt(id, 'close', voided)
        const told = ['queued', 'queued', 'unconfirmed']
        expect((await shownSteps(id)).slice(-3)).toEqual(told)
        expect((await loggedSteps(id)).slice(-3)).toEqual(told)
      })

      it('once staff are asked, no move is sent after all', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await changedAt(id, 'close', voided)).toMatchObject({ state: 'unconfirmed' })
        expect(await setsOut(id)).toMatchObject({ status: 'refused', code: 'payment_moved_on' })
        expect(await sentMoves(id)).toEqual([])
      })

      /** A payment whose claimed table was never used, its bill closed in cash, and the answer. */
      const answered = async (answer: string) => {
        const id = await wholeHeld()
        expect(await changedAt(id, 'close', voided)).toMatchObject({ state: 'unconfirmed' })
        waiter().closeBill(billNow())
        const claimed = (await stored(id))?.payment_table_id
        expect(claimed).toMatch(/^tb_/)
        await accept({
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer,
        } as ServiceCommand)
        return { id, claimed: claimed as string }
      }
      const leaseOf = async (claimed: string) =>
        (
          await query<{ holder: string | null }>(
            `select holder from restro.locks where scope = 'payment_table' and key = $1`,
            [claimed],
          )
        )[0]?.holder
      /** The till shows no bill on the guests' table: true when one of three readings ends the visit. */
      const visitEnds = async () => {
        for (let reading = 0; reading < 3; reading += 1) {
          const answer = await read('1')
          if ('ended' in answer && answer.ended) return true
        }
        return false
      }

      it.each([
        ['paid_twice', 'unconfirmed'],
        ['receipt_printed', 'captured'],
        ['close_on_till', 'captured'],
      ])(
        'answered %s: the payment table is given back, and the visit ends',
        async (answer, state) => {
          await reset(OWN)
          const { id, claimed } = await answered(answer)
          expect(await visitEnds()).toBe(false)
          expect(await drive(id, 3)).toMatchObject({ state, payment_table_id: null })
          expect(await leaseOf(claimed)).toBeNull()
          expect(await visitEnds()).toBe(true)
          expect([closes(), calls('moveRows')]).toEqual([[], 0])
        },
      )

      it('"Paid twice" with the worker gone since: recovery gives the table back', async () => {
        await reset(OWN)
        const { id, claimed } = await answered('paid_twice')
        await recovered(id)
        expect(await drive(id, 1)).toMatchObject({ payment_table_id: null })
        expect(await leaseOf(claimed)).toBeNull()
        // Nothing is left to do about its table, so nothing is queued for it again.
        queued = []
        await pass(id, 30 * 60_000)
        await recoverPayments({ pool, log, now: () => clock, queue }, deps())
        expect(queued).toEqual([])
      })

      it('"Paid twice": the next bill that changes gets the table at once', async () => {
        await reset(OWN)
        const { id, claimed } = await answered('paid_twice')
        // A waiter uses the bar's other payment table, so the one given back is the only one.
        const [name] = await query<{ number: string }>(
          'select number from restro.tables where id = $1',
          [claimed],
        )
        const other = name?.number === 'PM1' ? PAYMENT_TABLES[1] : PAYMENT_TABLES[0]
        waiter().addRound(other as string, [{ article: '2002' }])
        const next = await held('2', await linesOf('2'), true)
        const row = await changedAt(next, 'close', () =>
          waiter().addRound(POS_TABLES['2'], [{ article: '2001' }], {
            bill: openBills(POS_TABLES['2'])[0]?.id as string,
          }),
        )
        expect(row).toMatchObject({ state: 'captured', payment_table_id: null })
        expect(rowsOn(POS_TABLES['2'])).toEqual(['2001'])
        expect(await stored(id)).toMatchObject({
          state: 'unconfirmed',
          reason: 'paid_twice',
          payment_table_id: null,
        })
      })

      it('"Paid twice" with a bill on the payment table: it is not given back, nor touched', async () => {
        await reset(OWN)
        const { id, claimed } = await answered('paid_twice')
        for (const table of PAYMENT_TABLES) waiter().addRound(table, [{ article: '2002' }])
        expect(await drive(id, 3)).toMatchObject({ payment_table_id: claimed })
        expect(await leaseOf(claimed)).toBe(id)
        expect(closes()).toEqual([])
        expect(PAYMENT_TABLES.map(rowsOn)).toEqual([['2002'], ['2002']])
      })

      it('while staff have not answered, the table stays held, the card refunded or not', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        expect(await changedAt(id, 'close', voided)).toMatchObject({ state: 'unconfirmed' })
        const claimed = (await stored(id))?.payment_table_id as string
        const keeps = async () => {
          await pass(id, 30 * 60_000)
          expect(await drive(id, 1)).toMatchObject({ payment_table_id: claimed })
          expect(await leaseOf(claimed)).toBe(id)
        }
        await keeps()
        await query('update restro.payments set refunded_minor = captured_minor where id = $1', [
          id,
        ])
        await keeps()
      })

      it('a move with no answer: "Paid twice" is refused, and the table stays held', async () => {
        await reset(OWN)
        const id = await wholeHeld()
        fault({ on: 'moveRows', times: 1, fault: { kind: 'hang' } })
        fault({ on: 'moveRows', times: 20, fault: { kind: 'refuse', code: 'busy' } })
        expect(await changedAt(id, 'close', added)).toMatchObject({ state: 'unconfirmed' })
        const claimed = (await stored(id))?.payment_table_id as string
        const command = {
          type: 'payment.answer',
          paymentId: id,
          answering: 'close',
          answer: 'paid_twice',
        } as ServiceCommand
        expect((await applyService(pool, command, staff())).result).toMatchObject({
          status: 'refused',
          code: 'payment_answer_not_asked',
        })
        expect(await drive(id, 3)).toMatchObject({ payment_table_id: claimed })
        expect(await leaseOf(claimed)).toBe(id)
      })
    })

    it('the bill is refused as changed every time: it leaves once, and closes once', async () => {
      await reset(OWN)
      const id = await wholeHeld()
      let on = ''
      beforeCall = (method) => {
        if (method === 'payAndClose' && on === '') {
          on = 'changed'
          waiter().addRound(TABLE, [{ article: '2001' }], { bill: billNow() })
        } else if (method === 'readTable' && on === 'changed') {
          on = 'twice'
          waiter().addRound(TABLE, [{ article: '2002' }], { bill: billNow() })
        }
      }
      expect(await drive(id)).toMatchObject({ state: 'captured' })
      expect(closes()).toHaveLength(2)
      expect(rowsOn(TABLE)).toEqual(['2001', '2002'])
    })
  },
)
