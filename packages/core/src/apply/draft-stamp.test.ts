// The draft's stamp (#1203) must cover whatever the draft reads: a table `loadDraft` comes to read
// that the stamp does not would leave the venue header showing an old comparison. Against a real
// Postgres, as the restro_app role.

import { createPool, type DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { seedAuthority, seedCan } from '../access/seed-authority'

import type { ChangeSet } from '../change-set'
import { sha256Hex } from '../hash'
import { newId } from '../ids'
import { apply } from './apply'
import { createAsset } from './create-asset'
import { loadDraftStamp } from './draft-stamp'
import { provisionMenu, provisionTenant, provisionVenue } from './provision'
import { loadDraft } from './publish'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe.skipIf(!hasDatabase)('the draft’s stamp (as the restro_app role)', () => {
  const tenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let scope: { menuId: string; venueId: string }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-draft-stamp-tests' })
    await provisionTenant(app, { tenantId: tenant, name: 'Stamp club' })
    const venueId = (await provisionVenue(app, tenant, { name: 'Main', slug: testSlug('stamp') }))
      .id
    const menuId = (await provisionMenu(app, tenant, venueId)).id
    scope = { menuId, venueId }
    const asset = await createAsset(app, seedAuthority(tenant), {
      actor: 'system',
      origin: 'upload',
      contentType: 'image/png',
      checksum: sha256Hex('stamp'),
      width: 800,
      height: 600,
      storageKey: `tenants/${tenant}/assets/stamp/original.png`,
    })
    const section = newId('nd')
    const item = newId('nd')
    const manual = (node: string, fieldKey: string, value: unknown) => ({
      op: 'setField',
      node: { id: node },
      fieldKey,
      layer: 'manual',
      scope: 'master',
      value,
    })
    const result = await apply(
      app,
      tenant,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'user:us_stamp',
        observedAt: new Date().toISOString(),
        ops: [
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
          manual(item, 'image', { asset_id: asset.id, alt: {}, focal: null }),
          { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
        ],
      } as ChangeSet,
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([])
  }, 60_000)

  afterAll(async () => {
    await app?.end()
    if (owner) {
      await cleanUp(owner, [tenant])
      await owner.end()
    }
  })

  /** The tables of our schema that `run`'s statements name. */
  async function tablesOf(run: () => Promise<unknown>): Promise<string[]> {
    const tables = new Set<string>()
    const original = pg.Client.prototype.query
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0]
      const text = typeof first === 'string' ? first : ((first as { text?: string })?.text ?? '')
      for (const [, table] of text.matchAll(/"?\brestro"?\."?([a-z_]+)/g)) {
        if (table !== undefined) tables.add(table)
      }
      return (original as (...rest: unknown[]) => unknown).apply(this, args)
    } as never)
    try {
      await run()
      return [...tables].sort()
    } finally {
      spy.mockRestore()
    }
  }

  it('reads every table the draft reads', async () => {
    const draft = await tablesOf(() =>
      loadDraft(app, seedCan('publish.see', tenant, scope.venueId), scope.menuId),
    )
    const stamp = await tablesOf(() =>
      loadDraftStamp(app, seedCan('publish.see', tenant, scope.venueId), scope.menuId),
    )
    expect(draft).toEqual(expect.arrayContaining(['assets', 'source_links', 'tags', 'venues']))
    expect(draft.filter((table) => !stamp.includes(table))).toEqual([])
  })

  it('is the same until something the draft hangs on moves', async () => {
    const first = await loadDraftStamp(
      app,
      seedCan('publish.see', tenant, scope.venueId),
      scope.menuId,
    )
    expect(
      await loadDraftStamp(app, seedCan('publish.see', tenant, scope.venueId), scope.menuId),
    ).toEqual(first)
    expect(first).toMatchObject({ published: null, held: null })
  })
})
