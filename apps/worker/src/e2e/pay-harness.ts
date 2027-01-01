// The other half of the paying end-to-end test (#110; apps/web/e2e/guest-pay.spec.ts). The web
// app may not import a payment provider, and the e2e worker beside it syncs no POS, so this
// process, on the worker's side, plays the venue's till and the card provider for one run:
//
//   1. a fresh organisation with a venue on the simulated POS (`demo-bar`, over HTTP), its floor
//      read, table 1 with an open sitting and a code the test gets, the location check off (paying
//      is never located) and a connected account on the simulated provider (`@restro/sim-pay`);
//   2. a waiter's sent order on the POS (one 2001, two 2002), read onto the table's bill;
//   3. a worker on the same queue with only the table reading and the payment jobs, so a guest's
//      Pay is priced and held, and the bill is read again when a phone asks;
//   4. it prints one JSON line `pay_harness_ready` with the table's code, then reads commands on
//      stdin: `pay <paymentId>` is the guest finishing the card form (`guest.pay`), answered by a
//      `pay_harness_paid` line; `bills` prints the payment tables' bills on the POS
//      (`pay_harness_bills`). Closing stdin stops everything.
//
// With `PAY_HARNESS_PAGE=1` (apps/web/e2e/guest-pay-card.spec.ts, #114) the run also publishes a
// menu, in the design the spec names (`PAY_HARNESS_DESIGN`, a design record as JSON: this process
// has no Styles of its own), and prints the guest page's path with the ready line (`path`), so a
// browser can be the guest. With `PAY_HARNESS_PROVIDER=stripe` the venue is connected to the Stripe sandbox account
// named by `STRIPE_E2E_ACCOUNT` and the worker pays through the real provider (`STRIPE_SECRET_KEY`,
// `PAYMENTS_ENV=test`): nothing on the card side is played by this process then, the page's own card
// form is the guest. Sandbox keys only; the provider refuses a live key outside production.
//
// With `PAY_HARNESS_MODE=pay-first` (apps/web/e2e/guest-pay-first.spec.ts, #113) the POS runs the
// `pay-first` scenario (its first items open a bill that names itself), table 1 has no sent order, and
// step 2 publishes a menu of one item, the POS's Aperol Spritz, paid first: its id is in the ready
// line.
//
// With `PAY_HARNESS_MODE=share` (apps/web/e2e/guest-pay-share.spec.ts, #544) the POS runs the
// `share` scenario (several card payments on one close), so the table offers sharing the bill by
// amount; `holds <paymentId>` is every guest of that share finishing their card form, answered by a
// `pay_harness_holds_paid` line with how many parts were paid this time (each one only once).
//
// With `PAY_HARNESS_MODE=group` (apps/web/e2e/guest-pay-group.spec.ts, #542) a party is booked on
// tables 1 and 2 and marked present, as the hostess would, so the two are one linked group; each
// table has a waiter's sent order (table 2: one 2001), both read, and table 2's code is in the ready
// line too (`code2`).
//
// With `WORKER_PAYMENTS_SIM=on` (apps/web/e2e/guest-pay-refused.spec.ts, #597) the run's card side
// is the process's shared simulated provider, the one the simulated provider's control on this
// worker's health port sets (`payments/sim-pay-control.ts`, with `REVEAL_SERVICE_TOKEN` as its
// bearer): the ready line names that port (`control`), so a spec can refuse the next hold, capture or
// release, or have the bank decline the next card, from outside this process. `pay` and `holds` then
// say what the guest's card did (`status`): a declined part is pressed again by the next `holds`.
//
// It refuses a database that is not on this machine, and the simulated provider refuses
// production. Its own log goes to stderr, so stdout carries only the JSON lines.

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createPublishStore, publishStoreConfig, writeTableTokenFile } from '@restro/assets'
import {
  DEFAULT_ORDERING_SETTINGS,
  DesignContentSchema,
  hashTableCode,
  type IntegrationId,
  menuPath,
  newId,
  newTableToken,
  providerRef,
  serviceDate,
  type VenueId,
} from '@restro/core'
import {
  appendSourceRecords,
  apply,
  createIntegration,
  mapBarsyVenue,
  publishMenu,
  setFloorSource,
  setGuestFeatures,
  updateIntegration,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import { applyService, type ServiceCommand } from '@restro/core/service'
import { createPool } from '@restro/db'
import { createSimPayProvider, SIM_PAY_KIND, SimPayEngine } from '@restro/sim-pay'
import { createSimServer } from '@restro/sim-pos'
import { STRIPE_KIND } from '@restro/stripe'
import pg from 'pg'

import { openHoursAround } from '../../../../packages/core/src/testing/open-hours'
import { loadConfig } from '../config'
import { paymentProviders, sharedSimPayEngine } from '../connectors'
import { InstanceBudgets, readFloorOf } from '../jobs/floor'
import { createPaymentJobs } from '../jobs/payments'
import { createReadingJobs, ReadingBudgets, readTableOf } from '../jobs/readings'
import { createLogger } from '../logger'
import { writeLiveOverlay, writePublishFiles } from '../publish/files'
import { writeOrganizationIndex } from '../publish/organization-index'
import { startWorker } from '../worker'

/** Demo Bar's table 1 on the simulator. */
const POS_TABLE = '30001'
/** Demo Bar's two payment tables in the main hall, on the simulator. */
const PAYMENT_TABLES = ['39001', 'pay main 2']
/** The pay-first run (#113): its scenario, and the POS article its one item is (an Aperol Spritz). */
const PAY_FIRST = process.env.PAY_HARNESS_MODE === 'pay-first'
/** The linked group's run (#542): a party on tables 1 and 2. */
const GROUP = process.env.PAY_HARNESS_MODE === 'group'
/** The shared bill's run (#544): a POS that takes several card payments on one close. */
const SHARE = process.env.PAY_HARNESS_MODE === 'share'
/** Demo Bar's table 2 on the simulator, the group's second table. */
const POS_TABLE_2 = '30002'
const SCENARIO = PAY_FIRST ? 'pay-first' : SHARE ? 'share' : 'demo-bar'
const PAY_FIRST_ARTICLE = { id: '2002', name: 'Aperol Spritz', priceMinor: 1_100 }
/** The run that publishes a menu and prints the guest page's path (#114). */
const PAGE = process.env.PAY_HARNESS_PAGE === '1'
/** The design that run draws; with none, the venue draws the default one. */
const PAGE_DESIGN =
  PAGE && process.env.PAY_HARNESS_DESIGN
    ? DesignContentSchema.parse(JSON.parse(process.env.PAY_HARNESS_DESIGN))
    : null
/** The run through the real provider's sandbox (#114): its connected account comes from the env. */
const STRIPE = process.env.PAY_HARNESS_PROVIDER === 'stripe'
/** This run's key for the bill's line ids (the e2e worker reads no bill). */
const BILL_ID_KEY = `e2e-pay-harness-${randomUUID()}`.padEnd(48, 'x')
const SEED = ['restro', 'system', 'e2e-pay-harness'] as const

/** Only a database on this machine: the harness writes as the owner. */
function assertLocal(url: string, name: string): void {
  const { hostname } = new URL(url)
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname)) {
    throw new Error(`${name} is not on this machine: the pay harness runs against a local database`)
  }
}

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`the pay harness needs ${name}`)
  return value
}

const print = (line: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(line)}\n`)
}

async function main(): Promise<void> {
  const appUrl = required('DATABASE_URL')
  const ownerUrl = required('DATABASE_URL_OWNER')
  assertLocal(appUrl, 'DATABASE_URL')
  assertLocal(ownerUrl, 'DATABASE_URL_OWNER')
  const config = loadConfig({
    ...process.env,
    WORKER_ID: 'e2e-pay-harness',
    WORKER_POS_SYNC: 'off',
  })
  const log = await createLogger({
    level: 'warn',
    pretty: false,
    destination: { write: (line: string) => process.stderr.write(line) },
  })
  const env = { log, now: () => new Date() }

  const pool = createPool(appUrl, { applicationName: 'restro-e2e-pay-harness', max: 4 })
  const owner = new pg.Pool({ connectionString: ownerUrl, max: 1 })
  const query = async <Row extends object>(sql: string, values: unknown[] = []) =>
    (await owner.query(sql, values)).rows as Row[]
  const sim = createSimServer({ scenario: SCENARIO, print: () => {} })
  const host = `127.0.0.1:${await sim.listen(0)}`
  // A run of its own: the refs of an earlier run on the same database stay unique. With the
  // simulated provider on in this process, the process's shared one, which the control sets (#597).
  const controlled = sharedSimPayEngine(process.env)
  const engine =
    controlled ??
    new SimPayEngine({
      clock: { now: () => new Date() },
      run: randomUUID().replaceAll('-', ''),
    })
  const provider = createSimPayProvider({ env: config.sim.env, engine })

  // 1. The organisation, its venue on the POS, the floor, table 1 and the account.
  const tenantId = newId('tn')
  await prepareTenant(pool, { tenantId, name: 'Pay Club' })
  const organizationSlug = `pay-club-${tenantId.slice(3, 13).toLowerCase()}`
  await query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
    tenantId,
    'Pay Club',
    organizationSlug,
  ])
  const integrationId = (
    await createIntegration(pool, seedAuthority(tenantId), { kind: 'sim', host })
  ).id as IntegrationId
  // The connector declares what the scenario's switches allow; the floor reading records it.
  if (PAY_FIRST || SHARE) {
    await updateIntegration(pool, seedAuthority(tenantId), integrationId, {
      config: { sim_scenario: SCENARIO },
    })
  }
  const venue = await prepareVenue(pool, tenantId, {
    name: 'Pay Bar',
    slug: `pay-bar-${tenantId.slice(3, 13).toLowerCase()}`,
  })
  const venueId = venue.id as VenueId
  await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
    { bid: 1, name: 'Demo Bar' },
  ])
  const mapped = await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venueId)
  if (!mapped.ok) throw new Error('the venue could not be mapped to the simulated POS')
  await setFloorSource(pool, seedAuthority(tenantId), {
    venueId,
    // PM1 and PM2 are the payment tables the route moves a payment's lines to (#111).
    source: { halls: null, bars: null, paymentTables: ['PM1', 'PM2'] },
  })
  const floor = await readFloorOf(
    { pool, ...env },
    { tenantId, integrationId, venueId },
    { sim: config.sim, budgets: new InstanceBudgets() },
  )
  if (floor.kind !== 'read') throw new Error(`the floor was not read: ${floor.kind}`)
  // A POS table starts Not assigned (D194 §2): the guests' tables are Guest, as the owner tags them.
  await query(
    `update restro.tables set tag = 'guest' where venue_id = $1 and tag = 'not_assigned'`,
    [venueId],
  )
  // Paying is on only with a payment table in every bar (D125 2.3): PM1 and PM2 are the first
  // bar's, PU1 is the second's.
  await query(`update restro.tables set tag = 'payment' where venue_id = $1 and number = 'PU1'`, [
    venueId,
  ])
  const [table] = await query<{ id: `tb_${string}` }>(
    `select id from restro.tables where venue_id = $1 and number = '1'`,
    [venueId],
  )
  if (table === undefined) throw new Error('the simulated floor has no table 1')
  // Open now, whatever the hour: a venue with no hours takes no order from a phone (#1338).
  const [clock] = await query<{ timezone: string }>(
    'select timezone from restro.venues where id = $1',
    [venueId],
  )
  const { serviceDayEndsAt, serviceHours } = openHoursAround(new Date(), clock?.timezone ?? 'UTC')
  await query(
    `update restro.venues
        set settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{ordering}', $2::jsonb),
            service_day_ends_at = $3
      where id = $1`,
    [
      venueId,
      JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false, serviceHours }),
      serviceDayEndsAt,
    ],
  )
  const account = engine.addAccount()
  engine.finishConnecting(account)
  const accountKind = STRIPE ? STRIPE_KIND : SIM_PAY_KIND
  const accountRef = STRIPE ? required('STRIPE_E2E_ACCOUNT') : account.provider
  // The venue's legal details are part of what turns paying on (#198).
  await query(
    `update restro.venues set settings = settings || '{"legalDetails":{"name":"Club EOOD","eik":"123456789","address":"Sofia, 1 Vitosha Blvd","privacyUrl":"https://club.example/privacy"}}'::jsonb where id = $1`,
    [venueId],
  )
  await query(
    `insert into restro.payment_accounts
       (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor, job_id)
     values ($1, $2, $3, $4, 'connected', '{"cardPayments":true,"ticks":{"cardTypeInTill":{"at":"2026-10-27T00:00:00Z","by":"system"},"receiptEmailsOff":{"at":"2026-10-27T00:00:00Z","by":"system"}}}'::jsonb, now(), $5, $6, $7)`,
    [tenantId, venueId, accountKind, accountRef, ...SEED],
  )

  // The table's code and its sitting, as the staff's "Open table" would leave them; for the group,
  // both tables' codes, and the party's arrival opens their sittings.
  const code = newTableToken()
  await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
    table.id,
    code,
    await hashTableCode(code),
  ])
  let second: { id: `tb_${string}`; code: string } | null = null
  if (GROUP) {
    second = await seatGroup({ pool, query, tenantId, venueId, first: table.id })
  } else {
    await query(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', $6, $7, $8)`,
      [newId('st'), tenantId, venueId, table.id, new Date().toISOString().slice(0, 10), ...SEED],
    )
  }

  // 2. The waiter's sent order, read onto the bill; for pay-first, the menu with its one item.
  let itemId: string | null = null
  if (PAY_FIRST || PAGE) {
    itemId = await publishPayFirstMenu(pool, { tenantId, venueId, integrationId })
  }
  if (!PAY_FIRST) {
    sim.host.engine.waiter.addRound(POS_TABLE, [
      { article: '2001' },
      { article: '2002', quantity: '2' },
    ])
    if (second !== null) sim.host.engine.waiter.addRound(POS_TABLE_2, [{ article: '2001' }])
    for (const [index, tableId] of [table.id, ...(second === null ? [] : [second.id])].entries()) {
      // The POS answers a login's reads about once a second: the second table waits its turn.
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, 1_100))
      const reading = await readTableOf(
        { pool, ...env },
        { tenantId, venueId, tableId },
        {
          sim: config.sim,
          billIdKey: BILL_ID_KEY,
          budgets: new InstanceBudgets(),
          readingBudgets: new ReadingBudgets(),
        },
      )
      if (reading.kind !== 'recorded') {
        throw new Error(`the bill was not read: ${reading.kind} (${String(reading.reason)})`)
      }
    }
  }

  // 3. The worker: the table reading and the payment jobs only. It shares the e2e worker's queue,
  // so it leaves the schedules alone: its short list would remove that worker's ticks for the
  // specs after this one (live.json's remake among them). Its health endpoint takes any free port
  // (0): the ports beside the web's are the e2e worker's and the simulated POS's.
  const worker = await startWorker(
    { ...config, healthPort: 0 },
    {
      logger: log,
      schedules: false,
      jobs: [
        ...createReadingJobs({ sim: config.sim, billIdKey: BILL_ID_KEY }),
        ...createPaymentJobs({
          sim: config.sim,
          billIdKey: BILL_ID_KEY,
          providers: STRIPE ? paymentProviders(process.env) : new Map([[SIM_PAY_KIND, provider]]),
        }),
      ],
    },
  )

  let stopping = false
  const stop = async (exitCode: number) => {
    if (stopping) return
    stopping = true
    await worker.stop().catch(() => undefined)
    await sim.close().catch(() => undefined)
    await pool.end().catch(() => undefined)
    await owner.end().catch(() => undefined)
    process.exit(exitCode)
  }

  // A page resolves the table's code through the file the table's QR makes (#258).
  if (PAGE) {
    await writeTableTokenFile(await publishStoreOfRun(), await hashTableCode(code), {
      venue_public_id: venue.publicId,
      venue_slug: venue.slug,
      organization_slug: organizationSlug,
      table_label: '1',
    })
  }

  // 4. Ready, then the test's commands.
  print({
    event: 'pay_harness_ready',
    code,
    itemId,
    ...(second === null ? {} : { code2: second.code }),
    ...(PAGE ? { path: menuPath({ slug: venue.slug, publicId: venue.publicId }) } : {}),
    ...(controlled === null ? {} : { control: worker.healthPort }),
  })
  /** What the guest's card did at the provider: `held`, `failed` (declined) and so on. */
  const statusOf = (ref: string) => {
    const reading = engine.readPayment(account, providerRef(ref))
    return reading.complete ? reading.value.status : 'unread'
  }
  // Every part's provider payment this run has had held, so `holds` presses each one once; a part
  // whose card was declined is pressed again the next time.
  const paidRefs = new Set<string>()
  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    const [command, paymentId] = line.trim().split(/\s+/)
    if (command === 'bills') {
      const bills = sim.host.engine.state.bills
        .filter((bill) => PAYMENT_TABLES.includes(bill.table))
        .map((bill) => ({
          state: bill.state,
          rows: bill.rows.map((row) => ({ article: row.article, note: row.note })),
          // What was paid on the bill (a close with a payment), in minor units: 0 for none.
          paidMinor: bill.payments.reduce((sum, payment) => sum + payment.amountMinor, 0),
        }))
      print({ event: 'pay_harness_bills', bills })
      return
    }
    if (command === 'holds' && paymentId !== undefined) {
      void (async () => {
        const rows = await query<{ ref: string | null }>(
          `select provider_payment_ref as ref from restro.payment_holds
             where payment_id = $1 and provider_payment_ref is not null
             order by created_at, id`,
          [paymentId],
        )
        let paid = 0
        let declined = 0
        for (const row of rows) {
          if (row.ref === null || paidRefs.has(row.ref)) continue
          // A part let go meanwhile (withdrawn, or the share ended) has no form to finish.
          if (!['awaiting_guest', 'failed'].includes(statusOf(row.ref))) continue
          engine.guest.pay(providerRef(row.ref))
          if (statusOf(row.ref) === 'failed') {
            declined += 1
            continue
          }
          paidRefs.add(row.ref)
          paid += 1
        }
        print({ event: 'pay_harness_holds_paid', paymentId, paid, declined, holds: rows.length })
      })().catch((error: unknown) => {
        print({ event: 'pay_harness_failed', paymentId, why: String(error) })
      })
      return
    }
    if (command !== 'pay' || paymentId === undefined) return
    void (async () => {
      const [row] = await query<{ ref: string | null }>(
        'select provider_payment_ref as ref from restro.payments where id = $1',
        [paymentId],
      )
      if (row?.ref == null) {
        print({ event: 'pay_harness_failed', paymentId, why: 'no provider payment yet' })
        return
      }
      engine.guest.pay(providerRef(row.ref))
      print({ event: 'pay_harness_paid', paymentId, status: statusOf(row.ref) })
    })().catch((error: unknown) => {
      print({ event: 'pay_harness_failed', paymentId, why: String(error) })
    })
  })
  lines.on('close', () => void stop(0))
  process.on('SIGTERM', () => void stop(0))
  process.on('SIGINT', () => void stop(0))
}

/**
 * The pay-first run's menu (#113): one section with the POS's Aperol Spritz, linked to its article
 * as a menu sync links it, with the venue's ordering on and the item paid first; published as the
 * publish job does (the snapshot a Send prices its lines from). The item's id.
 */
async function publishPayFirstMenu(
  pool: ReturnType<typeof createPool>,
  target: { tenantId: string; venueId: VenueId; integrationId: IntegrationId },
): Promise<string> {
  const { tenantId, venueId, integrationId } = target
  const menu = await prepareMenu(pool, tenantId, venueId)
  const article = PAY_FIRST_ARTICLE
  const [record] = await appendSourceRecords(pool, seedAuthority(tenantId), integrationId, [
    {
      externalType: 'article',
      externalId: article.id,
      scope: 'master',
      raw: JSON.stringify(article),
      payload: {},
    },
  ])
  if (record === undefined) throw new Error('the article record was not stored')
  const section = newId('nd')
  const item = newId('nd')
  const link = { integration: integrationId, externalType: 'article', externalId: article.id }
  const changeSet = (source: string, actor: string, ops: unknown[]) =>
    ({
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor,
      observedAt: new Date().toISOString(),
      ops,
    }) as Parameters<typeof apply>[2]
  const till = (fieldKey: string, value: unknown, scope = 'master') => ({
    op: 'setField',
    node: { link },
    fieldKey,
    layer: 'till',
    scope,
    value,
    sourceRecordId: record.id,
    mappingVersion: 1,
  })
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const steps = [
    changeSet(`till:${integrationId}`, `integration:${integrationId}`, [
      { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
      { op: 'linkSource', node: { id: item }, link },
      till('name', { bg_BG: article.name, en_US: article.name }),
      till('price', { amount_minor: article.priceMinor, currency: 'EUR' }, `venue:${venueId}`),
      till('for_sale', true, `venue:${venueId}`),
      till('visible', true),
      till('allergens', []),
    ]),
    changeSet('manual', 'system', [
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menu.id },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
      manual(item, 'payment_mode', 'pay_first'),
      { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
    ]),
  ]
  for (const step of steps) {
    const applied = await apply(pool, tenantId, step, seedAuthority(tenantId))
    if (applied.rejected.length > 0) {
      throw new Error(`the pay-first menu was refused: ${JSON.stringify(applied.rejected)}`)
    }
  }
  if (PAGE_DESIGN !== null) {
    // The harness made this venue a moment ago, so it has no design record yet: revision 0.
    const applied = await apply(
      pool,
      tenantId,
      changeSet('manual', 'system', [
        { op: 'setDesign', venueId, expectedRevision: 0, design: PAGE_DESIGN },
      ]),
      seedAuthority(tenantId),
    )
    if (applied.rejected.length > 0) {
      throw new Error(`the design was refused: ${JSON.stringify(applied.rejected)}`)
    }
  }
  await setGuestFeatures(pool, seedAuthority(tenantId), {
    venueId,
    features: {
      filters: true,
      call_waiter: { enabled: false, kinds: [] },
      bill: true,
      ordering: true,
      pay: true,
    },
  })
  // A publish is never held (D191).
  await publishMenu(pool, seedAuthority(tenantId, 'publish'), {
    menuId: menu.id,
    venueId,
    reason: 'manual',
    actor: 'system',
  })
  // A page needs the files the publish job writes from the pointer (no job runs here): the
  // snapshot and its pointer, the live overlay and the organisation's index (#258).
  if (PAGE) {
    const deps = { pool, store: await publishStoreOfRun(), now: () => new Date() }
    const scope = { tenantId, menuId: menu.id, venueId }
    await writePublishFiles(deps, scope)
    await writeLiveOverlay(deps, scope)
    await writeOrganizationIndex(deps, tenantId)
  }
  return item
}

/**
 * The group's run (#542): a manager, a floor plan with a spot on tables 1 and 2, and a party
 * booked on both and marked present, through the same commands the hostess's screens send. The
 * arrival opens both tables' sittings, so they are one linked group. Table 2's id and its code.
 */
async function seatGroup(target: {
  pool: ReturnType<typeof createPool>
  query: <Row extends object>(sql: string, values?: unknown[]) => Promise<Row[]>
  tenantId: string
  venueId: VenueId
  first: `tb_${string}`
}): Promise<{ id: `tb_${string}`; code: string }> {
  const { pool, query, tenantId, venueId, first } = target
  const [table] = await query<{ id: `tb_${string}` }>(
    `select id from restro.tables where venue_id = $1 and number = '2'`,
    [venueId],
  )
  if (table === undefined) throw new Error('the simulated floor has no table 2')
  const code = newTableToken()
  await query('update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1', [
    table.id,
    code,
    await hashTableCode(code),
  ])
  const userId = `e2e-group-${randomUUID()}`
  await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
    userId,
    'Hostess',
    `${userId}@example.test`,
  ])
  await query(
    'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
    [`mb-${userId}`, tenantId, userId, 'member'],
  )
  await roleRows(
    { query: async (sql, values) => ({ rows: await query(sql, values) }) },
    tenantId,
    'e2e-seed',
  ).holdEverywhere(userId, 'owner', 'Hostess')
  const accept = async (command: Record<string, unknown>) => {
    const { result } = await applyService(pool, command as ServiceCommand, {
      tenantId,
      venueId,
      origin: 'staff',
      actor: { kind: 'user', userId, sessionId: `e2e-${randomUUID()}` },
      jobId: `e2e-group-${randomUUID()}`,
      signedInAt: new Date(),
    })
    if (result.status !== 'accepted') {
      throw new Error(`${String(command.type)} was refused: ${result.code}`)
    }
    return result.details as Record<string, unknown>
  }
  await accept({ type: 'reservation_settings.set', turnMinutes: 90 })
  const planId = (await accept({ type: 'plan.save', name: 'Floor', makeCurrent: true })).planId
  await accept({ type: 'spot_kind.save', key: 'table', label: 'Table', defaultSeats: 4 })
  const spotIds: unknown[] = []
  for (const [index, tableId] of [first, table.id].entries()) {
    const spot = await accept({
      type: 'spot.save',
      planId,
      name: `T${index + 1}`,
      kind: 'table',
      shape: 'rect',
      x: index * 100,
      y: 0,
      width: 80,
      height: 80,
      tableId,
    })
    spotIds.push(spot.spotId)
  }
  const [venueRow] = await query<{ timezone: string; ends_at: string }>(
    'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
    [venueId],
  )
  const reservationId = (
    await accept({
      type: 'reservation.create',
      serviceDate: serviceDate(
        new Date(),
        venueRow?.timezone ?? 'UTC',
        venueRow?.ends_at ?? '07:00:00',
      ),
      startsAt: new Date().toISOString(),
      kind: 'booking',
      status: 'reserved',
      partySize: 6,
      partyLabel: 'Group',
      phone: '+359888123456',
      spotIds,
    })
  ).reservationId
  await accept({ type: 'reservation.arrive', reservationId })
  return { id: table.id, code }
}

/** The publish store the e2e servers read (`PUBLISH_STORE=local`, set by the e2e run's config). */
function publishStoreOfRun() {
  return createPublishStore(publishStoreConfig(process.env))
}

main().catch((error: unknown) => {
  process.stderr.write(
    `pay harness failed: ${error instanceof Error ? error.stack : String(error)}\n`,
  )
  process.exit(1)
})
