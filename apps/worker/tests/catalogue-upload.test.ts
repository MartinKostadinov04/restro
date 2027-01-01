// An operator's test catalogue (#895, D190) on Postgres through the job's real code, against a real
// simulator server over HTTP (`createSimServer`, the one `pnpm sim:serve` runs) with a control token
// and a scenario folder of the test's own. Every package here is made up: "Test Bar", invented items
// and prices. No venue's data is in this file.
//
// What it proves: a package lands as till values citing source records and nothing of the manual
// layer; a second, smaller package retires the absent items the full sync's way (a link state, never
// a delete) and keeps a picture a person added to an item still there; a package that takes most
// of the menu away replaces the old items and raises one alert (D191), keeping Restro's own
// section, rename, hide and picture; a refused package, an unreachable simulator, a link
// in place of menu.json, a hand-made venue, a venue of another source and someone who is not an
// operator all change nothing and leave one failed run with a plain line.

import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type CatalogueUploadJob,
  type ChangeSet,
  type ImportId,
  type IntegrationId,
  JOB_NAMES,
  type NodeId,
  newId,
  type TenantId,
  type VenueId,
} from '@restro/core'
import {
  apply,
  createAsset,
  createIntegration,
  mapBarsyVenue,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import { createSimServer, type SimServer } from '@restro/sim-pos'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  CATALOGUE_UPLOAD_RUN_KIND,
  type CatalogueUploadDeps,
  MENU_JSON_FILE,
  runCatalogueUpload,
  uploadScenarioName,
} from '../src/jobs/catalogue-upload'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

const TOKEN = 'test-control-token-0123456789abcdef'
const NOT_CONFIRMED = 'upload_unconfirmed'

interface TestItem {
  readonly id: string
  readonly name: string
  readonly price: number
}

/** A made-up `menu.json`: "Test Bar", one section, the items given. */
function testBar(items: readonly TestItem[]): string {
  return JSON.stringify({
    schema_version: '1.0.0',
    dataset_type: 'menu_import_test',
    language: 'bg',
    currency: 'EUR',
    venue: { name: 'Test Bar' },
    categories: [{ id: 'test-drinks', name: 'Test drinks' }],
    groups: [
      {
        id: 'test-soft',
        category_id: 'test-drinks',
        name: 'Test soft',
        item_ids: items.map((item) => item.id),
      },
    ],
    counts: { products: items.length, bundles: 0, total: items.length },
    items: items.map((item) => ({
      id: item.id,
      type: 'product',
      name: item.name,
      category_id: 'test-drinks',
      group_id: 'test-soft',
      description: 'Made up for a test',
      price: { amount_minor: item.price, amount: item.price / 100, currency: 'EUR' },
      image: { path: `images/${item.id}.png`, alt: 'made up' },
    })),
  })
}

/** A made-up `menu.json` with several sections ("Test Bar"), one group per section. */
function testBarOf(
  sections: readonly { id: string; name: string; items: readonly TestItem[] }[],
): string {
  const all = sections.flatMap((section) =>
    section.items.map((item) => ({ ...item, section: section.id })),
  )
  return JSON.stringify({
    schema_version: '1.0.0',
    dataset_type: 'menu_import_test',
    language: 'bg',
    currency: 'EUR',
    venue: { name: 'Test Bar' },
    categories: sections.map((section) => ({ id: section.id, name: section.name })),
    groups: sections.map((section) => ({
      id: `${section.id}-group`,
      category_id: section.id,
      name: section.name,
      item_ids: section.items.map((item) => item.id),
    })),
    counts: { products: all.length, bundles: 0, total: all.length },
    items: all.map((item) => ({
      id: item.id,
      type: 'product',
      name: item.name,
      category_id: item.section,
      group_id: `${item.section}-group`,
      description: 'Made up for a test',
      price: { amount_minor: item.price, amount: item.price / 100, currency: 'EUR' },
      image: { path: `images/${item.id}.png`, alt: 'made up' },
    })),
  })
}

const ITEMS: readonly TestItem[] = [
  { id: 'test-lemonade', name: 'Test Lemonade', price: 450 },
  { id: 'test-cola', name: 'Test Cola', price: 380 },
  { id: 'test-tonic', name: 'Test Tonic', price: 420 },
]

describe.skipIf(!hasDatabase)('the catalogue upload job', () => {
  let db: TestDatabase
  let pool: DbPool
  let sim: SimServer
  let host: string
  let importDir: string
  let scenarioDir: string
  const tenantId = newId('tn') as TenantId
  const operator = `op-${newId('jb').slice(3)}`
  const stranger = `user-${newId('jb').slice(3)}`
  const logLines: string[] = []
  let log: Awaited<ReturnType<typeof createLogger>>
  let clock = new Date('2026-12-04T20:00:00Z')
  let nextBid = 1
  const sent: { name: string; data: object }[] = []

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-upload-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Test Bar group' })
    for (const userId of [operator, stranger]) {
      await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Test person',
        `${userId}@example.test`,
      ])
    }
    await query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
      operator,
    ])
    importDir = await mkdtemp(join(tmpdir(), 'restro-upload-imports-'))
    scenarioDir = await mkdtemp(join(tmpdir(), 'restro-upload-scenarios-'))
    // The simulator and the job read the same folder of uploaded scenarios, as in compose.
    vi.stubEnv('SIM_POS_SCENARIO_DIR', scenarioDir)
    log = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => void logLines.push(line) },
    })
    sim = createSimServer({
      scenario: 'quiet-night',
      restoreUploaded: false,
      token: TOKEN,
      print: () => {},
    })
    host = `127.0.0.1:${await sim.listen(0)}`
  })

  afterAll(async () => {
    vi.unstubAllEnvs()
    await sim?.close()
    await pool?.end()
    await db?.drop()
    if (importDir) await rm(importDir, { recursive: true, force: true })
    if (scenarioDir) await rm(scenarioDir, { recursive: true, force: true })
  })

  const deps = (over: Partial<CatalogueUploadDeps> = {}): CatalogueUploadDeps => ({
    importDir,
    controlToken: TOKEN,
    sim: { env: 'test', allowHosts: [] },
    ...over,
  })

  const env = () => ({
    pool,
    log,
    now: () => clock,
    queue: {
      send: async (name: string, data: object) => {
        sent.push({ name, data })
        return 'job-id'
      },
    },
  })

  /** A sim instance at `instanceHost` (default: the running simulator). */
  async function instance(instanceHost = host): Promise<IntegrationId> {
    await query(
      'update restro.integrations set removed_at = now() where host = $1 and removed_at is null',
      [instanceHost],
    )
    const created = await createIntegration(pool, seedAuthority(tenantId), {
      kind: 'sim',
      host: instanceHost,
    })
    return created.id as IntegrationId
  }

  /** A venue of ours served by the instance (or hand-made, without one). */
  async function venue(integrationId: IntegrationId | null): Promise<VenueId> {
    const created = await prepareVenue(pool, tenantId, {
      name: 'Test Bar',
      slug: testSlug('upload'),
    })
    if (integrationId !== null) {
      const bid = nextBid++
      await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
        { bid, name: 'Test Bar' },
      ])
      expect(
        (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, bid, created.id)).ok,
      ).toBe(true)
    }
    return created.id as VenueId
  }

  /** Leaves `menuJson` in a fresh import folder, as the web app does. */
  async function landed(menuJson: string): Promise<ImportId> {
    const importId = newId('im')
    await mkdir(join(importDir, importId))
    await writeFile(join(importDir, importId, MENU_JSON_FILE), menuJson)
    return importId
  }

  async function upload(
    target: { integrationId: IntegrationId; venueId: VenueId },
    importId: ImportId,
    over: { userId?: string; deps?: Partial<CatalogueUploadDeps> } = {},
  ) {
    clock = new Date(clock.getTime() + 60_000)
    const payload: CatalogueUploadJob = {
      tenantId,
      integrationId: target.integrationId,
      venueId: target.venueId,
      importId,
      userId: over.userId ?? operator,
    }
    return runCatalogueUpload(env(), payload, deps(over.deps))
  }

  const lastRun = async (integrationId: string) =>
    (
      await query<{
        kind: string
        status: string
        error_summary: string | null
        counters: Record<string, number>
        details: Record<string, unknown> | null
      }>(
        `select kind, status, error_summary, counters, details from restro.job_runs
         where integration_id = $1 order by created_at desc, id desc limit 1`,
        [integrationId],
      )
    )[0]

  const linksOf = (integrationId: string) =>
    query<{ external_type: string; external_id: string; node_id: string; state: string }>(
      `select external_type, external_id, node_id, state from restro.source_links
       where integration_id = $1 order by external_type, external_id`,
      [integrationId],
    )

  const valuesOf = (nodeIds: readonly string[]) =>
    query<{
      node_id: string
      field_key: string
      layer: string
      scope: string
      value: unknown
      source_record_id: string | null
    }>(
      `select node_id, field_key, layer, scope, value, source_record_id from restro.field_values
       where node_id = any($1) order by node_id, field_key, layer, scope`,
      [nodeIds],
    )

  const countOf = async (table: string) =>
    Number(
      (
        await query<{ n: string }>(
          `select count(*) as n from restro.${table} where tenant_id = $1`,
          [tenantId],
        )
      )[0]?.n,
    )

  const placementsOf = (itemIds: readonly string[]) =>
    query<{ item_id: string; section_id: string }>(
      'select item_id, section_id from restro.placements where item_id = any($1) order by section_id',
      [itemIds],
    )

  /** The venue's open menu-change alerts (D191): their details and audience. */
  const alertsOf = (venueId: string) =>
    query<{ details: Record<string, unknown>; audience: string }>(
      `select details, audience from restro.alerts
       where venue_id = $1 and kind = 'menu_changed_a_lot' and done_at is null`,
      [venueId],
    )

  /** What a refused upload must leave as it was. */
  const snapshot = async (integrationId: string) => ({
    nodes: await countOf('nodes'),
    values: await countOf('field_values'),
    links: await countOf('source_links'),
    records: await countOf('source_records'),
    scenarios: (await readdir(scenarioDir)).sort(),
    config: (
      await query<{ config: unknown }>('select config from restro.integrations where id = $1', [
        integrationId,
      ])
    )[0]?.config,
    loaded: sim.host.scenario.name,
  })

  it('lands a package as till values citing source records, loads the simulator and publishes', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const importId = await landed(testBar(ITEMS))

    const outcome = await upload({ integrationId, venueId }, importId)
    expect(outcome).toMatchObject({
      kind: 'loaded',
      counters: { sections: 1, items: 3, retired: 0 },
      menuChangedALot: null,
    })

    // The simulator serves the scenario, loaded through its control route.
    const name = uploadScenarioName(venueId)
    expect(name).toMatch(/^upload-vn-[a-z0-9-]+$/)
    expect(sim.host.scenario.name).toBe(name)
    expect(await readdir(scenarioDir)).toContain(`${name}.json`)
    const [config] = await query<{ config: Record<string, unknown> }>(
      'select config from restro.integrations where id = $1',
      [integrationId],
    )
    expect(config?.config.sim_scenario).toBe(name)

    // Every item is linked, with till values that cite a record; nothing of the manual layer.
    const links = await linksOf(integrationId)
    const articles = links.filter((row) => row.external_type === 'article')
    expect(articles.map((row) => row.external_id).sort()).toEqual(
      ITEMS.map((item) => item.id).sort(),
    )
    expect(articles.every((row) => row.state === 'active')).toBe(true)
    const values = await valuesOf(links.map((row) => row.node_id))
    expect(values.length).toBeGreaterThan(0)
    expect(values.filter((row) => row.layer !== 'till')).toEqual([])
    expect(values.filter((row) => row.source_record_id === null)).toEqual([])
    expect(values.filter((row) => ['image', 'description'].includes(row.field_key))).toEqual([])
    const lemonade = articles.find((row) => row.external_id === 'test-lemonade')?.node_id
    expect(
      values.find((row) => row.node_id === lemonade && row.field_key === 'price')?.value,
    ).toEqual({ amount_minor: 450, currency: 'EUR' })

    // The run, and a publish of the venue's menu.
    expect(await lastRun(integrationId)).toMatchObject({
      kind: CATALOGUE_UPLOAD_RUN_KIND,
      status: 'completed',
      counters: { sections: 1, items: 3, retired: 0 },
    })
    expect(sent.at(-1)).toMatchObject({
      name: JOB_NAMES.publishMenu,
      data: { tenantId, venueId, reason: 'manual', actor: `operator:${operator}` },
    })
    // The upload's folder is gone; the log carries no name or price of the package.
    expect(await readdir(importDir)).not.toContain(importId)
    const logged = logLines.join('\n')
    for (const item of ITEMS) expect(logged).not.toContain(item.name)
    expect(logged).not.toContain('Test Bar')
  })

  it('a second, smaller package retires the absent item through apply and keeps a manual picture', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    const before = await linksOf(integrationId)
    const kept = before.find((row) => row.external_id === 'test-lemonade')?.node_id as NodeId

    // A person adds a picture to an item that stays.
    const assetId = newId('as')
    await createAsset(pool, seedAuthority(tenantId), {
      actor: 'system',
      id: assetId,
      origin: 'upload',
      contentType: 'image/png',
      checksum: 'c'.repeat(64),
      width: 4,
      height: 4,
      storageKey: `tenants/${tenantId}/assets/${assetId}/original.png`,
    })
    const picture: ChangeSet = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'system',
      observedAt: new Date().toISOString(),
      ops: [
        {
          op: 'setField',
          node: { id: kept },
          fieldKey: 'image',
          layer: 'manual',
          scope: 'master',
          value: { asset_id: assetId, alt: {}, focal: null },
        },
      ],
    }
    expect((await apply(pool, tenantId, picture, seedAuthority(tenantId))).rejected).toEqual([])
    const nodesBefore = await countOf('nodes')

    const smaller = ITEMS.filter((item) => item.id !== 'test-tonic')
    const outcome = await upload({ integrationId, venueId }, await landed(testBar(smaller)))
    expect(outcome).toMatchObject({
      kind: 'loaded',
      counters: { items: 2, retired: 1 },
      menuChangedALot: null,
    })

    // Collapsed onto the nodes that exist: no new node; the absent item's link is missing, never
    // deleted, and its node is still there.
    expect(await countOf('nodes')).toBe(nodesBefore)
    const after = await linksOf(integrationId)
    expect(after.map((row) => row.node_id).sort()).toEqual(before.map((row) => row.node_id).sort())
    const state = (id: string) => after.find((row) => row.external_id === id)?.state
    expect(state('test-tonic')).toBe('missing')
    expect(state('test-lemonade')).toBe('active')
    expect(state('test-cola')).toBe('active')

    // The picture a person added stays.
    const values = await valuesOf([kept])
    expect(
      values.find((row) => row.field_key === 'image' && row.layer === 'manual')?.value,
    ).toEqual({ asset_id: assetId, alt: {}, focal: null })
  })

  // D191 (Martin 12-05, his explicit yes under D67): this asserted that a package taking most of
  // the menu away was held (T62) and retired nothing. A complete read is adopted now: the upload
  // replaces the old items, and the venue's alert recipients and Restro's team are told once.
  it('D191: a package that takes most of the menu away replaces the old items and raises one alert', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const many = Array.from({ length: 8 }, (_, index) => ({
      id: `test-item-${index + 1}`,
      name: `Test item ${index + 1}`,
      price: 300 + index * 10,
    }))
    await upload({ integrationId, venueId }, await landed(testBar(many)))
    const fresh = { id: 'test-item-new', name: 'Test item new', price: 510 }
    const outcome = await upload(
      { integrationId, venueId },
      await landed(testBar([...many.slice(0, 1), fresh])),
    )
    expect(outcome).toMatchObject({
      kind: 'loaded',
      counters: { items: 2, retired: 7 },
      menuChangedALot: { hidden: 7, added: 1, active: 8 },
    })
    const articles = (await linksOf(integrationId)).filter((row) => row.external_type === 'article')
    expect(articles.filter((row) => row.state === 'active').map((row) => row.external_id)).toEqual([
      'test-item-1',
      'test-item-new',
    ])
    expect(articles.filter((row) => row.state === 'missing')).toHaveLength(7)
    expect(articles.filter((row) => row.state === 'deleted')).toEqual([])
    const run = await lastRun(integrationId)
    expect(run?.status).toBe('completed')
    expect(run?.details).toMatchObject({
      deletionCheckSkipped: false,
      menu_changed_a_lot: { hidden: 7, added: 1, active: 8 },
    })
    expect(run?.details).not.toHaveProperty('absence_held')
    expect(await alertsOf(venueId)).toEqual([
      { details: { hidden: 7, added: 1, raisedBy: 'read', integrationId }, audience: 'venue' },
    ])

    // The same package again changes nothing, and tells nobody again.
    const again = await upload(
      { integrationId, venueId },
      await landed(testBar([...many.slice(0, 1), fresh])),
    )
    expect(again).toMatchObject({ kind: 'loaded', menuChangedALot: null })
    expect(await alertsOf(venueId)).toHaveLength(1)
  })

  // D191 point 4: what Restro's layers hold survives a complete read that replaces most of the
  // menu: a placement in Restro's own section, a rename, a hide and a picture, on the items still
  // there. The dropped items are missing (never deleted), and a new item lands in its POS section.
  it('D191: a big replacing read keeps Restro’s own section, rename, hide and picture', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const items = Array.from({ length: 10 }, (_, index) => ({
      id: `test-drink-${index + 1}`,
      name: `Test drink ${index + 1}`,
      price: 400 + index * 10,
    }))
    await upload(
      { integrationId, venueId },
      await landed(testBarOf([{ id: 'test-drinks', name: 'Test drinks', items }])),
    )
    const nodeOf = async (externalId: string) =>
      (await linksOf(integrationId)).find(
        (row) => row.external_type === 'article' && row.external_id === externalId,
      )?.node_id as NodeId
    const [moved, renamed, hidden, pictured] = (await Promise.all(
      ['test-drink-1', 'test-drink-2', 'test-drink-3', 'test-drink-4'].map(nodeOf),
    )) as [NodeId, NodeId, NodeId, NodeId]
    const [menu] = await query<{ id: string }>('select id from restro.menus where venue_id = $1', [
      venueId,
    ])
    const posSection = (await placementsOf([moved as string]))[0]?.section_id as NodeId
    const ownSection = newId('nd') as NodeId
    const assetId = newId('as')
    await createAsset(pool, seedAuthority(tenantId), {
      actor: 'system',
      id: assetId,
      origin: 'upload',
      contentType: 'image/png',
      checksum: 'd'.repeat(64),
      width: 4,
      height: 4,
      storageKey: `tenants/${tenantId}/assets/${assetId}/original.png`,
    })
    type FieldValue = Extract<ChangeSet['ops'][number], { op: 'setField' }>['value']
    const manual = (node: NodeId, fieldKey: string, value: FieldValue) =>
      ({
        op: 'setField',
        node: { id: node },
        fieldKey,
        layer: 'manual',
        scope: 'master',
        value,
      }) as const
    const own: ChangeSet = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'system',
      observedAt: new Date().toISOString(),
      ops: [
        {
          op: 'createNode',
          id: ownSection,
          nodeType: 'section',
          parent: { id: menu?.id as NodeId },
          status: 'active',
          sortKey: 'end',
        },
        manual(ownSection, 'title', { bg_BG: 'Препоръчано' }),
        { op: 'setPlacement', item: { id: moved }, section: { id: ownSection }, sortKey: 'end' },
        { op: 'removePlacement', item: { id: moved }, section: { id: posSection } },
        manual(renamed, 'name', { bg_BG: 'Тестово име' }),
        manual(hidden, 'visible', false),
        manual(pictured, 'image', { asset_id: assetId, alt: {}, focal: null }),
      ],
    }
    expect((await apply(pool, tenantId, own, seedAuthority(tenantId))).rejected).toEqual([])

    // The till keeps four of the ten (60% gone) and adds one in a new section.
    const outcome = await upload(
      { integrationId, venueId },
      await landed(
        testBarOf([
          { id: 'test-drinks', name: 'Test drinks', items: items.slice(0, 4) },
          {
            id: 'test-snacks',
            name: 'Test snacks',
            items: [{ id: 'test-snack-1', name: 'Test snack', price: 350 }],
          },
        ]),
      ),
    )
    expect(outcome).toMatchObject({
      kind: 'loaded',
      counters: { retired: 6 },
      menuChangedALot: { hidden: 6, added: 1, active: 10 },
    })

    // The dropped items are missing, never deleted; the four kept are active.
    const articles = (await linksOf(integrationId)).filter((row) => row.external_type === 'article')
    const stateOf = (id: string) => articles.find((row) => row.external_id === id)?.state
    for (const item of items.slice(4)) expect(stateOf(item.id)).toBe('missing')
    for (const item of items.slice(0, 4)) expect(stateOf(item.id)).toBe('active')

    // Restro's own section still holds the moved item, and the read did not put it back.
    expect((await placementsOf([moved])).map((row) => row.section_id)).toEqual([ownSection])
    // The rename, the hide and the picture are still the manual layer's.
    const manualOf = async (node: NodeId, fieldKey: string) =>
      (await valuesOf([node])).find((row) => row.field_key === fieldKey && row.layer === 'manual')
        ?.value
    expect(await manualOf(renamed, 'name')).toEqual({ bg_BG: 'Тестово име' })
    expect(await manualOf(hidden, 'visible')).toBe(false)
    expect(await manualOf(pictured, 'image')).toEqual({ asset_id: assetId, alt: {}, focal: null })

    // The new item is placed in its own POS section.
    const links = await linksOf(integrationId)
    const snack = links.find((row) => row.external_id === 'test-snack-1')?.node_id as string
    const snacks = links.find(
      (row) => row.external_type === 'category' && row.external_id.includes('test-snacks'),
    )?.node_id
    expect(snacks).toBeDefined()
    expect((await placementsOf([snack])).map((row) => row.section_id)).toEqual([snacks])

    // And the venue's people were told, once, with counts only.
    expect(await alertsOf(venueId)).toEqual([
      { details: { hidden: 6, added: 1, raisedBy: 'read', integrationId }, audience: 'venue' },
    ])
  })

  it('a refused package changes nothing and records a failed run with the loader’s line', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const before = await snapshot(integrationId)
    const importId = await landed('{"schema_version": "1.0.0", "Test Bar": ')
    expect(await upload({ integrationId, venueId }, importId)).toEqual({
      kind: 'failed',
      code: 'upload_file_invalid',
    })
    expect(await snapshot(integrationId)).toEqual(before)
    // The code, and the loader's own message as a text note after it (#955).
    expect(await lastRun(integrationId)).toMatchObject({
      status: 'failed',
      error_summary: null,
      details: {
        note_codes: [{ code: 'upload_file_invalid' }],
        notes: ['menu.json is not valid JSON'],
      },
    })
    expect(await readdir(importDir)).not.toContain(importId)
  })

  it('a file over the size limit says upload_too_big with the limit in MiB, and nothing else', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const before = await snapshot(integrationId)
    const importId = await landed(' '.repeat(2 * 1024 * 1024 + 1))
    expect(await upload({ integrationId, venueId }, importId)).toEqual({
      kind: 'failed',
      code: 'upload_too_big',
    })
    const run = await lastRun(integrationId)
    expect(run).toMatchObject({ status: 'failed', error_summary: null })
    expect(run?.details).toMatchObject({ note_codes: [{ code: 'upload_too_big', count: 2 }] })
    expect(run?.details).toMatchObject({ notes: [] })
    expect(await snapshot(integrationId)).toEqual(before)
  })

  it('an unreachable simulator changes nothing of the menu; the scenario file is left for it', async () => {
    // A port nothing listens on.
    const integrationId = await instance('127.0.0.1:9')
    const venueId = await venue(integrationId)
    const before = await snapshot(integrationId)
    const outcome = await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    expect(outcome).toEqual({ kind: 'failed', code: NOT_CONFIRMED })
    const { scenarios, ...rest } = await snapshot(integrationId)
    const { scenarios: scenariosBefore, ...restBefore } = before
    expect(rest).toEqual(restBefore)
    expect(scenarios).toEqual([...scenariosBefore, `${uploadScenarioName(venueId)}.json`].sort())
  })

  it('a simulator that does not answer in time keeps the new scenario file, and the menu as it was', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    const file = join(scenarioDir, `${uploadScenarioName(venueId)}.json`)
    const first = await readFile(file, 'utf8')
    const before = await snapshot(integrationId)
    const outcome = await upload(
      { integrationId, venueId },
      await landed(testBar(ITEMS.slice(0, 1))),
      {
        deps: {
          loadScenario: async () => {
            throw new DOMException('The operation timed out.', 'TimeoutError')
          },
        },
      },
    )
    expect(outcome).toEqual({ kind: 'failed', code: NOT_CONFIRMED })
    // The simulator may have loaded it: the file it would name stays.
    expect(await readFile(file, 'utf8')).not.toBe(first)
    expect(await snapshot(integrationId)).toEqual(before)
    expect((await linksOf(integrationId)).filter((row) => row.state !== 'active')).toEqual([])
  })

  it('a simulator that refuses puts the scenario file back as it was, and changes nothing', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const fresh = await snapshot(integrationId)
    const refusedToken = { controlToken: 'not-the-token-0123456789abcdefghij' }
    // No file before: none after.
    expect(
      await upload({ integrationId, venueId }, await landed(testBar(ITEMS)), {
        deps: refusedToken,
      }),
    ).toEqual({ kind: 'failed', code: 'upload_token_refused' })
    expect(await snapshot(integrationId)).toEqual(fresh)

    // A file before: the same file after.
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    const file = join(scenarioDir, `${uploadScenarioName(venueId)}.json`)
    const first = await readFile(file, 'utf8')
    const before = await snapshot(integrationId)
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS.slice(0, 1))), {
      deps: refusedToken,
    })
    expect(await readFile(file, 'utf8')).toBe(first)
    expect(await snapshot(integrationId)).toEqual(before)
  })

  it('a second upload leaves an item a person moved where they put it', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    const links = await linksOf(integrationId)
    const item = links.find((row) => row.external_id === 'test-lemonade')?.node_id as NodeId
    const tillSection = links.find((row) => row.external_type === 'category')?.node_id as NodeId
    const [menu] = await query<{ parent_id: string }>(
      'select parent_id from restro.nodes where id = $1',
      [tillSection],
    )
    // A person makes a section of their own and moves the item into it.
    const own = newId('nd')
    const move: ChangeSet = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'system',
      observedAt: new Date().toISOString(),
      ops: [
        {
          op: 'createNode',
          id: own,
          nodeType: 'section',
          parent: { id: menu?.parent_id as NodeId },
          status: 'active',
          sortKey: 'end',
        },
        {
          op: 'setField',
          node: { id: own },
          fieldKey: 'title',
          layer: 'manual',
          scope: 'master',
          value: { bg_BG: 'Своя', en_US: 'Own' },
        },
        { op: 'removePlacement', item: { id: item }, section: { id: tillSection } },
        { op: 'setPlacement', item: { id: item }, section: { id: own }, sortKey: 'end' },
      ],
    }
    expect((await apply(pool, tenantId, move, seedAuthority(tenantId))).rejected).toEqual([])

    expect(await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))).toMatchObject({
      kind: 'loaded',
    })
    const placed = await query<{ section_id: string }>(
      'select section_id from restro.placements where item_id = $1',
      [item],
    )
    expect(placed).toEqual([{ section_id: own }])
  })

  it('later uploads leave an item a person moved to Unsorted there (#824)', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))
    const links = await linksOf(integrationId)
    const item = links.find((row) => row.external_id === 'test-lemonade')?.node_id as NodeId
    const placed = () =>
      query<{ section_id: string }>('select section_id from restro.placements where item_id = $1', [
        item,
      ])
    const [before] = await placed()
    // The composer's "Move to Unsorted": one removal, by a person.
    const taken = await apply(
      pool,
      tenantId,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'system',
        observedAt: new Date().toISOString(),
        ops: [
          {
            op: 'removePlacement',
            item: { id: item },
            section: { id: before?.section_id as NodeId },
          },
        ],
      },
      seedAuthority(tenantId),
    )
    expect(taken).toMatchObject({ applied: 1, rejected: [] })

    for (let time = 0; time < 2; time += 1) {
      expect(await upload({ integrationId, venueId }, await landed(testBar(ITEMS)))).toMatchObject({
        kind: 'loaded',
      })
      expect(await placed()).toEqual([])
    }
  })

  it('refuses a link in place of menu.json: a symbolic link, and a second name of a file', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const before = await snapshot(integrationId)
    const outside = join(await mkdtemp(join(tmpdir(), 'restro-upload-outside-')), 'menu.json')
    await writeFile(outside, testBar(ITEMS))
    const refusedCode = 'upload_not_a_file'

    // A hard link: the same file under a second name.
    const hard = newId('im')
    await mkdir(join(importDir, hard))
    await link(outside, join(importDir, hard, MENU_JSON_FILE))
    expect(await upload({ integrationId, venueId }, hard)).toEqual({
      kind: 'failed',
      code: refusedCode,
    })

    // A symbolic link (Windows needs a privilege for one; CI runs on Linux).
    const soft = newId('im')
    await mkdir(join(importDir, soft))
    let made = true
    try {
      await symlink(outside, join(importDir, soft, MENU_JSON_FILE))
    } catch {
      made = false
    }
    if (made) {
      expect(await upload({ integrationId, venueId }, soft)).toEqual({
        kind: 'failed',
        code: refusedCode,
      })
    } else {
      await rm(join(importDir, soft), { recursive: true, force: true })
    }
    expect(await snapshot(integrationId)).toEqual(before)
    // The file the link pointed at is untouched.
    expect(await readFile(outside, 'utf8')).toBe(testBar(ITEMS))
  })

  it('refuses a hand-made venue, a venue of another source, and someone who is not an operator', async () => {
    const integrationId = await instance()
    const served = await venue(integrationId)
    const handMade = await venue(null)
    const other = await instance('127.0.0.1:8')
    const elsewhere = await venue(other)
    const before = await snapshot(integrationId)
    const wrongVenue = 'upload_wrong_venue'

    expect(
      await upload({ integrationId, venueId: handMade }, await landed(testBar(ITEMS))),
    ).toEqual({ kind: 'failed', code: wrongVenue })
    expect(
      await upload({ integrationId, venueId: elsewhere }, await landed(testBar(ITEMS))),
    ).toEqual({ kind: 'failed', code: wrongVenue })
    expect(
      await upload({ integrationId, venueId: served }, await landed(testBar(ITEMS)), {
        userId: stranger,
      }),
    ).toEqual({ kind: 'failed', code: 'upload_not_operator' })
    expect(await snapshot(integrationId)).toEqual(before)
    expect(await readdir(importDir)).toEqual([])
  })

  it('refuses everything in production', async () => {
    const integrationId = await instance()
    const venueId = await venue(integrationId)
    const before = await snapshot(integrationId)
    expect(
      await upload({ integrationId, venueId }, await landed(testBar(ITEMS)), {
        deps: { sim: { env: 'production', allowHosts: [] } },
      }),
    ).toEqual({ kind: 'failed', code: 'upload_in_production' })
    expect(await snapshot(integrationId)).toEqual(before)
  })
})
