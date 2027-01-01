// Changing the address of an instance that already serves a venue or holds a menu (brief CF-02,
// B1-F14; D87): a system's ids are unique only per installation, so another installation's
// article 11 would land on our old item 11 and keep its photo and copy, and a venue's source never
// changes. The change is refused, before anything is written; with nothing depending on the
// instance it still resets the connection as before; the same address with new credentials is not
// a change. As the restro_app role, on a real Postgres.

import { generateKeyPairSync } from 'node:crypto'
import { type ChangeSet, newId } from '@restro/core'
import { apply, createIntegration, mapBarsyVenue, upsertBarsyVenues } from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedOrganizationCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import {
  type IntegrationScope,
  type IntegrationServices,
  loadIntegrationsView,
  saveConnection,
} from './service'

const keys = generateKeyPairSync('x25519')
const PUBLIC_KEY = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
const PASSWORD = 'correct horse battery staple 8F3kZ'
const API_USER = 'api-user-for-tests'

describe.skipIf(!hasDatabase)('changing the host of a connection that holds a menu', () => {
  const tenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let scope: IntegrationScope
  const sent: string[] = []
  const services: IntegrationServices = {
    sealPublicKey: PUBLIC_KEY,
    enqueueIn: async (_queue, name) => {
      sent.push(name)
      return 'job-1'
    },
  }
  let instanceId = ''
  let venueId = ''
  const connect = (host: string, password = PASSWORD, integrationId = instanceId) =>
    saveConnection(scope, seedAuthority(scope.tenantId), services, {
      integrationId,
      host,
      user: API_USER,
      password,
    })

  const integrationRow = async (id = instanceId) =>
    (
      await owner.query(
        'select id, host, status, credentials_sealed, config from restro.integrations where id = $1',
        [id],
      )
    ).rows[0] as {
      id: string
      host: string
      status: string
      credentials_sealed: string | null
      config: Record<string, unknown>
    }

  /** One barsy-linked item, as a pull leaves it. */
  async function linkAnItem(integrationId: string) {
    const node = newId('nd')
    const changeSet: ChangeSet = {
      id: newId('cs'),
      source: `till:${integrationId}`,
      jobId: newId('jb'),
      actor: `integration:${integrationId}`,
      observedAt: new Date().toISOString(),
      ops: [
        { op: 'createNode', id: node, nodeType: 'item', parent: null, status: 'active' },
        {
          op: 'linkSource',
          node: { id: node },
          link: { integration: integrationId, externalType: 'article', externalId: '11' },
        },
      ],
    }
    expect((await apply(app, tenant, changeSet, seedAuthority(tenant))).rejected).toEqual([])
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-host-change-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Host change club' })
    const venue = await prepareVenue(app, tenant, {
      name: 'Venue',
      slug: testSlug('host-change'),
    })
    await prepareMenu(app, tenant, venue.id)
    venueId = venue.id
    instanceId = (
      await createIntegration(app, seedAuthority(tenant), {
        kind: 'barsy',
        host: 'first.barsyonline.com',
      })
    ).id
    scope = { pool: app, tenantId: tenant, canManage: true }
  })

  afterAll(async () => {
    await app?.end()
    if (owner) {
      for (const table of [
        'events',
        'field_values',
        'placements',
        'source_links',
        'menus',
        'nodes',
        'source_records',
        'job_runs',
        'barsy_venues',
        'integrations',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
  })

  it('with nothing depending on it the host can be changed, as before', async () => {
    expect(await connect('first.barsyonline.com')).toEqual({ ok: true, queued: true })
    const before = await integrationRow()
    expect(before.host).toBe('first.barsyonline.com')

    expect(await connect('second.barsyonline.com')).toEqual({ ok: true, queued: true })
    const after = await integrationRow()
    expect(after).toMatchObject({ id: before.id, host: 'second.barsyonline.com', status: 'new' })
    expect(after.credentials_sealed).not.toBe(before.credentials_sealed)
  })

  it('same host with new credentials is allowed, with or without a menu', async () => {
    const before = await integrationRow()
    expect(await connect('second.barsyonline.com', 'another password 7Hq2mW')).toEqual({
      ok: true,
      queued: true,
    })
    const after = await integrationRow()
    expect(after.host).toBe('second.barsyonline.com')
    expect(after.credentials_sealed).not.toBe(before.credentials_sealed)
  })

  it('refuses a different host once the connection has any link, and writes nothing', async () => {
    const before = await integrationRow()
    await linkAnItem(before.id)
    // Something the host change would have reset: it must still be there afterwards.
    await owner.query(
      `update restro.integrations set config = config || '{"catalogue_trees": {"10": {"fetched_at": "2026-10-09T10:00:00Z", "categories": []}}, "sync": {"10": {"cursor": "2026-10-09T10:00:00Z"}}}'::jsonb where id = $1`,
      [before.id],
    )
    const withMenu = await integrationRow()
    sent.length = 0

    expect(await connect('third.barsyonline.com')).toEqual({
      ok: false,
      error: 'host_change_blocked',
    })

    const after = await integrationRow()
    expect(after).toEqual(withMenu)
    expect(after.host).toBe('second.barsyonline.com')
    expect(after.config).toHaveProperty('catalogue_trees')
    expect(after.config).toHaveProperty('sync')
    expect(sent).toEqual([])
  })

  it('same host with new credentials is still allowed while the connection holds a menu', async () => {
    const before = await integrationRow()
    expect(await connect('second.barsyonline.com', 'a third password 5Tn9xC')).toEqual({
      ok: true,
      queued: true,
    })
    const after = await integrationRow()
    expect(after.host).toBe('second.barsyonline.com')
    expect(after.credentials_sealed).not.toBe(before.credentials_sealed)
    // The menu's identity is untouched: the host did not change, so nothing was forgotten.
    expect(after.config).toHaveProperty('sync')
  })

  it('a link in any state blocks the change: missing and deleted links still hold items', async () => {
    const { id } = await integrationRow()
    await owner.query(
      `update restro.source_links set state = 'missing' where integration_id = $1`,
      [id],
    )
    expect(await connect('fourth.barsyonline.com')).toEqual({
      ok: false,
      error: 'host_change_blocked',
    })
    await owner.query(
      `update restro.source_links set state = 'deleted' where integration_id = $1`,
      [id],
    )
    expect(await connect('fourth.barsyonline.com')).toEqual({
      ok: false,
      error: 'host_change_blocked',
    })
    expect((await integrationRow()).host).toBe('second.barsyonline.com')
  })

  it('refuses a different host once a venue is linked to the instance, even before anything was pulled', async () => {
    const other = await createIntegration(app, seedAuthority(tenant), {
      kind: 'barsy',
      host: 'venuelink.barsyonline.com',
    })
    await upsertBarsyVenues(app, seedAuthority(tenant), other.id, [{ bid: 5, name: 'Main bar' }])
    // A till venue nobody uses does not stand in the way ...
    expect(await connect('venuelink-new.barsyonline.com', PASSWORD, other.id)).toEqual({
      ok: true,
      queued: true,
    })
    // ... a venue that serves one does: its source never changes.
    expect((await mapBarsyVenue(app, seedAuthority(tenant), other.id, 5, venueId)).ok).toBe(true)
    const before = await integrationRow(other.id)
    expect(await connect('venuelink-other.barsyonline.com', PASSWORD, other.id)).toEqual({
      ok: false,
      error: 'host_change_blocked',
    })
    expect(await integrationRow(other.id)).toEqual(before)
    // The venue is still linked: nothing was forgotten.
    const link = await owner.query(
      'select venue_id from restro.barsy_venues where integration_id = $1 and bid = 5',
      [other.id],
    )
    expect(link.rows[0]?.venue_id).toBe(venueId)
  })

  it('the view still loads for an instance whose change was refused', async () => {
    const view = await loadIntegrationsView(
      scope,
      seedOrganizationCan('pos.edit', scope.tenantId),
      services,
    )
    expect(view.instances.find((instance) => instance.id === instanceId)?.host).toBe(
      'second.barsyonline.com',
    )
  })
})
