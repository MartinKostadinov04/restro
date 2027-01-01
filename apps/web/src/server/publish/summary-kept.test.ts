// The venue header's kept comparison (#1203) against a real Postgres, as the restro_app role: while
// nothing a menu's draft hangs on has moved, neither the menu nor its published body is read; an
// edit to a field, a tag, a picture, a venue setting or a publish gives a new comparison; and a
// failure is never kept.

import { createHash } from 'node:crypto'
import { type ChangeSet, type NodeId, newId, type VenueId } from '@restro/core'
import {
  apply,
  createAsset,
  createTag,
  publishMenu,
  renameVenue,
  setAssetVariants,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { loadVenuePublishState } from './summary'

const failing = vi.hoisted(() => ({ draft: false }))
vi.mock('./load', async (original) => {
  const actual = await original<typeof import('./load')>()
  return {
    ...actual,
    buildDraft: async (...args: Parameters<typeof actual.buildDraft>) =>
      failing.draft
        ? ({ kind: 'refused', view: { state: 'unavailable' } } as const)
        : actual.buildDraft(...args),
  }
})

describe.skipIf(!hasDatabase)('the header’s kept comparison (as restro_app)', () => {
  const tenant = newId('tn')
  const item = newId('nd')
  const served = { addressServed: async () => true }
  let app: DbPool
  let owner: pg.Pool
  let venueId: VenueId
  let menuId: NodeId

  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  async function run(ops: unknown[]) {
    const changeSet = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: 'user:us_kept',
      observedAt: new Date().toISOString(),
      ops,
    } as ChangeSet
    expect((await apply(app, tenant, changeSet, seedAuthority(tenant))).rejected).toEqual([])
  }
  const price = (amount: number) =>
    run([manual(item, 'price', { amount_minor: amount, currency: 'EUR' })])
  const publish = () =>
    publishMenu(app, seedAuthority(tenant, 'publish'), {
      menuId,
      venueId,
      reason: 'manual',
      actor: 'user:us_kept',
    })

  /** The header's read, and whether it read the menu's document or a published body. */
  async function draw() {
    const texts: string[] = []
    const original = pg.Client.prototype.query
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0]
      texts.push(typeof first === 'string' ? first : ((first as { text?: string })?.text ?? ''))
      return (original as (...rest: unknown[]) => unknown).apply(this, args)
    } as never)
    try {
      const state = await loadVenuePublishState(
        app,
        seedCan('publish.see', tenant, venueId),
        served,
      )
      const menu = state.menus[0]
      if (menu === undefined) throw new Error('the venue has no menu')
      return {
        menu,
        // The draft reads the document as a statement of its own; the stamp wraps it in `doc`.
        readMenu: texts.some((text) => /^\s*with recursive/.test(text)),
        readBody: texts.some((text) => text.includes('"body"')),
      }
    } finally {
      spy.mockRestore()
    }
  }

  /** The next draw compares again, and the one after it is kept. */
  async function expectFresh() {
    const fresh = await draw()
    expect(fresh.readMenu).toBe(true)
    const again = await draw()
    expect(again).toMatchObject({ readMenu: false, readBody: false, menu: fresh.menu })
    return fresh.menu
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-publish-kept-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Kept club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Kept Club', slug: testSlug('kept') }))
      .id as VenueId
    menuId = (await prepareMenu(app, tenant, venueId)).id
    const section = newId('nd')
    await run([
      {
        op: 'createNode',
        id: section,
        nodeType: 'section',
        parent: { id: menuId },
        status: 'active',
        sortKey: 'end',
      },
      manual(section, 'title', { bg_BG: 'Напитки', en_US: 'Drinks' }),
      { op: 'createNode', id: item, nodeType: 'item', parent: null, status: 'active' },
      manual(item, 'name', { bg_BG: 'Напитка', en_US: 'Drink' }),
      manual(item, 'price', { amount_minor: 500, currency: 'EUR' }),
      manual(item, 'allergens', []),
      { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
    ])
    await publish()
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      for (const table of [
        'job_runs',
        'item_first_published',
        'publish_pointers',
        'snapshots',
        'events',
        'field_values',
        'placements',
        'tags',
        'assets',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  })

  it('reads neither the menu nor its published body while nothing moved', async () => {
    expect((await expectFresh()).list).toMatchObject({ total: 0, identical: true })
  })

  it('compares again after an edit to a field, also one that is undone', async () => {
    await price(600)
    expect((await expectFresh()).list).toMatchObject({ total: 1, identical: false })
    await price(500)
    expect((await expectFresh()).list).toMatchObject({ total: 0, identical: true })
  })

  it('compares again after a publish', async () => {
    await price(700)
    expect((await expectFresh()).list).toMatchObject({ identical: false })
    await publish()
    expect((await expectFresh()).list).toMatchObject({ total: 0, identical: true })
  })

  it('compares again after a tag is made', async () => {
    expect(
      (
        await createTag(app, seedAuthority(tenant), {
          venueId,
          label: { bg_BG: 'Ново', en_US: 'House' },
        })
      ).ok,
    ).toBe(true)
    expect((await expectFresh()).list).toMatchObject({ identical: false })
    await publish()
    await expectFresh()
  })

  it('compares again when a picture’s files are made', async () => {
    const asset = await createAsset(app, seedAuthority(tenant), {
      actor: 'system',
      origin: 'upload',
      contentType: 'image/png',
      checksum: createHash('sha256').update('kept').digest('hex'),
      width: 800,
      height: 600,
      storageKey: `tenants/${tenant}/assets/kept/original.png`,
    })
    await run([manual(item, 'image', { asset_id: asset.id, alt: {}, focal: null })])
    // No files yet, so the picture is left out of the draft.
    expect((await expectFresh()).list).toMatchObject({ identical: true })
    await setAssetVariants(app, seedAuthority(tenant, 'upkeep'), asset.id, {
      thumb: 320,
      card: 640,
      full: 800,
    })
    expect((await expectFresh()).list).toMatchObject({ identical: false })
    await publish()
    await expectFresh()
  })

  it('compares again after a venue setting changes', async () => {
    expect((await renameVenue(app, seedAuthority(tenant), venueId, 'Kept Club Two')).changed).toBe(
      true,
    )
    expect((await expectFresh()).list).toMatchObject({ identical: false })
  })

  it('never keeps a comparison that failed', async () => {
    await price(900)
    failing.draft = true
    expect((await draw()).menu).toMatchObject({ blocked: 'other', list: null })
    failing.draft = false
    expect((await expectFresh()).blocked).toBeNull()
  })
})
