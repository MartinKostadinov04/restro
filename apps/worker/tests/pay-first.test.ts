// Pay-first items (#113) on Postgres through the worker's real code, against a real simulator
// server over HTTP and the simulated card provider. A guest's Send of a pay-first sent order is held at
// the provider, entered on a free payment table as one sent order that opens its own bill (the
// `pay-first` scenario: the first items open a bill that names itself, notes reach the ticket),
// checked against what the guest agreed, closed and captured; the payment table is free again
// once it reads empty. Where the POS can't open such a bill (Demo Bar's pilot profile) the Send is
// refused before anything is held. The fault scripts time out the entry and the close, before and
// after they land: once the sent order may be on the POS nothing is released on its own, so each ends
// captured or unconfirmed for a manager. While a waiter has the payment tables the payment waits
// in the queue, with nothing entered. A POS total above the hold is never charged; one below is
// captured as the POS has it.

import { createHash, randomUUID } from 'node:crypto'
import {
  type ChangeSet,
  DEFAULT_GUEST_FEATURES,
  DEFAULT_ORDERING_SETTINGS,
  hashTableCode,
  type IntegrationId,
  newId,
  type PaymentJob,
  type PaymentProvider,
  posRef,
  providerRef,
  SERVICE_TIMINGS,
  type ServiceConnector,
  type VenueId,
} from '@restro/core'
import {
  apply,
  changeVenueLanguages,
  createIntegration,
  mapBarsyVenue,
  publishMenu,
  setFloorSource,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { DEFAULT_ROLE_PERMISSIONS } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import {
  applyService,
  GUEST_LIMITS,
  GuestLimiter,
  guestState,
  HOLD_READ_TRIES,
  loadSendMenu,
  type SendMenu,
  type ServiceContext,
  unitPriceMinor,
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
} from '@restro/sim-pos'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { openHoursAround } from '../../../packages/core/src/testing/open-hours'
import { readFloorOf } from '../src/jobs/floor'
import {
  checkPayment,
  type PaymentJobDeps,
  PaymentStepRetry,
  preparePayment,
  withTableNote,
} from '../src/jobs/payments'
import { checkPaymentsAtOldPrices, pricesChangedSinceSend } from '../src/jobs/price-while-paying'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import { SIM_SCENARIO_KEY, serviceConnectorFor } from '../src/service-connectors'
import { accessWatch } from './access-watch'
import { captureStops, duringTheFirstRead, duringTheHold } from './capture-stopped'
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
import { watchedProvider } from './watched-provider'

allowSlowSetup()

/** Demo Bar's two payment tables in the main hall, on the simulator. */
/**
 * Points the venue's account row at another account, as a payment from before its own account was
 * recorded meets it (#1290): one with an account recorded goes on being asked there.
 */
const VENUE_ACCOUNT_IS = `with cards as (update restro.payment_holds set provider_account_ref = null
    where venue_id = $2), asked as (update restro.payments set provider_account_ref = null
    where venue_id = $2)
  update restro.payment_accounts set account_ref = $1 where venue_id = $2`

/** The guests' table at the POS. */
const POS_TABLE = '30001'
/** Another table of the floor: neither the guests' nor a payment table. */
const THIRD_TABLE = '30002'
const PAYMENT_TABLES = ['39001', 'pay main 2']
/** The article the pay-first item is linked to: an Aperol Spritz at 11.00 on the POS. */
const ARTICLE = '2002'
const POS_PRICE = 1_100
/** How long one connector call takes on the simulator's clock: a read is two calls, the limit 5 a second. */
const CALL_MS = 500
/** Short write and read timeouts, so a hanging call is `unknown` quickly. */
const TIMINGS = { ...SERVICE_TIMINGS, readTimeoutMs: 2_000, writeTimeoutMs: TEST_WRITE_TIMEOUT_MS }
/** How much time passes between two runs of a job: its read-back, on both clocks. */
const BETWEEN_RUNS_MS = 5_000
/** The states a run ends in when nobody needs to act. */
const SETTLED = [
  'captured',
  'released',
  'stranded',
  'capture_failed',
  'not_charged',
  'outcome_unknown',
]

describe.skipIf(!hasDatabase)('pay-first items on the payment route', () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  const simClock = new SimPosClock()
  const payClock = new SimPayClock()
  const engine = new SimPayEngine({ clock: payClock })
  const provider = createSimPayProvider({ env: 'test', engine })
  const tenantId = newId('tn')
  let log: Awaited<ReturnType<typeof createLogger>>
  /** The worker's log lines, as JSON. */
  const logged: string[] = []
  const clock = new Date()
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let tableId: `tb_${string}`
  let sittingId: string
  let codeHash: string
  let accountRef: string
  let managerId: string
  const gin = newId('nd')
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
  /** The real connector; each call takes a moment on the simulator's clock. */
  let realConnectorFor = serviceConnectorFor
  const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
    const connector = realConnectorFor(integration, simPolicy)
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

  /** Reads the floor, which records what the connector of the instance's scenario declares. */
  async function readFloor(scenario: string) {
    await query(
      `update restro.integrations set config = config || jsonb_build_object($2::text, $3::text)
        where id = $1`,
      [demo.integrationId, SIM_SCENARIO_KEY, scenario],
    )
    simClock.advance(1100)
    const floor = await readFloorOf(
      { pool, log, now: () => new Date() },
      { tenantId, ...demo },
      { sim: policy, budgets: simBudgets(simClock) },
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
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-pay-first-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Pay-first club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Pay-first club', $2)`,
      [tenantId, `pay-first-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => logged.push(line) },
    })
    sim = createSimServer({ scenario: 'pay-first', print: () => {}, clock: simClock })
    const host = `127.0.0.1:${await sim.listen(0)}`

    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Demo Bar',
      slug: testSlug('pay-first'),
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
    await readFloor('pay-first')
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
    // Open whatever the hour: phones order only while the venue is open (#1338).
    const { serviceDayEndsAt, serviceHours } = openHoursAround(new Date(), venue.timezone)
    await query(
      `update restro.venues
          set service_day_ends_at = $3, settings = jsonb_set(settings, '{ordering}', $2::jsonb)
        where id = $1`,
      [
        demo.venueId,
        JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false, serviceHours }),
        serviceDayEndsAt,
      ],
    )
    // Ordering from the phone is on: guests order here.
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{guest_features}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ...DEFAULT_GUEST_FEATURES, ordering: true })],
    )
    // The pay-first item, linked to the POS's article (what a menu sync writes).
    await query(`insert into restro.nodes (id, tenant_id, node_type) values ($1, $2, 'item')`, [
      gin,
      tenantId,
    ])
    await query(
      `insert into restro.source_links (tenant_id, integration_id, external_type, external_id, node_id)
       values ($1, $2, 'article', $3, $4)`,
      [tenantId, integrationId, ARTICLE, gin],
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

    managerId = `pay-first-manager-${randomUUID()}`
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

  /** A fresh night: a new till with no bills, nothing in flight, a new sitting on table 1. */
  beforeEach(async () => {
    engine.clearFaults()
    await watch.fresh()
    sim.host.engine = buildEngine(loadScenarioFile('pay-first'), { clock: simClock })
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
    await query(
      `update restro.alerts set done_at = now() where venue_id = $1 and done_at is null`,
      [demo.venueId],
    )
    await query(
      'update restro.pauses set lifted_at = now() where venue_id = $1 and lifted_at is null',
      [demo.venueId],
    )
    await query(
      `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
       where table_id = $1 and ended_at is null`,
      [tableId],
    )
    sittingId = newId('st')
    await query(
      `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', 'staff', 'system', 'test')`,
      [sittingId, tenantId, demo.venueId, tableId, new Date().toISOString().slice(0, 10)],
    )
    const code = `code${randomUUID().replaceAll('-', '')}`
    codeHash = await hashTableCode(code)
    await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
      tableId,
      code,
      codeHash,
    ])
  })

  /** The simulated POS as one that says what an item costs now, and the connector that reads it. */
  function readsCurrentPrices(
    change: (real: ServiceConnector) => Partial<ServiceConnector> = () => ({}),
  ): void {
    const scenario = loadScenarioFile('pay-first')
    const switches = { ...scenario.switches, readsCurrentPrices: true }
    sim.host.engine = buildEngine({ ...scenario, switches }, { clock: simClock })
    realConnectorFor = (integration, simPolicy) => {
      const real = createSimPosConnector({
        transport: fetchTransport(`http://${integration.host}`, {
          env: simPolicy.env,
          allowHosts: simPolicy.allowHosts,
        }),
        login: readingLogin(scenario),
        switches,
      })
      return { ...real, ...change(real) }
    }
  }

  const guest = (): ServiceContext => ({
    tenantId,
    venueId: demo.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
    tableCodeHash: codeHash,
    sittingId,
    consentVersion: 'v1',
  })
  /** The published menu as the Send prices it: the gin is paid first. */
  const menuAt = (priceMinor: number): SendMenu => ({
    currency: 'EUR',
    items: new Map([
      [
        gin,
        {
          priceMinor,
          orderable: true,
          soldOut: false,
          name: 'Aperol Spritz',
          options: new Map(),
          paymentMode: 'pay_first',
        },
      ],
    ]),
  })

  /** A guest adds two gins (with `note`) and sends them; the Send's answer. */
  async function send(priceMinor = POS_PRICE, ...notes: readonly string[]) {
    const lines = (notes.length === 0 ? [''] : notes).map((note) => ({
      itemId: gin,
      optionIds: [],
      qty: 2,
      note,
    }))
    for (const line of lines) {
      const added = await applyService(
        pool,
        { type: 'order.add', tableId, actionId: randomUUID(), ageMs: 50, ...line },
        guest(),
      )
      expect(added.result.status).toBe('accepted')
    }
    return sendNow(priceMinor, {}, lines)
  }

  /** The Send itself, of gins already on the order; its answer. */
  async function sendNow(
    priceMinor: number,
    as: { readonly actionId?: string; readonly handle?: string } = {},
    lines: readonly {
      readonly itemId: string
      readonly optionIds: readonly string[]
      readonly qty: number
      readonly note: string
    }[] = [{ itemId: gin, optionIds: [], qty: 2, note: '' }],
  ) {
    return (
      await applyService(
        pool,
        {
          type: 'order.send',
          tableId,
          actionId: as.actionId ?? randomUUID(),
          ageMs: 50,
          lines: [],
          payFirst: {
            lines: lines.map((line) => ({ ...line, seenUnitMinor: priceMinor })),
            tip: { kind: 'none' },
            handleHash: createHash('sha256')
              .update(as.handle ?? randomUUID())
              .digest('hex'),
          },
        },
        guest(),
        { sendMenu: menuAt(priceMinor) },
      )
    ).result
  }

  /** A pay-first Send of one line per note, priced, held at the provider; the payment's id. */
  async function held(priceMinor = POS_PRICE, ...notes: readonly string[]): Promise<string> {
    return heldOf(await send(priceMinor, ...notes))
  }

  /** The payment an accepted Send made. */
  function paymentOfSend(result: Awaited<ReturnType<typeof sendNow>>): string {
    expect(result).toMatchObject({ status: 'accepted' })
    const id = result.status === 'accepted' ? result.details.paymentId : null
    if (typeof id !== 'string') throw new Error('no payment')
    return id
  }

  /** That payment priced and held at the provider; its id. */
  async function heldOf(result: Awaited<ReturnType<typeof sendNow>>): Promise<string> {
    const id = paymentOfSend(result)
    expect(await preparePayment(env(), target(id), deps())).toEqual({
      kind: 'at',
      state: 'awaiting_guest',
    })
    engine.guest.pay(providerRef((await stored(id))?.provider_payment_ref ?? ''))
    expect(await checkPayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'held' })
    return id
  }

  /**
   * Runs the prepare job as pg-boss would, a retry after each step that concluded nothing, until
   * the payment is settled with its table free, or waits for a person (unconfirmed).
   */
  async function drive(id: string, runs = 40, paidWith: PaymentProvider = provider) {
    for (let run = 0; run < runs; run += 1) {
      if (run > 0) await pass(id, BETWEEN_RUNS_MS)
      try {
        await preparePayment(env(), target(id), deps(paidWith))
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

  /** Time passes for the payment's recorded steps and on the simulator. */
  async function pass(id: string, ms: number) {
    simClock.advance(ms)
    await query(
      `update restro.payment_steps set at = at - make_interval(secs => $2) where payment_id = $1`,
      [id, ms / 1_000],
    )
  }

  const stored = async (id: string) =>
    (
      await query<{
        state: string
        reason: string | null
        amount_minor: string | null
        captured_minor: string | null
        provider_payment_ref: string | null
        payment_table_id: string | null
        sent_order_id: string | null
      }>(
        `select state, reason, amount_minor, captured_minor, provider_payment_ref, payment_table_id,
                sent_order_id
           from restro.payments where id = $1`,
        [id],
      )
    )[0]
  const sentOrderOf = async (id: string) =>
    (
      await query<{ state: string; pos_bill_ref: string | null }>(
        `select s.state, s.pos_bill_ref from restro.sent_orders s
           join restro.payments p on p.sent_order_id = s.id where p.id = $1`,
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
  const alertsOf = async (id: string) =>
    (
      await query<{ kind: string; permission: string | null }>(
        'select kind, permission from restro.alerts where subject_id = $1 and done_at is null',
        [id],
      )
    ).map((row) => `${row.kind}:${row.permission}`)
  /** Whether the "not charged" alert says that the order's bill is closed on the till. */
  const saysBillClosed = (id: string) =>
    query<{ closed: boolean | null }>(
      `select details->'billClosed' as closed from restro.alerts
        where subject_id = $1 and kind = 'payment_capture_failed'`,
      [id],
    )
  /** The guest's order: its live lines' quantities and the payment holding each. */
  const orderLines = async () =>
    (
      await query<{ lines: { qty: number; heldBy: string | null; removedAt: number | null }[] }>(
        'select lines from restro.table_orders where sitting_id = $1',
        [sittingId],
      )
    )[0]?.lines
      .filter((line) => line.removedAt === null)
      .map((line) => [line.qty, line.heldBy]) ?? []
  /** The bills on the payment tables: state, and each row's article, quantity and note. */
  const paymentBills = () =>
    sim.host.engine.state.bills
      .filter((bill) => PAYMENT_TABLES.includes(bill.table))
      .map((bill) => ({
        state: bill.state,
        rows: bill.rows.map((row) => [row.article, row.quantity, row.note]),
      }))
  /** The POS place of the payment's payment table. */
  const paymentPlace = async (id: string) => {
    const [row] = await query<{ place_id: string }>(
      `select pl.place_id from restro.places pl
         join restro.payments p on p.payment_table_id = pl.table_id
        where p.id = $1 and pl.state <> 'deleted'`,
      [id],
    )
    if (row === undefined) throw new Error('the payment holds no payment table')
    return row.place_id
  }
  const holdOf = (id: string) => engine.paymentsOf(providerRef(accountRef), id as never)
  const calls = (method: string) =>
    sim.host.engine.calls().filter((call) => call.method === method).length
  const fault = (...rules: FaultRule[]) => sim.host.engine.faults.add(...rules)
  const answer = async (
    id: string,
    value: 'receipt_printed' | 'no_receipt' | 'on_till' | 'not_on_till',
  ) =>
    (
      await applyService(
        pool,
        { type: 'payment.answer', paymentId: id, answering: 'close', answer: value },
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

  it('pays a sent order at Send: entered on a payment table, checked, captured, then closed', async () => {
    const id = await held()
    // The pay-first lines wait on the order, held for the payment, until the sent order is entered.
    expect(await orderLines()).toEqual([[2, id]])
    const row = await drive(id)
    expect(row).toMatchObject({
      state: 'captured',
      amount_minor: '2200',
      captured_minor: '2200',
      payment_table_id: null,
    })
    expect(await steps(id)).toEqual([
      'createHold:attempting',
      'createHold:done',
      'addLines:attempting',
      'addLines:done',
      // D202: the money is taken before the close.
      'capture:attempting',
      'capture:done',
      'payAndClose:attempting',
      'payAndClose:done',
    ])
    // One sent order on one payment table, its first line naming the guest's table; the bill closed.
    const bills = paymentBills()
    expect(bills).toHaveLength(1)
    expect(bills[0]?.state).toBe('closed')
    expect(bills[0]?.rows).toEqual([[ARTICLE, expect.anything(), expect.stringMatching(/1$/)]])
    expect(calls('addRows')).toBe(1)
    // The sent order is on the POS: its sent order is Added with the bill it opened, its lines gone.
    expect(await sentOrderOf(id)).toMatchObject({
      state: 'added',
      pos_bill_ref: expect.any(String),
    })
    expect(await orderLines()).toEqual([])
    expect(holdOf(id)).toEqual([
      expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
    ])
  })

  it('names the table in the venue’s own language once its menu opens in another (#1373, D218)', async () => {
    const main = () =>
      query('select default_locale from restro.venues where id = $1', [demo.venueId])
    expect(await main()).toEqual([{ default_locale: 'bg_BG' }])
    const change = (kind: 'add' | 'main' | 'remove', language: 'bg_BG' | 'en_US') =>
      changeVenueLanguages(pool, seedAuthority(tenantId), {
        venueId: demo.venueId,
        change: { kind, language },
      })
    await change('add', 'en_US')
    await change('main', 'en_US')
    expect(await main()).toEqual([{ default_locale: 'en_US' }])
    try {
      await drive(await held())
      expect(paymentBills()[0]?.rows).toEqual([[ARTICLE, expect.anything(), 'за Маса 1']])
    } finally {
      await change('main', 'bg_BG')
      await change('remove', 'en_US')
    }
  })

  it.each([
    ['not_charged', true],
    ['outcome_unknown', undefined],
  ] as const)(
    'an entered sent order whose payment ended %s: the phone says "Ordered, not paid" only where that is known (D213)',
    async (ending, unpaid) => {
      const id = await held()
      await drive(id)
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      await query(
        `update restro.payments set state = $2, captured_minor = null, receipt_to_bring_at = null
          where id = $1`,
        [id, ending],
      )
      const [table] = await query<{ qr_token: string }>(
        'select t.qr_token from restro.tables t join restro.payments p on p.table_id = t.id where p.id = $1',
        [id],
      )
      const seen = await guestState(pool, {
        code: table?.qr_token ?? '',
        view: 'order',
        limiter: new GuestLimiter(GUEST_LIMITS),
      })
      if (!seen.ok || seen.answer.unchanged) throw new Error('no state')
      expect(seen.answer.sentOrders).toEqual([expect.objectContaining({ state: 'added' })])
      expect(seen.answer.sentOrders[0]?.unpaid).toBe(unpaid)
    },
  )

  it("enters the sent order without the table's name where the guest's note leaves no room, and says so", async () => {
    const note = 'x'.repeat(200)
    const id = await held(POS_PRICE, note)
    logged.length = 0
    expect(await drive(id)).toMatchObject({ state: 'captured' })
    expect(paymentBills()[0]?.rows).toEqual([[ARTICLE, expect.anything(), note]])
    const warned = logged.filter((line) => line.includes('the table note fits on no line'))
    expect(warned).toHaveLength(1)
    expect(JSON.parse(warned[0] ?? '{}')).toMatchObject({ level: 40, paymentId: id })
    // Never the guest's own text.
    expect(warned[0]).not.toContain(note)
  })

  it("captures the POS's lower total, never more than the guest agreed", async () => {
    const id = await held(1_200)
    expect(await stored(id)).toMatchObject({ amount_minor: '2400' })
    const row = await drive(id)
    expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
    expect(holdOf(id)).toEqual([
      expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
    ])
  })

  it('a POS total above the hold: unconfirmed for a manager, never charged or released', async () => {
    const id = await held(1_000)
    const row = await drive(id)
    expect(row).toMatchObject({ state: 'unconfirmed', reason: 'entered_check_failed' })
    expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
    expect(calls('closeBill')).toBe(0)
    await drive(id, 3)
    expect(await stored(id)).toMatchObject({ state: 'unconfirmed' })
    expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
  })

  // The same refusal for a pay-first order (#1290): called `capture_failed`, a guest who paid would be
  // told they did not, with their order on the till.
  describe('a capture refused after one that went unanswered (#1290)', () => {
    const own = () => providerRef(accountRef)
    const closedOff = () => providerRef(`${accountRef}_other`)
    const venueAccountIs = (ref: string) => query(VENUE_ACCOUNT_IS, [ref, demo.venueId])

    /** A pay-first order whose capture got no answer, the read after it lost too. */
    async function unanswered(kind: 'land_then_timeout' | 'timeout_before' = 'land_then_timeout') {
      const id = await held()
      engine.fault('capture', { kind })
      await drive(id, 1, watchedProvider(provider, { before: () => engine.failReads() }).provider)
      expect((await steps(id)).slice(-2)).toEqual(['capture:attempting', 'capture:unknown'])
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      engine.clearFaults()
      return id
    }
    async function endsPaidOnce(id: string, movedBefore: number) {
      expect(await stored(id)).toMatchObject({
        state: 'captured',
        captured_minor: '2200',
        payment_table_id: null,
      })
      expect(engine.movedMinor(own()) - movedBefore).toBe(2_200)
      expect(calls('addRows')).toBe(1)
      expect(calls('closeBill')).toBe(1)
      expect(await alertsOf(id)).toEqual([])
    }

    it.each([
      // Asked again only a minute later: the provider refuses Restro's access, not this card.
      ['access_lost', 1, () => closedOff()],
      [
        'not_found',
        3,
        () => {
          const next = engine.addAccount()
          engine.finishConnecting(next)
          return next
        },
      ],
    ] as const)(
      'landed, then refused %s with no reading: not `capture_failed`, then paid once it reads',
      async (_, asked, account) => {
        const moved = engine.movedMinor(own())
        const id = await unanswered()
        await venueAccountIs(account().provider)
        try {
          const row = await drive(id, 3)
          expect(row).toMatchObject({ state: 'checked', captured_minor: null })
          expect(row?.payment_table_id).not.toBeNull()
          expect((await steps(id)).filter((step) => step === 'capture:refused')).toHaveLength(asked)
          expect(await alertsOf(id)).toEqual([])
          // The order is on the till, waiting on the payment table for its close.
          expect(paymentBills().map((bill) => bill.state)).toEqual(['open'])
        } finally {
          await venueAccountIs(accountRef)
        }
        await drive(id)
        await endsPaidOnce(id, moved)
      },
    )

    it('the reading after the refusal says captured: paid, with what the provider took', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered()
      const { provider: watched, calls: asked } = watchedProvider(provider, { at: closedOff() })
      await drive(id, 1, watched)
      expect(asked.slice(0, 2)).toEqual(['capture', 'readPayment'])
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    // Told "the card was not charged, take the payment there" while that attempt could still land,
    // the guest could pay twice.
    it('refused for access while the hold still stands: it waits, nobody is told "not charged", then it is paid once', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      const { provider: watched } = watchedProvider(provider, { at: closedOff() })
      expect(await drive(id, 3, watched)).toMatchObject({ state: 'checked', captured_minor: null })
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
      expect(await alertsOf(id)).toEqual([])
      expect(paymentBills().map((bill) => bill.state)).toEqual(['open'])
      await drive(id)
      await endsPaidOnce(id, moved)
    })

    it('the card itself refused while the hold still stands: let go at the provider before anyone is told "not charged"', async () => {
      const moved = engine.movedMinor(own())
      const id = await unanswered('timeout_before')
      engine.fault('capture', { kind: 'refuse' })
      engine.fault('release', { kind: 'timeout_before' })
      expect(await drive(id, 1)).toMatchObject({ state: 'checked', captured_minor: null })
      expect((await steps(id)).slice(-2)).toEqual(['release:attempting', 'release:unknown'])
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
      expect(await alertsOf(id)).toEqual([])

      engine.fault('capture', { kind: 'refuse' })
      expect(await drive(id, 1)).toMatchObject({
        state: 'capture_failed',
        reason: 'capture_refused',
        captured_minor: null,
      })
      expect((await steps(id)).slice(-2)).toEqual(['release:attempting', 'release:done'])
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
      expect(await alertsOf(id)).toEqual(['payment_capture_failed:payments.todo_see'])
      expect(await saysBillClosed(id)).toEqual([{ closed: false }])
      expect(engine.movedMinor(own())).toBe(moved)
    })

    it('a refusal with nothing unanswered before it: `capture_failed` as before, with no reading', async () => {
      const moved = engine.movedMinor(own())
      const id = await held()
      engine.fault('capture', { kind: 'refuse' })
      const { provider: watched, calls: asked } = watchedProvider(provider)
      const row = await drive(id, 3, watched)
      expect(row).toMatchObject({
        state: 'capture_failed',
        reason: 'capture_refused',
        captured_minor: null,
      })
      expect(asked.slice(0, 2)).not.toContain('readPayment')
      // The order stands on the till with its bill open: the alert never says that bill is closed.
      expect(await saysBillClosed(id)).toEqual([{ closed: false }])
      expect(engine.movedMinor(own())).toBe(moved)
    })
  })

  describe('the POS answers "busy" before the charge (#1521)', () => {
    const BUSY = { kind: 'refuse', code: 'busy' } as const
    const { stop } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    const waits = (id: string, ms: number) =>
      query('update restro.payments set queue_ends_at = $2 where id = $1', [
        id,
        new Date(clock.getTime() + ms),
      ])
    const entries = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('addLines'))
    /** The entry answered "busy" once; the order waits, sent nowhere. */
    async function busyOnce() {
      const id = await held()
      await waits(id, 60_000)
      fault({ on: 'addRows', fault: BUSY })
      await drive(id, 1)
      expect(await stored(id)).toMatchObject({ state: 'queued', captured_minor: null })
      expect(await entries(id)).toEqual(['addLines:attempting', 'addLines:refused'])
      expect(paymentBills()).toEqual([])
      return id
    }
    async function notSent(id: string, reason: string) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason,
        captured_minor: null,
        payment_table_id: null,
      })
      expect(calls('addRows')).toBe(1)
      expect(paymentBills()).toEqual([])
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent', pos_bill_ref: null })
      expect(await alertsOf(id)).toEqual([])
    }

    it('then yes: the order is entered once, and paid', async () => {
      const id = await busyOnce()
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(await entries(id)).toEqual([
        'addLines:attempting',
        'addLines:refused',
        'addLines:attempting',
        'addLines:done',
      ])
      expect(calls('addRows')).toBe(2)
      expect(paymentBills()).toHaveLength(1)
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      expect(holdOf(id)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
    })

    it('until the wait is used up: not sent, no charge, no further ask', async () => {
      const id = await busyOnce()
      await waits(id, -1)
      await drive(id)
      await notSent(id, 'busy')
    })

    it('ordering still paused when the wait is used up: not sent, and let go as paused', async () => {
      const id = await busyOnce()
      const pauseId = newId('pa')
      await query(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, details,
            source, actor, job_id)
         select $1, $2, $3, current_date, 'table', p.table_id, 'order_unconfirmed', true,
                '{}'::jsonb, 'restro', 'system', 'test-seed'
           from restro.payments p where p.id = $4`,
        [pauseId, tenantId, demo.venueId, id],
      )
      try {
        await waits(id, -1)
        await drive(id)
        await notSent(id, 'paying_paused')
        expect(
          await query(
            `select to_state as to, details->>'pausedBy' as by, details->>'pauseId' as pause
               from restro.log_entries
              where payment_id = $1 and kind = 'payment.state'
                and to_state in ('cancelling', 'released')
                and from_state <> to_state order by seq`,
            [id],
          ),
        ).toEqual([
          { to: 'cancelling', by: 'ordering', pause: pauseId },
          { to: 'released', by: 'ordering', pause: pauseId },
        ])
      } finally {
        await query('update restro.pauses set lifted_at = now() where id = $1', [pauseId])
      }
    })

    it('a wait over 10 s until the POS said yes is counted on the Log’s line of the entry', async () => {
      const id = await busyOnce()
      // The POS said "busy" 50 s ago, and ten seconds of the 60 are left.
      await pass(id, 50_000)
      await waits(id, 10_000)
      expect(await drive(id)).toMatchObject({ state: 'captured' })
      expect(
        await query(
          `select details->>'longWait' as long from restro.log_entries
            where payment_id = $1 and kind = 'payment.state' and to_state = 'entered'`,
          [id],
        ),
      ).toEqual([{ long: 'true' }])
    })

    it('its capture stopped between two tries: not sent, and let go at once', async () => {
      const id = await busyOnce()
      expect(await stop(id)).toMatchObject({ status: 'accepted' })
      await drive(id)
      await notSent(id, 'paying_paused')
    })
  })

  describe('a pay-first order Restro will never charge: its capture stopped (#1290)', () => {
    const { stop, records, pausePaying, liftPaying } = captureStops({
      pool: () => pool,
      venue: () => ({ tenantId, venueId: demo.venueId }),
      ownerUrl: () => db.ownerUrl,
    })
    afterEach(() => engine.clearFaults())
    const accepted = { status: 'accepted', details: { changed: true } }
    const captures = async (id: string) =>
      (await steps(id)).filter((step) => step.startsWith('capture:'))
    /** Why staff are told the order stands unpaid, and whose provider the words name, if any. */
    const strandedBecause = (id: string) =>
      query<{ reason: string | null; provider: string | null }>(
        `select details->>'reason' as reason, details->>'providerKind' as provider
           from restro.alerts where subject_id = $1 and kind = 'payment_stranded'`,
        [id],
      )
    /**
     * The order was typed on the till already: the hold is let go, the order stands there unpaid,
     * and staff are told. Never `capture_failed` with the guest's money still held.
     */
    async function letGoOnTheTill(
      id: string,
      asked: readonly string[] = [],
      because: { reason: string | null; provider: string | null } = {
        reason: null,
        provider: null,
      },
    ) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason: 'no_receipt',
        captured_minor: null,
      })
      expect(await captures(id)).toEqual(asked)
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      expect(paymentBills()).toEqual([expect.objectContaining({ state: 'open' })])
      expect(calls('closeBill')).toBe(0)
      expect(await alertsOf(id)).toEqual(['payment_stranded:calls.see'])
      expect(await strandedBecause(id)).toEqual([because])

      // Staff clear the payment table on the till: it is free for the next payment.
      expect((await stored(id))?.payment_table_id).not.toBeNull()
      for (const bill of sim.host.engine.state.bills.filter((one) => one.state === 'open')) {
        sim.host.engine.waiter.closeBill(bill.id)
      }
      simClock.advance(1_100)
      await drive(id, 6)
      expect(await stored(id)).toMatchObject({ state: 'released', payment_table_id: null })
    }

    it('before anything reached the till: nothing is sent there, and the hold is let go', async () => {
      const id = await held()
      expect(await stop(id)).toMatchObject(accepted)
      await drive(id)
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason: 'paying_paused',
        captured_minor: null,
        payment_table_id: null,
      })
      expect(await captures(id)).toEqual([])
      expect(calls('addRows')).toBe(0)
      expect(paymentBills()).toEqual([])
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent', pos_bill_ref: null })
      expect(await alertsOf(id)).toEqual([])
    })

    it('with the order on the till: the hold is let go, not left held in `capture_failed`', async () => {
      const id = await held()
      // Entered, and the last check can't read the hold: the order waits on the till.
      engine.failReads()
      await drive(id, 1)
      engine.clearFaults()
      expect(await stored(id)).toMatchObject({ state: 'entered', captured_minor: null })
      expect(await stop(id)).toMatchObject(accepted)
      await drive(id, 8)
      await letGoOnTheTill(id)
    })

    it('while a manager is asked whether the order reached the till: let go once they answer', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      expect(await stop(id)).toMatchObject(accepted)
      // The question stays theirs: nothing is decided over their head.
      expect(await drive(id, 3)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      sim.host.engine.waiter.addRound(await paymentPlace(id), [{ article: ARTICLE, quantity: '2' }])
      expect(await answer(id, 'on_till')).toMatchObject({ status: 'accepted' })
      await drive(id, 8)
      await letGoOnTheTill(id)
    })

    describe('paying stops at the venue while it is under way', () => {
      afterEach(() =>
        query(
          `update restro.payment_accounts set paying_paused_at = null, breaker = '{}'::jsonb
            where venue_id = $1`,
          [demo.venueId],
        ),
      )

      it('with the order on the till: recorded with the pause, and let go once it lifts', async () => {
        const id = await held()
        // Entered, and the last check can't read the hold: the order waits on the till.
        engine.failReads()
        await drive(id, 1)
        engine.clearFaults()
        expect(await stored(id)).toMatchObject({ state: 'entered', captured_minor: null })
        await pausePaying()
        expect(await records(id)).toBe(1)
        await liftPaying()
        await drive(id, 8)
        await letGoOnTheTill(id)
      })

      it.each(['on_till', 'not_on_till'] as const)(
        'a manager asked about the order answers %s after it lifts: nobody is charged',
        async (answered) => {
          const id = await held()
          fault({ on: 'addRows', fault: { kind: 'hang' } })
          expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
          await pausePaying()
          expect(await records(id)).toBe(1)
          await liftPaying()
          if (answered === 'on_till') {
            sim.host.engine.waiter.addRound(await paymentPlace(id), [
              { article: ARTICLE, quantity: '2' },
            ])
          }
          expect(await answer(id, answered)).toMatchObject({ status: 'accepted' })
          await drive(id, 8)
          if (answered === 'on_till') return letGoOnTheTill(id)
          expect(await stored(id)).toMatchObject({
            state: 'released',
            reason: 'not_on_till',
            captured_minor: null,
          })
          expect(await captures(id)).toEqual([])
          expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
        },
      )
    })

    it('between the last check and the capture: the attempt is refused, and it ends the same', async () => {
      const id = await held()
      const { provider: watched, captured } = watchedProvider(
        duringTheFirstRead(provider, async () => {
          expect(await steps(id)).toContain('addLines:done')
          expect(await stop(id)).toMatchObject(accepted)
        }),
        {},
      )
      await drive(id, 8, watched)
      expect(await records(id)).toBe(1)
      expect(captured).toEqual([])
      await letGoOnTheTill(id)
    })

    it('the provider refuses Restro’s access at the capture: stopped, and it ends the same', async () => {
      const id = await held()
      engine.fault('capture', { kind: 'refuse', code: 'access_lost' })
      const { provider: watched, captured } = watchedProvider(provider)
      await drive(id, 8, watched)
      expect(await records(id)).toBe(1)
      expect(captured).toHaveLength(1)
      await letGoOnTheTill(id, ['capture:attempting', 'capture:refused'], {
        reason: 'access_refused',
        provider: SIM_PAY_KIND,
      })
      const [log] = await query<{ cause: string | null }>(
        `select details->>'cause' as cause from restro.log_entries
          where payment_id = $1 and kind = 'payment.state' and to_state = 'cancelling'`,
        [id],
      )
      expect(log?.cause).toBe('access_refused')
    })
  })

  describe('the venue removed Restro at the provider (D213, #1290)', () => {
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

    it('before the order reached the till: not charged, not sent, its lines the guest’s again', async () => {
      const id = await held()
      await access.remove(accountRef)
      expect(await drive(id, 3)).toMatchObject({ state: 'not_charged', reason: 'access_removed' })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent' })
      expect(await orderLines()).toEqual([[2, null]])
      expect(await alertsOf(id)).toEqual([])
      expect(calls('addRows')).toBe(0)
    })

    it('with the order on the till: not charged, the order stands there and staff are told', async () => {
      const id = await held()
      engine.failReads()
      expect(await drive(id, 1)).toMatchObject({ state: 'entered', captured_minor: null })
      engine.clearFaults()
      await access.remove(accountRef)
      expect(await drive(id, 3)).toMatchObject({
        state: 'not_charged',
        reason: 'access_removed_on_till',
        captured_minor: null,
      })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      expect(await alertsOf(id)).toEqual(['payment_stranded:calls.see'])
      expect(paymentBills().map((bill) => bill.state)).toEqual(['open'])
    })

    it('the order left on the payment table, then moved to the guests’ table by hand: freed, and still entered', async () => {
      const id = await held()
      engine.failReads()
      expect(await drive(id, 1)).toMatchObject({ state: 'entered', captured_minor: null })
      engine.clearFaults()
      await access.remove(accountRef)
      expect(await drive(id, 3)).toMatchObject({ state: 'not_charged' })
      const now = async () =>
        (
          await query<{ back: boolean; open: number; checked: string[] | null }>(
            `select p.lines_back_at is not null as back,
                    (select count(*)::int from restro.payment_lines l
                      where l.payment_id = p.id and l.open) as open,
                    (select array_agg(e.reason order by e.seq) from restro.log_entries e
                      where e.payment_id = p.id and e.kind = 'payment.lines_checked') as checked
               from restro.payments p where p.id = $1`,
            [id],
          )
        )[0]
      const locked = await now()
      expect(locked).toMatchObject({ back: false, checked: ['not_found'] })
      const lines = await orderLines()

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
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await now()).toEqual({ back: true, open: 0, checked: ['not_found', 'back'] })
      // The order stands on the till: nothing of it returns to the guests' order.
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      expect(await orderLines()).toEqual(lines)
      expect(await alertsOf(id)).toEqual([])
      expect(calls('addRows')).toBe(1)
    })

    const linesChecked = async (id: string) =>
      (
        await query<{ back: boolean; checked: string[] }>(
          `select lines_back_at is not null as back,
                  (select array_agg(e.reason order by e.seq) from restro.log_entries e
                    where e.payment_id = p.id and e.kind = 'payment.lines_checked') as checked
             from restro.payments p where p.id = $1`,
          [id],
        )
      )[0]

    it.each([
      { less: 'a line with a smaller quantity', notes: [''], quantity: '1' },
      { less: 'one line of two', notes: ['', 'no ice'], quantity: undefined },
    ])(
      'less than the whole order left there, $less: nothing kept, and it stays locked',
      async ({ notes, quantity }) => {
        const id = await held(POS_PRICE, ...notes)
        engine.failReads()
        expect(await drive(id, 1)).toMatchObject({ state: 'entered' })
        engine.clearFaults()
        const till = sim.host.engine
        const bill = till.state.bills.find(
          (one) => PAYMENT_TABLES.includes(one.table) && one.state === 'open',
        )
        const row = bill?.rows.at(-1)
        if (bill === undefined || row === undefined) throw new Error('nothing was entered')
        expect(bill.rows).toHaveLength(notes.length)
        till.waiter.voidLine(bill.id, row.id, quantity)
        await access.remove(accountRef)
        expect(await drive(id, 3)).toMatchObject({ state: 'not_charged' })
        till.waiter.moveLines(
          bill.id,
          bill.rows.map((one) => ({ row: one.id })),
          POS_TABLE,
        )
        await pass(id, BETWEEN_RUNS_MS)
        await drive(id, 2)
        expect(await linesChecked(id)).toEqual({ back: false, checked: ['not_recorded'] })
        expect(await alertsOf(id)).toEqual(['payment_stranded:calls.see'])
      },
    )

    it('only another bill with the same order left there: nothing kept, and it stays locked', async () => {
      const id = await held()
      engine.failReads()
      expect(await drive(id, 1)).toMatchObject({ state: 'entered' })
      engine.clearFaults()
      const till = sim.host.engine
      const bill = till.state.bills.find(
        (one) => PAYMENT_TABLES.includes(one.table) && one.state === 'open',
      )
      if (bill === undefined) throw new Error('nothing was entered')
      const paymentTable = bill.table
      // The payment's own bill goes to a third table; a waiter types the same order in its place.
      till.waiter.moveLines(
        bill.id,
        bill.rows.map((one) => ({ row: one.id })),
        THIRD_TABLE,
      )
      const typed = till.waiter.addRound(paymentTable, [{ article: ARTICLE, quantity: '2' }])
      expect(typed.bill).not.toBe(bill.id)
      await access.remove(accountRef)
      expect(await drive(id, 3)).toMatchObject({ state: 'not_charged' })
      till.waiter.moveLines(
        typed.bill,
        typed.rows.map((row) => ({ row })),
        POS_TABLE,
      )
      await pass(id, BETWEEN_RUNS_MS)
      await drive(id, 2)
      expect(await linesChecked(id)).toEqual({ back: false, checked: ['not_recorded'] })
      expect(await alertsOf(id)).toEqual(['payment_stranded:calls.see'])
    })

    it('with a capture that got no answer: outcome unknown, for staff and for Restro’s team', async () => {
      const id = await held()
      engine.fault('capture', { kind: 'timeout_before' })
      await drive(id, 1, watchedProvider(provider, { before: () => engine.failReads() }).provider)
      engine.clearFaults()
      expect(await stored(id)).toMatchObject({ state: 'checked', captured_minor: null })
      await access.remove(accountRef)
      expect(await drive(id, 3)).toMatchObject({ state: 'outcome_unknown', captured_minor: null })
      expect((await alertsOf(id)).sort()).toEqual([
        'payment_outcome_unknown:null',
        'payment_stranded:calls.see',
      ])
    })
  })

  // RR-18: the provider won't show the hold. A bounded number of tries, then what any failed check
  // of an entered sent order does: a manager is asked, the hold neither charged nor released.
  it('a hold the provider stops showing: unconfirmed for a manager, never charged or released', async () => {
    const id = await held()
    // An account that answers and has no such payment: one that refuses Restro stops paying.
    const other = engine.addAccount()
    engine.finishConnecting(other)
    await query(VENUE_ACCOUNT_IS, [other.provider, demo.venueId])
    const row = await drive(id).finally(() => query(VENUE_ACCOUNT_IS, [accountRef, demo.venueId]))
    expect(row).toMatchObject({ state: 'unconfirmed', reason: 'entered_check_failed' })
    expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
    expect(calls('closeBill')).toBe(0)
    expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
    const [tries] = await query<{ count: string }>(
      `select count(*) from restro.log_entries where payment_id = $1 and kind = 'payment.hold_unread'`,
      [id],
    )
    expect(Number(tries?.count)).toBe(HOLD_READ_TRIES)
  })

  it('waits while a waiter has the payment tables, and enters the sent order once one is free', async () => {
    const id = await held()
    // A waiter's own bills on both payment tables: nothing is entered beside them.
    for (const table of PAYMENT_TABLES)
      sim.host.engine.waiter.addRound(table, [{ article: '2001' }])
    simClock.advance(1100)
    expect(await drive(id, 3)).toMatchObject({ state: 'queued', payment_table_id: null })
    expect(calls('addRows')).toBe(0)
    expect(await orderLines()).toEqual([[2, id]])

    for (const bill of sim.host.engine.state.bills.filter((one) => one.state === 'open')) {
      sim.host.engine.waiter.closeBill(bill.id)
    }
    simClock.advance(1100)
    expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
    expect(calls('addRows')).toBe(1)
  })

  describe('a hold the provider drops before anything reached the till (#1245)', () => {
    /** The venue cancels the payment in the provider's own dashboard: the hold is gone. */
    const droppedAtProvider = async (id: string) => {
      const dropped = await provider.release({
        accountRef: providerRef(accountRef),
        paymentRef: providerRef((await stored(id))?.provider_payment_ref ?? ''),
        idempotencyKey: `dashboard-${randomUUID()}`,
      })
      expect(dropped).toMatchObject({ kind: 'done' })
    }

    it('while it waits: the order was not sent, and its lines are the guest’s again', async () => {
      const id = await held()
      expect(await sentOrderOf(id)).toMatchObject({ state: 'waiting' })
      expect(await orderLines()).toEqual([[2, id]])

      await droppedAtProvider(id)
      expect(await checkPayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await stored(id)).toMatchObject({ reason: 'expired', captured_minor: null })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent' })
      expect(await orderLines()).toEqual([[2, null]])
      expect(calls('addRows')).toBe(0)
    })

    it('after its release was refused: the order was not sent, and its lines are the guest’s again', async () => {
      const id = await held()
      // Both payment tables are a waiter's until its minute in the queue is over: cancelled.
      for (const table of PAYMENT_TABLES)
        sim.host.engine.waiter.addRound(table, [{ article: '2001' }])
      simClock.advance(1100)
      expect(await drive(id, 2)).toMatchObject({ state: 'queued' })
      await query(
        "update restro.payments set queue_ends_at = now() - interval '1 second' where id = $1",
        [id],
      )
      engine.fault('release', { kind: 'refuse', code: 'not_supported' })
      expect(await drive(id, 3)).toMatchObject({ state: 'cancelling' })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'waiting' })

      await droppedAtProvider(id)
      expect(await drive(id, 3)).toMatchObject({ state: 'released', reason: 'expired' })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent' })
      expect(await orderLines()).toEqual([[2, null]])
      expect(calls('addRows')).toBe(0)
    })
  })

  describe('a timeout after the sent order may be on the POS: captured or unconfirmed, never released', () => {
    it('the entry, landing and then hanging: read back on the payment table and captured', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
      const row = await drive(id)
      expect(row).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('addRows')).toBe(1)
      expect(await steps(id)).toContain('addLines:unknown')
      expect(paymentBills().map((bill) => bill.state)).toEqual(['closed'])
    })

    it('the entry, never landing: unconfirmed, never sent again; "No receipt" cancels it', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      const row = await drive(id)
      expect(row).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      expect(await sentOrderOf(id)).toMatchObject({ state: 'unconfirmed' })
      await drive(id, 3)
      expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      expect(calls('addRows')).toBe(1)
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])

      // No close was attempted: "No receipt" is not the question.
      expect(await answer(id, 'no_receipt')).toMatchObject({ status: 'refused' })
      // A manager finds no sent order at the till: the hold is released and the sent order Not sent.
      expect(await answer(id, 'not_on_till')).toMatchObject({ status: 'accepted' })
      expect(await drive(id)).toMatchObject({ state: 'released', payment_table_id: null })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'not_sent' })
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
    })

    it('the entry unknown, then "on the till": checked, closed and captured on the sent order there', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      // The sent order reached the till after all (a waiter put it on the payment table).
      sim.host.engine.waiter.addRound(await paymentPlace(id), [{ article: ARTICLE, quantity: '2' }])
      expect(await answer(id, 'on_till')).toMatchObject({ status: 'accepted' })
      expect(await sentOrderOf(id)).toMatchObject({ state: 'added' })
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('addRows')).toBe(1)
    })

    it('the entry unknown, "on the till", then the close unknown: asked again; "Receipt printed" captures', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      sim.host.engine.waiter.addRound(await paymentPlace(id), [{ article: ARTICLE, quantity: '2' }])
      expect(await answer(id, 'on_till')).toMatchObject({ status: 'accepted' })
      // The first question is answered; the close then gets no answer from the POS.
      expect(await alertsOf(id)).toEqual([])
      fault({ on: 'closeBill', fault: { kind: 'landsThenHangs' } })
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
      // A fresh question for the close, one only.
      expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
      expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
      expect(await alertsOf(id)).toEqual([])
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('closeBill')).toBe(1)
    })

    it('a refusal after the entry was attempted (the POS place gone): unconfirmed, never released', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      // One run: the entry is sent and times out, its outcome unknown for the read-back window.
      await drive(id, 1)
      expect(await steps(id)).toContain('addLines:unknown')
      const [place] = await query<{ state: string }>(
        'select state from restro.places where table_id = $1',
        [tableId],
      )
      await query(`update restro.places set state = 'deleted' where table_id = $1`, [tableId])
      try {
        expect(await drive(id, 3)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
        expect(await alertsOf(id)).toEqual(['payment_unconfirmed:payments.todo_see'])
        expect(await steps(id)).not.toContainEqual(expect.stringMatching(/^release:/))
        expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
      } finally {
        await query('update restro.places set state = $2 where table_id = $1', [
          tableId,
          place?.state,
        ])
      }
    })

    it("a waiter's bill on the payment table after an unknown entry is not the sent order: never closed or charged", async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'hang' } })
      await drive(id, 1)
      sim.host.engine.waiter.addRound(await paymentPlace(id), [{ article: '2001' }])
      expect(await drive(id)).toMatchObject({ state: 'unconfirmed', reason: 'enter_unknown' })
      await drive(id, 3)
      expect(calls('closeBill')).toBe(0)
      expect(await steps(id)).not.toContainEqual(expect.stringMatching(/^(capture|release):/))
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
    })

    it('two runs at once enter the sent order once (#113)', async () => {
      const id = await held()
      fault({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
      // One worker's two runs share its budgets at the POS.
      const shared = deps()
      const run = () =>
        preparePayment(env(), target(id), shared).catch((error: unknown) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
      await Promise.all([run(), run()])
      expect(calls('addRows')).toBe(1)
      expect(await drive(id)).toMatchObject({
        state: 'captured',
        reason: null,
        captured_minor: '2200',
      })
      expect(calls('addRows')).toBe(1)
    })

    it.each([
      ['before it lands', { on: 'closeBill', fault: { kind: 'hang' } }],
      ['after it landed', { on: 'closeBill', fault: { kind: 'landsThenHangs' } }],
    ] as const)(
      'the close, %s: unconfirmed with the money taken, never refunded',
      async (_, rule) => {
        const id = await held()
        fault(rule as FaultRule)
        const row = await drive(id)
        // D202: the capture came before the close, so the question is "Paid by card, not closed".
        expect(row).toMatchObject({
          state: 'unconfirmed',
          reason: 'close_unknown',
          captured_minor: '2200',
        })
        await drive(id, 3)
        expect(await stored(id)).toMatchObject({ state: 'unconfirmed', reason: 'close_unknown' })
        expect(calls('closeBill')).toBe(1)
        expect(holdOf(id)).toEqual([
          expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
        ])
        // "Receipt printed": the sent order was closed at the till; nothing more is taken.
        expect(await answer(id, 'receipt_printed')).toMatchObject({ status: 'accepted' })
        expect(await stored(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
        expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      },
    )
  })

  describe('a price the POS changed before the order went in (#1482, D222)', () => {
    const NEW_PRICE = 1_250
    /** What a test makes of the connector's own read of the prices. */
    let readPrices: ((real: ServiceConnector) => Partial<ServiceConnector>) | null

    /** The simulated POS as one that reads its current prices, and the connector that says so. */
    beforeEach(() => {
      readPrices = null
      logged.length = 0
      readsCurrentPrices((real) => readPrices?.(real) ?? {})
    })
    afterEach(() => {
      realConnectorFor = serviceConnectorFor
    })

    const asked = () => calls('listPrices')
    const goesOn = () => logged.filter((line) => line.includes('the order goes on')).length
    const posChargesNow = (minor: number) => sim.host.engine.waiter.setPrice(ARTICLE, minor)
    /** The order's own state and reason, and each line's price: the guest's, and the POS's new one. */
    const order = async (id: string) =>
      (
        await query<{
          state: string
          reason: string | null
          lines: { unitMinor: number; newUnitMinor?: number }[]
        }>(
          `select s.state, s.reason, s.lines from restro.sent_orders s
             join restro.payments p on p.sent_order_id = s.id where p.id = $1`,
          [id],
        )
      ).map((row) => ({
        ...row,
        lines: row.lines.map((line) => [line.unitMinor, line.newUnitMinor ?? null]),
      }))[0]
    /** Nothing on the POS, nothing charged, the lines the guest's again, old and new kept. */
    async function endedForThePrice(id: string, now = NEW_PRICE) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason: 'price_changed',
        captured_minor: null,
        payment_table_id: null,
      })
      expect(await order(id)).toEqual({
        state: 'not_sent',
        reason: 'price_changed',
        lines: [[POS_PRICE, now]],
      })
      expect(await orderLines()).toEqual([[2, null]])
      expect(calls('addRows')).toBe(0)
      expect(paymentBills()).toEqual([])
      expect(holdOf(id).filter((one) => one.status !== 'released')).toEqual([])
      expect(holdOf(id).every((one) => (one.capturedMinor ?? 0) === 0)).toBe(true)
    }

    it('asks before the hold and before the entry; prices that hold change nothing', async () => {
      const id = await held()
      expect(asked()).toBe(1)
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(asked()).toBe(2)
      expect(calls('addRows')).toBe(1)
      expect(goesOn()).toBe(0)
    })

    it.each([
      ['up', NEW_PRICE],
      ['down', 900],
    ])('a price that went %s before the hold: no card is held at all', async (_way, now) => {
      posChargesNow(now)
      const id = paymentOfSend(await send())
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      await endedForThePrice(id, now)
      expect(await steps(id)).toEqual([])
      expect(holdOf(id)).toEqual([])
      // The job runs again: nothing more happens.
      await drive(id, 2)
      await endedForThePrice(id, now)
      expect(asked()).toBe(1)
    })

    it.each([
      ['up', NEW_PRICE],
      ['down', 900],
    ])('a price that went %s while the card was held: the hold is let go', async (_way, now) => {
      const id = await held()
      posChargesNow(now)
      await drive(id)
      await endedForThePrice(id, now)
      expect(holdOf(id)).toHaveLength(1)
      await drive(id, 2)
      await endedForThePrice(id, now)
    })

    it('sent again at the new price: paid once, as one order, and not asked about again', async () => {
      const first = await held()
      posChargesNow(NEW_PRICE)
      await drive(first)
      await endedForThePrice(first)
      simClock.advance(1_100)
      const id = await heldOf(await sendNow(NEW_PRICE))
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2500' })
      expect(calls('addRows')).toBe(1)
      expect(holdOf(first)).toEqual([expect.objectContaining({ status: 'released' })])
      expect(holdOf(id)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_500 }),
      ])
    })

    /** A worker that dies once, right after it recorded this step. */
    function diesAfter(step: string, outcome: string) {
      let died = false
      return {
        died: () => died,
        env: {
          ...env(),
          onStep: async (recorded: { readonly step: string; readonly outcome: string }) => {
            if (died || recorded.step !== step || recorded.outcome !== outcome) return
            died = true
            throw new Error('the worker died')
          },
        },
      }
    }

    it.each(['attempting', 'done'])(
      'the worker dies while it lets the hold go (%s): the next run ends it, nothing charged',
      async (outcome) => {
        const id = await held()
        posChargesNow(NEW_PRICE)
        const worker = diesAfter('release', outcome)
        await expect(preparePayment(worker.env, target(id), deps())).rejects.toThrow(
          'the worker died',
        )
        expect(worker.died()).toBe(true)
        expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: 'price_changed' })
        // The guest is not asked yet: the order still waits for the card to be let go.
        expect(await order(id)).toMatchObject({ state: 'waiting' })
        await drive(id)
        await endedForThePrice(id)
      },
    )

    it('the worker dies once the hold was asked for: let go, and the price is not asked again', async () => {
      const id = paymentOfSend(await send())
      const worker = diesAfter('createHold', 'done')
      await expect(preparePayment(worker.env, target(id), deps())).rejects.toThrow(
        'the worker died',
      )
      posChargesNow(NEW_PRICE)
      await drive(id)
      expect(await stored(id)).toMatchObject({ state: 'released' })
      expect(asked()).toBe(1)
      expect(calls('addRows')).toBe(0)
      expect(await orderLines()).toEqual([[2, null]])
      expect(holdOf(id).every((one) => one.status === 'released')).toBe(true)
    })

    it('the worker dies once the order is on the POS: a later price never ends it', async () => {
      const id = await held()
      const worker = diesAfter('addLines', 'done')
      await expect(preparePayment(worker.env, target(id), deps())).rejects.toThrow(
        'the worker died',
      )
      expect(calls('addRows')).toBe(1)
      posChargesNow(NEW_PRICE)
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(asked()).toBe(2)
      expect(calls('addRows')).toBe(1)
      expect(holdOf(id)).toEqual([
        expect.objectContaining({ status: 'captured', capturedMinor: 2_200 }),
      ])
    })

    it('two runs at once end it once', async () => {
      const id = await held()
      posChargesNow(NEW_PRICE)
      // One worker's two runs share its budgets at the POS.
      const shared = deps()
      const run = () =>
        preparePayment(env(), target(id), shared).catch((error: unknown) => {
          if (!(error instanceof PaymentStepRetry)) throw error
        })
      await Promise.all([run(), run()])
      await drive(id)
      await endedForThePrice(id)
      expect(holdOf(id)).toHaveLength(1)
    })

    it('a guest who cancels while the prices are read: no card is held', async () => {
      const id = paymentOfSend(await send())
      readPrices = (real) => ({
        readCurrentPrices: async (ctx, what) => {
          await applyService(
            pool,
            { type: 'payment.settle', paymentId: id, from: 'priced', reason: 'cancelled' },
            {
              tenantId,
              venueId: demo.venueId,
              origin: 'worker',
              actor: { kind: 'system' },
              jobId: `cancel-${randomUUID()}`,
            },
          )
          return real.readCurrentPrices?.(ctx, what) ?? { complete: false, reason: 'no read' }
        },
      })
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      expect(await stored(id)).toMatchObject({ reason: 'cancelled' })
      expect(holdOf(id)).toEqual([])
    })

    it.each<[string, (real: ServiceConnector) => Partial<ServiceConnector>]>([
      [
        'fails',
        () => ({
          readCurrentPrices: async () => {
            throw new Error('the POS hung up')
          },
        }),
      ],
      [
        'is incomplete',
        () => ({
          readCurrentPrices: async () => ({ complete: false, reason: 'one price is missing' }),
        }),
      ],
      [
        'outlives its limit',
        (real) => ({
          readCurrentPrices: async (ctx, what) => {
            await new Promise((resolve) => setTimeout(resolve, ctx.timings.readTimeoutMs + 200))
            return real.readCurrentPrices?.(ctx, what) ?? { complete: false, reason: 'no read' }
          },
        }),
      ],
    ])(
      'a read that %s stops neither the hold nor the order, and the log says so',
      async (_how, change) => {
        posChargesNow(NEW_PRICE)
        readPrices = change
        const id = await held()
        expect(goesOn()).toBe(1)
        await drive(id)
        expect(goesOn()).toBe(2)
        expect(calls('addRows')).toBe(1)
        // As before the price check: a higher total than the guest agreed to is never charged.
        expect(await stored(id)).toMatchObject({
          state: 'unconfirmed',
          reason: 'entered_check_failed',
          captured_minor: null,
        })
      },
    )

    it('a POS that got busy with others does not keep the guest from the card form', async () => {
      const id = paymentOfSend(await send())
      const busy = deps()
      let free = () => {}
      let others: Promise<void> | undefined
      // Somebody else queues while the step that prices the payment has the POS's turn.
      readPrices = () => {
        others ??= busy.budgets?.chainOf(demo.integrationId).run(
          () =>
            new Promise<void>((resolve) => {
              free = resolve
            }),
        )
        return {}
      }
      try {
        expect(await preparePayment(env(), target(id), busy)).toEqual({
          kind: 'at',
          state: 'awaiting_guest',
        })
      } finally {
        free()
        await others
      }
      expect(asked()).toBe(0)
      expect(goesOn()).toBe(1)
    })

    it('a POS whose connector does not declare the read is not asked', async () => {
      readPrices = (real) => ({ capabilities: { ...real.capabilities, currentPrices: false } })
      const id = await held()
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(asked()).toBe(0)
      expect(goesOn()).toBe(0)
    })
  })

  describe('a price Restro reads while the card form is open (#1479, D222)', () => {
    const NEW_PRICE = 1_250
    let menuId: string
    let sourceRecord: string
    /** The checks the stored prices queued. */
    let queued: PaymentJob[] = []

    const change = async (source: string, actor: string, ops: unknown[]) => {
      const set = {
        id: newId('cs'),
        source,
        jobId: newId('jb'),
        actor,
        observedAt: new Date().toISOString(),
        ops,
      } as unknown as ChangeSet
      expect((await apply(pool, tenantId, set, seedAuthority(tenantId))).rejected).toEqual([])
    }
    const posSays = (fieldKey: string, value: unknown, scope = 'master') => ({
      op: 'setField',
      node: {
        link: {
          integration: demo.integrationId,
          externalType: 'article',
          externalId: ARTICLE,
        },
      },
      fieldKey,
      layer: 'till',
      scope,
      value,
      sourceRecordId: sourceRecord,
      mappingVersion: 1,
    })
    const readFromPos = (ops: unknown[]) =>
      change(`till:${demo.integrationId}`, `integration:${demo.integrationId}`, ops)
    /** A read says what the gin costs, and that it saw it now, as a pull does also where nothing changed. */
    const priceIs = (minor: number) =>
      readFromPos([
        posSays('price', { amount_minor: minor, currency: 'EUR' }, `venue:${demo.venueId}`),
        {
          op: 'setLinkState',
          link: {
            integration: demo.integrationId,
            externalType: 'article',
            externalId: ARTICLE,
          },
          state: 'active',
          seenAt: new Date().toISOString(),
        },
      ])

    /** A menu with the gin on it, as the POS has it, published and live at every table. */
    beforeAll(async () => {
      const menu = await prepareMenu(pool, tenantId, demo.venueId)
      menuId = menu.id
      sourceRecord = newId('sr')
      await query(
        `insert into restro.source_records
           (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
         values ($1, $2, $3, 'article', $4, 'master', $5, '{}', '{}'::jsonb)`,
        [
          sourceRecord,
          tenantId,
          demo.integrationId,
          ARTICLE,
          createHash('sha256').update(sourceRecord).digest('hex'),
        ],
      )
      const section = newId('nd')
      await change('manual', 'user:us_manager', [
        {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent: { id: menuId },
          status: 'active',
          sortKey: 'end',
        },
        {
          op: 'setField',
          node: { id: section },
          fieldKey: 'title',
          layer: 'manual',
          scope: 'master',
          value: { bg_BG: 'Бар', en_US: 'Bar' },
        },
      ])
      await readFromPos([
        posSays('name', { bg_BG: 'Аперол', en_US: 'Aperol Spritz' }),
        posSays('visible', true),
        posSays('allergens', []),
        posSays('for_sale', true, `venue:${demo.venueId}`),
      ])
      await priceIs(POS_PRICE)
      await change('manual', 'user:us_manager', [
        { op: 'setPlacement', item: { id: gin }, section: { id: section }, sortKey: 'end' },
      ])
      await publishMenu(pool, seedAuthority(tenantId, 'publish'), {
        menuId,
        venueId: demo.venueId,
        reason: 'manual',
        actor: 'user:us_manager',
      })
    })
    beforeEach(async () => {
      queued = []
      logged.length = 0
      await priceIs(POS_PRICE)
      await query('update restro.venues set live_menu_id = $2 where id = $1', [
        demo.venueId,
        menuId,
      ])
    })
    afterEach(async () => {
      await query('update restro.venues set live_menu_id = null where id = $1', [demo.venueId])
    })

    /** Restro reads the menu and the gin costs `minor` now: what storing it queues is kept. */
    async function restroReads(minor: number) {
      await priceIs(minor)
      await checkPaymentsAtOldPrices(
        {
          pool,
          log,
          enqueue: async (name, data) => {
            expect(name).toBe('payment-check')
            queued.push(data as PaymentJob)
            return randomUUID()
          },
        },
        { tenantId, venueId: demo.venueId },
      )
    }
    /** The worker runs every check the read queued, then the payment as far as it goes. */
    async function workerRuns(id: string) {
      for (const job of queued.splice(0)) await checkPayment(env(), job, deps())
      return drive(id)
    }
    /** The payment priced, with its card form open on the phone and no card given yet. */
    async function formOpen(result?: Awaited<ReturnType<typeof sendNow>>): Promise<string> {
      const id = paymentOfSend(result ?? (await send()))
      expect(await preparePayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'awaiting_guest',
      })
      return id
    }
    const atProvider = async (id: string) =>
      providerRef((await stored(id))?.provider_payment_ref ?? '')
    /** Stopped for the price: nothing held or taken, nothing on the POS, the lines free. */
    async function stoppedForThePrice(id: string, now = NEW_PRICE) {
      expect(await stored(id)).toMatchObject({
        state: 'released',
        reason: 'price_changed',
        captured_minor: null,
        payment_table_id: null,
      })
      expect(holdOf(id).filter((one) => one.status !== 'released')).toEqual([])
      expect(holdOf(id).every((one) => (one.capturedMinor ?? 0) === 0)).toBe(true)
      const [order] = await query<{
        state: string
        reason: string | null
        lines: { unitMinor: number; newUnitMinor?: number }[]
      }>(
        `select s.state, s.reason, s.lines from restro.sent_orders s
           join restro.payments p on p.sent_order_id = s.id where p.id = $1`,
        [id],
      )
      expect(order).toMatchObject({
        state: 'not_sent',
        reason: 'price_changed',
        lines: [{ unitMinor: POS_PRICE, newUnitMinor: now }],
      })
    }
    /** Whether a release step says that the card held the amount when it was let go. */
    const wasHeld = async (id: string) =>
      (
        await query(
          `select 1 from restro.payment_steps
            where payment_id = $1 and step = 'release' and answer = 'held'`,
          [id],
        )
      ).length > 0
    const paymentsOfSitting = () =>
      query<{ id: string; state: string }>(
        'select id, state from restro.payments where sitting_id = $1 order by created_at',
        [sittingId],
      )

    it('before the hold: no card is ever asked for', async () => {
      const id = paymentOfSend(await send())
      await priceIs(NEW_PRICE)
      await drive(id)
      await stoppedForThePrice(id)
      expect(holdOf(id)).toEqual([])
      expect(await steps(id)).toEqual([])
      expect(await orderLines()).toEqual([[2, null]])
    })

    it.each([
      ['no card was given yet', false],
      ['a card held the amount at once', true],
    ])('while the hold is being made, and %s: let go in the same run', async (_how, paid) => {
      const id = paymentOfSend(await send())
      const during = duringTheHold(provider, async ({ providerPaymentRef }) => {
        // The form is not open in Restro's records yet, so this read finds no payment to check.
        await restroReads(NEW_PRICE)
        if (paid) engine.guest.pay(providerRef(providerPaymentRef))
      })
      await preparePayment(env(), target(id), deps(during))
      expect(queued).toEqual([])
      await stoppedForThePrice(id)
      expect(holdOf(id)).toHaveLength(1)
      expect(await wasHeld(id)).toBe(paid)
    })

    it.each([
      ['up', NEW_PRICE],
      ['down', 900],
    ])('a price that went %s while the card form is open ends the payment', async (_way, now) => {
      const id = await formOpen()
      await restroReads(now)
      expect(queued).toEqual([target(id)])
      await workerRuns(id)
      await stoppedForThePrice(id, now)
      expect(holdOf(id)).toHaveLength(1)
      expect(await wasHeld(id)).toBe(false)
      expect(await orderLines()).toEqual([[2, null]])
      expect(calls('addRows')).toBe(0)
      expect(paymentBills()).toEqual([])
    })

    it('a card confirmed after the price was seen and before the release: let go, never charged', async () => {
      const id = await formOpen()
      const ref = await atProvider(id)
      await restroReads(NEW_PRICE)
      for (const job of queued.splice(0)) await checkPayment(env(), job, deps())
      expect(await stored(id)).toMatchObject({ state: 'cancelling', reason: 'price_changed' })
      engine.guest.pay(ref)
      expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'held' })])
      // The provider's notice of it, and the phone's own return, both late.
      await checkPayment(env(), target(id), deps())
      expect(await stored(id)).toMatchObject({ state: 'cancelling' })
      await drive(id)
      await stoppedForThePrice(id)
      // The guest is told that the bank may show the amount.
      expect(await wasHeld(id)).toBe(true)
    })

    it('the worker dies as it lets such a card go: the next run ends it, never charged', async () => {
      const id = await formOpen()
      const ref = await atProvider(id)
      await restroReads(NEW_PRICE)
      for (const job of queued.splice(0)) await checkPayment(env(), job, deps())
      engine.guest.pay(ref)
      let died = false
      const dying = {
        ...env(),
        onStep: async ({ step }: { readonly step: string }) => {
          if (died || step !== 'release') return
          died = true
          throw new Error('the worker died')
        },
      }
      await expect(preparePayment(dying, target(id), deps())).rejects.toThrow('the worker died')
      await drive(id)
      await stoppedForThePrice(id)
      expect(await wasHeld(id)).toBe(true)
    })

    it('a card the provider already has in hand goes on: the last check decides', async () => {
      // The guest confirmed, and Restro has not heard of it when it reads the new price.
      const id = await formOpen()
      engine.guest.pay(await atProvider(id))
      await restroReads(NEW_PRICE)
      expect(await workerRuns(id)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(calls('addRows')).toBe(1)
    })

    it.each([
      ['higher', NEW_PRICE, { state: 'unconfirmed', captured_minor: null }, 'held'],
      ['lower', 900, { state: 'captured', captured_minor: '1800' }, 'captured'],
    ])(
      'after the hold the last check is what it was: a %s total',
      async (_how, now, ends, standsAt) => {
        const id = await held()
        sim.host.engine.waiter.setPrice(ARTICLE, now)
        await restroReads(now)
        // No card form is open any more, so there is nothing to check.
        expect(queued).toEqual([])
        expect(await drive(id)).toMatchObject(ends)
        expect(holdOf(id)).toEqual([expect.objectContaining({ status: standsAt })])
        expect(await alertsOf(id)).toHaveLength(ends.state === 'unconfirmed' ? 1 : 0)
      },
    )

    it('confirmed at the new price: one new payment, and the old one can never be paid', async () => {
      const old = await formOpen()
      const oldRef = await atProvider(old)
      await restroReads(NEW_PRICE)
      await workerRuns(old)
      await stoppedForThePrice(old)

      const id = await formOpen(await sendNow(NEW_PRICE))
      expect(id).not.toBe(old)
      // The old form is still open in another tab: its card is refused by the provider itself.
      expect(() => engine.guest.pay(oldRef)).toThrow('the guest cannot pay a payment that is')
      // A late notice and a late return of the old payment change nothing.
      expect(await checkPayment(env(), target(old), deps())).toEqual({
        kind: 'at',
        state: 'released',
      })
      await preparePayment(env(), target(old), deps())
      await stoppedForThePrice(old)

      engine.guest.pay(await atProvider(id))
      expect(await checkPayment(env(), target(id), deps())).toEqual({ kind: 'at', state: 'held' })
      sim.host.engine.waiter.setPrice(ARTICLE, NEW_PRICE)
      expect(await drive(id)).toMatchObject({ state: 'captured', captured_minor: '2500' })
      expect(calls('addRows')).toBe(1)
      expect(holdOf(old)).toEqual([expect.objectContaining({ status: 'released' })])
      await stoppedForThePrice(old)
    })

    it('two phones confirm the new price at once: one payment', async () => {
      const old = await formOpen()
      await restroReads(NEW_PRICE)
      await workerRuns(old)
      const answers = await Promise.all([sendNow(NEW_PRICE), sendNow(NEW_PRICE)])
      expect(answers.map((one) => one.status).sort()).toEqual(['accepted', 'refused'])
      expect((await paymentsOfSitting()).map((one) => one.state)).toEqual(['released', 'requested'])
    })

    describe('on a POS that charges less than its menu says (happy hour)', () => {
      const HAPPY = 900

      beforeEach(() => {
        readsCurrentPrices()
        sim.host.engine.waiter.setPrice(ARTICLE, HAPPY)
      })
      afterEach(() => {
        realConnectorFor = serviceConnectorFor
      })

      /** Sent at the menu's price, asked about the POS's, and at the card form at that one. */
      async function confirmedHappyPrice(): Promise<string> {
        const first = paymentOfSend(await send())
        await drive(first)
        await stoppedForThePrice(first, HAPPY)
        return formOpen(await sendNow(HAPPY))
      }
      /** The card is given and the payment goes as far as it can. */
      async function paysNow(id: string) {
        engine.guest.pay(await atProvider(id))
        await checkPayment(env(), target(id), deps())
        return drive(id)
      }

      it.each([
        ['says what it said', POS_PRICE],
        ['has a new price too', 1_200],
      ])(
        'the menu read again %s: the confirmed price is not asked about again',
        async (_how, menu) => {
          const id = await confirmedHappyPrice()
          await restroReads(menu)
          expect(queued).toEqual([])
          // Nor by the payment's own check, whatever asks for it.
          expect(await checkPayment(env(), target(id), deps())).toEqual({
            kind: 'at',
            state: 'awaiting_guest',
          })
          expect(await paysNow(id)).toMatchObject({ state: 'captured', captured_minor: '1800' })
          expect(calls('addRows')).toBe(1)
          expect(await paymentsOfSitting()).toHaveLength(2)
        },
      )

      it('the menu read again before the hold stops nothing either', async () => {
        const first = paymentOfSend(await send())
        await drive(first)
        const id = paymentOfSend(await sendNow(HAPPY))
        await restroReads(1_200)
        expect(await preparePayment(env(), target(id), deps())).toEqual({
          kind: 'at',
          state: 'awaiting_guest',
        })
      })

      it('the happy hour ends with the new menu price: the POS says so, and nothing is charged', async () => {
        const id = await confirmedHappyPrice()
        await restroReads(1_200)
        sim.host.engine.waiter.setPrice(ARTICLE, 1_200)
        expect(await paysNow(id)).toMatchObject({
          state: 'released',
          reason: 'price_changed',
          captured_minor: null,
        })
        expect(calls('addRows')).toBe(0)
        expect(holdOf(id)).toEqual([expect.objectContaining({ status: 'released' })])
      })

      it('a guest who agreed to the menu price is still asked when the menu changes', async () => {
        sim.host.engine.waiter.setPrice(ARTICLE, POS_PRICE)
        const id = await formOpen()
        await restroReads(NEW_PRICE)
        expect(queued).toEqual([target(id)])
        await workerRuns(id)
        await stoppedForThePrice(id)
      })
    })

    it('the same confirmation sent again: one payment', async () => {
      const old = await formOpen()
      await restroReads(NEW_PRICE)
      await workerRuns(old)
      const same = { actionId: randomUUID(), handle: randomUUID() }
      await Promise.all([sendNow(NEW_PRICE, same), sendNow(NEW_PRICE, same)])
      await sendNow(NEW_PRICE, same)
      expect((await paymentsOfSitting()).map((one) => one.state)).toEqual(['released', 'requested'])
    })

    it('the old payment holds the lines until its card is let go: no second payment beside it', async () => {
      const old = await formOpen()
      await restroReads(NEW_PRICE)
      for (const job of queued.splice(0)) await checkPayment(env(), job, deps())
      expect(await stored(old)).toMatchObject({ state: 'cancelling' })
      expect(await sendNow(NEW_PRICE)).toMatchObject({ status: 'refused' })
      expect(await paymentsOfSitting()).toHaveLength(1)
    })

    it('an order that is in already keeps its price; only the one at the card form is stopped', async () => {
      const paid = await held()
      expect(await drive(paid)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      const before = await query(
        `select s.* from restro.sent_orders s join restro.payments p on p.sent_order_id = s.id
          where p.id = $1`,
        [paid],
      )
      simClock.advance(1_100)
      const open = await formOpen()
      await restroReads(NEW_PRICE)
      expect(queued).toEqual([target(open)])
      await workerRuns(open)
      await stoppedForThePrice(open)
      expect(await stored(paid)).toMatchObject({ state: 'captured', captured_minor: '2200' })
      expect(
        await query(
          `select s.* from restro.sent_orders s join restro.payments p on p.sent_order_id = s.id
            where p.id = $1`,
          [paid],
        ),
      ).toEqual(before)
    })

    it('the price it was sent at, read again, stops nothing', async () => {
      const id = await formOpen()
      await restroReads(POS_PRICE)
      expect(queued).toEqual([])
      expect(await checkPayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'awaiting_guest',
      })
    })

    it('a price whose check was lost is found by the next one', async () => {
      const id = await formOpen()
      await priceIs(NEW_PRICE)
      expect(await checkPayment(env(), target(id), deps())).toEqual({
        kind: 'at',
        state: 'cancelling',
      })
      await drive(id)
      await stoppedForThePrice(id)
    })

    it('a menu that could not be read stops nothing, and the log says so', async () => {
      const id = await formOpen()
      const broken = { ...env(), pool: null as unknown as DbPool }
      expect(await pricesChangedSinceSend(broken, target(id))).toEqual([])
      await checkPaymentsAtOldPrices(
        { ...broken, enqueue: async () => randomUUID() },
        { tenantId, venueId: demo.venueId },
      )
      expect(logged.filter((line) => line.includes('the payment goes on'))).toHaveLength(1)
      expect(logged.filter((line) => line.includes('the recovery does it'))).toHaveLength(1)
      expect(await stored(id)).toMatchObject({ state: 'awaiting_guest' })
    })

    it('the next Send is asked at the menu as it is now, not at the price that stopped the last', async () => {
      const id = await formOpen()
      await restroReads(NEW_PRICE)
      // The menu changes once more, seen no later than the payment ended.
      await priceIs(1_300)
      await query(`update restro.source_links set last_seen_at = now() - interval '1 hour'`)
      await workerRuns(id)
      await priceIs(1_400)
      await query(`update restro.source_links set last_seen_at = now() - interval '1 hour'`)
      const menu = await loadSendMenu(pool, { tenantId, venueId: demo.venueId, tableId })
      if (menu === null) throw new Error('no menu')
      expect(unitPriceMinor(menu, { itemId: gin, optionIds: [] })).toBe(1_400)
    })
  })

  it('is not offered where the POS cannot open a bill that names itself', async () => {
    await readFloor('demo-bar')
    try {
      await expect(send()).resolves.toMatchObject({ status: 'refused', code: 'paying_not_offered' })
    } finally {
      await readFloor('pay-first')
    }
  })
})

describe("the note naming the guest's table (#113)", () => {
  const line = (note: string | null) => ({
    item: posRef(ARTICLE),
    quantity: '1',
    options: [],
    note,
  })

  it("goes before the guest's note on the first line, never cutting the guest's text", () => {
    expect(
      withTableNote([line('no ice'), line(null)], 'for Table 7').map((one) => one.note),
    ).toEqual(['for Table 7 · no ice', null])
    // A 200-character note leaves no room: the table goes on the next line, or on none.
    const long = 'x'.repeat(200)
    expect(withTableNote([line(long), line(null)], 'for Table 7').map((one) => one.note)).toEqual([
      long,
      'for Table 7',
    ])
    expect(withTableNote([line(long)], 'for Table 7').map((one) => one.note)).toEqual([long])
  })
})
