// publishMenu / rollbackTo / rejectHeld and the readers against Postgres as the restro_app role
// (brief S3-01a, integration tests): versions and the pointer, the no-op, rollback, V10, V11 as a
// notice that never holds (D191), approval and rejection of a publish held before D191,
// first-published dates, tenant isolation, concurrency, and the database's own refusal to change a
// snapshot.

import { createPool, type DbPool, itemFirstPublished, snapshots, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { eq, sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import type { ChangeSet } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId, type SnapshotId } from '../ids'
import * as core from '../index'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { createAsset, setAssetVariants } from './create-asset'
import * as applyEntry from './index'
import type { ProvisionedMenu } from './provision'
import {
  listSnapshots,
  loadCurrentSnapshot,
  loadDraft,
  loadLiveOverlay,
  loadSnapshot,
  PublishError,
  publishMenu,
  rejectHeld,
  requestPublish,
  rollbackTo,
} from './publish'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

/** A pool that is never used: the input checks run before any query. */
const unusedPool = {} as DbPool

describe('module boundary', () => {
  it('is exported from @restro/core/apply, never from the pure @restro/core entry', () => {
    expect(Object.keys(applyEntry)).toEqual(
      expect.arrayContaining(['publishMenu', 'rollbackTo', 'rejectHeld', 'loadCurrentSnapshot']),
    )
    expect(Object.keys(core)).not.toContain('publishMenu')
    expect(Object.keys(core)).toEqual(expect.arrayContaining(['buildSnapshot', 'buildLiveOverlay']))
  })
})

describe('input checks (no database needed)', () => {
  const valid = {
    menuId: newId('nd'),
    venueId: newId('vn'),
    reason: 'manual' as const,
    actor: 'user:us_test',
  }

  it.each([
    ['a malformed menu id', { menuId: 'nd_nope' }],
    ['a venue id of another kind', { venueId: newId('tn') }],
    ['an unknown reason', { reason: 'rollback' }],
    ['an actor with personal data', { actor: 'martin@example.com' }],
    ['a team actor with personal data', { actor: 'operator:team@example.com' }],
    ['an approval on an automatic publish', { reason: 'auto_sync', approveHold: newId('sn') }],
    ['an unknown field', { force: true }],
  ])('refuses %s before touching the database', async (_label, overrides) => {
    await expect(
      publishMenu(unusedPool, seedAuthority(newId('tn'), 'publish'), {
        ...valid,
        ...overrides,
      } as never),
    ).rejects.toMatchObject({ name: 'PublishError', code: 'invalid_input' })
  })
})

describe.skipIf(!hasDatabase)('publishing against Postgres (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  const integration = newId('in')
  const EXTERNAL_ID = 'ext102751'
  const INTERNAL_NOTE = 'supplier still owes us two cases'
  let app: DbPool
  let owner: pg.Pool
  let venueId: `vn_${string}`
  let menu: ProvisionedMenu
  let record: string

  const section = newId('nd')
  /** Four hand-made items and one barsy item: five visible items. */
  const handMade = [newId('nd'), newId('nd'), newId('nd'), newId('nd')] as const
  const barsyItem = newId('nd')
  const versions: Record<string, SnapshotId> = {}

  const base = Date.parse('2026-10-09T18:00:00Z')
  /** The publish clock: `minutes` after a fixed Friday evening. */
  const at = (minutes: number) => new Date(base + minutes * 60_000)

  function changeSet(source: string, ops: unknown[]): ChangeSet {
    return {
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? 'user:us_test' : `integration:${integration}`,
      observedAt: new Date().toISOString(),
      ops,
    } as ChangeSet
  }
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const barsy = (fieldKey: string, value: unknown, scope = 'master') => ({
    op: 'setField',
    node: { link: { integration, externalType: 'article', externalId: EXTERNAL_ID } },
    fieldKey,
    layer: 'till',
    scope,
    value,
    sourceRecordId: record,
    mappingVersion: 1,
  })
  async function run(ops: unknown[], source = 'manual') {
    const result = await apply(app, tenant, changeSet(source, ops), seedAuthority(tenant))
    expect(result.rejected).toEqual([])
  }
  const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
  const publish = (
    reason: 'manual' | 'auto_sync',
    minutes: number,
    extra: { approveHold?: SnapshotId } = {},
  ) =>
    publishMenu(
      app,
      seedAuthority(tenant, 'publish'),
      { menuId: menu.id, venueId, reason, actor: 'user:us_test', ...extra },
      { now: at(minutes) },
    )
  const scope = () => ({ menuId: menu.id, venueId })
  /**
   * A publish V11 held before D191, as such a row is stored. No publish holds any more (D191), so
   * the row is written as the old publisher wrote it: the document's draft, `held`, with V11's
   * counts against the current snapshot. Approving, rejecting and superseding it still work.
   */
  async function heldBeforeD191(minutes: number): Promise<{ snapshot: { id: SnapshotId } }> {
    const draft = (
      await loadDraft(app, seedCan('publish.see', tenant, scope().venueId), scope().menuId, {
        now: at(minutes),
      })
    ).snapshot
    const was = Object.keys(
      (
        await loadCurrentSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          scope().menuId,
        )
      )?.body?.items ?? {},
    )
    const hidden = was.filter((id) => !Object.hasOwn(draft.items, id)).sort()
    await owner.query(
      `insert into restro.snapshots
         (id, tenant_id, menu_id, venue_id, version, hash, body, status, reason, actor,
          held_reason, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'held', 'auto_sync', 'system', $8, $9)`,
      [
        draft.snapshot.id,
        tenant,
        menu.id,
        venueId,
        draft.snapshot.version,
        draft.snapshot.hash,
        JSON.stringify(draft),
        JSON.stringify({
          code: 'V11',
          hidden: hidden.length,
          previously_visible: was.length,
          hidden_item_ids: hidden,
        }),
        at(minutes),
      ],
    )
    return { snapshot: { id: draft.snapshot.id as SnapshotId } }
  }
  const rowCount = async () =>
    (
      await withTenant(app, tenant, (tx) =>
        tx.select({ id: snapshots.id }).from(snapshots).where(eq(snapshots.menuId, menu.id)),
      )
    ).length
  const firstPublished = async () =>
    Object.fromEntries(
      (
        await withTenant(app, tenant, (tx) =>
          tx.select().from(itemFirstPublished).where(eq(itemFirstPublished.menuId, menu.id)),
        )
      ).map((row) => [row.nodeId, row.firstPublishedAt.toISOString()]),
    )

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-publish-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Publish test club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Main', slug: testSlug('main') }))
      .id as `vn_${string}`
    menu = await prepareMenu(app, tenant, venueId)
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.integrations (id, tenant_id, kind, host)
        values (${integration}, ${tenant}, 'barsy', 'demo.example')`),
    )
    record = newId('sr')
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.source_records
          (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
           payload)
        values (${record}, ${tenant}, ${integration}, 'article', ${EXTERNAL_ID}, 'master',
                ${sha256Hex(record)}, '{}', '{}'::jsonb)`),
    )
    await run([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menu.id },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
      ...handMade.flatMap((id, index) => [
        { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
        manual(id, 'name', { bg_BG: `Напитка ${index}`, en_US: `Drink ${index}` }),
        manual(id, 'price', eur(500 + index * 100)),
        manual(id, 'allergens', []),
        { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
      ]),
      manual(handMade[0], 'internal_note', INTERNAL_NOTE),
    ])
    await run(
      [
        { op: 'createNode', id: barsyItem, nodeType: 'item', parent: null, status: 'active' },
        {
          op: 'linkSource',
          node: { id: barsyItem },
          link: { integration, externalType: 'article', externalId: EXTERNAL_ID },
        },
        barsy('name', { bg_BG: 'Негрони', en_US: 'Negroni' }),
        barsy('price', eur(1250), `venue:${venueId}`),
        barsy('for_sale', true, `venue:${venueId}`),
        barsy('visible', true),
        barsy('allergens', []),
      ],
      `till:${integration}`,
    )
    await run([
      { op: 'setPlacement', item: { id: barsyItem }, section: { id: section }, sortKey: 'end' },
    ])
  })

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant, otherTenant])
    await owner?.end()
    await app?.end()
  })

  it('publishes version 1 and points at it, with nothing a guest must not see', async () => {
    const result = await publish('manual', 0)
    expect(result).toMatchObject({ status: 'published', previous: null })
    expect(result.snapshot).toMatchObject({ version: 1, status: 'published', reason: 'manual' })
    const body = result.snapshot.body
    expect(body?.snapshot).toMatchObject({
      id: result.snapshot.id,
      version: 1,
      hash: result.snapshot.hash,
      published_at: '2026-10-09T21:00:00+03:00',
      menu_id: menu.id,
      venue_id: venueId,
      edition: ['master', `venue:${venueId}`],
    })
    expect(body?.sections[section]?.items).toEqual([...handMade, barsyItem])
    expect(body?.items[barsyItem]).toMatchObject({ orderable: true, price: eur(1250) })
    // Restro adds no badge of its own, not even to an item published for the first time (D152).
    expect(body?.items[handMade[0]]?.badges).toEqual([])
    const json = JSON.stringify(body)
    expect(json).not.toContain(EXTERNAL_ID)
    expect(json).not.toContain(INTERNAL_NOTE)

    const current = await loadCurrentSnapshot(
      app,
      seedCan('publish.see', tenant, scope().venueId),
      scope().menuId,
    )
    expect(current?.id).toBe(result.snapshot.id)
    expect(current?.body).toEqual(body)
    versions.v1 = result.snapshot.id
  })

  it('records each published item first-published once', async () => {
    const dates = await firstPublished()
    expect(Object.keys(dates).sort()).toEqual([...handMade, barsyItem].sort())
    expect(new Set(Object.values(dates))).toEqual(new Set([at(0).toISOString()]))
  })

  it('does nothing when the document gives the current content', async () => {
    const result = await publish('manual', 5)
    expect(result.status).toBe('unchanged')
    expect(result.snapshot.id).toBe(versions.v1)
    expect(await rowCount()).toBe(1)
  })

  it('publishes version 2 after a price change, keeping first-published dates', async () => {
    await run([manual(handMade[1], 'price', eur(650))])
    const result = await publish('manual', 10)
    expect(result.status).toBe('published')
    expect(result.snapshot.version).toBe(2)
    expect(result.previous?.id).toBe(versions.v1)
    expect(result.snapshot.body?.items[handMade[1]]?.price).toEqual(eur(650))
    expect(new Set(Object.values(await firstPublished()))).toEqual(new Set([at(0).toISOString()]))
    versions.v2 = result.snapshot.id
  })

  it('rolls the pointer back to version 1 and records the rollback', async () => {
    const result = await rollbackTo(app, seedAuthority(tenant), {
      ...scope(),
      snapshotId: versions.v1 as SnapshotId,
      actor: 'user:us_test',
    })
    expect(result.status).toBe('rolled_back')
    expect(result.snapshot.id).toBe(versions.v1)
    expect(result.previous.id).toBe(versions.v2)
    expect(result.record).toMatchObject({
      version: 3,
      reason: 'rollback',
      status: 'published',
      restoresSnapshotId: versions.v1,
    })
    expect(
      (
        await loadCurrentSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          scope().menuId,
        )
      )?.id,
    ).toBe(versions.v1)
    const rollbackRow = await loadSnapshot(
      app,
      seedCan('publish.see', tenant, scope().venueId),
      result.record?.id ?? '',
    )
    expect(rollbackRow?.body).toBeNull()

    // Rolling back to the current snapshot changes nothing; a rollback row is not a target.
    await expect(
      rollbackTo(app, seedAuthority(tenant), {
        ...scope(),
        snapshotId: versions.v1 as SnapshotId,
        actor: 'system',
      }),
    ).resolves.toMatchObject({ status: 'unchanged', record: null })
    await expect(
      rollbackTo(app, seedAuthority(tenant), {
        ...scope(),
        snapshotId: result.record?.id as SnapshotId,
        actor: 'system',
      }),
    ).rejects.toMatchObject({ code: 'not_restorable' })

    // The history, newest first, in pages.
    const first = await listSnapshots(app, seedCan('publish.see', tenant, scope().venueId), {
      menuId: scope().menuId,
      limit: 2,
    })
    expect(first.snapshots.map((row) => row.version)).toEqual([3, 2])
    expect(first.snapshots[0]).not.toHaveProperty('body')
    const second = await listSnapshots(app, seedCan('publish.see', tenant, scope().venueId), {
      menuId: scope().menuId,
      limit: 2,
      beforeVersion: first.nextBeforeVersion ?? 0,
    })
    expect(second).toEqual({
      snapshots: [expect.objectContaining({ version: 1 })],
      nextBeforeVersion: null,
    })

    // The next publish compares with the restored snapshot: the document's content comes back.
    const again = await publish('manual', 15)
    expect(again.status).toBe('published')
    expect(again.snapshot.version).toBe(4)
    expect(again.snapshot.hash).toBe(
      (await loadSnapshot(app, seedCan('publish.see', tenant, scope().venueId), versions.v2 ?? ''))
        ?.hash,
    )
    versions.v4 = again.snapshot.id
  })

  // D191 (Martin 12-05, his explicit yes under D67): this asserted that V11 held the automatic
  // publish for a person. It now goes out; under 5 items it is not even a big change.
  it('D191: an automatic publish that hides 40% of the items goes live; V11 holds nothing', async () => {
    await run([manual(handMade[2], 'visible', false), manual(handMade[3], 'visible', false)])
    const published = await publish('auto_sync', 20)
    expect(published).toMatchObject({ status: 'published', changedALot: null })
    expect(published.snapshot).toMatchObject({
      version: 5,
      status: 'published',
      reason: 'auto_sync',
      heldReason: null,
    })
    expect(
      (
        await loadCurrentSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          scope().menuId,
        )
      )?.id,
    ).toBe(published.snapshot.id)
    expect(Object.keys(published.snapshot.body?.items ?? {})).toHaveLength(3)
    expect(await rowCount()).toBe(5)
  })

  it('a publish V11 held before D191 can still be approved, once', async () => {
    await run([manual(handMade[1], 'visible', false)])
    const held = await heldBeforeD191(25)
    const approved = await publish('manual', 30, { approveHold: held.snapshot.id })
    expect(approved.status).toBe('published')
    expect(approved.snapshot).toMatchObject({
      id: held.snapshot.id,
      version: 6,
      status: 'published',
      decidedBy: 'user:us_test',
    })
    expect(
      (
        await loadCurrentSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          scope().menuId,
        )
      )?.id,
    ).toBe(held.snapshot.id)
    expect(Object.keys(approved.snapshot.body?.items ?? {})).toHaveLength(2)
    await expect(publish('manual', 31, { approveHold: held.snapshot.id })).rejects.toMatchObject({
      code: 'held_not_found',
    })
  })

  it('queues a publish in the transaction that asks for it, and nothing when it may not run', async () => {
    const queued: string[] = []
    const ask = (input: { readonly approveHold?: SnapshotId; readonly menuId?: NodeId } = {}) =>
      requestPublish(app, seedAuthority(tenant), { ...scope(), ...input }, async () => {
        queued.push(input.approveHold ?? 'now')
      })
    const bin = (when: string) =>
      owner.query(`update restro.menus set deleted_at = ${when} where id = $1`, [scope().menuId])

    await ask()
    await expect(ask({ menuId: newId('nd') })).rejects.toMatchObject({ code: 'menu_not_found' })
    await expect(ask({ approveHold: newId('sn') })).rejects.toMatchObject({
      code: 'held_not_found',
    })
    expect(queued).toEqual(['now'])

    // A menu in the bin is not published anew, but a publish held before can still be decided.
    const held = await heldBeforeD191(33)
    await bin('now()')
    try {
      await expect(ask()).rejects.toMatchObject({ code: 'menu_not_found' })
      await ask({ approveHold: held.snapshot.id })
    } finally {
      await bin('null')
    }
    expect(queued).toEqual(['now', held.snapshot.id])
    await rejectHeld(app, seedAuthority(tenant), {
      ...scope(),
      snapshotId: held.snapshot.id,
      actor: 'system',
    })
  })

  it('a publish held before D191 that the document has moved on from is outdated, and can be rejected', async () => {
    const held = await heldBeforeD191(35)
    await run([manual(handMade[0], 'price', eur(555))])
    await expect(publish('manual', 40, { approveHold: held.snapshot.id })).rejects.toMatchObject({
      code: 'held_outdated',
    })
    const rejected = await rejectHeld(app, seedAuthority(tenant), {
      ...scope(),
      snapshotId: held.snapshot.id,
      actor: 'user:us_test',
    })
    expect(rejected).toMatchObject({ status: 'rejected', decidedBy: 'user:us_test' })
    await expect(
      rejectHeld(app, seedAuthority(tenant), {
        ...scope(),
        snapshotId: held.snapshot.id,
        actor: 'system',
      }),
    ).rejects.toMatchObject({ code: 'held_not_found' })
    // A manual publish is never held: it publishes the current document.
    const manualPublish = await publish('manual', 45)
    expect(manualPublish.status).toBe('published')
    expect(Object.keys(manualPublish.snapshot.body?.items ?? {})).toHaveLength(2)
  })

  it('records a newly published item at the time of its first publish', async () => {
    const added = newId('nd')
    await run([
      { op: 'createNode', id: added, nodeType: 'item', parent: null, status: 'active' },
      manual(added, 'name', { bg_BG: 'Нова' }),
      manual(added, 'price', eur(700)),
      { op: 'setPlacement', item: { id: added }, section: { id: section }, sortKey: 'end' },
    ])
    await publish('manual', 50)
    const dates = await firstPublished()
    expect(dates[added]).toBe(at(50).toISOString())
    expect(dates[handMade[0]]).toBe(at(0).toISOString())
  })

  describe('held snapshots and a later successful publish', () => {
    // Ten fresh items, so the menu is big enough to hide a third of it step by step. A manual
    // layer can only hide (rule 5), so the tests hide and never un-hide.
    const extra = Array.from({ length: 10 }, () => newId('nd'))
    const hide = (ids: readonly string[]) => run(ids.map((id) => manual(id, 'visible', false)))

    it('turns down every older held snapshot as superseded, by the system', async () => {
      await run(
        extra.flatMap((id, index) => [
          { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
          manual(id, 'name', { bg_BG: `Допълнителна ${index}`, en_US: `Extra ${index}` }),
          manual(id, 'price', eur(900 + index)),
          manual(id, 'allergens', []),
          { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
        ]),
      )
      expect((await publish('manual', 52)).status).toBe('published')

      // D191: an automatic publish hiding 5 of the 13 visible items goes out, and says it changed
      // the menu a lot (it was held before D191).
      await hide(extra.slice(0, 5))
      const big = await publish('auto_sync', 53)
      expect(big).toMatchObject({
        status: 'published',
        changedALot: { hidden: 5, added: 0, previouslyVisible: 13 },
      })
      // Two rows V11 held before D191, still waiting for a person.
      await hide(extra.slice(5, 6))
      const first = await heldBeforeD191(54)
      const second = await heldBeforeD191(54)
      expect(second.snapshot.id).not.toBe(first.snapshot.id)

      const manualPublish = await publish('manual', 55)
      expect(manualPublish.status).toBe('published')
      for (const held of [first, second]) {
        const row = await loadSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          held.snapshot.id,
        )
        expect(row).toMatchObject({
          status: 'rejected',
          decidedBy: 'system',
          decisionNote: 'superseded',
        })
        expect(row?.decidedAt).toBe(at(55).toISOString())
        // What was held stays on record, and the pointer is the new publish.
        expect(row?.heldReason?.code).toBe('V11')
      }
      expect(
        (
          await loadCurrentSnapshot(
            app,
            seedCan('publish.see', tenant, scope().venueId),
            scope().menuId,
          )
        )?.id,
      ).toBe(manualPublish.snapshot.id)
      // The publish itself carries no decision.
      expect(manualPublish.snapshot.decisionNote).toBeNull()
      // And a person can no longer approve the superseded one.
      await expect(publish('manual', 56, { approveHold: first.snapshot.id })).rejects.toMatchObject(
        { code: 'held_not_found' },
      )
    })

    it('approving one held snapshot also turns down the others', async () => {
      const visibleNow = Object.keys(
        (
          await loadCurrentSnapshot(
            app,
            seedCan('publish.see', tenant, scope().venueId),
            scope().menuId,
          )
        )?.body?.items ?? {},
      ).length
      expect(visibleNow).toBe(7)
      await hide(extra.slice(6, 9))
      const heldA = await heldBeforeD191(57)
      await hide(extra.slice(9, 10))
      const heldB = await heldBeforeD191(58)

      const approved = await publish('manual', 59, { approveHold: heldB.snapshot.id })
      expect(approved).toMatchObject({
        status: 'published',
        snapshot: { id: heldB.snapshot.id, decidedBy: 'user:us_test', decisionNote: null },
      })
      expect(
        await loadSnapshot(app, seedCan('publish.see', tenant, scope().venueId), heldA.snapshot.id),
      ).toMatchObject({
        status: 'rejected',
        decidedBy: 'system',
        decisionNote: 'superseded',
      })
    })
  })

  it('shows a stored image only once its variants exist (assets.variants), never a broken link', async () => {
    const asset = await createAsset(app, seedAuthority(tenant), {
      actor: 'system',
      origin: 'upload',
      contentType: 'image/png',
      checksum: sha256Hex('publish-test-image'),
      width: 800,
      height: 600,
      storageKey: `tenants/${tenant}/assets/publish-test/original.png`,
    })
    const item = handMade[0]
    await run([manual(item, 'image', { asset_id: asset.id, alt: {}, focal: null })])
    // No variants yet: the image is left out, so the content is the current snapshot's.
    const without = await publish('manual', 80)
    expect(without.status).toBe('unchanged')
    expect(without.snapshot.body?.assets).toEqual({})
    expect(without.snapshot.body?.items[item]?.image).toBeNull()

    expect(
      await setAssetVariants(app, seedAuthority(tenant, 'upkeep'), asset.id, {
        thumb: 320,
        card: 640,
        full: 800,
      }),
    ).toBe(true)
    const withVariants = await publish('manual', 81)
    expect(withVariants.status).toBe('published')
    expect(withVariants.snapshot.body?.items[item]?.image).toBe(asset.id)
    expect(withVariants.snapshot.body?.assets[asset.id]).toMatchObject({
      w: 800,
      h: 600,
      variants: {
        thumb: `/a/${asset.id}/w320.webp`,
        card: `/a/${asset.id}/w640.webp`,
        full: `/a/${asset.id}/w800.webp`,
      },
    })
    expect(JSON.stringify(withVariants.snapshot.body)).not.toContain('original.png')

    // A malformed record counts as no variants; an explicit hook overrides the stored record.
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(
        sql`update restro.assets set variants = '{"thumb":1}'::jsonb where id = ${asset.id}`,
      ),
    )
    const broken = await publish('manual', 82)
    expect(broken.snapshot.body?.items[item]?.image).toBeNull()
    const hooked = await publishMenu(
      app,
      seedAuthority(tenant, 'publish'),
      { menuId: menu.id, venueId, reason: 'manual', actor: 'system' },
      { now: at(83), assetVariants: () => ({ thumb: 100, card: 200, full: 300 }) },
    )
    expect(hooked.snapshot.body?.assets[asset.id]?.variants.card).toBe(`/a/${asset.id}/w200.webp`)

    // Unknown asset, wrong tenant, malformed widths: nothing is recorded.
    expect(
      await setAssetVariants(app, seedAuthority(otherTenant, 'upkeep'), asset.id, {
        thumb: 1,
        card: 2,
        full: 3,
      }),
    ).toBe(false)
    await expect(
      setAssetVariants(app, seedAuthority(tenant, 'upkeep'), asset.id, {
        thumb: 640,
        card: 320,
        full: 1280,
      }),
    ).rejects.toMatchObject({ code: 'invalid_input' })
  })

  it('the live overlay marks what the document puts off sale, for the current snapshot', async () => {
    const before = await loadLiveOverlay(app, tenant, scope(), { now: at(70) })
    const published = await loadCurrentSnapshot(
      app,
      seedCan('publish.see', tenant, scope().venueId),
      scope().menuId,
    )
    expect(before?.snapshotId).toBe(published?.id)
    expect(before?.overlay).toEqual({ version: published?.version, items: {} })

    await run([barsy('for_sale', false, `venue:${venueId}`)], `till:${integration}`)
    const soldOut = await loadLiveOverlay(app, tenant, scope(), { now: at(71) })
    expect(soldOut?.overlay.items).toEqual({ [barsyItem]: { sold_out: true } })
    // Nothing was published: the snapshot is the same, and the overlay is only a file to write.
    expect(
      (
        await loadCurrentSnapshot(
          app,
          seedCan('publish.see', tenant, scope().venueId),
          scope().menuId,
        )
      )?.id,
    ).toBe(published?.id)
    await run([barsy('for_sale', true, `venue:${venueId}`)], `till:${integration}`)
    expect((await loadLiveOverlay(app, tenant, scope(), { now: at(72) }))?.overlay.items).toEqual(
      {},
    )

    // Before the first publish there is nothing to overlay; other tenants see nothing.
    const secondVenue = await prepareVenue(app, tenant, {
      name: 'Unpublished',
      slug: testSlug('unpub'),
    })
    const fresh = await prepareMenu(app, tenant, secondVenue.id)
    expect(
      await loadLiveOverlay(app, tenant, { menuId: fresh.id, venueId: secondVenue.id }),
    ).toBeNull()
    expect(await loadLiveOverlay(app, otherTenant, scope())).toBeNull()
  })

  it('V10: refuses to publish a menu with no visible item, writing nothing', async () => {
    const secondVenue = await prepareVenue(app, tenant, {
      name: 'Empty',
      slug: testSlug('empty'),
    })
    const empty = await prepareMenu(app, tenant, secondVenue.id)
    await expect(
      publishMenu(app, seedAuthority(tenant, 'publish'), {
        menuId: empty.id,
        venueId: secondVenue.id,
        reason: 'manual',
        actor: 'system',
      }),
    ).rejects.toMatchObject({ name: 'PublishError', code: 'no_visible_items' })
    expect(
      await loadCurrentSnapshot(app, seedCan('publish.see', tenant, secondVenue.id), empty.id),
    ).toBeNull()
    // A menu published for the wrong venue does not exist.
    await expect(
      publishMenu(app, seedAuthority(tenant, 'publish'), {
        menuId: menu.id,
        venueId: secondVenue.id,
        reason: 'manual',
        actor: 'system',
      }),
    ).rejects.toMatchObject({ code: 'menu_not_found' })
  })

  it('keeps every tenant to its own publish records (row-level security)', async () => {
    expect(
      await loadCurrentSnapshot(
        app,
        seedCan('publish.see', otherTenant, scope().venueId),
        scope().menuId,
      ),
    ).toBeNull()
    expect(
      await loadSnapshot(
        app,
        seedCan('publish.see', otherTenant, scope().venueId),
        versions.v1 as SnapshotId,
      ),
    ).toBeNull()
    expect(
      await listSnapshots(app, seedCan('publish.see', otherTenant, scope().venueId), {
        menuId: scope().menuId,
      }),
    ).toEqual({
      snapshots: [],
      nextBeforeVersion: null,
    })
    const rows = await withTenant(app, otherTenant, (tx) => tx.select().from(itemFirstPublished))
    expect(rows).toEqual([])
    await expect(
      publishMenu(app, seedAuthority(otherTenant, 'publish'), {
        ...scope(),
        reason: 'manual',
        actor: 'system',
      }),
    ).rejects.toMatchObject({ code: 'menu_not_found' })
  })

  it('never lets a snapshot change once written (database trigger)', async () => {
    await expect(
      withTenantWrite(app, tenant, (tx) =>
        tx
          .update(snapshots)
          .set({ hash: '0'.repeat(64) })
          .where(eq(snapshots.id, versions.v1 as string)),
      ),
    ).rejects.toThrow()
    await expect(
      withTenantWrite(app, tenant, (tx) =>
        tx.delete(snapshots).where(eq(snapshots.id, versions.v1 as string)),
      ),
    ).rejects.toThrow()
  })

  it('never gives two publishes of one menu the same version, even concurrently', async () => {
    const prices = [801, 802, 803, 804, 805, 806]
    const results = await Promise.all(
      prices.map(async (price, index) => {
        await run([manual(handMade[0], 'price', eur(price))])
        return publish('manual', 60 + index)
      }),
    )
    const published = results.filter((result) => result.status === 'published')
    expect(published.length).toBeGreaterThan(0)
    const publishedVersions = published.map((result) => result.snapshot.version)
    expect(new Set(publishedVersions).size).toBe(publishedVersions.length)

    const all = (
      await withTenant(app, tenant, (tx) =>
        tx
          .select({ version: snapshots.version })
          .from(snapshots)
          .where(eq(snapshots.menuId, menu.id)),
      )
    )
      .map((row) => row.version)
      .sort((a, b) => a - b)
    expect(all).toEqual(all.map((_, index) => index + 1))
    // Whatever order they ran in, the last publish shows the last price written.
    const current = await loadCurrentSnapshot(
      app,
      seedCan('publish.see', tenant, scope().venueId),
      scope().menuId,
    )
    const finalPrice = current?.body?.items[handMade[0] as NodeId]?.price?.amount_minor
    expect(prices).toContain(finalPrice)
  })

  it('names the refusal in a PublishError', () => {
    const error = new PublishError('no_visible_items', 'V10', { issues: ['V10'] })
    expect(error).toMatchObject({ name: 'PublishError', code: 'no_visible_items', issues: ['V10'] })
  })
})

describe.skipIf(!hasDatabase)('V10 names its cause (#25, #1039)', () => {
  // A tenant of its own: a hand-made item placed nowhere is listed in every hand-made venue's
  // Unsorted, so these items must not reach the other tests' venues.
  const tenant = newId('tn')
  const section = newId('nd')
  const hidden = newId('nd')
  const loose = newId('nd')
  const placed = newId('nd')
  let app: DbPool
  let owner: pg.Pool
  let venueId: `vn_${string}`
  let menu: ProvisionedMenu

  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  async function run(ops: unknown[]) {
    const result = await apply(
      app,
      tenant,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_test',
        observedAt: new Date().toISOString(),
        ops,
      } as ChangeSet,
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([])
  }
  const item = (id: string, name: string) => [
    { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
    manual(id, 'name', { bg_BG: name, en_US: name }),
    manual(id, 'price', { amount_minor: 700, currency: 'EUR' }),
    manual(id, 'allergens', []),
  ]
  const scope = () => ({ menuId: menu.id, venueId })
  const publish = () =>
    publishMenu(app, seedAuthority(tenant, 'publish'), {
      ...scope(),
      reason: 'manual',
      actor: 'system',
    })

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-publish-v10-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'V10 test club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Loose', slug: testSlug('loose') }))
      .id as `vn_${string}`
    menu = await prepareMenu(app, tenant, venueId)
    await run([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menu.id },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
      // Placed nowhere and hidden: not shown, so not a cause of its own.
      ...item(hidden, 'Mojito'),
      manual(hidden, 'visible', false),
    ])
  })

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant])
    await owner?.end()
    await app?.end()
  })

  it('nothing shown at all: no_visible_items, writing nothing', async () => {
    await expect(publish()).rejects.toMatchObject({
      name: 'PublishError',
      code: 'no_visible_items',
      issues: ['V10'],
    })
    await expect(
      loadDraft(app, seedCan('publish.see', tenant, scope().venueId), scope().menuId),
    ).rejects.toMatchObject({
      code: 'no_visible_items',
    })
    expect(
      await loadCurrentSnapshot(
        app,
        seedCan('publish.see', tenant, scope().venueId),
        scope().menuId,
      ),
    ).toBeNull()
  })

  it('shown items only outside every section: no_items_in_sections, writing nothing', async () => {
    await run(item(loose, 'Spritz'))
    await expect(publish()).rejects.toMatchObject({
      name: 'PublishError',
      code: 'no_items_in_sections',
      issues: ['V10'],
    })
    await expect(
      loadDraft(app, seedCan('publish.see', tenant, scope().venueId), scope().menuId),
    ).rejects.toMatchObject({
      code: 'no_items_in_sections',
    })
    expect(
      await loadCurrentSnapshot(
        app,
        seedCan('publish.see', tenant, scope().venueId),
        scope().menuId,
      ),
    ).toBeNull()
  })

  it('a menu with a visible item publishes, though a shown item still sits outside every section', async () => {
    await run([
      ...item(placed, 'Negroni'),
      { op: 'setPlacement', item: { id: placed }, section: { id: section }, sortKey: 'end' },
    ])
    const result = await publish()
    expect(result.status).toBe('published')
    expect(Object.keys(result.snapshot.body?.items ?? {})).toEqual([placed])
  })
})
