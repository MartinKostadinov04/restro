// The publisher's small state against a real Postgres as restro_app (#1203): what it says, and
// that reading it costs a handful of small statements and never touches a menu's contents or its
// snapshots, which is the whole point of asking it instead of reloading the page.

import { type NodeId, newId } from '@restro/core'
import { createMenu, finishJobRun, startJobRun } from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority, seedCan } from '@restro/core/seed-authority'
import { createPool, type DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { appDatabaseUrl, hasDatabase, openOwnerPool, testSlug } from '../test-database'
import { loadPublisherState } from './publisher-state'
import { busyOfMenus } from './view'

describe('busyOfMenus', () => {
  it('a person publish of any menu comes first, then files, then nothing', () => {
    expect(busyOfMenus([])).toBeNull()
    expect(busyOfMenus([{ busy: null }, { busy: null }])).toBeNull()
    expect(busyOfMenus([{ busy: 'files' }, { busy: null }])).toBe('files')
    expect(busyOfMenus([{ busy: 'files' }, { busy: 'publish' }])).toBe('publish')
    expect(busyOfMenus([{ busy: null }, { busy: 'publish' }, { busy: 'files' }])).toBe('publish')
  })
})

describe.skipIf(!hasDatabase)('loadPublisherState (as the restro_app role)', () => {
  const tenant = newId('tn')
  const otherTenant = newId('tn')
  let app: DbPool
  let owner: pg.Pool
  let venueId: string
  let menus: NodeId[]

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-web-publisher-state-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Publisher state club' })
    await prepareTenant(app, { tenantId: otherTenant, name: 'Another club' })
    venueId = (await prepareVenue(app, tenant, { name: 'Main', slug: testSlug('main') })).id
    const first = await prepareMenu(app, tenant, venueId)
    const second = await createMenu(app, seedAuthority(tenant), { venueId, name: 'Brunch' })
    if (!second.ok) throw new Error('the second menu was not made')
    menus = [first.id, second.menu.id]
  }, 60_000)

  afterAll(async () => {
    await app?.end()
    if (owner) {
      const tenants = [tenant, otherTenant]
      for (const table of ['job_runs', 'menus', 'nodes', 'venues']) {
        await owner.query(`delete from restro.${table} where tenant_id = any($1)`, [tenants])
      }
      await owner.query('delete from restro.tenants where id = any($1)', [tenants])
      await owner.end()
    }
  })

  /** Every statement the pool's connections run while `run` does, in order. */
  async function statementsOf<T>(run: () => Promise<T>) {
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
      return { result: await run(), texts }
    } finally {
      spy.mockRestore()
    }
  }

  it('says nothing waits and no run yet for a venue that has never published', async () => {
    expect(await loadPublisherState(app, seedCan('publish.see', tenant, venueId))).toEqual({
      lastRun: null,
      busy: null,
    })
  })

  it('reads the latest publish run, as the page words it', async () => {
    const started = await startJobRun(app, seedAuthority(tenant, 'publish'), {
      kind: 'publish_menu',
    })
    expect(
      (await loadPublisherState(app, seedCan('publish.see', tenant, venueId))).lastRun,
    ).toEqual({
      id: started.id,
      state: 'running',
      version: null,
      refusal: null,
    })
    await finishJobRun(app, seedAuthority(tenant, 'publish'), started.id, {
      status: 'completed',
      counters: { snapshot_version: 5, published: 1 },
      summary: 'published version 5',
    })
    expect(await loadPublisherState(app, seedCan('publish.see', tenant, venueId))).toEqual({
      lastRun: { id: started.id, state: 'published', version: 5, refusal: null },
      busy: null,
    })
  })

  it('reads a few small statements, none against the menu contents or the snapshots', async () => {
    expect(menus).toHaveLength(2)
    const { texts } = await statementsOf(() =>
      loadPublisherState(app, seedCan('publish.see', tenant, venueId)),
    )
    // One scoped transaction for the menus, one for each menu's jobs and one for the run.
    const transactions = texts.filter((text) => /^begin/i.test(text.trim())).length
    expect(transactions).toBe(1 + menus.length + 1)
    // BEGIN, the scope, the reads, COMMIT: 17 for two menus; a fixed few per menu, never per item.
    expect(texts.length).toBeLessThanOrEqual(20)
    const touched = texts.join('\n').toLowerCase()
    for (const table of [
      'snapshots',
      'field_values',
      'placements',
      'nodes',
      'events',
      'publish_pointers',
    ]) {
      expect(touched, table).not.toMatch(new RegExp(`(restro\\.|")${table}\\b`))
    }
    // What it does read: the venue's menus, the jobs waiting and the publish runs.
    expect(touched).toContain('job_runs')
    expect(touched).toContain('pgboss.job')
  })

  it("never shows another organisation's run, nor a venue it does not have", async () => {
    const run = await startJobRun(app, seedAuthority(otherTenant, 'publish'), {
      kind: 'publish_menu',
    })
    const own = await loadPublisherState(app, seedCan('publish.see', tenant, venueId))
    expect(own.lastRun?.id).not.toBe(run.id)
    expect(
      (await loadPublisherState(app, seedCan('publish.see', otherTenant, venueId))).busy,
    ).toBeNull()
  })
})
