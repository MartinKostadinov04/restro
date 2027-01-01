// The Send job (#77; D115, D116, D120) on Postgres through its real code, against a real simulator
// server over HTTP: a waiting sent order goes to the POS as one sent order and is Added; a sent order that
// lands and then hangs is read back and found (Added), never sent again; a waiter's identical sent order
// slipping in makes it one Restro can't tell (Unconfirmed: the table pauses and one alert is
// raised); the POS's "no" is Not sent with the lines back; a POS that can't be read is Not sent
// before anything is written; an item with no POS link never reaches the POS. The demo bar runs
// the pilot profile: no reference read back, no "who entered it", and only a waiter opens a POS
// bill (a Send to an empty table is Not sent, `needs_first_item`).
//
// A model-based property (fc.commands) runs guests' Sends, waiters' sent orders, the simulator's faults
// and the job in any order: no sent order ever reaches the POS twice, and none loses a line (each
// ends Added and on the bill, Not sent with its lines back on the table's order, or Unconfirmed
// with an alert for the staff).

import {
  type IntegrationId,
  JOB_NAMES,
  newId,
  SERVICE_TIMINGS,
  type ServiceConnector,
  type ServiceContext,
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
import { applyService, BUDGET_WAIT_MS, SLOT_CHECKING_SECONDS } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import {
  buildEngine,
  createSimPosConnector,
  createSimServer,
  fetchTransport,
  loadScenarioFile,
  ManualClock,
  readingLogin,
  type SimFault,
  type SimServer,
  type SimSwitches,
} from '@restro/sim-pos'
import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { APP_POOL_MAX, ROUTE_RUNS_AT_ONCE } from '../src/connection'
import { ConnectionBreakers } from '../src/jobs/breaker'
import { InstanceBudgets, readFloorOf } from '../src/jobs/floor'
import { sendTableOrders, slotTargets } from '../src/jobs/order-send'
import { ReadingBudgets, readTableOf } from '../src/jobs/readings'
import { stockTick } from '../src/jobs/stock'
import { createLogger } from '../src/logger'
import { serviceConnectorFor } from '../src/service-connectors'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'
import { simBudgets, TEST_WRITE_TIMEOUT_MS } from './sim-pace'

allowSlowSetup()

/** Demo Bar's table 1 on the simulator, and two of its articles. */
const POS_TABLE = '30001'
const ARTICLE_A = '2001'
const ARTICLE_B = '2002'
/** The waiter's first item: on the pilot profile only a waiter opens a POS bill. */
const FIRST = '2003'

/** A door a test opens once. */
function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

describe.skipIf(!hasDatabase)('the Send job', () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  let otherSim: SimServer
  const simClock = new ManualClock()
  const tenantId = newId('tn')
  let log: Awaited<ReturnType<typeof createLogger>>
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let secondLogin: { venueId: VenueId; integrationId: IntegrationId }
  let tableId: `tb_${string}`
  let sittingId: string
  let references = 0
  const itemA = newId('nd')
  const itemB = newId('nd')
  const unlinked = newId('nd')

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const policy = { env: 'test', allowHosts: [] } as const
  const env = () => ({ pool, log, now: () => new Date() })
  /** The fake clock the read-back window runs on: the fake sleeps and slow reads move it. */
  let elapsed = 0
  /** A fresh breaker per run, so one test's write timeout holds no later test's order. */
  const deps = (breakers = new ConnectionBreakers(() => 0.5)) => ({
    sim: policy,
    budgets: simBudgets(simClock),
    breakers,
    timings: {
      probeBudgetMs: 3_000,
      readTimeoutMs: 5_000,
      writeTimeoutMs: TEST_WRITE_TIMEOUT_MS,
      readBackWindowMs: 3_000,
    },
    readBackEveryMs: 1_000,
    // Each wait moves the simulator's clock past its one-second rate limit; nothing really sleeps.
    sleep: async (ms: number) => {
      elapsed += ms
      simClock.advance(Math.max(ms, 1_100))
    },
    clock: () => elapsed,
  })

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-order-send-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Send club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Send club', $2)`,
      [tenantId, `send-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    sim = createSimServer({ scenario: 'demo-bar', print: () => {}, clock: simClock })
    const host = `127.0.0.1:${await sim.listen(0)}`

    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
    ).id
    const venue = await prepareVenue(pool, tenantId, { name: 'Demo Bar', slug: testSlug('send') })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Demo Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    demo = { venueId: venue.id as VenueId, integrationId: integrationId as IntegrationId }
    await setFloorSource(pool, seedAuthority(tenantId), {
      venueId: demo.venueId,
      source: { halls: null, bars: null, paymentTables: [] },
    })
    simClock.advance(1100)
    const floor = await readFloorOf(
      env(),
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

    // A second POS with its own login and venue (`several tables at once`).
    otherSim = createSimServer({ scenario: 'demo-bar', print: () => {}, clock: simClock })
    const otherIntegration = (
      await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `127.0.0.1:${await otherSim.listen(0)}`,
      })
    ).id
    const otherVenue = await prepareVenue(pool, tenantId, {
      name: 'Other Bar',
      slug: testSlug('send-other'),
    })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), otherIntegration, [
      { bid: 1, name: 'Other Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), otherIntegration, 1, otherVenue.id)).ok,
    ).toBe(true)
    secondLogin = {
      venueId: otherVenue.id as VenueId,
      integrationId: otherIntegration as IntegrationId,
    }
    await setFloorSource(pool, seedAuthority(tenantId), {
      venueId: secondLogin.venueId,
      source: { halls: null, bars: null, paymentTables: [] },
    })
    simClock.advance(1100)
    expect(
      (
        await readFloorOf(
          env(),
          { tenantId, ...secondLogin },
          { sim: policy, budgets: simBudgets(simClock) },
        )
      ).kind,
    ).toBe('read')
    // A POS table starts Not assigned (D194 §2); these tests seat guests at its tables: Guest.
    await query(
      `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
      [secondLogin.venueId],
    )

    // Two menu items linked to the POS's articles (what a menu sync writes), and one without.
    await query(
      `insert into restro.nodes (id, tenant_id, node_type) values ($1, $4, 'item'), ($2, $4, 'item'), ($3, $4, 'item')`,
      [itemA, itemB, unlinked, tenantId],
    )
    await query(
      `insert into restro.source_links (tenant_id, integration_id, external_type, external_id, node_id)
       values ($1, $2, 'article', $3, $4), ($1, $2, 'article', $5, $6)`,
      [tenantId, integrationId, ARTICLE_A, itemA, ARTICLE_B, itemB],
    )
    await query(
      `insert into restro.source_links (tenant_id, integration_id, external_type, external_id, node_id)
       values ($1, $2, 'article', $3, $4)`,
      [tenantId, otherIntegration, ARTICLE_A, itemA],
    )
  })

  afterAll(async () => {
    await sim?.close()
    await otherSim?.close()
    await pool?.end()
    await db?.drop()
  })

  beforeEach(async () => {
    // A fresh simulator with no bills, no pause and a newly opened sitting on table 1.
    sim.host.load('demo-bar')
    simClock.advance(1100)
    await query(
      'update restro.pauses set lifted_at = now() where target_id = any($1) and lifted_at is null',
      [[tableId, demo.integrationId]],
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
  })

  /** The waiter puts the table's first item on, opening its POS bill. */
  const firstItem = () => {
    sim.host.engine.waiter.addRound(POS_TABLE, [{ article: FIRST }])
    simClock.advance(1100)
  }

  /** A waiting sent order of the open sitting, as a guest's Send writes it. */
  async function waiting(
    lines: { itemId: string; optionIds?: string[]; qty: number; unitMinor: number }[],
    on: { tableId: `tb_${string}`; sittingId: string; venueId?: string } = { tableId, sittingId },
  ) {
    const id = newId('so')
    const stored = lines.map((line) => ({
      id: newId('ol'),
      itemId: line.itemId,
      optionIds: line.optionIds ?? [],
      qty: line.qty,
      unitMinor: line.unitMinor,
      name: 'Item',
      optionNames: [],
    }))
    references += 1
    const reference = `T${String(references).padStart(3, '0')}`
    await query(
      `insert into restro.sent_orders
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
          lines, total_minor, action_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, 'waiting', $8::jsonb, $9, gen_random_uuid(),
               'guest', 'guest', 'test-seed')`,
      [
        id,
        tenantId,
        on.venueId ?? demo.venueId,
        on.tableId,
        on.sittingId,
        new Date().toISOString().slice(0, 10),
        reference,
        JSON.stringify(stored),
        lines.reduce((sum, line) => sum + line.qty * line.unitMinor, 0),
      ],
    )
    return id
  }

  const sentOrder = async (id: string) =>
    (
      await query<{ state: string; reason: string | null; pos_bill_ref: string | null }>(
        'select state, reason, pos_bill_ref from restro.sent_orders where id = $1',
        [id],
      )
    )[0]

  const run = (breakers?: ConnectionBreakers) =>
    sendTableOrders(env(), { tenantId, venueId: demo.venueId, tableId }, deps(breakers))

  /** Each row on the table's open bills: its article and quantity (in thousandths). */
  const onBill = () =>
    sim.host.engine
      .snapshot()
      .bills.filter((bill) => bill.table === POS_TABLE && bill.state === 'open')
      .flatMap((bill) => bill.rows.map((row) => [row.article, row.quantity]))

  /** The POS layer's `for_sale` rows of the linked items (stock marks, #80). */
  const stockMarks = () =>
    query<{ node_id: string; value: unknown; layer: string }>(
      `select node_id, value, layer from restro.field_values
        where field_key = 'for_sale' and node_id = any($1) order by node_id`,
      [[itemA, itemB]],
    )

  const addCalls = () => sim.host.engine.calls().filter((call) => call.method === 'addRows').length

  const pausesNow = () =>
    query('select cause from restro.pauses where target_id = any($1) and lifted_at is null', [
      [tableId, demo.integrationId],
    ])

  const orderLines = async () =>
    (
      await query<{ lines: { itemId: string; qty: number; removedAt: number | null }[] }>(
        'select lines from restro.table_orders where sitting_id = $1',
        [sittingId],
      )
    )[0]?.lines.filter((line) => line.removedAt === null) ?? []

  it('sends a waiting order as one sent order and settles it Added', async () => {
    firstItem()
    const id = await waiting([
      { itemId: itemA, qty: 1, unitMinor: 1050 },
      { itemId: itemB, qty: 2, unitMinor: 1100 },
    ])
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
    ])
    expect((await sentOrder(id))?.pos_bill_ref).not.toBeNull()
    expect(onBill()).toEqual([
      [FIRST, 1000],
      [ARTICLE_A, 1000],
      [ARTICLE_B, 2000],
    ])
    expect(addCalls()).toBe(1)
    const [slot] = await query<{ holder: string | null }>(
      `select holder from restro.locks where scope = 'order_slot' and key = $1`,
      [tableId],
    )
    expect(slot?.holder).toBeNull()
  })

  it('reads back a sent order that landed and then hung, finds it Added, and never sends it again', async () => {
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 2, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
    ])
    expect(onBill()).toEqual([
      [FIRST, 1000],
      [ARTICLE_A, 2000],
    ])
    expect(addCalls()).toBe(1)
  })

  it("is Unconfirmed when a waiter's identical sent order slips in: the table pauses, one alert", async () => {
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    const behind = await waiting([{ itemId: itemB, qty: 1, unitMinor: 1100 }])
    sim.host.engine.faults.add(
      { on: 'addRows', fault: { kind: 'waiterRoundSlipsIn', identical: true } },
      { on: 'addRows', fault: { kind: 'landsThenHangs' } },
    )
    const outcomes = await run()
    expect(outcomes[0]).toEqual({
      kind: 'settled',
      sentOrderId: id,
      state: 'unconfirmed',
      reason: 'check_ambiguous',
    })
    expect(addCalls()).toBe(1)
    expect(await sentOrder(behind)).toMatchObject({ state: 'not_sent', reason: 'ordering_paused' })
    expect((await orderLines()).map((line) => [line.itemId, line.qty])).toEqual([[itemB, 1]])
    expect(
      await query('select cause from restro.pauses where target_id = $1 and lifted_at is null', [
        tableId,
      ]),
    ).toEqual([{ cause: 'order_unconfirmed' }])
    expect(await query('select kind from restro.alerts where subject_id = $1', [id])).toEqual([
      { kind: 'order_unconfirmed' },
    ])
  })

  it("settles the POS's no as Not sent with its code, the lines back on the order", async () => {
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 3, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'refuse', code: 'bill_locked' } })
    const [outcome] = await run()
    expect(outcome).toMatchObject({ kind: 'settled', sentOrderId: id, state: 'not_sent' })
    expect((await sentOrder(id))?.reason).toBe('bill_locked')
    expect((await orderLines()).map((line) => [line.itemId, line.qty])).toEqual([[itemA, 3]])
    expect(onBill()).toEqual([[FIRST, 1000]])
    expect(await stockMarks()).toEqual([])
  })

  describe('stock from the POS (#80)', () => {
    /** The jobs a run queued (`publish-live` after a stock mark). */
    let queued: { name: string; data: object }[] = []
    const queue = {
      send: async (name: string, data: object) => {
        queued.push({ name, data })
        return 'job'
      },
    }
    /** The sim connector as one that declares item availability, the POS saying `out` ran out. */
    const withAvailability =
      (out: () => ReadonlySet<string>): typeof serviceConnectorFor =>
      (integration, policy) => {
        const real = serviceConnectorFor(integration, policy)
        return {
          ...real,
          capabilities: { ...real.capabilities, itemAvailability: true },
          readAvailability: async (_context, items) => ({
            complete: true,
            value: { items: items.map((item) => ({ item, available: !out().has(item.pos) })) },
          }),
        }
      }
    const sendWith = (connectorFor?: typeof serviceConnectorFor) =>
      sendTableOrders(
        { ...env(), queue },
        { tenantId, venueId: demo.venueId, tableId },
        connectorFor === undefined ? deps() : { ...deps(), connectorFor },
      )
    const stockAlerts = () =>
      query<{ subject_id: string; done: boolean; name: string }>(
        `select subject_id, done_at is not null as done, details->>'name' as name
           from restro.alerts where kind = 'item_out_of_stock' order by raised_at`,
      )
    const flagged = async (id: string) =>
      (
        await query<{ lines: { itemId: string; outOfStock?: true }[] }>(
          'select lines from restro.sent_orders where id = $1',
          [id],
        )
      )[0]?.lines.flatMap((line) => (line.outOfStock === true ? [line.itemId] : []))

    beforeEach(async () => {
      queued = []
      await query(
        `delete from restro.field_values where field_key = 'for_sale' and node_id = any($1)`,
        [[itemA, itemB]],
      )
      await query(`delete from restro.alerts where kind = 'item_out_of_stock'`)
    })

    it('a POS refusal that names the line: Not sent, the item marked, Tonight told', async () => {
      firstItem()
      const id = await waiting([
        { itemId: itemB, qty: 1, unitMinor: 1100 },
        { itemId: itemA, qty: 3, unitMinor: 1050 },
      ])
      // A waiter marks the article sold out at the till: the POS refuses that line by its index.
      sim.host.engine.waiter.markSoldOut(ARTICLE_B)
      const [outcome] = await sendWith()
      expect(outcome).toEqual({
        kind: 'settled',
        sentOrderId: id,
        state: 'not_sent',
        reason: 'item_unavailable',
      })
      // Nothing of that order reached the POS; every line is back on the table's order.
      expect(onBill()).toEqual([[FIRST, 1000]])
      expect((await orderLines()).map((line) => line.itemId).sort()).toEqual([itemA, itemB].sort())
      // The refused line is flagged, its item marked and announced.
      expect(await flagged(id)).toEqual([itemB])
      expect(await stockMarks()).toEqual([{ node_id: itemB, value: false, layer: 'till' }])
      expect(await stockAlerts()).toEqual([{ subject_id: itemB, done: false, name: 'Item' }])
    })

    it('the availability read before a Send: nothing is sent, the run-out item marked', async () => {
      firstItem()
      const id = await waiting([
        { itemId: itemA, qty: 1, unitMinor: 1050 },
        { itemId: itemB, qty: 2, unitMinor: 1100 },
      ])
      const out = new Set([ARTICLE_B])
      expect(await sendWith(withAvailability(() => out))).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'item_unavailable' },
      ])
      expect(addCalls()).toBe(0)
      expect(await flagged(id)).toEqual([itemB])
      expect(await stockMarks()).toEqual([{ node_id: itemB, value: false, layer: 'till' }])
      expect(await stockAlerts()).toEqual([{ subject_id: itemB, done: false, name: 'Item' }])

      // The tick asks the POS again: still out, the mark stays; back, the mark and the alert end.
      const tick = () =>
        stockTick({ ...env(), queue }, { ...deps(), connectorFor: withAvailability(() => out) })
      expect(await tick()).toEqual({ cleared: 0 })
      out.clear()
      expect(await tick()).toEqual({ cleared: 1 })
      expect(await stockMarks()).toEqual([])
      expect(await stockAlerts()).toEqual([{ subject_id: itemB, done: true, name: 'Item' }])
    })

    it('sends as before when every item is available, and lapses a mark nobody takes back', async () => {
      firstItem()
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect(await sendWith(withAvailability(() => new Set()))).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
      ])
      expect(await stockMarks()).toEqual([])

      // A refusal-only POS (the sim declares no read): its mark lapses with the service day.
      const refused = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      sim.host.engine.waiter.markSoldOut(ARTICLE_A)
      expect((await sendWith())[0]).toMatchObject({
        sentOrderId: refused,
        reason: 'item_unavailable',
      })
      expect(await stockTick({ ...env(), queue }, deps())).toEqual({ cleared: 0 })
      const tomorrow = new Date(Date.now() + 24 * 60 * 60_000)
      expect(await stockTick({ ...env(), now: () => tomorrow, queue }, deps())).toEqual({
        cleared: 1,
      })
      expect(await stockMarks()).toEqual([])
      expect((await stockAlerts()).map((alert) => alert.done)).toEqual([true])
    })
  })

  describe('the current prices from the POS (D222, #1482)', () => {
    const OPTION = 'hendricks'
    const ARTICLE_WITH_OPTION = '2007'
    const cocktail = newId('nd')
    const gins = newId('nd')
    const gin = newId('nd')
    let lines: string[] = []
    let quiet: Awaited<ReturnType<typeof createLogger>>

    beforeAll(async () => {
      quiet = await createLogger({
        level: 'debug',
        pretty: false,
        destination: { write: (line: string) => void lines.push(line) },
      })
      await query(
        `insert into restro.nodes (id, tenant_id, node_type, parent_id, sort_key)
         values ($1, $4, 'item', null, null), ($2, $4, 'modifier_group', $1, 'a0'),
           ($3, $4, 'option', $2, 'a0')`,
        [cocktail, gins, gin, tenantId],
      )
      await query(
        `insert into restro.source_links (tenant_id, integration_id, external_type, external_id, node_id)
         values ($1, $2, 'article', $3, $4), ($1, $2, 'option', $5, $6)`,
        [tenantId, demo.integrationId, ARTICLE_WITH_OPTION, cocktail, OPTION, gin],
      )
    })

    /** The simulated POS as one that reads its current prices, and the seam's connector for it. */
    const reading = (
      change: (real: ServiceConnector) => ServiceConnector = (real) => real,
      more: Partial<SimSwitches> = {},
    ) => {
      lines = []
      const scenario = loadScenarioFile('demo-bar')
      const switches = { ...scenario.switches, readsCurrentPrices: true, ...more }
      sim.host.engine = buildEngine({ ...scenario, switches }, { clock: simClock })
      const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) =>
        change(
          createSimPosConnector({
            transport: fetchTransport(`http://${integration.host}`, {
              env: simPolicy.env,
              allowHosts: simPolicy.allowHosts,
            }),
            login: readingLogin(scenario),
            switches,
          }),
        )
      firstItem()
      return { ...deps(), connectorFor }
    }
    const send = (seam: ReturnType<typeof reading>) =>
      sendTableOrders({ ...env(), log: quiet }, { tenantId, venueId: demo.venueId, tableId }, seam)
    const priceCalls = () =>
      sim.host.engine.calls().filter((call) => call.method === 'listPrices').length
    const stored = async (id: string) =>
      (
        await query<{ lines: { itemId: string; unitMinor: number; newUnitMinor?: number }[] }>(
          'select lines from restro.sent_orders where id = $1',
          [id],
        )
      )[0]?.lines.map((line) => [line.itemId, line.unitMinor, line.newUnitMinor ?? null])
    const goesOn = () => lines.filter((line) => line.includes('the order goes on')).length
    const fieldValues = () =>
      query('select count(*)::int as n, max(observed_at) as newest from restro.field_values')

    it('asks once and sends the order where every price is the one the guest saw', async () => {
      const seam = reading()
      const id = await waiting([
        { itemId: itemA, qty: 1, unitMinor: 1050 },
        { itemId: itemB, qty: 2, unitMinor: 1100 },
      ])
      expect(await send(seam)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
      ])
      expect(priceCalls()).toBe(1)
      expect(addCalls()).toBe(1)
      expect(goesOn()).toBe(0)
    })

    it.each([
      { way: 'up', now: 1250 },
      { way: 'down', now: 900 },
    ])(
      'a price that went $way: nothing is sent, the lines are back, old and new kept',
      async ({ now }) => {
        const seam = reading()
        const before = await fieldValues()
        sim.host.engine.waiter.setPrice(ARTICLE_A, now)
        const id = await waiting([
          { itemId: itemA, qty: 2, unitMinor: 1050 },
          { itemId: itemB, qty: 1, unitMinor: 1100 },
        ])
        expect(await send(seam)).toEqual([
          { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'price_changed' },
        ])
        expect(addCalls()).toBe(0)
        expect(onBill()).toEqual([[FIRST, 1000]])
        expect(await stored(id)).toEqual([
          [itemA, 1050, now],
          [itemB, 1100, null],
        ])
        // Every line is back on the order, without the price the POS gave.
        const back = await orderLines()
        expect(back.map((line) => [line.itemId, line.qty])).toEqual([
          [itemA, 2],
          [itemB, 1],
        ])
        expect(back.some((line) => 'newUnitMinor' in line)).toBe(false)
        // What was found is for this check only: no value of the menu moved (rule 1).
        expect(await fieldValues()).toEqual(before)
        expect(await pausesNow()).toEqual([])
      },
    )

    it("an option's price counts as part of its item's", async () => {
      const seam = reading((real) => real, { notesReachTicket: true })
      const article = sim.host.engine.state.articles.find((one) => one.id === ARTICLE_WITH_OPTION)
      if (article === undefined) throw new Error('no article with an option')
      const line = {
        itemId: cocktail,
        optionIds: [gin],
        qty: 1,
        unitMinor: article.priceMinor + 300,
      }
      await waiting([line])
      expect((await send(seam))[0]).toMatchObject({ state: 'added' })

      sim.host.engine.waiter.setOptionPrice(OPTION, 450)
      simClock.advance(1100)
      const id = await waiting([line])
      expect((await send(seam))[0]).toMatchObject({ state: 'not_sent', reason: 'price_changed' })
      expect(await stored(id)).toEqual([
        [cocktail, article.priceMinor + 300, article.priceMinor + 450],
      ])
    })

    it.each<[string, (real: ServiceConnector) => ServiceConnector]>([
      [
        'fails',
        (real) => ({
          ...real,
          readCurrentPrices: async () => {
            throw new Error('the POS hung up')
          },
        }),
      ],
      [
        'is incomplete',
        (real) => ({
          ...real,
          readCurrentPrices: async () => ({ complete: false, reason: 'one price is missing' }),
        }),
      ],
      [
        'leaves out an item it was asked for',
        (real) => ({
          ...real,
          readCurrentPrices: async () => ({ complete: true, value: { items: [], options: [] } }),
        }),
      ],
      [
        'answers in another shape',
        (real) => ({ ...real, readCurrentPrices: async () => ({ complete: true }) as never }),
      ],
      [
        'outlives its limit',
        (real) => ({
          ...real,
          // As a connector ends its own call: at the limit it was given, never at the usual one.
          readCurrentPrices: async (ctx, asked) => {
            await new Promise((resolve) => setTimeout(resolve, ctx.timings.readTimeoutMs + 200))
            return real.readCurrentPrices?.(ctx, asked) ?? { complete: false, reason: 'no read' }
          },
        }),
      ],
    ])('a read that %s never stops the order, and the log says so', async (_how, change) => {
      const seam = reading(change)
      sim.host.engine.waiter.setPrice(ARTICLE_A, 1250)
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      const quick = { ...seam, timings: { ...seam.timings, readTimeoutMs: 1_000 } }
      const heard = vi.spyOn(seam.breakers, 'record')
      expect(await send(quick)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
      ])
      expect(goesOn()).toBe(1)
      // The connection is judged by the calls the order needs, never by this one: a POS slow at its
      // prices would otherwise pause ordering, and so stop orders.
      expect(heard.mock.calls.every(([, , event]) => event.kind !== 'call' || event.ok)).toBe(true)
      expect(await pausesNow()).toEqual([])
    })

    it('is never asked for where the connector does not declare the read', async () => {
      const seam = reading((real) => ({
        ...real,
        capabilities: { ...real.capabilities, currentPrices: false },
      }))
      sim.host.engine.waiter.setPrice(ARTICLE_A, 1250)
      await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect((await send(seam))[0]).toMatchObject({ state: 'added' })
      expect(priceCalls()).toBe(0)
      expect(goesOn()).toBe(0)
    })
  })

  it('pauses the connection when the POS refuses the login: Not sent, and the next waits', async () => {
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'refuse', code: 'credentials' } })
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'credentials' },
    ])
    expect(
      await query(
        `select cause, restro_started from restro.pauses
         where scope = 'connection' and target_id = $1 and lifted_at is null`,
        [demo.integrationId],
      ),
    ).toEqual([{ cause: 'credentials', restro_started: true }])

    // Another worker, another breaker: the pause row stops the next order before the POS (the
    // start settles it, so the run sends nothing).
    simClock.advance(1100)
    const next = await waiting([{ itemId: itemB, qty: 1, unitMinor: 1100 }])
    expect(await run()).toEqual([])
    expect(await sentOrder(next)).toMatchObject({ state: 'not_sent', reason: 'ordering_paused' })
    expect(addCalls()).toBe(1)
  })

  it('after a write timed out, the next order goes only after a good probe', async () => {
    firstItem()
    const breakers = new ConnectionBreakers(() => 0.5)
    const connection = { tenantId, integrationId: demo.integrationId }
    const first = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
    expect(await run(breakers)).toEqual([
      { kind: 'settled', sentOrderId: first, state: 'added', reason: null },
    ])
    expect(await breakers.gate(env(), connection)).toBe('hold')

    // A fresh simulator (the hung call no longer holds its one concurrent slot); the hold is the
    // breaker's, in this process.
    sim.host.load('demo-bar')
    simClock.advance(1100)
    firstItem()
    const second = await waiting([{ itemId: itemB, qty: 1, unitMinor: 1100 }])
    const pings = () => sim.host.engine.calls().filter((call) => call.method === 'ping').length
    const before = pings()
    // The simulator's clock moves only on the fake sleeps: past its rate limit after the probe.
    const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) => {
      const real = serviceConnectorFor(integration, simPolicy)
      return {
        ...real,
        probe: async (ctx) => {
          const answer = await real.probe(ctx)
          simClock.advance(1100)
          return answer
        },
      }
    }
    const payload = { tenantId, venueId: demo.venueId, tableId }
    expect(await sendTableOrders(env(), payload, { ...deps(breakers), connectorFor })).toEqual([
      { kind: 'settled', sentOrderId: second, state: 'added', reason: null },
    ])
    expect(pings()).toBe(before + 1)
    expect(await breakers.gate(env(), connection)).toBe('open')
  })

  it('is Not sent on an empty table where only a waiter opens a bill (needs_first_item)', async () => {
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'needs_first_item' },
    ])
    expect(onBill()).toEqual([])
    expect((await orderLines()).map((line) => [line.itemId, line.qty])).toEqual([[itemA, 1]])
  })

  it('is Not sent before anything is written when the table cannot be read', async () => {
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'read', times: Infinity, fault: { kind: 'fail' } })
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'pos_unreachable' },
    ])
    expect(addCalls()).toBe(0)
    sim.host.engine.faults.clear()
  })

  it('settles a sent order it cannot find within its checking lease, however slow each read', async () => {
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    // The real timings, every read as slow as it may be (its wait for a turn, then its timeout),
    // and a sent order whose answer never comes and which never lands.
    let checkingFrom: number | null = null
    const outcomes = await sendTableOrders(
      env(),
      { tenantId, venueId: demo.venueId, tableId },
      {
        ...deps(),
        timings: SERVICE_TIMINGS,
        readBackEveryMs: undefined,
        connectorFor: (integration, policy) => {
          const real = serviceConnectorFor(integration, policy)
          return {
            ...real,
            readTable: async (context, table) => {
              const reading = await real.readTable(context, table)
              elapsed += BUDGET_WAIT_MS + SERVICE_TIMINGS.readTimeoutMs
              return reading
            },
            addLines: async () => {
              checkingFrom = elapsed
              return { kind: 'unknown', reason: 'no answer' }
            },
          }
        },
      },
    )
    // The worker settled it itself: the sweep had nothing to expire.
    expect(outcomes).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'unconfirmed', reason: 'check_timed_out' },
    ])
    expect(checkingFrom).not.toBeNull()
    const took = elapsed - (checkingFrom ?? 0)
    expect(took).toBeGreaterThanOrEqual(SERVICE_TIMINGS.readBackWindowMs)
    expect(took).toBeLessThan(SLOT_CHECKING_SECONDS * 1_000)
    expect(addCalls()).toBe(0)
  })

  // Repair-review, hot spot 2: the job is never retried (retryLimit 0) and a sent order that may
  // have reached the POS is the sweep's to settle as Unconfirmed, never sent again (D115, D116).
  describe('a worker killed around the add', () => {
    class Killed extends Error {}

    const expireAndSweep = async () => {
      await query(
        `update restro.locks set deadline = now() - interval '1 second' where scope = 'order_slot' and key = $1`,
        [tableId],
      )
      const { expired } = await slotTargets(pool)
      expect(expired.map((target) => target.tableId)).toContain(tableId)
      const { result } = await applyService(
        pool,
        { type: 'sent_order.expire', tableId },
        {
          tenantId,
          venueId: demo.venueId,
          origin: 'worker',
          actor: { kind: 'system' },
          jobId: `sweep-${newId('jb')}`,
        },
      )
      return result
    }

    it.each([
      [
        'after the sent order landed, before its answer was written',
        'sending',
        1,
        () => ({
          breakers: Object.assign(new ConnectionBreakers(() => 0.5), {
            record: async (
              _env: unknown,
              _connection: unknown,
              event: { kind: string; elapsedMs?: number },
            ) => {
              // The read before carries its time; the record right after the add does not.
              if (event.kind === 'call' && event.elapsedMs === undefined) throw new Killed()
            },
          }),
        }),
      ],
      [
        'in the read-back of a sent order that landed and hung',
        'checking',
        1,
        () => {
          sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
          return {
            sleep: async () => {
              throw new Killed()
            },
          }
        },
      ],
      [
        'in the read-back of a sent order that never landed',
        'checking',
        0,
        () => {
          sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'hang' } })
          return {
            sleep: async () => {
              throw new Killed()
            },
          }
        },
      ],
    ] as const)(
      '%s: settled by the sweep, never sent again',
      async (_name, leftIn, landed, kill) => {
        sim.host.engine.faults.clear()
        firstItem()
        const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
        const before = addCalls()
        await expect(
          sendTableOrders(
            env(),
            { tenantId, venueId: demo.venueId, tableId },
            { ...deps(), ...kill() },
          ),
        ).rejects.toBeInstanceOf(Killed)
        sim.host.engine.faults.clear()
        expect((await sentOrder(id))?.state).toBe(leftIn)

        // The next job finds the slot held and sends nothing.
        simClock.advance(1_100)
        expect(await run()).toEqual([])
        expect(addCalls() - before).toBeLessThanOrEqual(1)

        // The sweep settles it, and the job after that still sends nothing.
        expect(await expireAndSweep()).toMatchObject({
          details: { expired: true, sentOrderId: id },
        })
        expect(await sentOrder(id)).toMatchObject({
          state: 'unconfirmed',
          reason: 'check_timed_out',
        })
        const calls = addCalls()
        simClock.advance(1_100)
        await run()
        expect(addCalls()).toBe(calls)
        const rows = onBill().filter(([article]) => article === ARTICLE_A)
        expect(rows).toHaveLength(landed)
        // Its lines stay out of the bag: Try again is offered only after a definite no (D116).
        expect((await orderLines()).filter((line) => line.itemId === itemA)).toEqual([])
      },
    )
  })

  // Repair-review, RR-24 (D116: Not sent = "it never went out"): the connector's own read before
  // the sent order fails, so nothing was written and the connector says so in its reason.
  it('a read inside the add that fails before anything is written: Not sent, the lines back', async () => {
    sim.host.engine.faults.clear()
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    const before = addCalls()
    const outcomes = await sendTableOrders(
      env(),
      { tenantId, venueId: demo.venueId, tableId },
      {
        ...deps(),
        connectorFor: (integration, policy) => {
          const real = serviceConnectorFor(integration, policy)
          return {
            ...real,
            addLines: async (context, request) => {
              // The read inside the add fails, and only that one.
              sim.host.engine.faults.add({ on: 'read', times: 1, fault: { kind: 'fail' } })
              return real.addLines(context, request)
            },
          }
        },
      },
    )
    sim.host.engine.faults.clear()
    expect(addCalls()).toBe(before)
    expect(outcomes).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'pos_unreachable' },
    ])
    expect((await orderLines()).map((line) => [line.itemId, line.qty])).toContainEqual([itemA, 1])
    expect(await pausesNow()).toEqual([])
    expect(await query('select kind from restro.alerts where subject_id = $1', [id])).toEqual([])
    expect(await sentOrder(id)).toMatchObject({ state: 'not_sent', reason: 'pos_unreachable' })
  })

  // Repair-review, RR-67: on the simulator a rate-limit answer comes before anything is done.
  describe('a rate-limit answer of the simulated POS', () => {
    const useUpTheSecond = async (real: ServiceConnector, context: ServiceContext) => {
      for (let call = 0; call < 5; call++) {
        await real.probe({ now: context.now, timings: context.timings })
      }
    }
    const failedCalls = (breakers: ConnectionBreakers) => {
      const record = vi.spyOn(breakers, 'record')
      return () => record.mock.calls.filter(([, , event]) => event.kind !== 'call' || !event.ok)
    }

    it('on the read inside the add: Not sent, never Unconfirmed, no pause, no breaker count', async () => {
      firstItem()
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      const before = addCalls()
      const breakers = new ConnectionBreakers(() => 0.5)
      const failed = failedCalls(breakers)
      const state = sim.host.engine.digest()
      const outcomes = await sendTableOrders(
        env(),
        { tenantId, venueId: demo.venueId, tableId },
        {
          ...deps(breakers),
          connectorFor: (integration, simPolicy) => {
            const real = serviceConnectorFor(integration, simPolicy)
            return {
              ...real,
              addLines: async (context, request) => {
                await useUpTheSecond(real, context)
                return real.addLines(context, request)
              },
            }
          },
        },
      )
      expect(outcomes).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'pos_unreachable' },
      ])
      expect(sim.host.engine.calls().at(-1)?.status).toBe(429)
      expect(addCalls()).toBe(before)
      expect(sim.host.engine.digest()).toBe(state)
      expect(failed()).toEqual([])
      expect(await pausesNow()).toEqual([])
      expect((await orderLines()).map((line) => [line.itemId, line.qty])).toEqual([[itemA, 1]])
    })

    it('on the sent order itself: Not sent, the sent order not on the POS, no pause, no breaker count', async () => {
      firstItem()
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      const breakers = new ConnectionBreakers(() => 0.5)
      const failed = failedCalls(breakers)
      sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'refuse', code: 'busy' } })
      expect(await run(breakers)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'pos_unreachable' },
      ])
      expect(onBill()).toEqual([[FIRST, 1000]])
      expect(failed()).toEqual([])
      expect(await pausesNow()).toEqual([])
      expect(await query('select kind from restro.alerts where subject_id = $1', [id])).toEqual([])
    })

    it('on the read before the sent order: Not sent, no pause, no breaker count', async () => {
      firstItem()
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      const breakers = new ConnectionBreakers(() => 0.5)
      const failed = failedCalls(breakers)
      sim.host.engine.faults.add({
        on: 'read',
        times: Infinity,
        fault: { kind: 'refuse', code: 'busy' },
      })
      expect(await run(breakers)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'pos_unreachable' },
      ])
      sim.host.engine.faults.clear()
      expect(failed()).toEqual([])
      expect(await pausesNow()).toEqual([])
    })
  })

  // RR-67: one budget for a chain and the tick together, on real time: the simulator counts its
  // second on its own clock, and nothing here moves it.
  describe('a chain and the tick on one login', () => {
    const REAL_TIME = { now: () => new Date() }
    const KEY = 'order-send-test-key-'.padEnd(48, 'x')
    const realDeps = (budgets: InstanceBudgets) => ({
      sim: policy,
      budgets,
      breakers: new ConnectionBreakers(() => 0.5),
      timings: SERVICE_TIMINGS,
    })
    /** Three sent orders on table 1 while the tick reads it as fast as it may. */
    async function chainAndTick(connectorFor?: typeof serviceConnectorFor) {
      sim.host.engine = buildEngine(loadScenarioFile('demo-bar'), { clock: REAL_TIME })
      sim.host.engine.waiter.addRound(POS_TABLE, [{ article: FIRST }])
      for (let sentOrder = 0; sentOrder < 3; sentOrder++) {
        await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      }
      const budgets = new InstanceBudgets()
      const seam = connectorFor === undefined ? {} : { connectorFor }
      let done = false
      let reads = 0
      const tick = (async () => {
        while (!done) {
          const read = await readTableOf(
            env(),
            { tenantId, venueId: demo.venueId, tableId },
            { ...realDeps(budgets), ...seam, billIdKey: KEY, readingBudgets: new ReadingBudgets() },
          )
          if (read.kind === 'recorded') reads += 1
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      })()
      const chain = await sendTableOrders(
        env(),
        { tenantId, venueId: demo.venueId, tableId },
        { ...realDeps(budgets), ...seam },
      )
      done = true
      await tick
      const calls = sim.host.engine.calls()
      const atMs = calls.map((call) => new Date(call.at).getTime())
      const mostInASecond = Math.max(
        ...atMs.map((start) => atMs.filter((at) => at >= start && at < start + 1_000).length),
      )
      return {
        chain,
        reads,
        total: calls.length,
        mostInASecond,
        limited: calls.filter((call) => call.status === 429).length,
      }
    }

    it('stays inside five a second, and every sent order is Added', {
      timeout: 60_000,
    }, async () => {
      const paced = await chainAndTick()
      expect(paced.chain.map((outcome) => outcome.kind === 'settled' && outcome.state)).toEqual([
        'added',
        'added',
        'added',
      ])
      expect(paced.reads).toBeGreaterThan(0)
      expect(paced.total).toBeGreaterThan(5)
      expect(paced.limited).toBe(0)
      expect(paced.mostInASecond).toBeLessThanOrEqual(5)
    })

    it('without the budget the same run passes the limit', { timeout: 60_000 }, async () => {
      const unpaced = await chainAndTick((integration, simPolicy) => ({
        ...serviceConnectorFor(integration, simPolicy),
        callsPerSecond: 1_000,
      }))
      expect(unpaced.limited).toBeGreaterThan(0)
      // Even so: nothing lost, nothing Unconfirmed, a busy sent order is Not sent.
      expect(
        unpaced.chain.every(
          (outcome) => outcome.kind === 'settled' && outcome.state !== 'unconfirmed',
        ),
      ).toBe(true)
    })
  })

  // RR-30 (D115): a closed or locked POS bill: read again, the next open bill or a new one.
  describe('a locked POS bill', () => {
    const several = { billsPerTable: 'several', firstItemsOpenBill: true } as const
    const seeded = (switches: Partial<SimSwitches>) => {
      const scenario = loadScenarioFile('demo-bar')
      const all = { ...scenario.switches, ...switches }
      sim.host.engine = buildEngine({ ...scenario, switches: all }, { clock: simClock })
      const connectorFor: typeof serviceConnectorFor = (integration, simPolicy) =>
        createSimPosConnector({
          transport: fetchTransport(`http://${integration.host}`, {
            env: simPolicy.env,
            allowHosts: simPolicy.allowHosts,
          }),
          login: readingLogin(scenario),
          switches: all,
        })
      return { ...deps(), connectorFor }
    }
    const openBills = () =>
      sim.host.engine.state.bills.filter(
        (bill) => bill.table === POS_TABLE && bill.state === 'open',
      )
    const send = (seam: ReturnType<typeof seeded>) =>
      sendTableOrders(env(), { tenantId, venueId: demo.venueId, tableId }, seam)
    const articlesOf = (bill: string) =>
      openBills()
        .find((open) => open.id === bill)
        ?.rows.map((row) => row.article)

    it('goes on the next open bill, once', async () => {
      const seam = seeded(several)
      const locked = sim.host.engine.waiter.addRound(POS_TABLE, [{ article: FIRST }]).bill
      const next = sim.host.engine.waiter.addRound(POS_TABLE, [{ article: ARTICLE_B }], {
        bill: 'new',
      }).bill
      sim.host.engine.waiter.lockBill(locked)
      simClock.advance(1100)
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect(await send(seam)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
      ])
      expect(articlesOf(locked)).toEqual([FIRST])
      expect(articlesOf(next)).toEqual([ARTICLE_B, ARTICLE_A])
      expect((await sentOrder(id))?.pos_bill_ref).toBe(next)
    })

    it('opens a new one where the locked bill is the only one, once', async () => {
      const seam = seeded(several)
      const locked = sim.host.engine.waiter.addRound(POS_TABLE, [{ article: FIRST }]).bill
      sim.host.engine.waiter.lockBill(locked)
      simClock.advance(1100)
      const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect(await send(seam)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'added', reason: null },
      ])
      expect(openBills()).toHaveLength(2)
      expect(articlesOf(locked)).toEqual([FIRST])
      expect(onBill().filter(([article]) => article === ARTICLE_A)).toEqual([[ARTICLE_A, 1000]])
      expect((await sentOrder(id))?.pos_bill_ref).not.toBe(locked)
    })

    it('is Not sent with the reason where the POS allows no other bill, the lines back', async () => {
      const seam = seeded({})
      const locked = sim.host.engine.waiter.addRound(POS_TABLE, [{ article: FIRST }]).bill
      sim.host.engine.waiter.lockBill(locked)
      simClock.advance(1100)
      const id = await waiting([{ itemId: itemA, qty: 2, unitMinor: 1050 }])
      expect(await send(seam)).toEqual([
        { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'bill_locked' },
      ])
      expect(onBill()).toEqual([[FIRST, 1000]])
      expect((await orderLines()).map((line) => [line.itemId, line.qty])).toEqual([[itemA, 2]])
    })
  })

  // RR-28 (D116): after Added a reading of the table is queued, so every phone sees the sent order.
  describe('a reading after Added', () => {
    const queued: { name: string; data: object; options?: object }[] = []
    const queue = {
      send: async (name: string, data: object, options?: object) => {
        queued.push({ name, data, ...(options === undefined ? {} : { options }) })
        return 'job'
      },
    }
    const reading = () => ({
      name: JOB_NAMES.tableRead,
      data: { tenantId, venueId: demo.venueId, tableId },
      options: expect.objectContaining({ singletonKey: expect.any(String), startAfter: 2 }),
    })
    const readings = () => queued.filter((job) => job.name === JOB_NAMES.tableRead)
    const send = () =>
      sendTableOrders({ ...env(), queue }, { tenantId, venueId: demo.venueId, tableId }, deps())
    beforeEach(() => {
      queued.length = 0
    })

    it('is queued after a sent order answered Added', async () => {
      firstItem()
      await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect(await send()).toMatchObject([{ state: 'added' }])
      expect(readings()).toEqual([reading()])
    })

    it('is queued after a sent order found Added on the read-back', async () => {
      firstItem()
      await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'landsThenHangs' } })
      expect(await send()).toMatchObject([{ state: 'added' }])
      expect(readings()).toEqual([reading()])
    })

    it('is not queued after Not sent', async () => {
      await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      expect(await send()).toMatchObject([{ state: 'not_sent' }])
      expect(readings()).toEqual([])
    })

    it('a queue that fails changes nothing of the outcome', async () => {
      firstItem()
      await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
      const outcomes = await sendTableOrders(
        {
          ...env(),
          queue: {
            send: async () => {
              throw new Error('no queue')
            },
          },
        },
        { tenantId, venueId: demo.venueId, tableId },
        deps(),
      )
      expect(outcomes).toMatchObject([{ state: 'added' }])
    })
  })

  // Repair-review, RR-61: several runs at once on the worker (`ROUTE_RUNS_AT_ONCE`), on a pool as
  // small as the worker's (`APP_POOL_MAX`), so a run that held a connection across a POS call, or
  // took a second one, would stop the others here.
  describe('several tables at once', () => {
    let smallPool: DbPool
    const small = () => ({ pool: smallPool, log, now: () => new Date() })
    const article = [{ itemId: itemA, qty: 1, unitMinor: 1050 }]

    beforeAll(() => {
      smallPool = createPool(db.appUrl, {
        applicationName: 'restro-worker-order-send-small',
        max: APP_POOL_MAX,
      })
    })
    afterAll(async () => {
      await smallPool?.end()
    })

    /** A table with its sitting open and a waiter's first item on its POS bill. */
    async function openTable(number: string, venueId: string = demo.venueId, pos = sim) {
      const [table] = await query<{ id: `tb_${string}`; pos: string }>(
        `select t.id, p.place_id as pos from restro.tables t
           join restro.places p on p.table_id = t.id
          where t.venue_id = $1 and t.number = $2`,
        [venueId, number],
      )
      if (table === undefined) throw new Error(`no table ${number}`)
      await query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed'
          where table_id = $1 and ended_at is null`,
        [table.id],
      )
      const sitting = newId('st')
      await query(
        `insert into restro.sittings (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'one', 'staff', 'system', 'test')`,
        [sitting, tenantId, venueId, table.id, new Date().toISOString().slice(0, 10)],
      )
      pos.host.engine.waiter.addRound(table.pos, [{ article: FIRST }])
      simClock.advance(1100)
      return { tableId: table.id, sittingId: sitting, pos: table.pos, venueId }
    }

    /** The calls on the POS per login: how many at most were in flight at once. */
    function watched() {
      const inFlight = new Map<string, number>()
      const most = new Map<string, number>()
      const during = async <T>(login: string, call: () => Promise<T>) => {
        const now = (inFlight.get(login) ?? 0) + 1
        inFlight.set(login, now)
        most.set(login, Math.max(most.get(login) ?? 0, now))
        // Past the simulator's rate limit: its limit is another question than the overlap here.
        simClock.advance(1_100)
        try {
          return await call()
        } finally {
          inFlight.set(login, (inFlight.get(login) ?? 1) - 1)
        }
      }
      const connectorFor: typeof serviceConnectorFor = (integration, policy) => {
        const real = serviceConnectorFor(integration, policy)
        return {
          ...real,
          readTable: (context, table) =>
            during(integration.host, () => real.readTable(context, table)),
          addLines: (context, request) =>
            during(integration.host, () => real.addLines(context, request)),
        }
      }
      return { connectorFor, most }
    }

    it('a table stuck reading back holds up no other table, and the POS is called one at a time', async () => {
      sim.host.engine.faults.clear()
      const first = await openTable('1')
      const second = await openTable('2')
      const firstOrder = await waiting(article, first)
      const secondOrder = await waiting(article, second)
      const { connectorFor, most } = watched()
      const stillReading = gate()
      const inWindow = gate()
      const shared = { ...deps(), budgets: simBudgets(simClock) }
      const hung = sendTableOrders(
        small(),
        { tenantId, venueId: demo.venueId, tableId: first.tableId },
        {
          ...shared,
          // The sent order lands and the answer is lost: the run reads back, and waits there.
          connectorFor: (integration, policy) => {
            const real = connectorFor(integration, policy)
            return {
              ...real,
              addLines: async (context, request) => {
                await real.addLines(context, request)
                throw new Error('the answer was lost')
              },
            }
          },
          sleep: async (ms) => {
            inWindow.open()
            await stillReading.opened
            await shared.sleep(ms)
          },
        },
      )
      await inWindow.opened
      const beside = await sendTableOrders(
        small(),
        { tenantId, venueId: demo.venueId, tableId: second.tableId },
        { ...shared, connectorFor },
      )
      expect(beside).toEqual([
        { kind: 'settled', sentOrderId: secondOrder, state: 'added', reason: null },
      ])
      expect((await sentOrder(firstOrder))?.state).toBe('checking')
      stillReading.open()
      expect(await hung).toEqual([
        { kind: 'settled', sentOrderId: firstOrder, state: 'added', reason: null },
      ])
      expect(addCalls()).toBe(2)
      expect([...most.values()]).toEqual([1])
    })

    // On the simulator's default limit (one call at a time, five a second). A table read is two
    // calls and a sent order three, so two tables' calls taking turns use the second up: the sent order's
    // own read was answered "busy", the sent order's outcome unknown, and ordering paused. With one
    // chain at a time per login each table is what it was when the queue ran one at a time.
    it.each([1, ROUTE_RUNS_AT_ONCE])(
      'many tables at %d at once on a strict POS: every order Added, none Unconfirmed',
      async (atOnce) => {
        sim.host.engine.faults.clear()
        const tables = []
        for (const number of ['1', '2', '3', '4', '5', '6', '7', '8']) {
          tables.push(await openTable(number))
        }
        for (const table of tables) await waiting(article, table)
        // The simulator's second goes by as real ones go by.
        let last = Date.now()
        const inRealTime: typeof serviceConnectorFor = (integration, policy) => {
          const real = serviceConnectorFor(integration, policy)
          const moved = () => {
            const now = Date.now()
            simClock.advance(now - last)
            last = now
          }
          return {
            ...real,
            readTable: (context, table) => {
              moved()
              return real.readTable(context, table)
            },
            addLines: (context, request) => {
              moved()
              return real.addLines(context, request)
            },
          }
        }
        const runDeps = {
          sim: policy,
          budgets: simBudgets(simClock),
          breakers: new ConnectionBreakers(() => 0.5),
          connectorFor: inRealTime,
        }
        const queue = [...tables]
        const outcomes = (
          await Promise.all(
            Array.from({ length: atOnce }, async () => {
              const sent = []
              for (let table = queue.shift(); table !== undefined; table = queue.shift()) {
                sent.push(
                  ...(await sendTableOrders(
                    small(),
                    { tenantId, venueId: demo.venueId, tableId: table.tableId },
                    runDeps,
                  )),
                )
              }
              return sent
            }),
          )
        ).flat()
        expect(
          outcomes.map((outcome) => (outcome.kind === 'settled' ? outcome.state : outcome.kind)),
        ).toEqual(tables.map(() => 'added'))
        expect(addCalls()).toBe(tables.length)
      },
      60_000,
    )

    it("a call hung on one login does not hold another login's table", async () => {
      sim.host.engine.faults.clear()
      const first = await openTable('1')
      otherSim.host.load('demo-bar')
      const second = await openTable('2', secondLogin.venueId, otherSim)
      const firstOrder = await waiting(article, first)
      const secondOrder = await waiting(article, second)
      const { connectorFor, most } = watched()
      const callEnds = gate()
      const called = gate()
      const shared = { ...deps(), budgets: simBudgets(simClock) }
      const hung = sendTableOrders(
        small(),
        { tenantId, venueId: demo.venueId, tableId: first.tableId },
        {
          ...shared,
          connectorFor: (integration, policy) => {
            const real = connectorFor(integration, policy)
            return {
              ...real,
              addLines: async (context, request) => {
                called.open()
                await callEnds.opened
                return real.addLines(context, request)
              },
            }
          },
        },
      )
      await called.opened
      expect(
        await sendTableOrders(
          small(),
          { tenantId, venueId: secondLogin.venueId, tableId: second.tableId },
          { ...shared, connectorFor },
        ),
      ).toEqual([{ kind: 'settled', sentOrderId: secondOrder, state: 'added', reason: null }])
      callEnds.open()
      const [outcome] = await hung
      expect(outcome).toMatchObject({ kind: 'settled', sentOrderId: firstOrder })
      // Each login's calls went one at a time, the two logins' side by side.
      expect([...most.values()]).toEqual([1, 1])
    })

    it('two runs on one table: one sent order at a time, each order on the POS once', async () => {
      sim.host.engine.faults.clear()
      const first = await openTable('1')
      const orders = [
        await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }], first),
        await waiting([{ itemId: itemB, qty: 1, unitMinor: 1100 }], first),
      ]
      const { connectorFor, most } = watched()
      const job = { tenantId, venueId: demo.venueId, tableId: first.tableId }
      let adding = 0
      let mostAdding = 0
      const both = { ...deps(), budgets: simBudgets(simClock) }
      const oneAtATime: typeof serviceConnectorFor = (integration, policy) => {
        const real = connectorFor(integration, policy)
        return {
          ...real,
          addLines: async (context, request) => {
            adding += 1
            mostAdding = Math.max(mostAdding, adding)
            try {
              return await real.addLines(context, request)
            } finally {
              adding -= 1
            }
          },
        }
      }
      await Promise.all([
        sendTableOrders(small(), job, { ...both, connectorFor: oneAtATime }),
        sendTableOrders(small(), job, { ...both, connectorFor: oneAtATime }),
      ])
      // The slot lets one order through at a time; what the second run left, a later run sends.
      await sendTableOrders(small(), job, { ...both, connectorFor: oneAtATime })
      expect(mostAdding).toBe(1)
      expect([...most.values()]).toEqual([1])
      for (const id of orders) expect((await sentOrder(id))?.state).toBe('added')
      expect(addCalls()).toBe(2)
    })
  })

  // RR-33, the lead's ruling 10-30: indistinguishable on this profile, Added is accepted; spec #64 line 164 is read with line 165's match.
  // The sent order never lands; a waiter enters the same sent order during the read-back.
  it("a waiter's identical sent order alone in the read-back window is Added", async () => {
    sim.host.engine.faults.clear()
    firstItem()
    const id = await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    sim.host.engine.faults.add({ on: 'addRows', fault: { kind: 'hang' } })
    let waiter = false
    const outcomes = await sendTableOrders(
      env(),
      { tenantId, venueId: demo.venueId, tableId },
      {
        ...deps(),
        sleep: async (ms: number) => {
          await deps().sleep(ms)
          if (!waiter) {
            waiter = true
            sim.host.engine.waiter.addRound(POS_TABLE, [{ article: ARTICLE_A }])
          }
        },
      },
    )
    sim.host.engine.faults.clear()
    expect(onBill()).toEqual([
      [FIRST, 1000],
      [ARTICLE_A, 1000],
    ])
    // Nothing tells this sent order from Restro's on this profile: it is matched as Restro's.
    expect(outcomes).toEqual([{ kind: 'settled', sentOrderId: id, state: 'added', reason: null }])
  })

  it('never sends an item the POS has no link for', async () => {
    const id = await waiting([
      { itemId: itemA, qty: 1, unitMinor: 1050 },
      { itemId: unlinked, qty: 1, unitMinor: 500 },
    ])
    expect(await run()).toEqual([
      { kind: 'settled', sentOrderId: id, state: 'not_sent', reason: 'item_not_on_pos' },
    ])
    expect(addCalls()).toBe(0)
  })

  it('lists a table with a waiting order and no slot holder for the sweep', async () => {
    await waiting([{ itemId: itemA, qty: 1, unitMinor: 1050 }])
    const { waiting: queued } = await slotTargets(pool)
    expect(queued).toContainEqual({ tenantId, venueId: demo.venueId, tableId })
    await run()
    expect((await slotTargets(pool)).waiting).not.toContainEqual({
      tenantId,
      venueId: demo.venueId,
      tableId,
    })
  })

  describe('guests, waiters and faults in any order (model-based)', () => {
    /** One item per article, so each sent order of a run names its own article. */
    const ARTICLES = ['2001', '2002', '2004', '2005', '2006', '2008'] as const
    const itemOf = new Map<string, string>()

    beforeAll(async () => {
      itemOf.set('2001', itemA)
      itemOf.set('2002', itemB)
      for (const article of ARTICLES) {
        if (itemOf.has(article)) continue
        const node = newId('nd')
        itemOf.set(article, node)
        await query(`insert into restro.nodes (id, tenant_id, node_type) values ($1, $2, 'item')`, [
          node,
          tenantId,
        ])
        await query(
          `insert into restro.source_links (tenant_id, integration_id, external_type, external_id, node_id)
           values ($1, $2, 'article', $3, $4)`,
          [tenantId, demo.integrationId, article, node],
        )
      }
    })

    interface Real {
      /** The sent orders this run made, each with its article and quantity. */
      readonly orders: { id: string; article: string; qty: number }[]
    }
    interface Model {
      sends: number
    }

    /** A guest's Send: one waiting sent order of one item, unless the table is paused. */
    class GuestSends implements fc.AsyncCommand<Model, Real> {
      constructor(readonly qty: number) {}
      check = (model: Readonly<Model>) => model.sends < ARTICLES.length
      async run(model: Model, real: Real) {
        model.sends += 1
        const paused = await query(
          'select 1 from restro.pauses where target_id = $1 and lifted_at is null',
          [tableId],
        )
        // A paused table takes no Send (the guest is told before anything is written).
        if (paused.length > 0) return
        const article = ARTICLES[real.orders.length] as string
        const id = await waiting([
          { itemId: itemOf.get(article) as string, qty: this.qty, unitMinor: 1000 },
        ])
        real.orders.push({ id, article, qty: this.qty })
      }
      toString = () => `guest sends ${this.qty}`
    }

    /** A waiter puts a sent order on the table (opening its POS bill when none is open). */
    class WaiterSentOrder implements fc.AsyncCommand<Model, Real> {
      constructor(readonly article: string) {}
      check = () => true
      async run() {
        sim.host.engine.waiter.addRound(POS_TABLE, [{ article: this.article }])
        simClock.advance(1_100)
      }
      toString = () => `waiter adds ${this.article}`
    }

    /** The simulator's next call of a kind goes wrong once. */
    class Fault implements fc.AsyncCommand<Model, Real> {
      constructor(
        readonly on: 'addRows' | 'read',
        readonly fault: SimFault,
      ) {}
      check = () => true
      async run() {
        sim.host.engine.faults.add({ on: this.on, times: 1, fault: this.fault })
      }
      toString = () => `${this.on} ${this.fault.kind}`
    }

    /** The Send job runs for the table. */
    class JobRuns implements fc.AsyncCommand<Model, Real> {
      check = () => true
      async run() {
        simClock.advance(1_100)
        await run()
      }
      toString = () => 'job runs'
    }

    const commands = fc.commands(
      [
        fc.integer({ min: 1, max: 3 }).map((qty) => new GuestSends(qty)),
        fc.constantFrom(FIRST, ...ARTICLES).map((article) => new WaiterSentOrder(article)),
        fc
          .constantFrom<SimFault>(
            { kind: 'landsThenHangs' },
            { kind: 'waiterRoundSlipsIn', identical: true },
            { kind: 'waiterRoundSlipsIn', identical: false },
            { kind: 'refuse', code: 'sold_out' },
            { kind: 'fail' },
          )
          .map((fault) => new Fault('addRows', fault)),
        fc.constant(new Fault('read', { kind: 'fail' })),
        fc.constant(new JobRuns()),
      ],
      { maxCommands: 10 },
    )

    /** A fresh night: the simulator reloaded, nothing in flight, no pause, a new sitting. */
    async function reset() {
      sim.host.load('demo-bar')
      simClock.advance(1_100)
      await query(
        `update restro.sent_orders set state = 'not_sent', reason = 'test_reset', settled_at = now()
          where table_id = $1 and state in ('waiting', 'sending', 'checking')`,
        [tableId],
      )
      await query(
        `update restro.locks set holder = null, deadline = null, released_at = now()
          where scope = 'order_slot' and key = $1`,
        [tableId],
      )
      await query(
        'update restro.pauses set lifted_at = now() where target_id = $1 and lifted_at is null',
        [tableId],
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
    }

    it('never sends a sent order twice and never loses a line', async () => {
      await fc.assert(
        fc.asyncProperty(commands, async (steps) => {
          await reset()
          const real: Real = { orders: [] }
          await fc.asyncModelRun(() => ({ model: { sends: 0 }, real }), steps)
          // The night goes on: the faults clear and the job runs once more.
          sim.host.engine.faults.clear()
          simClock.advance(1_100)
          await run()

          // The rows Restro's own login entered on the table's bills (a waiter's are by staff).
          const state = sim.host.engine.snapshot()
          const restro = new Set(
            state.logins.filter((login) => login.kind === 'api').map((login) => login.id),
          )
          const sentOrders = state.bills
            .filter((bill) => bill.table === POS_TABLE)
            .flatMap((bill) => bill.rows)
            .filter((row) => restro.has(row.by))
            .map((row) => row.article)
          const lines = await orderLines()
          const onTable = onBill().map(([article]) => article)
          for (const order of real.orders) {
            // Never sent twice: at most one row of Restro's carries the order's article.
            expect(
              sentOrders.filter((article) => article === order.article).length,
            ).toBeLessThanOrEqual(1)
            const row = await sentOrder(order.id)
            const itemId = itemOf.get(order.article) as string
            switch (row?.state) {
              case 'added':
                expect(onTable).toContain(order.article)
                break
              case 'not_sent':
                expect(lines).toContainEqual(expect.objectContaining({ itemId, qty: order.qty }))
                break
              case 'unconfirmed':
                expect(
                  await query('select 1 from restro.alerts where subject_id = $1', [order.id]),
                ).toHaveLength(1)
                break
              default:
                throw new Error(`sent order ${order.id} was left ${row?.state}`)
            }
          }
        }),
        { numRuns: 15 },
      )
    })
  })
})
