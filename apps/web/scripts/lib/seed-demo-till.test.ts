// Demo Lounge in a real database (#26): seeded through the real writers as the restro_app role,
// seeded again (nothing may change), and read back: a venue linked to a till venue of the made-up
// barsy instance (so it is a till venue), a second till venue left free, the menu with till
// provenance, and the two name overrides, one of them stale. Runs when DATABASE_URL_OWNER is set,
// like the other database tests.

import { newId } from '@restro/core'
import { loadDraft } from '@restro/core/apply'
import { prepareTenant } from '@restro/core/prepare-venue'
import { seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { appDatabaseUrl, hasDatabase, openOwnerPool } from '../../src/server/test-database'
import { DEMO_BARSY_HOST } from './demo-menu'
import { seedDemoTill } from './seed-demo-till'

/** Tables the seed fills, children before parents, for the clean-up. */
const TABLES = [
  'events',
  'field_values',
  'placement_removals',
  'placements',
  'source_links',
  'menus',
  'nodes',
  'source_records',
  'job_runs',
  'places',
  'menu_routes',
  'tables',
  'areas',
  'bars',
  'barsy_venues',
  'integrations',
  'venue_slug_history',
  'venues',
] as const

describe.skipIf(!hasDatabase)('Demo Lounge against Postgres (as the restro_app role)', () => {
  const tenant = newId('tn')
  const userId = 'usr_demo_till_test'
  let app: DbPool
  let owner: pg.Pool

  const rows = async <Row extends object>(sql: string, values: unknown[] = []) =>
    (await owner.query(sql, values)).rows as Row[]

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-demo-till-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Demo Lounge test club' })
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      // The app role cannot delete: children before parents, as the other seed tests do.
      for (const table of TABLES) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  })

  it('seeds the venue on the made-up barsy instance, linked to its till venue', async () => {
    const seeded = await seedDemoTill(app, tenant, userId)
    expect(seeded).toMatchObject({ sections: 3, articles: 8, overrides: 2 })

    const [venue] = await rows<{ name: string; slug: string }>(
      'select name, slug from restro.venues where id = $1',
      [seeded.venueId],
    )
    expect(venue).toEqual({ name: 'Demo Lounge', slug: 'demo-lounge' })

    // barsy, on the reserved .test host, with no credentials and never connected: nothing syncs it.
    const [instance] = await rows<{
      kind: string
      host: string
      status: string
      credentials_sealed: string | null
    }>('select kind, host, status, credentials_sealed from restro.integrations where id = $1', [
      seeded.integrationId,
    ])
    expect(instance).toMatchObject({
      kind: 'barsy',
      host: DEMO_BARSY_HOST,
      credentials_sealed: null,
    })
    expect(instance?.status).not.toBe('connected')

    const tillVenues = await rows<{ bid: number; venue_id: string | null }>(
      'select bid, venue_id from restro.barsy_venues where integration_id = $1 order by bid',
      [seeded.integrationId],
    )
    expect(tillVenues).toEqual([
      { bid: 1, venue_id: seeded.venueId },
      { bid: 2, venue_id: null },
    ])
  })

  it('writes the menu with till provenance, and only the overrides as the owner', async () => {
    const [instance] = await rows<{ id: string }>(
      'select id from restro.integrations where tenant_id = $1',
      [tenant],
    )
    const bySource = await rows<{ layer: string; source: string; n: number }>(
      `select layer, source, count(*)::int as n from restro.field_values
       where tenant_id = $1 group by layer, source order by layer`,
      [tenant],
    )
    expect(bySource).toEqual([
      { layer: 'override', source: 'manual', n: 2 },
      { layer: 'till', source: `till:${instance?.id}`, n: expect.any(Number) },
    ])
  })

  it('has one name override the till still matches and one waiting for review', async () => {
    const overrides = await rows<{ external_id: string; basis: unknown; till: unknown }>(
      `select link.external_id, ours.basis, till.value as till
       from restro.field_values ours
       join restro.source_links link on link.node_id = ours.node_id
       join restro.field_values till
         on till.node_id = ours.node_id and till.field_key = 'name' and till.layer = 'till'
       where ours.tenant_id = $1 and ours.field_key = 'name' and ours.layer = 'override'
       order by link.external_id`,
      [tenant],
    )
    expect(overrides.map((row) => row.external_id)).toEqual(['56001', '56002'])
    const [current, stale] = overrides
    expect(current?.basis).toEqual(current?.till)
    expect(stale?.basis).not.toEqual(stale?.till)

    // What the composer reads for its "Overrides to review": the draft names only the stale one.
    const [menu] = await rows<{ id: string; venue_id: string }>(
      'select id, venue_id from restro.menus where tenant_id = $1',
      [tenant],
    )
    const draft = await loadDraft(
      app,
      seedCan('publish.see', tenant, menu?.venue_id ?? ''),
      menu?.id ?? '',
    )
    expect(draft.staleOverrides).toEqual([
      expect.objectContaining({
        fieldKey: 'name',
        isItem: true,
        name: { bg_BG: 'Апероль с портокал', en_US: 'Aperol with orange' },
      }),
    ])
  })

  it('seeds again without changing anything', async () => {
    const count = async () =>
      (
        await rows<{ nodes: number; values: number; venues: number; instances: number }>(
          `select (select count(*)::int from restro.nodes where tenant_id = $1) as nodes,
                  (select count(*)::int from restro.field_values where tenant_id = $1) as values,
                  (select count(*)::int from restro.venues where tenant_id = $1) as venues,
                  (select count(*)::int from restro.integrations where tenant_id = $1) as instances`,
          [tenant],
        )
      )[0]
    const before = await count()
    const again = await seedDemoTill(app, tenant, userId)
    expect(await count()).toEqual(before)
    expect(again).toMatchObject({ created: 0, overrides: 0 })
  })
})
